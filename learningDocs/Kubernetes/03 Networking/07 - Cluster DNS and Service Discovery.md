#kubernetes #networking

# Cluster DNS and Service Discovery

> [!abstract] What you will learn
> - Which DNS names exist for Services and pods, which record types they have, and what the specification leaves open.
> - How CoreDNS turns Services and EndpointSlices into answers, and what each plugin in the default configuration does.
> - The exact `/etc/resolv.conf` a pod gets for each `dnsPolicy`, who writes it, and when it changes.
> - What `ndots:5` and the search path cost, counted query by query, and why C libraries differ.
> - How NodeLocal DNSCache works, what it fixes, and which new traps it brings.
> - How to size and scale cluster DNS.
> - How DNS fails: connection tracking races, truncation, negative caching, stale records, forwarding loops.
> - Why environment variables still exist, and why DNS is preferred.

## Summary

DNS (the Domain Name System) turns names into addresses. The protocol itself, with its messages, caches and transports, is explained in [[33 - DNS]]. This file is about the DNS server *inside* a cluster and about the clients that use it.

Pods come and go, and so do their addresses. A Service gives a changing set of pods one stable name and usually one stable address ([[04 - Services and EndpointSlices]]). **Service discovery** is the step in which a client gets from the name to the address. Three parts work together:

1. **A DNS server that knows the API.** CoreDNS watches Services and EndpointSlices and answers from memory. No DNS record is ever stored as an object.
2. **The kubelet**, which decides what every pod's `/etc/resolv.conf` contains: which server to ask, and which suffixes to try.
3. **The resolver in the container**, usually part of the C library. It adds the suffixes and sends the queries. Kubernetes has no control over it beyond that one file.

```mermaid
flowchart LR
  API["API server"] -- "watch: Services, EndpointSlices, Namespaces" --> C["CoreDNS pods"]
  K["kubelet"] -- "DNS settings through the CRI" --> R["container runtime"]
  R -- "writes" --> F["/etc/resolv.conf in the pod"]
  F --> L["resolver library in the container"]
  L -- "query to 10.96.0.10:53" --> S["Service kube-dns"]
  S --> C
  C -- "other names" --> U["upstream resolver of the node"]
```

Most problems come from the third part and from what lies between it and the server: too many queries, lost UDP packets, and old answers that somebody still remembers.

This file describes Kubernetes v1.38.0 and CoreDNS v1.15.0, the version that kubeadm v1.38 installs. It uses the cluster domain `cluster.local`, the DNS address `10.96.0.10`, and the example application `web` in the namespace `shop`.

## The names

The contract is a separate document, the Kubernetes DNS-Based Service Discovery specification, version 1.1.0. Any cluster DNS server must provide at least the records in it. The documentation adds a warning: other names that happen to work are implementation details and can change.

All names end in the **cluster domain**, a DNS zone that exists only inside the cluster. Comparisons ignore upper and lower case.

### Services with a cluster IP

| Record | Name | Answer |
|---|---|---|
| A | `web.shop.svc.cluster.local` | The IPv4 cluster IP |
| AAAA | The same name | The IPv6 cluster IP, if the Service has one |
| SRV | `_http._tcp.web.shop.svc.cluster.local` | Port 80 and the name `web.shop.svc.cluster.local` |
| PTR | `87.0.96.10.in-addr.arpa` | `web.shop.svc.cluster.local` |

An **SRV** record carries a port number together with a name. There is one per *named* port. A port without a name has no SRV record. The number is the Service's `port`, not the `targetPort`. A **PTR** record is the reverse lookup, from address to name.

The A record does not depend on endpoints. A Service with no ready pod still resolves, and the connection then fails. "The name resolves" and "the Service works" are different statements.

### Headless Services

A **headless Service** has `clusterIP: None`. DNS returns the pods themselves, and the client chooses.

| Record | Name | Answer |
|---|---|---|
| A, AAAA | `db.shop.svc.cluster.local` | One record for each ready endpoint |
| A, AAAA | `db-1.db.shop.svc.cluster.local` | The address of the endpoint with that hostname |
| SRV | `_sql._tcp.db.shop.svc.cluster.local` | One record for each pair of ready endpoint and named port |
| PTR | Reverse name of the pod address | `db-1.db.shop.svc.cluster.local` |

Every endpoint has a name in front of the Service name. If the endpoint has a `hostname`, that is used. If not, the server invents an identifier, and the specification does not say what it looks like. CoreDNS uses the address with dashes, for example `10-244-1-5.web.shop.svc.cluster.local`.

If a headless Service has no ready endpoint, the specification asks for `NXDOMAIN`, "this name does not exist". So the name of a headless Service can appear and disappear. This matters for caching, as explained below.

> [!info] What "ready" means here
> CoreDNS reads only the `ready` condition of an endpoint and treats a missing value as ready. It ignores `serving` and `terminating` (derived from `plugin/kubernetes/object/endpoint.go`). A pod that is shutting down has `ready: false`, so it leaves the DNS answer at the *start* of its termination. `publishNotReadyAddresses: true` on the Service makes the controller write `ready: true` for all of its pods, and then all of them are in DNS, starting and terminating ones too.

### Pods

Pods get records in two ways.

**Through a Service.** Set `hostname` and `subdomain` in the Pod, and create a headless Service with the same name as `subdomain`:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: workers
  namespace: shop
spec:
  clusterIP: None
  selector:
    app: worker
---
apiVersion: v1
kind: Pod
metadata:
  name: worker-blue
  namespace: shop
  labels:
    app: worker
spec:
  hostname: blue
  subdomain: workers
  containers:
    - name: worker
      image: registry.example.com/worker:2.0.0
```

The chain has four links. The EndpointSlice controller sees that `spec.hostname` is set and that `spec.subdomain` equals the Service name. It copies the hostname into the endpoint. CoreDNS receives the slice through its watch. From then on it answers `blue.workers.shop.svc.cluster.local`. A StatefulSet sets both fields for you ([[05 - StatefulSets]]).

The name of the Pod object plays no part. Without `hostname`, the Pod contributes only its address to `workers.shop.svc.cluster.local`. If two Pods share a hostname, the name returns both addresses.

**By address.** With the default configuration, CoreDNS also answers `10-244-1-5.shop.pod.cluster.local`. This form comes from the older kube-dns server. It tells you nothing new, because the address is already in the name.

> [!warning] `pods insecure` does not check anything
> kubeadm configures `pods insecure`. In this mode CoreDNS returns whatever address is in the question, provided the namespace exists. The CoreDNS documentation warns that this can be abused together with wildcard certificates. A name under `pod.cluster.local` is therefore no proof that such a pod exists.

### ExternalName Services

A Service of type `ExternalName` becomes a CNAME record, an alias. CoreDNS follows it itself: it looks up the target through its own plugin chain and returns the alias and the addresses in one answer. TLS and HTTP still see the name the client used, which is why this type causes trouble with certificates and virtual hosts ([[04 - Services and EndpointSlices]]).

### No data and no name

Two negative answers look similar and behave differently:

| Answer | Meaning | Example |
|---|---|---|
| `NXDOMAIN` | The name does not exist | `wbe.shop.svc.cluster.local`, a typing error |
| `NOERROR` without records, called NODATA | The name exists, but not with this type | AAAA for a Service that has only IPv4 |

NODATA for AAAA is normal in an IPv4 cluster. Do not read it as a fault.

## CoreDNS

### What runs

kubeadm installs these objects in `kube-system` (`cmd/kubeadm/app/phases/addons/dns/manifests.go`):

| Object | Important values |
|---|---|
| Deployment `coredns` | 2 replicas, `maxUnavailable: 1`, requests 100m CPU and 70Mi, memory limit 170Mi, priority class `system-cluster-critical`, *preferred* anti-affinity between nodes |
| Service `kube-dns` | Cluster IP is the 10th address of the Service range. Ports 53 UDP, 53 TCP and 9153 for metrics |
| ConfigMap `coredns` | One key, `Corefile` |
| ServiceAccount, ClusterRole, binding | `list` and `watch` on Services, EndpointSlices, Endpoints, Pods and Namespaces |

The Service is called `kube-dns`, and the pods carry the label `k8s-app: kube-dns`, for compatibility with the older server.

**Why does the DNS server not need DNS?** Two details avoid a circular dependency. The CoreDNS pods have `dnsPolicy: Default`, so they use the node's resolver and not themselves. And they find the API server through the environment variables `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT`, not through the name `kubernetes.default`.

**Why a fixed address?** Every `resolv.conf` needs the address of the DNS server as a number. The kubelet gets it from its configuration (`clusterDNS`), so it must be known before the Service exists. A later change would reach only pods that are created after it.

### From the watch to an answer

The `kubernetes` plugin runs informers, which are local caches kept current by a watch ([[01 - Controllers, Informers and the Reconciliation Loop]]). It keeps reduced copies of all Services, EndpointSlices and Namespaces, with indexes by name and by address. A query is a lookup in memory. No query causes an API request.

Consequences:

- **CoreDNS keeps answering when the API server is down.** It continues with the last state it saw. New Services and changed endpoints do not appear until the watch works again.
- **Each replica has its own copy.** Two replicas can give different answers for a short time.
- **Memory grows with the number of Services and endpoints**, not only with the query rate.

At startup the plugin waits up to 5 seconds for its caches to fill (`startup_timeout`). If they are not full by then, it starts to serve anyway and answers `SERVFAIL` for cluster names it cannot find. That is better than `NXDOMAIN`, because `SERVFAIL` says "I do not know" and not "it does not exist". The pod is not ready in that state, so normally the Service sends it no traffic.

### The default Corefile

The **Corefile** is the configuration of CoreDNS. This is the one from kubeadm v1.38, for the domain `cluster.local`:

```text
.:53 {
    errors
    health {
       lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
       pods insecure
       fallthrough in-addr.arpa ip6.arpa
       ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf {
       max_concurrent 1000
    }
    cache 30 {
       disable success cluster.local
       disable denial cluster.local
    }
    loop
    reload
    loadbalance
}
```

`.:53 { ... }` is a **server block**: it handles all names below the root `.` on port 53. If there are several blocks, the one with the longest matching zone handles the query.

**The order of the lines has no meaning.** The order of plugins is fixed when CoreDNS is compiled, in the file `plugin.cfg`. For the plugins above that take part in answering a query, it is:

```mermaid
flowchart LR
  Q["query"] --> P["prometheus"] --> E["errors"] --> B["loadbalance"] --> C["cache"] --> K["kubernetes"] --> L["loop"] --> F["forward"]
```

Each plugin either answers or calls the next one. The answer travels back through the same chain, so `cache` can store it and `loadbalance` can shuffle it. The cache sits *before* `kubernetes`. This is why cached answers are shuffled again each time.

### Plugin by plugin

**`errors`** logs errors that happen while a query is processed, for example an upstream timeout. It does not log queries. The plugin `log` does that, and it is off by default.

**`health`** serves `/health` on port 8080 for the liveness probe. It answers 200 as long as the process runs. `lameduck 5s` delays the shutdown: after SIGTERM, CoreDNS sleeps for 5 seconds and keeps answering DNS queries, and only then stops its servers. In that time the nodes learn that the endpoint is terminating and stop sending new queries to it. Without this pause, every rollout of CoreDNS would lose some queries.

**`ready`** serves `/ready` on port 8181 for the readiness probe. It returns 503 until every plugin that reports readiness has done so, here until the caches of `kubernetes` are filled. By default a plugin that was ready once is not asked again. So a later API server outage does not make CoreDNS unready. That is the desired behaviour: an old answer is better than no DNS server at all.

**`kubernetes`** answers for the three zones on its line: the cluster domain, and the reverse zones of IPv4 and IPv6.

- `ttl 30` sets the TTL (time to live, how long an answer may be remembered) to 30 seconds. The plugin's own default is 5.
- `fallthrough in-addr.arpa ip6.arpa` passes reverse lookups that it cannot answer to the next plugin, in the end to the upstream server. The plugin claims *all* reverse names, but it knows only the addresses of Services and their endpoints. Without `fallthrough`, reverse lookups for every other address in the world would fail.
- For the cluster domain there is no `fallthrough`. An unknown name under `cluster.local` gets `NXDOMAIN` immediately and never leaves the cluster.

**`prometheus`** exports metrics on port 9153.

**`forward`** sends everything else to the servers in `/etc/resolv.conf`. This is the file in the CoreDNS *pod*. Because of `dnsPolicy: Default`, it holds the servers of the node.

| Property | Value |
|---|---|
| Choice of server | Random. With several servers, order does *not* mean priority, unless you set `policy sequential` |
| Number of servers | At most 15 |
| Transport | The same as the client used: UDP for UDP, TCP for TCP |
| Read timeout | 2 seconds for each attempt |
| Attempts | At most twice the number of servers, within 5 seconds in total |
| Health check | Only after an error, then every 0.5 seconds. A server counts as down after more than 2 failures in a row |
| All servers down | Tries a random one anyway |
| `max_concurrent 1000` | Further queries are refused with `REFUSED` |

The last line protects memory. The documentation of the plugin estimates about 2 KB for each waiting query. Without a limit, a dead upstream would let waiting queries pile up until the process is killed, and *internal* names would fail too.

**`cache 30`** keeps answers for at most 30 seconds, or for the TTL of the record if that is shorter. Three limits are easy to miss:

- There is also a *minimum* of 5 seconds. A record with a TTL of 1 second stays for 5.
- `SERVFAIL` is kept for 5 seconds.
- Truncated answers are not cached.

`disable success` and `disable denial` switch the cache off for the cluster domain. kubeadm has included these lines since v1.32. The changelog gives the reason: to prevent conflicting responses while the CoreDNS cache is updated. My reading of it: the data is already in memory, so a cache in front of it saves little, and each replica would hold a different age of the truth. The setting covers only `cluster.local`. Reverse lookups are still cached.

**`loop`** protects against a server that forwards to itself. At startup it sends a query with a random name to itself. If it sees that query more than twice, it stops the process with a fatal message. An endless crash loop is annoying, but it is visible. A forwarding loop would eat CPU and memory until the node suffers.

**`reload`** compares a checksum of the Corefile about every 30 seconds, with some random variation so that replicas do not all reload together. If the new file has an error, CoreDNS logs it and keeps the old configuration.

> [!warning] A broken Corefile is a delayed outage
> After a failed reload the running pods continue with the old configuration, and everything looks fine. But the next pod that starts reads the broken file and exits. The outage arrives with the next node failure or upgrade. After each change, look for a reload error in the log and at `coredns_reload_failed_total`.

**`loadbalance`** shuffles the A and AAAA records of an answer. Many clients use the first address, so this spreads them over the pods of a headless Service. It is random choice, not balancing by load. For a Service with one cluster IP it changes nothing.

### Changing the configuration

The kubelet updates the mounted ConfigMap, and `reload` notices it. The documentation tells you to allow two minutes. Two changes are common.

**A private zone with its own server** (a stub domain) gets its own server block:

```text
corp.example.net:53 {
    errors
    cache 30
    forward . 192.0.2.60
}
```

**A fixed upstream server** replaces the file name: `forward . 192.0.2.53`.

During an upgrade, kubeadm treats the objects differently (derived from `cmd/kubeadm/app/phases/addons/dns/dns.go`). A Corefile that equals an old default is replaced by the new default. A Corefile that you changed is kept, or migrated if the new version requires it. The Deployment is *overwritten*. Only the number of replicas survives. If you changed resources or affinity by hand, pass these changes to kubeadm as patches ([[06 - Upgrades, Version Skew and API Deprecations]]).

## What the pod sees

### Who writes resolv.conf

1. The kubelet reads its own base file. The field is `resolvConf`, and the default is `/etc/resolv.conf` on the node.
2. It computes servers, search domains and options from `dnsPolicy` and `dnsConfig` (`pkg/kubelet/network/dns/dns.go`).
3. It passes them to the container runtime in `RunPodSandbox`, the call that creates the sandbox.
4. The runtime writes the file and mounts it into every container of the pod. containerd writes `search`, then `nameserver`, then `options`.

The file belongs to the sandbox. If you change the kubelet's configuration or the node's file, existing pods keep the old content. They need to be recreated. A container restart is not enough.

### The file for each policy

Assume that the kubelet has `clusterDNS: ["10.96.0.10"]` and `clusterDomain: cluster.local`, and that its base file on the node is:

```text
nameserver 192.0.2.53
nameserver 192.0.2.54
search corp.example.net
options edns0 trust-ad
```

> [!info] Illustrative
> The files below are derived from `GetPodDNS` in the kubelet and from the format that containerd v2.4.4 writes. The kubelet collects merged options in a Go map, so the order of several options on one line can vary.

**`ClusterFirst`**, the default when you set nothing:

```text
search shop.svc.cluster.local svc.cluster.local cluster.local corp.example.net
nameserver 10.96.0.10
options ndots:5
```

The node's *servers* and *options* are dropped. The node's *search domains* are appended. The cluster DNS server is the only one, and that is deliberate. A resolver library treats all servers as equal. If an outside server were listed too, it would sometimes be asked for `web.shop.svc.cluster.local` and would answer that no such name exists.

**`Default`**, which is *not* the default:

```text
search corp.example.net
nameserver 192.0.2.53
nameserver 192.0.2.54
options edns0 trust-ad
```

Everything comes from the node. Cluster names do not resolve. The kubelet removes entries that cannot work in a pod: values that are not an IP address, and IPv6 addresses with a zone such as `fe80::1%eth0`. If nothing is left, it writes a loopback address. It does *not* remove a loopback address such as `127.0.0.53` that is already in the file.

**`ClusterFirst` with `hostNetwork: true`** gives the file of `Default`, without the removal of unusable entries. Cluster names do not resolve, and no event tells you.

**`ClusterFirstWithHostNet`** gives the file of `ClusterFirst`, also for pods with `hostNetwork: true`. It is not supported on Windows nodes.

**`None`** starts from nothing. `dnsConfig` is required, with at least one server:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: resolver-test
  namespace: shop
spec:
  dnsPolicy: None
  dnsConfig:
    nameservers:
      - 192.0.2.60
    searches:
      - corp.example.net
    options:
      - name: ndots
        value: "2"
      - name: edns0
  containers:
    - name: app
      image: registry.example.com/web:1.4.2
```

```text
search corp.example.net
nameserver 192.0.2.60
options ndots:2 edns0
```

### dnsConfig on top of a policy

`dnsConfig` works with every policy. Servers and search domains are appended, and duplicates are removed. Options are merged by name, and your value wins. So this is enough to change only `ndots`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web-low-ndots
  namespace: shop
spec:
  dnsConfig:
    options:
      - name: ndots
        value: "2"
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
```

> [!warning] Do not add a public server as a "backup"
> With `ClusterFirst` and an extra entry in `dnsConfig.nameservers`, glibc turns to the second server when the first one does not answer in time. During a short DNS problem it then gets `NXDOMAIN` for cluster names, which looks like a deleted Service. The C library musl, used by Alpine images, sends each query to *all* servers at once and takes the first usable answer, and `NXDOMAIN` counts as usable. Cluster names then fail at random.

### Limits

| Limit | Value | When it is exceeded |
|---|---|---|
| Servers | 3 | In `dnsConfig`: the Pod is rejected. After merging: the rest is dropped |
| Search domains | 32 | The same |
| Total length of the search list | 2048 characters | The same |

When the kubelet drops something, it records the warning event `DNSConfigForming` on the Pod. It also checks the node's file when it starts, with room for the three cluster domains, and records `CheckLimitsForResolvConf` on the Node.

If the kubelet has no `clusterDNS` address, a `ClusterFirst` pod gets the file of `Default`, and the event is `MissingClusterDNS`.

Windows pods work differently: they have only one DNS suffix. See [[07 - Windows Nodes and Mixed-OS Clusters]].

## The search path and its price

### How the resolver uses it

An application calls `getaddrinfo("web.shop")`. The resolver counts the dots in the name and compares the number with `ndots`.

- **Name ends with a dot:** it is complete. It is tried as it stands, and nothing else is tried.
- **Fewer dots than `ndots`:** try the search domains in order, then the name as it stands.
- **At least `ndots` dots:** try the name as it stands first. glibc then continues with the search domains if that fails.

The search stops at the first success. Each *try* is normally two queries, one for A and one for AAAA, because `getaddrinfo` asks for both families unless the application limits it.

### Why ndots is 5

The value must be large enough that every short form of a cluster name goes through the search list first. The longest useful one is the SRV name `_http._tcp.web.shop.svc`. It has 4 dots and is completed by the domain `cluster.local`. With `ndots:5` it is searched, and with 4 it would first go out as it stands (my reasoning, from the names in the specification).

The price is paid by external names. Almost no host name on the internet has five dots, so every one of them is first tried with every search domain.

### The two C libraries differ

| Situation | glibc 2.44 | musl 1.2.6 |
|---|---|---|
| Enough dots, and the name fails as it stands | Tries the search list too | Stops |
| A search step returns NODATA | Continues with the next domain | Stops with an error |
| A search step returns `SERVFAIL` | Continues with the next domain | Retries, then stops with an error |
| Several servers | One after the other | All at the same time |
| Search list of 256 characters or more | Used | Ignored completely |
| Truncated answer | Repeats over TCP | Repeats over TCP since 1.2.4 |

The table is derived from `resolv/res_query.c` in glibc and from `lookup_name.c`, `res_msend.c` and `resolvconf.c` in musl. It explains why the same Pod manifest can behave differently after a change of the base image. Some language runtimes bring a resolver of their own, with rules of its own.

### A search list changes meanings

Search domains do more than cost time. They decide *which* name is found.

> [!warning] A namespace can hide an internet domain
> Documented: if a namespace has the same name as a public top-level domain, short names of its Services overlap with public names. A Service `api` in a namespace called `dev` answers for `api.dev` in every pod of the cluster, because `api.dev.svc.cluster.local` is tried before the real `api.dev`. Restrict who may create namespaces, or reject such names by admission policy. A trailing dot in the client's configuration also avoids it.

It works in the other direction as well. `shop` is a real top-level domain. With `ndots:1`, the name `web.shop` has enough dots and is sent to the internet first. If somebody owns that domain, your client connects to a stranger. So **do not lower `ndots` to 1 while your applications use names like `web.shop`**.

### Ways to reduce the cost

| Method | Effect | Drawback |
|---|---|---|
| Trailing dot: `api.example.com.` | Exactly one try | Some programs pass the dot on to TLS or the HTTP `Host` header. Test it |
| `ndots: 2` for the pod | External names with 2 or more dots are tried first | `web.shop.svc` goes outside first |
| Complete cluster names *with* a final dot | One try | Fixes the cluster domain in your configuration |
| `ndots: 1` | One try for nearly all external names | `web.shop` is no longer safe, see above. It fails completely with musl |
| Plugin `autopath` in CoreDNS | The server walks the search list itself | Needs `pods verified`, so CoreDNS must watch all Pods. It can use the wrong namespace when a pod address is reused |
| NodeLocal DNSCache | The tries are cheap, because they stay on the node | One more component on every node |
| Connection reuse in the client | Fewer lookups at all | None. Do this first |

## NodeLocal DNSCache

NodeLocal DNSCache is a DNS cache on every node (KEP-1024, stable since v1.18). It is an optional add-on. kubeadm does not install it. It is a DaemonSet that runs CoreDNS with only the caching parts, in the host network. The manifest in the v1.38.0 repository uses image version 1.27.1.

### The path of a query

```mermaid
flowchart LR
  P["pod"] -- "UDP to 10.96.0.10, no NAT, no conntrack" --> N["node-local-dns on the same node"]
  N -- "hit" --> P
  N -- "miss, cluster names and reverse names, TCP" --> U["Service kube-dns-upstream"]
  U --> C["CoreDNS pods"]
  N -- "miss, all other names" --> R["servers from the node's resolv.conf"]
```

How can a process on the node receive packets for a Service address? With kube-proxy in `iptables` mode, it does two things (`cmd/node-cache` in the repository `kubernetes-sigs/node-local-dns`):

1. It creates a dummy interface called `nodelocaldns`, and gives it a link-local address, by convention `169.254.20.10`, *and* the address of `kube-dns`.
2. It adds `NOTRACK` rules to the `raw` table for both addresses. The kernel skips connection tracking for these packets. NAT depends on connection tracking, so kube-proxy's rules have no effect on them, and the packets are delivered to the local interface.

Pods need no change. Their `resolv.conf` still says `10.96.0.10`. The rules are checked again every 60 seconds.

The cache itself cannot use `10.96.0.10` to reach CoreDNS, because that is now its own address. So the manifest adds a second Service, `kube-dns-upstream`, with the same selector and a different address. The process reads this address from the environment variable `KUBE_DNS_UPSTREAM_SERVICE_HOST`. That is one of the few good uses of such variables today, and it means that this Service must exist before the pods start.

With kube-proxy in `ipvs` mode the trick does not work, because IPVS already binds the Service addresses on the node. The cache then listens only on the link-local address, and you must change `clusterDNS` in the kubelet configuration to it.

> [!question] Verify against current documentation
> The documentation describes the setup for the `iptables` and `ipvs` modes only, not for `nftables` or for eBPF replacements of kube-proxy. Check the instructions of your network plugin before you use NodeLocal DNSCache with those.

### What it improves

| Problem | How the cache helps |
|---|---|
| Lost queries through connection tracking races | Queries from pods are not tracked and not translated |
| UDP entries fill the connection tracking table | The same |
| A lost UDP packet costs seconds | Between nodes the cache uses TCP for cluster names, and TCP repeats lost segments quickly |
| Repeated `NXDOMAIN` from the search list | Answered on the node |
| The few nodes that run CoreDNS do all external lookups | Each node asks upstream itself, which spreads per-node query limits in clouds |

### What it changes for you

- **Cluster names are cached again.** Up to 30 seconds for positive answers and 5 seconds for negative ones, on each node separately.
- **Stub domains in the CoreDNS Corefile are bypassed.** Names outside the cluster domain go straight from the node cache to the node's servers. CoreDNS never sees them. You must add private zones to the `node-local-dns` ConfigMap too. The documentation also allows a ConfigMap `kube-dns` with `stubDomains`.
- **There is a single point of failure on each node.** On a normal exit the process removes its interface and rules, and queries flow to CoreDNS again. If it is killed, for example because it exceeds its memory limit, the rules stay. The documentation says so: DNS on that node is down until the container restarts.
- **Network policies see something else.** The cache is a process of the node, not a pod with a pod address. An egress rule that allows DNS only by a selector on the CoreDNS pods may not match. The add-on's README suggests an `ipBlock` rule for the DNS address ([[10 - Network Policies]]).

## Capacity and scaling

### What limits CoreDNS

- **CPU** limits the number of queries per second. The CoreDNS scaling guide measured about 33,000 queries per second on a machine with 2 virtual CPUs. The test is old (Kubernetes 1.12 and 1.13, CoreDNS 1.2.5), so use it only as an order of magnitude and measure your own.
- **Memory** follows the size of the cluster. The same guide gives this formula for the default settings: MB = (Pods + Services) / 1000 + 54.
- **`max_concurrent`** limits external queries when the upstream is slow. See the worked example.
- **Query limits of the cloud network.** KEP-1024 describes that a few nodes with DNS pods can use up a per-node query quota. More replicas on the same nodes do not help there.

### Adding replicas

The common tool is the **cluster-proportional-autoscaler**. It is a small Deployment that counts nodes and CPU cores and sets the replicas of a target. It does not look at the load. The formula in the documentation is:

```text
replicas = max( ceil(cores / coresPerReplica), ceil(nodes / nodesPerReplica) )
```

The documented example uses 256 cores and 16 nodes per replica. `preventSinglePointFailure: true` guarantees at least 2 replicas when there is more than one node.

Why size and not load? The number of nodes is a stable signal that rises *before* the load does. A HorizontalPodAutoscaler on CPU ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]) reacts to real load, but only after CoreDNS is already busy, and scaling down removes DNS servers more often. *Rule of thumb*: start with the proportional method, watch CPU and latency for some weeks, and lower the two parameters if replicas are busy. Do not let two autoscalers control the same Deployment.

More replicas also spread the risk. They do not reduce the number of queries. For that, fix `ndots` or use the node cache.

## How DNS fails

### Lost packets and the 5-second delay

A lookup that sometimes takes 5 seconds, or a multiple, is the best-known DNS problem in Kubernetes (issue 56903, "DNS intermittent delays of 5s"). Five seconds is the default timeout of the resolver. So a packet was lost, and the resolver waited for its full timer.

One cause is a race in the kernel's connection tracking (conntrack, see [[05 - kube-proxy and the Service Data Plane]]):

1. glibc sends the A and the AAAA query at the same moment, from the same socket. Both packets have the same source and destination address and port.
2. Both pass through the kernel on different CPUs. Neither finds an entry, so each creates one.
3. kube-proxy's rules choose a CoreDNS pod for each packet, at random. The two choices can differ.
4. The entries are stored when the packets leave. The second one collides with the first, because the original direction is identical.
5. The kernel drops the second packet. The resolver gets one answer and waits 5 seconds for the other.

The kernel handles most of these collisions today. The code in Linux 6.12 (`net/netfilter/nf_conntrack_core.c`) merges identical entries. If only the original direction collides, it stores the second entry for the replies alone, so both packets pass. It still drops the packet when neither is possible. The counters `insert_failed` and `drop` in `conntrack -S` show it, and `clash_resolve` shows the rescued ones.

So on a current kernel, look for other causes too: a full conntrack table, an overloaded CoreDNS, a CoreDNS pod that vanished without a clean shutdown, or packet loss between nodes. All of them look the same to the client.

Remedies, from specific to general: NodeLocal DNSCache, a newer kernel, `options single-request-reopen` through `dnsConfig` (glibc can then use a separate socket for the second query), and fewer queries.

### Truncated answers

A DNS answer over UDP is limited to 512 bytes, unless the client announces more with the extension EDNS. glibc does not announce more by default. If an answer is too large, CoreDNS cuts it and sets the TC bit. The client must repeat the query over TCP.

This works as long as TCP port 53 is open. Three things break it: a network policy or firewall that allows only UDP, an old client without TCP fallback (Alpine 3.17 and earlier, according to the documentation), and software that ignores the bit and uses the shortened list. The last case is dangerous for headless Services: the client sees 29 pods and does not know that there are 40.

### Negative answers that stay

"Does not exist" is an answer too, and caches keep it. The time comes from the SOA record in the negative answer ([[33 - DNS]]). The `kubernetes` plugin sets it to its `ttl`, so 30 seconds with kubeadm's Corefile.

The typical victim is a client that asks for a peer too early: `db-2` is looked up, does not exist yet, and is created one second later. Which cache remembers the "no" depends on your setup. The worked example calculates it. The StatefulSet documentation recommends watching the Kubernetes API if you must find new pods at once.

### Records that are out of date

For a Service with a cluster IP this hardly matters, because the address does not change while the Service exists. For a headless Service it matters a lot. The delay between "the pod is gone" and "nobody uses its address" is a sum:

1. The readiness probe fails, or the deletion starts.
2. The EndpointSlice controller writes the slice.
3. CoreDNS receives the change.
4. Every cache on the way lets the old answer expire.
5. The *application* asks again.

Step 5 is usually the longest. Many applications resolve a name once, or keep connections open for hours. `getaddrinfo` does not even tell them the TTL. No setting in the cluster can repair that ([[11 - Designing Applications for Kubernetes]]).

### Forwarding loops

Some Linux distributions run a local resolver, `systemd-resolved`, and point `/etc/resolv.conf` to `127.0.0.53`. In a pod, that address is the pod itself. CoreDNS then forwards to itself, `loop` detects it, and the pods are in `CrashLoopBackOff`.

The fix is to give the kubelet the real file with `resolvConf: /run/systemd/resolve/resolv.conf`. kubeadm does this by itself when the service `systemd-resolved` is active. The CoreDNS documentation also mentions writing the upstream address into the Corefile, but that repairs only CoreDNS. Every other pod with `dnsPolicy: Default` keeps the unusable address.

## Discovery through environment variables

This is the older mechanism, and it is still active. When the kubelet creates a container, it adds variables for each Service with a cluster IP in the same namespace. For `web`:

```text
WEB_SERVICE_HOST=10.96.0.87
WEB_SERVICE_PORT=80
WEB_SERVICE_PORT_HTTP=80
WEB_PORT=tcp://10.96.0.87:80
WEB_PORT_80_TCP=tcp://10.96.0.87:80
WEB_PORT_80_TCP_PROTO=tcp
WEB_PORT_80_TCP_PORT=80
WEB_PORT_80_TCP_ADDR=10.96.0.87
```

`enableServiceLinks: false` in the Pod switches this off. Only the variables for the Service `kubernetes` in the namespace `default` remain, because clients inside the cluster use them to find the API server.

| Question | Environment variables | DNS |
|---|---|---|
| Is a Service found that is created after the container? | No | Yes |
| Other namespaces? | No | Yes |
| Headless and ExternalName Services? | No | Yes |
| Does it follow a Service that is deleted and created again? | No, the container keeps the old address | Yes, after the TTL |
| Can it clash with your own settings? | Yes. A Service called `redis` sets `REDIS_PORT` to a URL | No |
| Does it need a working DNS server? | No | Yes |

The last row is the reason why variables still have a place: for the components that make DNS work, such as CoreDNS and NodeLocal DNSCache. For everything else the documentation says that you "can (and almost always should)" run cluster DNS.

Discovery across clusters is a separate topic, see [[05 - Multi-Cluster Kubernetes]].

## Worked examples

> [!info] Illustrative
> All examples are calculated from the source code named in the text. They use the kubeadm Corefile and the pod file for `ClusterFirst` shown above, with the extra search domain `corp.example.net` from the node. Nothing was captured on a cluster.

### Example 1: one short name, step by step

A process in the namespace `shop` opens `http://web`.

| Step | Who | What happens |
|---|---|---|
| 1 | Resolver library | Reads `/etc/resolv.conf`. `web` has 0 dots, fewer than 5, so the search list comes first |
| 2 | Resolver library | Sends A and AAAA for `web.shop.svc.cluster.local` to `10.96.0.10:53` |
| 3 | Kernel on the node | Translates the address to one of the CoreDNS pods |
| 4 | CoreDNS, `cache` | Finds nothing, because `cluster.local` is never stored |
| 5 | CoreDNS, `kubernetes` | Splits the name: kind `svc`, namespace `shop`, Service `web`. Finds the namespace and the Service in memory |
| 6 | CoreDNS, `kubernetes` | Answers A with `10.96.0.87` and TTL 30. Answers AAAA with NODATA, because the Service has only IPv4 |
| 7 | Resolver library | One of the two answers has data. The search stops |
| 8 | Process | Connects to `10.96.0.87:80`. From here on DNS plays no part |

Total: 1 try, 2 queries, 1 round trip.

### Example 2: counting queries

The search list has four entries: `shop.svc.cluster.local`, `svc.cluster.local`, `cluster.local`, `corp.example.net`. Each try costs 2 queries. The client uses glibc.

First the lookup of `api.example.com` in full. It has 2 dots.

| Try | Name | Answered by | Result |
|---|---|---|---|
| 1 | `api.example.com.shop.svc.cluster.local` | CoreDNS | `NXDOMAIN` |
| 2 | `api.example.com.svc.cluster.local` | CoreDNS | `NXDOMAIN` |
| 3 | `api.example.com.cluster.local` | CoreDNS | `NXDOMAIN` |
| 4 | `api.example.com.corp.example.net` | Upstream server | `NXDOMAIN` |
| 5 | `api.example.com` | Upstream server | Address |

That is 5 tries and 10 queries, where 2 would do. Try 4 is the expensive one, because it leaves the cluster, and it exists only because the node has a search domain. It also tells the upstream server which names you use.

The same method for other names, from a pod in `shop`:

| Name | Dots | `ndots:5` | `ndots:2` | With a final dot |
|---|---|---|---|---|
| `web` | 0 | 1 try, 2 queries | 2 queries | Fails |
| `web.shop` | 1 | 2 tries, 4 queries | 4 queries | Fails |
| `web.shop.svc` | 2 | 3 tries, 6 queries | Outside first, then 3 tries: 8 queries | Fails |
| `web.shop.svc.cluster.local` | 4 | **5 tries, 10 queries** | 2 queries | 2 queries |
| `db-1.db.shop.svc.cluster.local` | 5 | 1 try, 2 queries | 2 queries | 2 queries |
| `api.example.com` | 2 | 5 tries, 10 queries | 2 queries | 2 queries |

The fourth row surprises most people. The complete name of a Service has 4 dots, which is still fewer than 5. So the "proper" full name is the *most* expensive way to reach a Service, unless it ends with a dot. The short name `web` is the cheapest.

Now the load. An application makes 500 external connections per second, and each needs a lookup. With `ndots:5` that is 500 x 10 = 5,000 queries per second at CoreDNS. With `ndots:2` it is 1,000. Reusing connections can bring it close to zero.

### Example 3: how many pods fit in one UDP answer?

A client without EDNS asks for the A records of the headless Service `web` in `shop`. The limit is 512 bytes.

- Header: 12 bytes.
- Question: the encoded name takes 1+3 + 1+4 + 1+3 + 1+7 + 1+5 + 1 = 28 bytes. Type and class add 4. Together 32.
- Each A record, with the name compressed to a pointer: 2 + 2 + 2 + 4 + 2 + 4 = 16 bytes.

(512 - 12 - 32) / 16 = 29.25, so **29 pods** fit. With 30 pods CoreDNS sets the TC bit, and each lookup costs an additional TCP connection. With EDNS and 1,232 bytes, the OPT record takes 11 bytes, and (1232 - 12 - 32 - 11) / 16 = 73.6 gives 73 pods.

### Example 4: how long can a wrong answer live?

A negative case: a client asks for `db-2.db.shop.svc.cluster.local`, and the pod becomes ready immediately after that. A positive case: `db-1` was just looked up, and then its pod is replaced. How long can the *DNS servers* still give the old answer?

| Setup | Old "no" | Old address |
|---|---|---|
| kubeadm's Corefile, no node cache | 0 s | 0 s |
| kubeadm's Corefile and NodeLocal DNSCache | 5 s | 30 s |
| Corefile from the documentation (`cache 30` for everything) | 30 s | 30 s |
| Corefile from the documentation and NodeLocal DNSCache | about 35 s | about 35 s |

- In row 1 the cluster domain is not cached. Only the time until CoreDNS receives the change remains.
- In row 2 the negative answer arrives with 30 seconds, but the node cache is configured with `denial 9984 5`, so it is shortened to 5.
- In row 4 the two caches add up in part. CoreDNS hands out a cached answer with its *remaining* time. If only 1 second remains, the node cache still keeps it for its minimum of 5 seconds.

All values are upper limits, without the delay of the watch and without the application's own cache.

### Example 5: replicas and a slow upstream

**Replicas** with the documented parameters (256 cores and 16 nodes per replica) and `preventSinglePointFailure: true`:

| Cluster | From cores | From nodes | Replicas |
|---|---|---|---|
| 3 nodes, 4 cores each | ceil(12 / 256) = 1 | ceil(3 / 16) = 1, raised to 2 | 2 |
| 100 nodes, 4 cores each | ceil(400 / 256) = 2 | ceil(100 / 16) = 7 | 7 |
| 20 nodes, 96 cores each | ceil(1920 / 256) = 8 | ceil(20 / 16) = 2 | 8 |

**Upstream latency** and `max_concurrent 1000`. The number of queries in flight is the rate times the latency.

- Upstream answers in 20 ms: 1000 / 0.02 = 50,000 external queries per second for each replica. The limit is never reached.
- Upstream is dead, one server configured: each query for a name that is not in the cache makes 2 attempts of 2 seconds and occupies its slot for 4 seconds. 1000 / 4 = 250 queries per second. Everything above gets `REFUSED`.

Cluster names are not affected in either case, because they never reach `forward`. That is the purpose of the limit. But tries 4 and 5 of every external lookup now fail slowly, and so do all applications that need it.

## Good practice

- **Use the short name inside a namespace, and `service.namespace` across namespaces.** *Rule of thumb*: these forms are the cheapest and work with every cluster domain. To test it, count the queries in the CoreDNS log for one lookup.
- **Set `ndots: 2` for pods that mostly call external names.** *Rule of thumb*: check first that no configuration uses `web.shop.svc` without the rest of the name. To test it, compare `coredns_dns_requests_total` before and after.
- **Reuse connections.** *Rule of thumb*: this reduces DNS load, TLS handshakes and latency together.
- **With `hostNetwork: true`, set `dnsPolicy: ClusterFirstWithHostNet`** if the pod needs cluster names. *Documented*.
- **Set `enableServiceLinks: false`** when you use DNS. *Rule of thumb*: it prevents clashes with your own variables. To test it, compare `env` in the container.
- **Give the kubelet a resolver file without loopback addresses.** *Documented*.
- **Protect CoreDNS from voluntary disruptions.** *Rule of thumb*: kubeadm creates no PodDisruptionBudget, and its anti-affinity is only a preference. Both replicas can be on one node, and a drain can then remove both at once. Test it by draining a node in a test cluster while a client resolves names.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: coredns
  namespace: kube-system
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      k8s-app: kube-dns
```

- **Allow DNS explicitly when you deny egress**, on UDP *and* TCP port 53. *Documented* for DNS in general. TCP is needed for large answers.
- **Keep the memory limit of CoreDNS well above normal use.** *Rule of thumb*: an OOM kill removes DNS for a part of the cluster. Compare the working set with the limit after the cluster has grown.
- **Alert on DNS latency and on `SERVFAIL`**, not only on the number of ready pods. *Rule of thumb*: a CoreDNS with a dead upstream is ready and useless for external names.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Service names fail in one pod only, external names work | `dnsPolicy: Default`, or `hostNetwork: true` with `ClusterFirst` | `ClusterFirst` or `ClusterFirstWithHostNet` |
| `web` fails from another namespace | The search list contains only the pod's own namespace | Use `web.shop` |
| All names fail in pods with a deny-all egress policy | DNS is blocked as well | Allow UDP and TCP 53 to cluster DNS |
| Cluster names work, external names fail or are slow | The upstream server of the node, or `max_concurrent` reached | Test the upstream from a CoreDNS node. Look at `coredns_forward_max_concurrent_rejects_total` |
| CoreDNS is in `CrashLoopBackOff`, log says `Loop ... detected` | The upstream file contains a loopback address | Set the kubelet's `resolvConf` |
| CoreDNS crashes after a restart, although it ran for weeks | An invalid Corefile was saved long ago | Correct the ConfigMap |
| CoreDNS is running but not ready, log says `Plugins not ready: "kubernetes"` | No connection to the API server, or missing RBAC permission | Check the network path to the `kubernetes` Service and the ClusterRole `system:coredns` |
| CoreDNS stays `Pending` or `ContainerCreating` in a new cluster | No network plugin is installed yet | Install one ([[01 - The Network Model and CNI]]) |
| Some lookups take 5 seconds | A lost UDP packet | See "Lost packets" above |
| Cluster names fail at random in Alpine images | An additional outside server in `dnsConfig` | Remove it |
| A headless Service returns only a part of its pods | Truncated answer without TCP fallback, or pods that are not ready | Allow TCP 53. Update the client. Check the EndpointSlices |
| `db-1.db` does not resolve, `db` does | `subdomain` does not match the Service name, or `hostname` is missing | Correct both fields. In a StatefulSet, check `serviceName` |
| `db-0` waits for its peers, and none of them resolves | Pods that are not ready are not in DNS | `publishNotReadyAddresses: true` |
| A private zone stopped working after NodeLocal DNSCache was installed | The stub domain exists only in the CoreDNS Corefile | Add it to the node cache |
| DNS fails on a single node | The node cache was killed and its rules remain, or kube-proxy is broken there | Restart the `node-local-dns` pod. Check its memory limit |
| An external name leads to a pod in the cluster | A namespace is named like a top-level domain | Rename the namespace, or use a final dot |

## Debugging

### A method

```mermaid
flowchart TD
  A["Name does not resolve in a pod"] --> B{"Does /etc/resolv.conf show the cluster DNS address?"}
  B -- "no" --> B1["Check dnsPolicy, hostNetwork, clusterDNS of the kubelet"]
  B -- "yes" --> C{"Does the full name with a final dot resolve?"}
  C -- "yes" --> C1["Search list, ndots or namespace"]
  C -- "no" --> D{"Which answer?"}
  D -- "NXDOMAIN" --> D1["Service or ready endpoint missing, or an old negative answer"]
  D -- "SERVFAIL or REFUSED" --> D2["CoreDNS is reached: check its log, upstream, API access"]
  D -- "timeout" --> E{"Does a query to the IP of a CoreDNS pod work?"}
  E -- "yes" --> E1["Service path: kube-proxy, node cache"]
  E -- "no" --> E2["Pod network, network policy, or CoreDNS down"]
```

The kind of failure is the best clue. A *timeout* means that packets are lost. A fast *error* means that a server answered, and the question is which one.

### Commands

```text
# The configuration of the pod
kubectl exec -n shop web-abc -- cat /etc/resolv.conf

# What the application sees: search list and ndots included
kubectl exec -n shop web-abc -- getent ahosts web

# An ephemeral container, if the image has no tools
kubectl debug -n shop web-abc -it --image=registry.example.com/dnsutils:1.0

# Inside it: no search list, one exact question
dig web.shop.svc.cluster.local. A
# With the search list
dig +search web
# Ask one CoreDNS pod directly
dig @10.244.1.2 web.shop.svc.cluster.local. A
# Over TCP
dig +tcp web.shop.svc.cluster.local. A

# The server side
kubectl get pods -n kube-system -l k8s-app=kube-dns -o wide
kubectl get endpointslices -n kube-system -l kubernetes.io/service-name=kube-dns
kubectl logs -n kube-system -l k8s-app=kube-dns
```

`dig` does not use the search list unless you tell it to. A test with `dig web` fails even in a healthy pod. Use `getent` to see what the application sees, and note that it uses the C library of the container in which it runs.

To see queries, add the line `log` to the server block. It writes one line per query, which is expensive on a busy server. Limit it, for example with `class denial error`, and remove it afterwards.

### Messages and events

| Text | Where | Meaning |
|---|---|---|
| `DNSConfigForming` | Event on the Pod | Servers or search domains were dropped |
| `MissingClusterDNS` | Event on the Pod and the Node | The kubelet has no `clusterDNS` |
| `CheckLimitsForResolvConf` | Event on the Node | The node's file is missing or too long |
| `waiting for Kubernetes API before starting server` | CoreDNS log | The caches are not filled yet |
| `starting server with unsynced Kubernetes API` | CoreDNS log | 5 seconds passed without a complete cache |
| `Corefile changed but reload failed` | CoreDNS log | The new Corefile is broken |
| `concurrent queries exceeded maximum 1000` | CoreDNS log | `max_concurrent` was reached |

### Metrics

| Metric | Question |
|---|---|
| `coredns_dns_requests_total` | How many queries, by type and protocol? |
| `coredns_dns_responses_total`, label `rcode` | How large is the share of `NXDOMAIN` and `SERVFAIL`? |
| `coredns_dns_request_duration_seconds` | How slow is the server? |
| `coredns_proxy_request_duration_seconds` | How slow is the upstream? |
| `coredns_forward_max_concurrent_rejects_total` | Are queries refused? |
| `coredns_cache_hits_total`, `coredns_cache_requests_total` | Does the cache help? |
| `coredns_kubernetes_dns_programming_duration_seconds` | How long from the change of a pod to the DNS answer? |
| `coredns_reload_failed_total` | Is there a broken Corefile? |

A high share of `NXDOMAIN` is the sign of search lists at work. In example 2, 8 of 10 queries were useless. NodeLocal DNSCache exports the same metrics on port 9253 of each node.

Following packets hop by hop is covered in [[05 - Troubleshooting Cluster Networking]].

### Where the docs and the code differ

| Topic | Documentation | v1.38.0 or CoreDNS v1.15.0 | What it means for you |
|---|---|---|---|
| Default Corefile | "Customizing DNS Service" shows `cache 30` and a plain `forward` | kubeadm adds `disable success` and `disable denial` for the cluster domain and `max_concurrent 1000` (`cmd/kubeadm/app/phases/addons/dns/manifests.go`) | Read the ConfigMap of your own cluster. The time that old answers live depends on it |
| Caching of new pod names | The StatefulSet page says that CoreDNS "currently caches for 30 seconds" | With kubeadm's Corefile, CoreDNS does not cache cluster names | The remaining delay comes from a node cache or from the client |
| Option `upstream` | The Corefile example in "Debugging DNS Resolution" contains `upstream` inside `kubernetes` | The plugin has no such option and fails with "unknown property" (`plugin/kubernetes/setup.go`) | Do not copy that example. Add only the line `log` to your own Corefile |
| `lameduck` | "will make the process unhealthy then wait for 5 seconds" | `/health` keeps returning 200 during the wait. Only `/ready` stops (`plugin/health/health.go`) | The liveness probe does not interfere with the shutdown |
| Names as upstream servers | "CoreDNS does not support FQDNs for stub-domains and nameservers" | `forward` accepts host names and resolves them once at startup | Addresses are still safer, because a changed address is not noticed |
| Pod hostname records | Require a *headless* Service | The controller checks only `hostname`, `subdomain`, name and namespace (`staging/src/k8s.io/endpointslice/util`), and CoreDNS answers for other Services too | Rely on the documented form only |
| musl version with TCP fallback | "musl version 1.24" | The release is 1.2.4 | Alpine 3.18 or later, as the page says |

> [!warning] The documented logging example can stop CoreDNS
> If you paste the complete example with `upstream` into the ConfigMap, the reload fails and the old configuration stays active. Each CoreDNS pod that starts afterwards exits with an error.

## Checklist

- [ ] The kubelet's `resolvConf` points to a file without loopback addresses.
- [ ] The kubelet's `clusterDNS` and `clusterDomain` match the Service `kube-dns` and the Corefile.
- [ ] At least 2 CoreDNS replicas run on different nodes, with a PodDisruptionBudget.
- [ ] Replicas grow with the cluster, and one autoscaler at most controls them.
- [ ] Network policies allow DNS on UDP and TCP.
- [ ] Workloads with many external calls have a lower `ndots` or use a final dot.
- [ ] No namespace is named like a public top-level domain, and few people can create namespaces.
- [ ] `hostNetwork` pods that need cluster names use `ClusterFirstWithHostNet`.
- [ ] After every Corefile change, somebody checks for a reload error.
- [ ] With NodeLocal DNSCache: stub domains are configured there too, and its memory limit is generous.
- [ ] Alerts exist for DNS latency, `SERVFAIL` and refused queries.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **Count.** Turn on query logging. From one pod, look up a short Service name, the full Service name without a final dot, and an external name. Predict the number of log lines for each before you look. Repeat with an Alpine-based image and with `ndots: 2`.
2. **Watch a name appear.** Look up the name of a StatefulSet replica that does not exist yet, then scale up. Measure how long the negative answer survives. Explain the result from your Corefile.
3. **Readiness and DNS.** Create a headless Service with three pods and make the readiness probe of one fail. Observe the A records. Then set `publishNotReadyAddresses: true` and observe again.
4. **Break the Corefile.** Save a Corefile with an unknown option. Observe the running pods, the log and the metric. Then delete one CoreDNS pod and observe the new one.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- DNS for Services and Pods: `/docs/concepts/services-networking/dns-pod-service/`
- Service: `/docs/concepts/services-networking/service/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- Namespaces: `/docs/concepts/overview/working-with-objects/namespaces/`
- StatefulSets: `/docs/concepts/workloads/controllers/statefulset/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Customizing DNS Service: `/docs/tasks/administer-cluster/dns-custom-nameservers/`
- Debugging DNS Resolution: `/docs/tasks/administer-cluster/dns-debugging-resolution/`
- Using NodeLocal DNSCache in Kubernetes Clusters: `/docs/tasks/administer-cluster/nodelocaldns/`
- Autoscale the DNS Service in a Cluster: `/docs/tasks/administer-cluster/dns-horizontal-autoscaling/`
- Using CoreDNS for Service Discovery: `/docs/tasks/administer-cluster/coredns/`

Specification and enhancement proposal:

- Kubernetes DNS-Based Service Discovery, schema version 1.1.0: the GitHub repository `kubernetes/dns`, `docs/specification.md`, read 2026-12-28
- KEP-1024 NodeLocal DNS Cache

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/network/dns/dns.go`, `pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/envvars/envvars.go`
- `pkg/apis/core/validation/validation.go`, `pkg/apis/core/v1/defaults.go`, `staging/src/k8s.io/kubelet/config/v1beta1/types.go`
- `staging/src/k8s.io/endpointslice/utils.go` and `util/`
- `cmd/kubeadm/app/phases/addons/dns/manifests.go` and `dns.go`, `cmd/kubeadm/app/constants/constants.go`, `cmd/kubeadm/app/componentconfigs/kubelet.go`, `CHANGELOG/CHANGELOG-1.32.md`
- `cluster/addons/dns/nodelocaldns/nodelocaldns.yaml` and `README.md`

Other projects:

- The GitHub repository `coredns/coredns` at tag v1.15.0: `plugin.cfg`, `plugin/backend_lookup.go`, `request/request.go`, and the README and code of `plugin/kubernetes`, `cache`, `forward`, `loop`, `reload`, `ready`, `health`, `errors`, `log`, `loadbalance`, `autopath`, `metrics`
- The GitHub repository `coredns/deployment`, `kubernetes/Scaling_CoreDNS.md`, read 2026-12-28
- The GitHub repository `kubernetes-sigs/node-local-dns` at tag 1.27.1, `cmd/node-cache`
- The GitHub repository `kubernetes-sigs/cluster-proportional-autoscaler` at tag v1.11.0, `README.md` and the linear controller
- The GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/server/podsandbox/sandbox_run_linux.go`
- glibc at tag glibc-2.44, `resolv/res_query.c`; musl 1.2.6, `src/network/`, and its `WHATSNEW`
- Linux 6.12, `net/netfilter/nf_conntrack_core.c`
- `resolv.conf(5)`, Linux manual page on man7.org, read 2026-12-28
- Issue 56903 in `kubernetes/kubernetes`, "DNS intermittent delays of 5s" (2017)
- IANA list of top-level domains, version 2026122700

## Self-check questions

1. A colleague configures a client with `web.shop.svc.cluster.local` "to be precise and fast". With the default pod configuration and one extra search domain from the node, how many queries does each lookup send with glibc? How do you reduce it to 2?
2. A pod with `hostNetwork: true` and no `dnsPolicy` cannot find `web.shop`. What does its `/etc/resolv.conf` contain, and why?
3. The API server is down for ten minutes. What does CoreDNS answer for existing Services, for a Service created just before the outage, and for `api.example.com`?
4. Why does kubeadm's Corefile have `fallthrough` for the reverse zones but not for `cluster.local`?
5. Why is it a mistake to add a public DNS server to `dnsConfig.nameservers` as a second server, and why is it worse with musl?
6. You install NodeLocal DNSCache with kube-proxy in `iptables` mode. The pods still have `10.96.0.10` in their `resolv.conf`. How do their queries reach the local cache?
7. After that change, names under `corp.example.net` no longer resolve, although the CoreDNS Corefile has a server block for them. Explain.
8. Some lookups take exactly 5 seconds. What does the number tell you, and what do you check?

> [!success]- Answers
> 1. 10. The name has 4 dots, fewer than 5, so four search domains are tried before the name itself, with A and AAAA each. Add a final dot, use the short name, or set `ndots` to 4 or less.
> 2. The servers, search domains and options of the node. For pods in the host network, `ClusterFirst` behaves like `Default`. Set `ClusterFirstWithHostNet`.
> 3. Existing Services resolve from memory. The new Service resolves only if the watch delivered it before the outage. The external name resolves, because it needs only the upstream server.
> 4. The plugin claims all reverse names but knows only Services and their endpoints, so unknown ones must go on. For the cluster domain it knows everything, so an unknown name does not exist, and the query should not leave the cluster.
> 5. The public server does not know cluster names and answers `NXDOMAIN`. glibc asks it when the first server is slow. musl asks all servers at the same time, so the wrong answer can win at any moment.
> 6. The cache has given its dummy interface the address `10.96.0.10`, and `NOTRACK` rules prevent the NAT of kube-proxy for these packets. They are delivered locally.
> 7. The node cache sends only cluster names and reverse names to CoreDNS. All other names go directly to the servers of the node. The stub domain must be configured in the node cache as well.
> 8. It is the default timeout of the resolver, so a query or an answer was lost. Check the conntrack counters `insert_failed` and `drop`, the size of the conntrack table, the load of CoreDNS, and packet loss between the nodes.

**Next:** [[08 - Ingress]]
