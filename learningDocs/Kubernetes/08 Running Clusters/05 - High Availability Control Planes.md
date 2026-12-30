#kubernetes #operations

# High Availability Control Planes

> [!abstract] What you will learn
> - Which parts of a control plane need a majority, which take turns, and which simply run side by side.
> - What stacked and external etcd each cost, and what one lost machine takes away in each.
> - The two separate paths to the API servers, and why a load balancer protects only one of them.
> - What clients see, for how long and why, when an API server, an etcd member, the load balancer, a zone or two of three nodes fail.
> - The arithmetic of 1, 3 and 5 nodes in 1, 2 and 3 zones, and why two zones do not help.
> - How far apart etcd members may be, and which other timers a longer distance breaks.
> - How to replace a lost control plane node, in the right order.
> - Which add-ons need the same care, and how to test failover without causing the outage you want to prevent.

## Summary

A control plane is **highly available** (HA) if it survives the loss of any one machine, or of any one zone, without a person acting. A **zone** is a group of machines that can fail together, for example one data centre of a cloud region. Kubernetes does not become highly available with a switch. You run several copies of each part, and each part uses its copies in a different way:

| Part | With several copies | Failure of one copy costs | Copies needed to survive one loss |
|---|---|---|---|
| etcd | All hold the data. A **quorum**, more than half of the members, must confirm each write | Nothing, or a pause of about 1 to 2 s if it was the leader | 3 |
| kube-apiserver | All work at the same time | The connections to that copy | 2 |
| kube-scheduler, kube-controller-manager | One leads, the others wait | No scheduling or no reconciling for about 13 to 24 s if it was the leader | 2 |
| The address of the API servers | Depends on what you build | Everything that uses this address | A redundant load balancer, or a moving address |

Four facts explain most of this file:

1. **Only etcd counts votes.** The number three comes from etcd, not from the API server.
2. **With kubeadm's default layout, a machine is one unit.** The API server uses only the etcd member of its own machine. If that member is down, this API server is down too, although etcd as a whole is healthy.
3. **A machine that disappears is worse than a process that crashes.** A crashed process makes the kernel reset its connections, and clients notice at once. A machine without power says nothing. Clients of client-go, the Go client library that Kubernetes components use, need up to 45 s to notice.
4. **Running pods do not need the control plane.** An outage stops changes and repairs. The danger is what happens during the outage: a second failure that nobody repairs.

The mechanisms are explained elsewhere, and this file builds on their numbers: [[01 - etcd Internals - Raft, MVCC and bbolt]] for elections, [[02 - etcd for Kubernetes - Data, Sizing and Operations]] for quorum and member changes, [[02 - Leader Election and Leases]] for the scheduler and the controller manager, [[05 - Node Lifecycle, Heartbeats and Failure Handling]] for what happens to nodes and pods. Restoring from a snapshot, after the quorum is lost for good, is in [[07 - Backup, Restore and Disaster Recovery]].

This file describes Kubernetes v1.38.0 with the etcd version that kubeadm installs, v3.7.3. "Derived" marks my own calculation from the source.

## Two topologies

The documentation describes two ways to place etcd (Options for Highly Available Topology).

```mermaid
flowchart TB
  subgraph S["Stacked: 3 machines"]
    subgraph s1["cp-1"]
      a1["API server"] --> e1[("etcd")]
    end
    subgraph s2["cp-2"]
      a2["API server"] --> e2[("etcd")]
    end
    subgraph s3["cp-3"]
      a3["API server"] --> e3[("etcd")]
    end
    e1 <--> e2
    e2 <--> e3
    e1 <--> e3
  end
  subgraph X["External: 6 machines"]
    b1["API server on cp-1"] --> f1[("etcd-1")]
    b1 --> f2[("etcd-2")]
    b1 --> f3[("etcd-3")]
    b2["API servers on cp-2, cp-3: the same"] --> f1
    b2 --> f2
    b2 --> f3
  end
```

- **Stacked**: each control plane node also runs one etcd member. This is kubeadm's default.
- **External**: etcd runs on its own machines, and each API server knows all of them.

### What each API server connects to

This is the most important difference, and it is one flag. For stacked etcd, kubeadm writes `--etcd-servers=https://127.0.0.1:2379`. For external etcd, it writes the full list from `etcd.external.endpoints` (`cmd/kubeadm/app/phases/controlplane/manifests.go`). With a list, the etcd client library spreads requests over all members in turn (`round_robin`) and leaves out those it cannot reach.

The local member does not have to be the leader. It forwards writes to the leader, and it asks the leader before it answers a linearizable read, which is a read that must reflect all earlier writes.

kubeadm also points the *local* controller manager, scheduler and kubelet of a control plane node at the API server of the same machine. So on a stacked node, the chain is: local kubelet, controller manager and scheduler → local API server → local etcd member. If the last link breaks, everything on this node loses its connection.

### Comparison

| | Stacked | External |
|---|---|---|
| Machines to survive one loss | 3 | 6 by the documentation: 3 control plane nodes and 3 etcd hosts |
| Losing one machine costs | One etcd member **and** one API server, controller manager and scheduler | Either an etcd member or a control plane node |
| Losing one etcd *process* | Takes the API server of that node with it | API servers use the other members |
| Losing one API server process | Its etcd member still votes | The same |
| Distance API server to etcd | The same machine | A network hop for each request |
| Competition for disk and CPU | etcd shares with the API server, images and logs, unless it has its own disk | None |
| Who installs and upgrades etcd | kubeadm, node by node | You. kubeadm never upgrades external etcd |
| Certificates | kubeadm creates all of them | You copy the CA certificate and the client certificate of the API server to the control plane nodes |
| Scaling | API servers and etcd members grow together | Separately, for example 5 etcd members and 3 API servers |

**Documented:** the stacked layout has the risk of "failed coupling", and you reduce it with more control plane nodes. The external layout needs twice the hosts.

Two consequences are less obvious (derived):

- **With external etcd, two API servers survive the loss of one.** Nothing on those machines votes. Amazon EKS describes its managed control plane as at least two API server instances and three etcd instances (read 2026-12-28). Three are still better, because one remains redundant during maintenance.
- **A vanished external etcd *machine* is not free.** The API server's etcd client detects a silent peer with a keepalive of 30 s plus 10 s, and aborts a connection when sent data stays unacknowledged for about 10 s (`storagebackend/factory/etcd3.go`; gRPC sets the TCP option from the keepalive timeout). Until then, a share of the requests of *every* API server can hang. In the stacked layout, only one API server is affected.

**Rule of thumb:** use the stacked layout unless you have measured a reason against it. Reasons are: etcd's disk latency suffers from its neighbours although it has its own disk, a team other than yours runs etcd, or you need five members but not five full nodes. To test the first reason, compare the 99th percentile of etcd's disk flush time (`etcd_disk_wal_fsync_duration_seconds`) in a quiet period and during an image pull.

## Two paths to the API servers

Clients reach the API servers in three ways:

| Client | Address it uses in a kubeadm cluster | Who decides which API server answers |
|---|---|---|
| kubelet on workers, kube-proxy on all nodes, kubectl, CI systems | The **control plane endpoint**, usually a load balancer | The load balancer |
| Pods: CoreDNS, ingress controllers, operators, agents of the network plugin | The Service `kubernetes` in the namespace `default` | kube-proxy on the pod's node, from an EndpointSlice |
| kubelet, controller manager and scheduler on a control plane node | The API server on this machine | Nobody. There is one choice |

Some network plugins let you configure another address for their agents, so check yours.

```mermaid
flowchart LR
  W["kubelet on a worker, kube-proxy, kubectl"] --> LB["Load balancer: control plane endpoint"]
  P["Pods"] --> SVC["Service kubernetes, rules of kube-proxy"]
  LB --> A1["API server 1"]
  LB --> A2["API server 2"]
  LB --> A3["API server 3"]
  SVC --> A1
  SVC --> A2
  SVC --> A3
  C["kubelet, controller manager, scheduler on cp-1"] --> A1
```

The first two paths detect a dead API server independently, with different timers. A pod can lose its connection while kubectl works, and the other way round.

### The path through the Service: masterleases

The Service `kubernetes` has no selector, so no controller fills in its endpoints. The API servers do it themselves. The flag `--endpoint-reconciler-type` selects how: `lease` (the default), `none`, or the deprecated `master-count`.

With `lease`, each API server repeats this every 10 s (`pkg/controlplane/reconcilers/lease.go`, constants in `pkg/controlplane/instance.go`):

1. It writes a key with its advertise address under `/registry/masterleases/` in etcd, with a time to live (TTL) of 15 s.
2. It lists all keys there.
3. If the list differs from the addresses in the endpoints of the Service, it corrects them, and the EndpointSlice too.

So the *surviving* API servers remove a dead one. After a crash this takes about **5 to 26 s**: the key expires 5 to 15 s later, because it was last renewed up to 10 s before the crash, and the next round of a survivor comes within 10 s (derived). If the etcd leader died at the same moment, the new leader restarts all TTLs, and the range becomes about 17 to 29 s. On a clean stop, the API server removes its own address immediately.

Two properties matter for design:

- **It is not a health check.** An API server waits until its `/readyz` succeeds once, before it registers for the first time. After that it only has to write to etcd. An API server that is not ready for another reason, for example a failed key management service, stays in the Service (derived from `pkg/controlplane/controller/kubernetesservice/controller.go`).
- **It is not the identity Lease.** The Lease objects `apiserver-<hash>` in `kube-system` are a different record, and a crashed server's Lease stays for one to two hours. Do not count API servers by the number of these Leases. Look at `renewTime`.

The old mode `master-count` trusts a fixed number of servers in `--apiserver-count`. It removes an address only when there are more than that, not because a server is dead. Do not use it.

### The path through the endpoint: controlPlaneEndpoint

`controlPlaneEndpoint` in kubeadm's `ClusterConfiguration` is written into the kubeconfig files of workers, kube-proxy and administrators, and into the serving certificates. `kubeadm join --control-plane` checks it first, and stops without it: `unable to add a new control plane instance to a cluster that doesn't have a stable controlPlaneEndpoint address`. Converting a cluster that was created without it is not supported. **Set it at the first `init`, as a DNS name**, even for a single node. The join itself is described in [[02 - Building a Cluster with kubeadm]].

## Load balancers for the API server

**Documented:** Kubernetes does not provide cross-zone resilience for the API server endpoints. DNS round-robin, SRV records or a third-party load balancer with health checks can do it (Running in multiple zones).

What the load balancer must do is simple. It forwards TCP to port 6443 and does not decrypt TLS (Transport Layer Security), because the API servers authenticate clients by their certificates. It must reach all control plane nodes, and all nodes must reach it. Three details decide how good it is.

### Detail 1: what the health check asks

**Documented:** the check for the API server is a TCP check on its port (Creating Highly Available Clusters with kubeadm). It is easy to set up, but it asks only whether the port is open. The page "Kubernetes API health endpoints" gives the better question: `/readyz` tells whether the server should receive traffic, and traffic should be routed away when it fails.

| Situation | TCP check | HTTPS check of `/readyz` |
|---|---|---|
| Machine or process gone | Fails | Fails |
| Local etcd member down, stacked | **Passes**, until the kubelet restarts the API server after 70 to 85 s | Fails after about 2 s |
| API server is still starting | Passes as soon as the port is open | Fails until it is ready |
| Planned stop with a delay (below) | Passes during the delay | Fails at once |
| Shared key management service down | Passes | Fails on **all** servers at the same time |

> [!warning] A TCP check keeps a useless API server in rotation
> In the stacked layout, an API server without its etcd member still accepts connections. With three servers, about a third of new connections go to one that can answer almost nothing. **Rule of thumb:** check `GET /readyz` over HTTPS and accept only status 200. Test it by stopping the etcd member of one node in a test cluster, and count failed requests through the endpoint.

The last row is the price. `/readyz` includes the check `kms-providers`, so a shared outage makes every server fail ([[08 - Secrets Management and Encryption at Rest]]). What the load balancer does when *no* target is healthy then matters. An AWS Network Load Balancer "fails open" and sends traffic to all targets. HAProxy has no server left to forward to. Find out what yours does. `/readyz?exclude=kms-providers` avoids the problem, if you watch the key service in another way.

The older path `/healthz` has been deprecated since v1.16. It does not notice a planned stop.

### Detail 2: what happens to existing connections

Kubernetes clients keep one HTTP/2 connection open for hours. HTTP/2 carries many requests at the same time in one connection. A load balancer decides only for *new* connections. If it leaves old ones to a dead server open, the clients have to find out alone.

- **HAProxy** does not close them by default. The option `on-marked-down shutdown-sessions` on the `server` line does (HAProxy 3.5 configuration manual).
- **AWS Network Load Balancer** closes them by default when the target becomes unhealthy (read 2026-12-28).

### Detail 3: who goes through it

A control plane node that calls the load balancer may be sent back to itself. Some load balancers cannot do this. AWS documents that such a connection times out if client IP preservation is on. Azure states that a flow from a backend machine to the frontend of an *internal* load balancer fails (both read 2026-12-28). kubeadm's local kubeconfig files avoid this for the kubelet, the controller manager and the scheduler. It still affects kube-proxy, and `kubectl` with `admin.conf` on that node.

### The options

| Option | How it works | Fails over after | Limits |
|---|---|---|---|
| **Cloud load balancer** | A managed service checks each node | Interval × failures. AWS NLB target group defaults: 30 s × 2, plus the timeout of the check | Lower the interval. Check the self-connection problem above |
| **keepalived + HAProxy** | keepalived moves a virtual IP (VIP) between machines with VRRP (Virtual Router Redundancy Protocol). HAProxy on each machine spreads connections | VIP: about 3.6 s after the machine dies. Dead API server: about 4 to 8 s with HAProxy's default checks (derived) | All machines in one IP subnet. Two more programs to configure and update |
| **kube-vip, ARP mode** | ARP is the protocol that finds the machine behind an address in a local network. A pod on each control plane node takes part in an election with a Lease. The leader holds the VIP | About 13 to 24 s with the defaults 15, 10, 2 s, as in every client-go election | One subnet. Without its load balancing option, one API server gets all traffic. The election needs a working API server |
| **kube-vip, BGP mode** | Every node announces the VIP to the routers. BGP is the protocol routers use to exchange routes | The BGP hold time after a machine loss | Needs routers that speak BGP. Without a configured health check, a node announces the VIP even if its API server is down |
| **Local proxy on each node** | A small proxy on every worker spreads connections to all API servers. Kubespray does this with nginx by default | The proxy's own failure rules | No shared component, but health checks from every node, and the list of servers must be updated on every node |
| **DNS with several addresses** | The client picks one | No health check. A client that picks a dead address waits for its connection timeout | Simple. Acceptable as an addition, weak alone |

Versions: keepalived 2.4.3 and HAProxy 3.5.0 (manuals), kube-vip v1.3.3, Kubespray v2.32.0. How ARP and BGP announcements work, and the hold times, are in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]].

**About keepalived with HAProxy.** The kubeadm project describes this pair in a community document, `docs/ha-considerations.md`, which the documentation links. I read commit `25ccfcf15689` of 2026-01-06. It was tested there with keepalived 2.0.20 and 2.2.4, and HAProxy 2.4 and 2.8. Its health check for keepalived runs every 3 s and needs 10 failures. So if only the *HAProxy process* dies on the machine with the VIP, the address stays there for about 30 s, while the loss of the whole machine takes under 4 s. The document's HAProxy part checks `/healthz` and does not close old connections. A version with the two changes from above:

```text
backend apiserverbackend
    mode tcp
    balance roundrobin
    option httpchk
    http-check connect ssl
    http-check send meth GET uri /readyz
    http-check expect status 200
    default-server check verify none inter 2s fall 3 rise 2 on-marked-down shutdown-sessions
    server cp-1 192.0.2.11:6443
    server cp-2 192.0.2.12:6443
    server cp-3 192.0.2.13:6443
```

`verify none` concerns only the health check, and the document uses it too. The client's own TLS connection passes through unopened and is still verified by the client. Keep `timeout client` and `timeout server` above 30 s. The document uses 35 s, and Go clients send a ping after 30 s of silence, so their connections are never idle for longer.

**About kube-vip.** It runs as a static pod and contacts the API server of its own node, not the VIP. During `kubeadm init`, the administrator account in `admin.conf` has no rights yet. The documented workaround is to use `super-admin.conf` on the first node until `init` has finished, and to switch back afterwards.

### Planned restarts

Two flags of kube-apiserver make restarts gentler. Both are off by default, and kubeadm sets neither:

| Flag | Effect |
|---|---|
| `--shutdown-delay-duration` | After the stop signal, the server keeps answering for this time, but `/readyz` fails at once. The load balancer can take it out before connections break |
| `--goaway-chance` | A small share of requests makes the client reconnect. After a restart, the long-lived connections all sit on the *other* servers. This spreads them again. The help text recommends 0.001 as a start, and warns against using it with a single server or without a load balancer |

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
controlPlaneEndpoint: api.cluster.example.com:6443
apiServer:
  extraArgs:
    - name: shutdown-delay-duration
      value: 10s
    - name: goaway-chance
      value: "0.001"
```

**Rule of thumb:** choose a delay slightly longer than the load balancer needs, here 3 × 2 s, and well below the 30 s after which the kubelet kills a pod with the default grace period. To test it, restart one API server while a loop sends requests through the endpoint. No request should fail with a refused connection.

## How clients notice a dead API server

The time depends on *how* it died.

**The process crashed, the machine lives.** The kernel answers on behalf of the dead process and resets the connections. Clients see the error at once and reconnect. client-go repeats a GET by itself after a lost connection, but not a write, because a write may already have been stored (`client-go/rest/request.go`). Controllers simply try again.

**The machine or the network path is gone.** Nobody resets anything. The Linux kernel would need 13 to 30 minutes to give up, according to a comment in the source. client-go therefore checks its HTTP/2 connections (`apimachinery/pkg/util/net/http.go`):

| Timer | Default | Set with |
|---|---|---|
| Send a ping if nothing was received for | 30 s | `HTTP2_READ_IDLE_TIMEOUT_SECONDS` |
| Close the connection if no answer comes within | 15 s | `HTTP2_PING_TIMEOUT_SECONDS` |
| Give up on a new TCP connection | 30 s | Fixed in client-go (`transport/cache.go`) |
| Give up on the TLS handshake | 10 s | Fixed |

The connection is closed 45 s after the last byte received. Measured from the failure, that is **15 to 45 s**, because an idle connection was last heard at most 30 s earlier. Requests on this connection hang until then, or until their own timeout. A load balancer that resets the connections earlier shortens this time.

**The kubelet is a tight case.** It renews its Lease every 10 s with a request timeout of 10 s. After repeated failures it closes only *idle* connections, unless HTTP/2 is disabled. So a kubelet whose connection leads to a dead machine recovers when the HTTP/2 check ends the connection. The gap between two successful renewals is then about 45 to 55 s (derived). The node lifecycle controller waits 50 s. This is no accident: the help text of `--node-monitor-grace-period` says that the value should be greater than the sum of the two HTTP/2 timers. But the margin is thin, and a healthy worker can be shown as `Unknown` for a moment after a control plane node lost power. A load balancer that closes dead connections removes this effect. Do not lower the grace period without thinking of it.

## What an outage looks like

The table assumes the kubeadm layout: three stacked nodes in three failure domains, all default timers, and a load balancer that needs *L* seconds to notice a dead server. Times start at the failure. They are taken from the linked files or derived in this one.

### One component

| Failure | What clients see | How long | Why |
|---|---|---|---|
| **API server process crashes** | Broken connections, then success on another server. New connections may still be refused | Until *L* on the endpoint path, 5 to 26 s on the Service path. If the kubelet restarts it earlier, until it is ready | The kernel resets connections. The kubelet restarts the container |
| **etcd process of one node** | The API server of this node fails its checks. With a TCP health check, a third of new connections go to it | Until etcd is back | It has no other etcd endpoint. `/readyz` fails after about 2 s, and the kubelet restarts the API server after 70 to 85 s. After a longer outage its restart delay can reach 5 minutes |
| **etcd leader** (process or machine) | Writes and consistent reads wait | About 0.8 to 1.9 s for a crash, less for a clean stop. A request already sent to the dead leader can take up to 7 s | The followers wait for a random election timeout |
| **Scheduler leader crashes** | New pods stay `Pending` | 13 to 23.8 s. A clean stop: up to 4.4 s | A standby must see the Lease unchanged for 15 s |
| **Controller manager leader crashes** | No new pods from Deployments, no node checks, no endpoint updates | 13 to 23.8 s, plus the time to fill its caches. By default also after a clean stop | The same. It does not release its Lease by default |
| **One whole control plane node**, power loss | All of the above at once. Connections to it hang | See the first worked example | Machine and process failures combine |
| **Load balancer**, completely | `kubectl` fails. Workers cannot report | See below | The endpoint path is gone, the Service path works |

### Combinations

| Failure | Quorum | What clients see | Recovery |
|---|---|---|---|
| **A zone** with one control plane node and a third of the workers | 2 of 3, kept | As for one node. The zone's worker nodes become `Unknown`, and their pods are replaced after about 6 minutes or more | Automatic. **No reserve is left** until the zone returns |
| **One node during maintenance of another** | Lost | As in the next row | Finish or undo the maintenance |
| **Two of three nodes** | Lost | No writes, no consistent reads. Everything that runs continues | Automatic when one of the two returns. Otherwise a restore |
| **The network between the zones**, one zone cut off | Kept on the side with two | The cut-off side loses the API. Its nodes become `Unknown` for the others, while its pods still run | Automatic. Pods that were replaced ran twice for a while |
| **All three zones separated from each other** | Lost | As for two of three | Automatic when two can talk again |
| **Shared key management service** | Kept | All servers fail `/readyz`. With such a health check, possibly no API at all | Restore the service. **Do not restart API servers** |

### When two of three are gone

The last API server lives a little longer than its usefulness:

- **At once:** writes and consistent reads hang and fail. Watches stay open but silent.
- **About 2 s:** `/readyz` fails, because its etcd check needs a quorum.
- **About 12 s:** the leading controller manager and scheduler cannot renew their Leases, and exit.
- **70 to 85 s:** the liveness probe has failed 8 times, and the kubelet restarts the API server. The new process cannot connect to etcd, exits after 20 s, and enters the crash loop.
- **All the time:** kubelets keep the containers running, and restart crashed ones. Nobody evicts pods, because nobody judges nodes.

When a second member returns, etcd elects a leader by itself. The API server may still be waiting for its next restart attempt, up to 5 minutes (derived from the kubelet's restart delay). So an outage of the quorum can end a few minutes later than etcd's own logs suggest.

If the two members are lost for good, `etcdctl member remove` does not help, because removing a member needs the quorum too. This is the border between this file and [[07 - Backup, Restore and Disaster Recovery]].

### When only the load balancer fails

This case looks harmless, since all control plane components are healthy. It is not:

1. Workers cannot renew their Leases. Control plane nodes can, because their kubelets use the local API server. After 40 to 60 s, all workers are `Unknown`, and their pods are marked not ready.
2. kube-proxy uses the endpoint too, so it hears nothing of this. Its rules stay as they were, and traffic to Services continues.
3. **Pods hear it.** An ingress controller watches EndpointSlices through the Service `kubernetes`, and that path still works. It sees that no backend is ready. A controller that sends traffic directly to pod addresses can then answer with errors although every pod is healthy (derived from the two paths. Test it with your ingress controller).
4. If the cluster is small, pods may be evicted. With three workers and three control plane nodes in one zone, half of the nodes are ready, which counts as a normal state. The healthy workers' pods are deleted after about 6 minutes ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

So the load balancer can turn into the least redundant part of a carefully built control plane. Treat it as a control plane component: redundant, monitored and tested.

## The arithmetic of availability

With *n* voting members, the quorum is *Q* = floor(*n* / 2) + 1. In the stacked layout, the cluster works as long as *Q* of the nodes are up and connected.

### Nodes and zones

| Nodes | Zones | Layout | Any one node | Any one zone | Left after the worst zone loss |
|---|---|---|---|---|---|
| 1 | 1 | 1 | No | No | Outage |
| 3 | 1 | 3 | **Yes** | No | Outage |
| 3 | 2 | 2 + 1 | **Yes** | Only the smaller zone | Outage |
| 3 | 3 | 1 + 1 + 1 | **Yes** | **Yes** | 2 of 3, no reserve |
| 5 | 1 | 5 | **Yes**, even two | No | Outage |
| 5 | 2 | 3 + 2 | **Yes**, even two | Only the smaller zone | Outage |
| 5 | 3 | 2 + 2 + 1 | **Yes**, even two | **Yes** | 3 of 5, no reserve |

### Why two zones do not help

Put *a* members in one zone and *b* in the other, so *a* + *b* = *n*. To survive the loss of either zone, both *a* and *b* must be at least *Q*. Then *n* would be at least 2*Q*, and 2*Q* is always greater than *n*. This is impossible for every *n*.

So one zone always holds the deciding part. If it fails, the cluster stops. With an even split, such as 2 + 2, it is even worse: the loss of *either* zone stops the cluster. This is not a weakness of etcd. If both halves could go on alone, a broken link between the zones would create two clusters with different data.

**What to do with two sites:**

- **Find a small third place** for one voting member. It needs no workloads, only a reliable network and a fast disk. With external etcd you can place just an etcd member there, for example 2 + 2 + 1. kubeadm's stacked join always makes a full control plane node.
- **Accept that one site is the main one**, and prepare a restore for its loss.
- **Run one cluster in each site** and make the *applications* survive the loss of a cluster ([[05 - Multi-Cluster Kubernetes]]).

### With numbers

A simple model shows the size of the effects. Assume that each node is unavailable 1% of the time, each zone 0.1% of the time, and that all failures are independent. A script added up the probability of all cases in which at least *Q* nodes are up.

| Layout | Availability of the quorum | Outage per year |
|---|---|---|
| 1 node | 98.90% | 96 h |
| 2 nodes, 1 zone | 97.91% | 183 h |
| 3 nodes, 1 zone | 99.870% | 11.4 h |
| 3 nodes, 2 zones (2 + 1) | 99.868% | 11.5 h |
| 4 nodes, 2 zones (2 + 2) | 99.741% | 22.7 h |
| **3 nodes, 3 zones** | 99.964% | 3.2 h |
| 5 nodes, 1 zone | 99.899% | 8.9 h |
| 5 nodes, 2 zones (3 + 2) | 99.896% | 9.1 h |
| **5 nodes, 3 zones (2 + 2 + 1)** | 99.993% | 0.6 h |

How to read it:

- **Two nodes are worse than one.** Both are needed.
- **Two zones are slightly worse than one**, because a second zone adds failures and removes none.
- **Zones before nodes.** Three nodes in three zones beat five nodes in one zone.
- **The model is too kind.** Real failures are not independent. A wrong configuration, an expired certificate, a full disk or a bad upgrade hits all nodes at the same time, and no number of copies helps. Use the table to compare layouts, never as a promise.

The load balancer is needed *in addition*, so for clients on the endpoint path the availabilities multiply. 99.964% behind a load balancer with 99.9% is about 99.86%.

### Three or five

**Documented:** three stacked nodes are the minimum for high availability (kubeadm). A five-member etcd cluster is recommended in production (Operating etcd clusters). Three zones are the minimum where availability is an important concern (Running in multiple zones).

**Rule of thumb:** three nodes in three zones are enough if you can replace a lost node within hours, and if you may stop maintenance when something fails. Choose five if a failure *during* an upgrade must not stop the cluster. Test: in a test cluster, shut down one node for maintenance, then cut the power of a second one, and decide whether you can live with the result.

**API servers need spare capacity too.** With three servers, the loss of one gives each survivor half of the load instead of a third, which is 50% more. In addition, the clients reconnect and many lists are repeated. **Rule of thumb:** keep CPU and memory of each below about 60% at peak. Test it by stopping one server at peak load in a test environment. The limits of API Priority and Fairness apply per server, so the total number of seats shrinks as well ([[04 - API Priority and Fairness]]).

## Stretched clusters and latency

A **stretched cluster** has its etcd members in different sites. The question is always the same: how long is the round trip between the members? The round-trip time (RTT) is the time for a message and its answer.

### What etcd documents

- Deploy members within a single data centre when possible. If another one is required, choose one that is close (Hardware recommendations).
- Members in different regions improve fault tolerance. The cost is latency for every request that needs consensus, and the traffic of replicating all data (FAQ).
- Heartbeat interval: about the largest average RTT between members, 0.5 to 1.5 times. Default 100 ms (Tuning).
- Election timeout: at least 10 times the RTT. Default 1,000 ms, upper limit 50 s (Tuning).
- The same values on all members.

The default values therefore satisfy the 10-times rule up to an RTT of 100 ms. etcd itself refuses to start only if the election timeout is below 5 heartbeats or above 50 s, so it does not notice a value that is too small for your network. The Kubernetes page on zones speaks of zones inside one region, and does not describe clusters across regions.

### What a write costs

Let *R* be the RTT from the leader to the nearest members that complete the quorum. A commit takes at least *R* plus a disk flush. If the API server's local member is a follower, one more round trip is needed to forward the request and learn the result. For consistent reads the count is the same, without the disk.

The table assumes three sites at equal distance and 2 ms for a flush. The leader and the followers flush partly in parallel, so these are lower limits (derived).

| RTT between sites | Write, leader on this node | Write through a follower | Ten dependent writes through a follower | Within etcd's default timers? |
|---|---|---|---|---|
| 1 ms (zones of one region, assumed) | 3 ms | 4 ms | 40 ms | Yes |
| 10 ms | 12 ms | 22 ms | 0.2 s | Yes |
| 50 ms | 52 ms | 102 ms | 1 s | Yes, but busy members have little margin |
| 100 ms | 102 ms | 202 ms | 2 s | At the limit of the 10-times rule |
| 200 ms | 202 ms | 402 ms | 4 s | No. Needs about 200 ms and at least 2,000 ms |

Creating a pod needs several writes one after another, so the third number is what users feel.

With an uneven layout, the position of the leader decides. Two sites 1 ms apart and a third at 40 ms give fast commits while the leader is in the close pair. If the third becomes leader, every commit crosses the long link. You can move the leader with `etcdctl move-leader`, but nothing in etcd or Kubernetes keeps it there.

### Timers that a longer election breaks

Raising the election timeout *T* is not free. After a leader failure, writes stop for about 0.8*T* to 1.9*T*. Kubernetes has its own timers above that. The table assumes a heartbeat interval of *T* / 10 (derived):

| *T* | Gap without a leader | Effect in Kubernetes |
|---|---|---|
| 1 s (default) | 0.8 to 1.9 s | Usually unnoticed. `/readyz` may fail for a moment |
| 2 s | 1.6 to 3.8 s | All API servers can be not ready together. Load balancers may react |
| 5 s | 4 to 9.5 s | Just below the 10 s in which leaders must renew their Leases |
| 10 s | 8 to 19 s | The leading controller manager and scheduler can lose their Leases and exit at each etcd leader failure |

**Rule of thumb:** keep all voting members within a few milliseconds of each other, and leave the timers alone. If the design needs more than about 10 ms, compare it with two separate clusters before you build it. To test a distance, add the delay artificially between the members of a test cluster, run your real deployment rate, and watch `etcd_network_peer_round_trip_time_seconds`, `etcd_server_leader_changes_seen_total` and the API latency.

The applications have to accept the distance too. Zone-bound volumes do not move with a pod ([[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]), and Services send traffic across sites unless you tell them otherwise ([[04 - Services and EndpointSlices]]).

## Replacing a lost control plane node

First decide whether the node is really lost. If the machine comes back with its disk, **do nothing to the membership**. Its member catches up by itself, from the log or with a snapshot from the leader. Removing a member that would have returned in ten minutes creates work and risk.

If it is lost, this is the outline for the stacked layout. The machine `cp-3` is gone. `cp-1` and `cp-2` work.

| Step | What | Why in this order |
|---|---|---|
| 1 | Check that the other two members are healthy. Take a snapshot | You have no reserve. A mistake now costs the quorum |
| 2 | Take `cp-3` out of the load balancer | Clients stop trying it, also while the new node is half finished |
| 3 | **Remove the dead etcd member** | As long as it is listed, adding another one is refused |
| 4 | Delete the Node object `cp-3` | Its pods are cleaned up, volumes can detach. The new node may use the same name |
| 5 | Prepare the new machine, including files that kubeadm does not copy | See the warning below |
| 6 | Create a new token, and upload the shared certificates again | The old ones have expired after 24 and 2 hours |
| 7 | `kubeadm join --control-plane` | Adds the member as a learner, which receives data but has no vote, then promotes it |
| 8 | Verify, then add the new node to the load balancer | A node should receive traffic only when it is ready |

```bash
# on cp-1, with the ETCDCTL_ variables for the local member set
etcdctl endpoint health --cluster          # cp-3 fails, the others must be healthy
etcdctl snapshot save /var/backups/etcd-before-replace.db
etcdctl member list -w table
etcdctl member remove <id-of-cp-3>
kubectl delete node cp-3
kubeadm init phase upload-certs --upload-certs
kubeadm token create --print-join-command
# on the new machine
kubeadm join api.cluster.example.com:6443 --token <token> \
  --discovery-token-ca-cert-hash sha256:<hash> \
  --control-plane --certificate-key <key>
```

**Why the member comes first.** Three members with one dead have a quorum of 2, and 2 are alive. A fourth member would raise the quorum to 3 with only 2 alive. etcd refuses this with `etcdserver: unhealthy cluster`, even for a learner. `kubeadm reset` normally removes the member, but it runs on the node itself, and this node is gone. The step-by-step count is in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

> [!warning] Copy the files that kubeadm does not know
> The new API server gets the same flags as the others from `kubeadm-config`. The files behind them must already be on the machine: the encryption configuration, the audit policy, and the authentication or admission configuration. kubeadm's patches must be there too. A missing file stops the API server. A *different* encryption configuration is worse, because this server may then fail to read what others wrote.

**Verify:** three started members and no learner in `etcdctl member list`; `/readyz` with 200 on the new node's own address; three addresses in the EndpointSlice of the Service `kubernetes`; and the patches and flags equal to those of the other nodes.

**Never start the old machine again with its old disk.** Its member was removed, so etcd will not accept it, but its files still contain the private keys of all cluster CAs. Wipe the disk.

No node is special after `init`. The first node can be replaced in the same way. Only `super-admin.conf` exists there alone, so store it somewhere else on the first day.

**With external etcd**, the two jobs are separate. A lost control plane node needs only steps 2 and 4 to 8, without etcd. A lost etcd host needs a member change by hand, and then the new address in `--etcd-servers` on each API server, one after the other, and in `kubeadm-config`.

**From one node to three** is the same join, done twice. In between, the cluster has two members and survives no failure, so do not stop there ([[02 - Building a Cluster with kubeadm]]).

## Who runs the control plane

| | Your machines, static pods | Hosted control plane | Managed service |
|---|---|---|---|
| Where it runs | As static pods on your control plane nodes | As ordinary pods in another cluster, the **management cluster** | At a cloud provider |
| Who replaces a failed copy | You | The controllers of the management cluster | The provider |
| What you design | Everything in this file | The management cluster, its etcd, and the spread of its pods | Workers, add-ons, network access |
| What can surprise you | Maintenance without a reserve | One management cluster is a shared point of failure for all clusters it hosts | Its limits, and what its service agreement covers |

**Hosted control planes** run the API server, the controller manager and the scheduler of one cluster as pods of another. A Deployment replaces a failed API server in the usual way, and one set of machines serves many clusters. Kamaji is one such project. It and its shared parts are described in [[11 - Multi-Tenancy]]. The rules of this file do not disappear. They move to the management cluster: its quorum, its zones, and its load balancers. Spread the pods of each hosted control plane over zones, and limit how many of them a drain may remove at once.

**Managed services**, read 2026-12-28:

- **Amazon EKS:** at least two API server instances and three etcd instances across three Availability Zones. Unhealthy instances are replaced automatically.
- **Google GKE:** regional clusters replicate the control plane across zones of a region. Google recommends them over zonal clusters for production. A regional cluster cannot be changed to a zonal one later.
- **Azure AKS:** the Standard and Premium tiers promise 99.95% availability of the API server with availability zones, and 99.9% without. The Free tier has no financially backed promise. In regions with zones, the control plane is spread automatically.

A managed control plane does not make *your* side redundant. Workers in one zone, a single CoreDNS node or a webhook with one replica fail in the same way as before. See [[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]].

## Add-ons that must survive too

A cluster with a perfect control plane is still down for its users if DNS is down. For each add-on, ask three questions: who fails without it, how fast, and does its recovery depend on itself?

| Add-on | If it is down | What to do |
|---|---|---|
| **Cluster DNS** | Applications fail within seconds, as soon as cached names expire | At least 2 replicas on different nodes and zones, and a PodDisruptionBudget, an object that limits how many pods a drain may remove at once. kubeadm creates 2 replicas with only a *preferred* spread, and no budget. **Documented:** run `kubectl -n kube-system rollout restart deployment coredns` after the next node has joined, because both replicas often sit on the first one |
| **Network plugin** | Usually, existing pods keep their connections. New pods get no network | Its agent is a DaemonSet, so it fails per node. Its central controllers need more than one replica where the plugin supports it. Check which API address it uses |
| **kube-proxy** | Rules stay, but become outdated | One per node. It depends on the control plane endpoint |
| **Ingress or gateway** | No traffic from outside | Several replicas in several zones, a budget, and a load balancer in front that checks them ([[08 - Ingress]]) |
| **Admission webhooks** | With `failurePolicy: Fail`, all matching writes are refused | Several replicas, a small timeout, a narrow scope. See below |
| **cloud-controller-manager** | New nodes stay unusable, no new load balancers | 2 or more copies with leader election |
| **CSI controllers**, the central part of storage drivers | No new volumes, no attach after a failover | 2 replicas with leader election switched on ([[03 - CSI and How Storage Drivers Work]]) |
| **metrics-server** | Autoscaling on CPU stops at the last size | 2 replicas if autoscaling matters |

### Webhooks and circles

A webhook with `failurePolicy: Fail` is part of every request that it matches. If it matches pods and has one replica, the loss of its node means that no pod can be created, including its own replacement.

**Documented** (Admission Webhook Good Practices): run several backends behind a Service, set a small timeout, do not match `kube-system`, and avoid circles in which a webhook intercepts the add-ons that it needs itself, such as the network plugin. The same page describes the zone failure: Kubernetes marks many pods as not ready at the same time, each of these updates can call a mutating webhook, and a slow webhook then delays the rerouting of traffic. Exclude such updates. Never intercept Leases without a strong reason, because leader election and node heartbeats depend on them. For simple rules, a policy inside the API server has no such dependency ([[05 - Admission Control, Webhooks and CEL Policies]]).

**Look for other circles on paper.** Does the API server's name resolve through a DNS server that runs in the cluster? Does the registry with the network plugin's image run in the cluster? Does the key management service need the cluster? A running cluster hides these circles. A cold start shows them.

**Rule of thumb:** ask of each add-on whether it survives a drain of any one node and the loss of any one zone. Test the first with a real drain, and the second as described next.

## Testing failover safely

An untested failover is a guess. But a test on a cluster without a reserve *is* the outage.

### Before each test

- Use a test cluster with the same layout first. In production, begin with the smallest test.
- Check that all members are healthy, that there is no learner and no alarm, and that no maintenance is running. **Never test with one member already missing.**
- Take a snapshot, and know how to restore it.
- Have a way in that does not use the load balancer: a console, and a kubeconfig that points at one API server.
- Write down what you expect, for how long, and when you stop.
- Measure from outside. One loop that reads and one that *writes*, each with a short timeout and a timestamp, on the endpoint path and from inside a pod. A loop that only reads can be answered from a cache.

```bash
while true; do
  t=$(date +%T.%N)
  kubectl --request-timeout=3s -n ha-test create configmap probe \
    --from-literal=t="$t" --dry-run=client -o yaml \
    | kubectl --request-timeout=3s -n ha-test apply -f - >/dev/null 2>&1 \
    && echo "$t ok" || echo "$t FAIL"
  sleep 1
done
```

Each kubectl call opens a new connection. So this loop measures the load balancer, not the behaviour of long-lived clients. Watch the Leases and the Node conditions for those.

### The tests, from harmless to serious

| Test | How | Expect | It is a problem if |
|---|---|---|---|
| Move the etcd leader | `etcdctl move-leader` | A pause well below a second | Writes stop for seconds |
| Stop the leading scheduler, then the controller manager | Move its manifest out of the static pod directory | Another holder: for the scheduler within about 5 s, for the controller manager within about 24 s | Nobody leads |
| Stop one API server cleanly | The same | Few or no failures through the endpoint | Failures last longer than *L* |
| Stop one etcd member | The same | This node's API server becomes not ready, and the load balancer removes it | A third of requests fail for a minute: the health check is only TCP |
| **Cut the power** of one node | Hard power-off, not a shutdown | Everything in the first worked example | Clients hang for minutes |
| Make a node silent | Drop its packets with a firewall rule | Like the power cut, and it returns by itself | The two sides disagree after the end |
| Fail the load balancer's active half | Power off, and separately stop only the process | The address moves | The second case takes much longer than the first |
| Lose a zone | All of its machines at once | Quorum kept, pods replaced after about 6 minutes and more | An add-on was only there |

When you move a static pod manifest, move it *outside* the directory. The kubelet reads every file in it, whatever its extension. Move it back afterwards, and wait until everything is healthy before the next test.

A clean stop and a power cut test different things. The first tests your maintenance, the second your timers. **A good result in the first says nothing about the second.**

## Worked examples

> [!info] How these examples were built
> They are illustrative. The machines and addresses are invented. The timers come from the v1.38.0 and etcd v3.7.3 sources and the linked files, and the ranges are added up by hand. Nothing was run.

### Example 1: the node that leads everything loses power

Three stacked nodes in three zones. `cp-1` holds the etcd leader, the scheduler's Lease and the controller manager's Lease. The load balancer is an AWS Network Load Balancer whose target group has the default health check settings. At 0 s, the zone of `cp-1` fails, with 20 workers in it.

```mermaid
sequenceDiagram
  participant E as "etcd on cp-2, cp-3"
  participant A as "API servers on cp-2, cp-3"
  participant S as "Standby scheduler and controller manager"
  participant L as "Load balancer"
  participant K as "Healthy workers connected to cp-1"
  Note over E: "0.8 to 1.9 s: new leader"
  Note over S: "13 to 23.8 s: Leases taken over"
  Note over A: "17 to 29 s: cp-1 removed from Service kubernetes"
  Note over K: "15 to 45 s: HTTP/2 check closes dead connections"
  Note over L: "30 to 70 s: cp-1 is taken out"
  Note over S: "63 to 80 s or later: nodes of the zone are Unknown"
```

| Time | What happens | How it is calculated |
|---|---|---|
| 0.8 to 1.9 s | New etcd leader. Writes work again. Requests already on their way to `cp-1` may wait up to 7 s | etcd election |
| 13 to 23.8 s | New leaders. The scheduler works at once, the controller manager first fills its caches | 15 s without a change, plus polling |
| 15 to 45 s | Clients with a dead connection notice and connect again. A third of the attempts may hit `cp-1` again and wait | 30 s + 15 s since the last byte |
| 17 to 29 s | Pods no longer reach `cp-1` through the Service | The new etcd leader restarts the TTL: (0.8 to 1.9) + 1 + 15, plus up to 0.5 for the expiry check and up to 10 for the next round |
| 30 to 70 s | The load balancer stops using `cp-1` | Two failures, 30 s apart, with up to 10 s timeout each (estimate) |
| 63 to 80 s, plus cache time | The 21 nodes of the zone become `Unknown`, and their pods not ready | (13 to 23.8) + 50 to 55. The new leader gives each node a fresh 50 s |
| From 363 s | Pods of the first node are deleted and replaced. One more node every 10 s | + 300 s toleration |

What to learn from it:

- The control plane was *writable* again after 2 s. Users still waited more than a minute until traffic avoided the dead pods. With the controller manager's leader in another zone, this would have taken 40 to 60 s. **The failover of the control plane delays the failover of the applications.**
- The slowest part of the API path was the load balancer with its default interval. With 5 s × 2 it would take about 5 to 20 s by the same estimate.
- Nothing prevents one node from holding all three leader roles. Plan with this example, not with the average.

### Example 2: one etcd member stops

On `cp-2`, the etcd container is stopped, and nothing else. The load balancer uses a TCP check.

| Time | `cp-2` | A client through the load balancer |
|---|---|---|
| 0 s | The API server loses its only etcd endpoint | Requests to `cp-2` that need etcd fail |
| About 2 s | `/readyz` fails | A TCP check still passes. **1 of 3 new connections goes to `cp-2`** |
| 12 s | If the controller manager or the scheduler led on `cp-2`, they give up | A short pause |
| 40 to 60 s | The kubelet on `cp-2` cannot renew its Lease through the local API server. The node becomes `Unknown` | |
| 70 to 85 s | The kubelet restarts the API server. The port is closed for a while, opens only when etcd is there | Now the TCP check fails too |

etcd itself had a quorum all the time. The cluster had one broken node for a minute, and the wrong health check showed it to a third of the clients. With `/readyz` in the check, clients would have seen it for *L* seconds.

### Example 3: maintenance and bad luck

You update the kernel of `cp-1` in a cluster with three nodes. The reboot takes 4 minutes. During it, `cp-3` fails.

| Members up | Quorum with 3 members | With 5 members |
|---|---|---|
| All | 2 needed, reserve 1 | 3 needed, reserve 2 |
| `cp-1` reboots | 2 up, reserve **0** | 4 up, reserve 1 |
| `cp-3` fails | 1 up: **outage** | 3 up, reserve 0 |
| `cp-1` is back | 2 up: works again by itself | 4 up |

With three members, the outage lasts until `cp-1` is back, at most 4 minutes, plus the restart delay of the API servers. That is usually acceptable. It becomes serious if `cp-1` does not boot. So before each reboot, check the other nodes, and test the new kernel on a node that does not vote.

## Good practice

- **Use three failure domains, or be honest that you have one.** **Documented** for the number three.
- **Set `controlPlaneEndpoint` to a DNS name at the first `init`.** You cannot add it later in a supported way.
- **Check `/readyz` in the load balancer, and let it close dead connections.** Rule of thumb, tested as in example 2.
- **Treat the load balancer as part of the control plane.** Alert when it has fewer healthy targets than nodes.
- **Work on one control plane node at a time**, and check etcd between two nodes.
- **Alert on the lost reserve, not on the outage.** One missing member of three is urgent, although no user sees it.
- **Replace a lost node soon.** The time until then is the time without a reserve. Prepare the machine image and the steps.
- **Keep static differences out.** The same flags, files and versions on all control plane nodes.
- **Leave etcd's and the election timers alone** unless you have measured the network.
- **Spread workers, DNS, ingress and webhooks over the same zones** as the control plane.
- **Test a power cut**, not only a clean stop, twice a year and after each change of the load balancer.
- **Copies are not a backup.** A deleted namespace is deleted on all members. Take snapshots.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| One control plane node down stops the whole cluster | Two members, or the quorum in one zone, or a member was already missing | Count the members and their zones. Add the third |
| About a third of `kubectl` calls fail or hang | The load balancer still uses a dead or not ready API server | Check with `/readyz`. Lower the interval |
| `kubectl` works, but pods report timeouts to `10.96.0.1:443` | The Service path: a stale endpoint, or kube-proxy on that node | Look at the EndpointSlice of `kubernetes`, then at kube-proxy |
| Pods work, `kubectl` and workers do not | The endpoint path: load balancer, DNS name or certificate | Connect directly to one API server and compare |
| All workers `NotReady`, control plane nodes `Ready` | Load balancer down | Restore it, before pods are evicted |
| One control plane node is `NotReady` and its API server restarts again and again | Its local etcd member is down or slow | Repair this member first |
| All API servers are not ready at the same time, etcd is healthy | A shared dependency, such as the key management service | Repair the dependency. Do not restart API servers |
| All API servers restart in a loop | No etcd quorum | Bring members back. See the backup file only if they are lost |
| Clients hang for up to 45 s after a node loss | Dead connections that nobody resets | `on-marked-down shutdown-sessions` or the equivalent |
| One API server has nearly all connections after an upgrade | Long-lived connections do not move back | `--goaway-chance`, or restart the busy one last |
| `kubeadm join` fails with `etcdserver: unhealthy cluster` | The dead member is still listed | `etcdctl member remove` |
| `kubeadm join --control-plane` refuses because of `controlPlaneEndpoint` | The cluster was created without one | Not supported to convert. Plan a new cluster |
| From a control plane node, the endpoint works only sometimes | The load balancer cannot send a machine back to itself | Turn off client IP preservation, or use the local address there |
| The VIP does not move although HAProxy is dead | The check of keepalived is slow | Shorten `interval` × `fall` |
| Nobody can create pods after one node was lost | A webhook with `Fail` and one replica | Repair or remove the webhook configuration. Then add replicas |
| etcd changes its leader often in a stretched cluster | RTT too high for the election timeout, or a slow disk | Measure both before you change a timer |

## Debugging

Ask the parts in the order in which they depend on each other. Do not trust answers that came through the load balancer.

1. **How many members answer?** On a control plane node: `etcdctl endpoint health --cluster` and `etcdctl member list -w table`. No quorum explains everything else.
2. **Is each API server ready?** Ask each one directly, not the endpoint:

   ```bash
   for ip in 192.0.2.11 192.0.2.12 192.0.2.13; do
     echo "== $ip"; curl -sk --max-time 3 "https://$ip:6443/readyz?verbose" | grep -v '^\[+\]'
   done
   ```

   `-k` skips the verification of the certificate, which is acceptable for a health check without credentials. If anonymous access to these paths is turned off, use `kubectl get --raw` with `--server`.
3. **What does the load balancer think?** Compare its list of healthy targets with step 2. A difference is the fault, or the delay.
4. **What do pods see?**

   ```bash
   kubectl -n default get endpointslices -l kubernetes.io/service-name=kubernetes -o wide
   ```

5. **Who leads?** `kubectl -n kube-system get lease kube-scheduler kube-controller-manager`. The holder's name begins with the host name.
6. **Do the timers explain it?** Compare the start of the failure with the tables above. 45 s points to dead connections, 15 to 24 s to an election, 60 s to a health check with a long interval.
7. **What is only on one node?** Compare the static pod manifests of all nodes.

| Signal | Meaning |
|---|---|
| `etcd_server_has_leader` is 0 on one member | This member is cut off. On all: no quorum |
| `etcd_server_leader_changes_seen_total` rises | Elections. Compare with maintenance |
| `apiserver_current_inflight_requests` differs strongly between servers | Uneven distribution of connections |
| Log of kube-apiserver: `Resetting endpoints for master service` | The list of API servers changed |
| Log of kube-apiserver at start: `Found stale data, removed previous endpoints on kubernetes service, apiserver didn't exit successfully previously` | The last stop was a crash, less than about 15 s ago |

A method for a cluster that does not answer at all is in [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Health check of the load balancer | A TCP check on the API server's port (Creating Highly Available Clusters with kubeadm). `/readyz` for the decision whether to send traffic (Kubernetes API health endpoints) | The port stays open while `/readyz` fails (`apiserver/pkg/server/options/etcd.go`, kubeadm's probes) | The two pages give different advice. A TCP check misses a server without etcd |
| Reason for an odd number of nodes | It "can help with leader selection in the case of machine or zone failure" (same page) | The election of scheduler and controller manager works with any number of copies (`client-go/tools/leaderelection`). The odd number matters for etcd's quorum | With external etcd, an even number of control plane nodes is fine |
| Who talks to a stacked etcd member | "only with the `kube-apiserver` of this node" (Options for Highly Available Topology) | Also the other members on port 2380, and kubeadm from other nodes on 2379 (`cmd/kubeadm/app/util/etcd/etcd.go`) | Open both ports between control plane nodes |
| Smallest election timeout | 10 times the RTT (etcd, Tuning), 5 times the heartbeat interval (etcd, FAQ) | etcd checks only the factor 5 to the heartbeat (`server/embed/config.go`) | etcd accepts a value that is wrong for your network. Calculate it yourself |
| Health path in the HAProxy example | `/healthz` (kubeadm's `ha-considerations.md`) | Deprecated since v1.16. During a shutdown delay it still returns success (help text of `--shutdown-delay-duration`) | Use `/readyz` |

## Checklist

- [ ] An odd number of etcd members, at least three, and no zone holds a majority.
- [ ] I can say what happens if any one machine, any one zone, and the load balancer fail.
- [ ] `controlPlaneEndpoint` is a DNS name, and the serving certificates contain it.
- [ ] The load balancer checks `/readyz`, is redundant itself, and closes connections to dead servers.
- [ ] I know what it does when no target is healthy.
- [ ] The remaining API servers can carry the load after the loss of one.
- [ ] The RTT between members was measured, and the election timeout is at least ten times as long.
- [ ] CoreDNS, ingress, webhooks and controllers run in more than one zone, with disruption budgets.
- [ ] No webhook can block its own recovery.
- [ ] Files outside kubeadm's knowledge are prepared for a new control plane node.
- [ ] The replacement of a node was practised, with the member removal as the first change.
- [ ] A power cut was tested, and the measured times are written down.
- [ ] An alert fires when one member or one API server is missing.
- [ ] Snapshots exist, because copies do not protect against mistakes.

## Try it yourself

You need a throwaway cluster with three control plane nodes and a load balancer, one that you can afford to break.

1. **Compare the two paths.** Goal: see that they fail independently. Send requests through the control plane endpoint and from inside a pod at the same time. Cut the power of one control plane node, and record how long each path has errors.
2. **Find the blind health check.** Goal: see the difference between an open port and a ready server. Stop only the etcd member of one node, with a TCP check and then with a `/readyz` check. Count the failed requests in both cases.
3. **Lose the quorum and get it back.** Goal: know the symptoms. Stop two of three nodes. Observe what still works on the workers, and how long the API needs to return after the second member is back. Explain the delay.
4. **Add distance.** Goal: feel the latency limit. Add an artificial delay between the members in steps. Observe the time of a Deployment rollout and the number of leader changes, and find the point at which the cluster becomes unstable.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- "Options for Highly Available Topology", `/docs/setup/production-environment/tools/kubeadm/ha-topology/`
- "Creating Highly Available Clusters with kubeadm", `/docs/setup/production-environment/tools/kubeadm/high-availability/`
- "Set up a High Availability etcd Cluster with kubeadm", `/docs/setup/production-environment/tools/kubeadm/setup-ha-etcd-with-kubeadm/`
- "Running in multiple zones", `/docs/setup/best-practices/multiple-zones/`
- "Operating etcd clusters for Kubernetes", `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- "Kubernetes API health endpoints", `/docs/reference/using-api/health-checks/`
- "Admission Webhook Good Practices", `/docs/concepts/cluster-administration/admission-webhooks-good-practices/`
- "kube-apiserver" and "kube-controller-manager", under `/docs/reference/command-line-tools-reference/`

Enhancement proposal: KEP-4471, Make a control-plane's kubelet point to the local API Server on kubeadm join (GitHub repository `kubernetes/enhancements`).

Kubernetes source (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`, `cmd/kubeadm/app/phases/etcd/local.go`, `cmd/kubeadm/app/cmd/phases/join/preflight.go`, `cmd/kubeadm/app/util/etcd/etcd.go`, `cmd/kubeadm/app/util/staticpod/utils.go`
- `pkg/controlplane/instance.go`, `pkg/controlplane/reconcilers/lease.go`, `pkg/controlplane/reconcilers/reconcilers.go`, `pkg/controlplane/controller/kubernetesservice/controller.go`, `cmd/kube-apiserver/app/options/options.go`
- `staging/src/k8s.io/apimachinery/pkg/util/net/http.go`, `staging/src/k8s.io/client-go/transport/cache.go`, `staging/src/k8s.io/client-go/rest/request.go`, `vendor/golang.org/x/net/http2/`
- `cmd/kubelet/app/server.go`, `staging/src/k8s.io/component-helpers/apimachinery/lease/controller.go`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/nodelifecycle/config/v1alpha1/defaults.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/server_run_options.go`, `staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`, `staging/src/k8s.io/apiserver/pkg/server/genericapiserver.go`, `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/lease_manager.go`
- `vendor/go.etcd.io/etcd/client/v3/internal/resolver/resolver.go`, `vendor/google.golang.org/grpc/internal/transport/http2_client.go`

etcd:

- Documentation v3.7 (the GitHub repository `etcd-io/website`): "Tuning" and "FAQ" under `/docs/v3.7/`, "Hardware recommendations" and "Failure modes" under `/docs/v3.7/op-guide/`
- The GitHub repository `etcd-io/etcd` at tag v3.7.3, `server/embed/config.go`

Load balancers:

- The GitHub repository `kubernetes/kubeadm`, `docs/ha-considerations.md`, commit `25ccfcf15689` of 2026-01-06
- The GitHub repository `haproxy/haproxy` at tag v3.5.0, `doc/configuration.txt` (`inter`, `fall`, `rise`, `timeout check`, `on-marked-down`)
- The GitHub repository `acassen/keepalived` at tag v2.4.3, `doc/man/man5/keepalived.conf.5.in`
- The GitHub repository `kube-vip/kube-vip` at tag v1.3.3, `cmd/kube-vip.go`, `pkg/manager/manager.go`, `pkg/election/election.go`, `pkg/cluster/service.go`, `pkg/kubevip/config_types.go`; and `kube-vip/website`, `content/docs/`
- The GitHub repository `kubernetes-sigs/kubespray` at tag v2.32.0, `docs/operations/ha-mode.md`

Vendor pages, read 2026-12-28:

- AWS, Network Load Balancers: "Health checks for Network Load Balancer target groups", "Edit target group attributes", "Troubleshoot your Network Load Balancer" (docs.aws.amazon.com/elasticloadbalancing/latest/network/)
- AWS, Amazon EKS User Guide: "Amazon EKS architecture", "Understand resilience in Amazon EKS clusters"
- Google, GKE documentation: "Regional clusters"
- Microsoft, "Azure Load Balancer components", and "Free, Standard, and Premium pricing tiers for AKS cluster management"

## Self-check questions

1. A cluster has three stacked control plane nodes, two in zone A and one in zone B. Which failures does it survive? Would two more nodes, one in each zone, change this?
2. Only the etcd process on `cp-2` is stopped. Why do some `kubectl` calls fail, although etcd has a quorum?
3. An API server's machine loses power. A controller in a pod hangs for 40 seconds, but new `kubectl` commands work after 7. Explain both numbers.
4. With external etcd, why can two API servers be enough, but not two etcd members?
5. The load balancer in front of the API servers is down for 10 minutes. The control plane is healthy. What can users of your applications notice?
6. You raise the election timeout of etcd to 10 s for a stretched cluster. Which Kubernetes components suffer, and when?
7. `cp-3` is lost for good. A colleague starts `kubeadm join` on a new machine and gets `unhealthy cluster`. What was forgotten, and why does etcd insist on it?
8. All three API servers fail `/readyz` at the same time, and all etcd members are healthy. What do you suspect, and what must you not do?

> [!success]- Answers
> 1. It survives any one node, and the loss of zone B. It does not survive the loss of zone A, because only one of three members is left. With two more nodes the layout is 3 + 2, and the larger zone still holds the quorum. Only a third zone helps.
> 2. The API server on `cp-2` knows only the local member at `127.0.0.1:2379`. It cannot use the others. If the load balancer checks only the TCP port, it still sends about a third of new connections there.
> 3. The controller has an old HTTP/2 connection to the dead machine. Nobody resets it, so client-go finds out through its ping: 30 s of silence plus 15 s, counted from the last byte. A new `kubectl` process opens a new connection, and the load balancer had taken out the dead server after a few seconds.
> 4. API servers do not vote. Any one of them can do all the work, because the state is in etcd. Two etcd members have a quorum of two, so the loss of either one stops all writes.
> 5. Traffic through kube-proxy goes on, because its rules do not change. But after 40 to 60 s, all worker nodes are `Unknown` and their pods not ready. Ingress controllers learn this through the Service `kubernetes` and may stop sending traffic. In a small cluster, pods can also be evicted after about 6 minutes.
> 6. After the loss of an etcd leader, there is no leader for about 8 to 19 s. The leading controller manager and scheduler can miss their 10 s for renewing, and exit. The API servers' etcd checks fail in this time too.
> 7. The dead member was not removed. With it, the enlarged cluster would have four members and a quorum of three, but only two are alive. etcd refuses, because a failed join would then cost the quorum.
> 8. A dependency that all of them share, most likely the key management service for encryption at rest (`kms-providers` in the verbose output). Do not restart the API servers: the running ones can still decrypt with keys in memory, and restarted ones cannot.

**Next:** [[06 - Upgrades, Version Skew and API Deprecations]]
