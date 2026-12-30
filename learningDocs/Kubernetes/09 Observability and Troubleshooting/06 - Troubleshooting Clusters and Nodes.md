#kubernetes #operations

# Troubleshooting Clusters and Nodes

> [!abstract] What you will learn
> - A method that finds the broken layer first: client, load balancer, API server, etcd, controllers, scheduler, node, runtime or network plugin.
> - What still answers when the Kubernetes API does not, and how to read it on the machine.
> - How to tell refused connections, timeouts, TLS errors and the status codes 401, 403, 429, 500, 503 and 504 apart, and what each one proves.
> - The exact evidence for a broken API server, etcd, scheduler, controller manager and node, copied from the v1.38.0 source.
> - How expired certificates, a dead admission webhook, an overloaded API, a lost key service and a stuck namespace look from outside.
> - How to use `crictl`, the journal, the kubelet's own endpoints and a node debug pod, and where each one stops working.
> - Which popular repairs make the outage worse.

## Summary

A cluster is a chain of dependencies. Each part can only be as healthy as the parts below it:

```mermaid
flowchart LR
  C["client: kubectl, kubelet, controller"] --> L["load balancer or DNS name"]
  L --> A["kube-apiserver"]
  A --> E[("etcd")]
  A -.-> W["webhooks, key service, aggregated APIs"]
  M["kube-controller-manager"] --> A
  S["kube-scheduler"] --> A
  K["kubelet"] --> L
  K --> R["container runtime"]
  R --> N["network plugin"]
```

The loudest symptom usually comes from a part that is healthy and depends on the broken one. A dead load balancer shows up as worker nodes that are `NotReady`. A dead webhook shows up as a Deployment without Pods. So the method of this file has one rule: **find the lowest broken layer, and repair that one.**

Three facts make this easier than it sounds:

1. **Running containers do not need the control plane.** If the API is down, workloads continue. You have time to look before you act. The clock starts when a second thing fails.
2. **The layers fail with different texts.** Nearly every message in this file comes from exactly one place in the code, so an exact quotation identifies the layer.
3. **The control plane can be inspected without the API.** On a kubeadm cluster, etcd and the API server are static pods, which means that the kubelet starts them from files on the disk. Their logs and containers are on the machine.

This file does not explain the mechanisms again. Each section names the file that does. Problems of a single workload are in [[04 - Troubleshooting Workloads]]. Problems with the path of a packet are in [[05 - Troubleshooting Cluster Networking]].

> [!info] What this file follows
> Kubernetes v1.38.0, etcd v3.7.3 and containerd v2.4.4. Paths of files, ports and probe timings are those of a kubeadm cluster with etcd on the control plane nodes. Commands are examples to read, not a script to run. "Derived" marks conclusions that I drew from the source. In examples, control plane nodes are `cp-1` to `cp-3` with the addresses 192.0.2.11 to 192.0.2.13, and the load balancer is `api.example.com` at 192.0.2.10.

## The method

### Five questions, in this order

1. **What exactly does the client say?** Copy the full text. "The cluster is down" is not evidence. `connection refused` is.
2. **What still answers?** Go from outside to inside: the load balancer, each API server by its own address, etcd, the kubelet. The first layer that answers correctly is the border. The fault is directly above it.
3. **Is it one or all?** One user, one API server, one node, one namespace? Compare the broken one with a healthy one. One broken copy points to its machine, its files or its certificates. All copies at once point to something they share: etcd, the load balancer, a key service, a certificate authority, a recent change.
4. **What changed?** Upgrades, certificate renewals, new webhooks, new policies, a firewall rule. And what changed without anybody acting: a certificate reached its end date, a disk became full.
5. **What is the smallest action that proves the cause?** Prefer reading to writing, and one node to all nodes. Save what you are about to delete.

> [!warning] Collect the evidence before you restart anything
> A restart removes the state that explains the fault. Events live for about 60 minutes. The logs of a removed container disappear with it. Copy the logs, the output of `crictl ps -a` and the manifest first. It costs two minutes.

### Which layer is it?

```mermaid
flowchart TD
  A{"Does any HTTP answer come back?"} -- "no" --> B{"Does one API server answer on its own address?"}
  B -- "yes" --> B1["Load balancer, DNS name, firewall or client"]
  B -- "no" --> B2{"On the machine: is the container running?"}
  B2 -- "no, or it restarts" --> B3["Its log: etcd, flags, files"]
  B2 -- "no container at all" --> B4["Kubelet, runtime or manifest"]
  A -- "yes, an error code" --> C["Table of status codes"]
  A -- "yes, all fine" --> D{"Do changes have an effect?"}
  D -- "no" --> D1["Leases of scheduler and controller manager"]
  D -- "yes, but not on one node" --> D2["Node conditions and node Lease"]
  D -- "yes, but writes of one kind fail" --> D3["Webhook, quota or key service"]
```

### What you can inspect without the API

These are examples for a control plane node. They need root.

```bash
# Is the kubelet alive, and what does it complain about?
systemctl status kubelet
journalctl -u kubelet --since "15 min ago"

# Control plane containers, also the stopped ones
crictl ps -a --name 'kube-apiserver|etcd|kube-scheduler|kube-controller-manager'
crictl logs --tail 50 <container-id>

# The same logs as files, also of the attempt before
ls /var/log/pods/kube-system_kube-apiserver-*/kube-apiserver/

# What should run
ls -l /etc/kubernetes/manifests
```

| Still works without the API | Does not work |
|---|---|
| The kubelet restarts crashed containers and static pods | `kubectl` in any form, also `kubectl logs` and `kubectl debug` |
| Pods talk to each other, and Services route to the last known endpoints | New Pods, scaling, rollouts, replacement after a node failure |
| `crictl`, `journalctl`, `etcdctl` on the machine | Admission, new service account tokens |
| `http://127.0.0.1:10248/healthz` of the kubelet | The kubelet's port 10250 for callers that must be checked by a `TokenReview` or `SubjectAccessReview` and are not cached |

If you cannot log in to the machine at all, use the console of the cloud or the hypervisor. A cluster with a managed control plane gives you no access to these machines. There you have the provider's status page and logs, and the rest of this file starts at the nodes.

### Ask each API server, not the load balancer

A load balancer picks one server by chance, so the same command can succeed and fail in turn. Address each server directly:

```bash
for ip in 192.0.2.11 192.0.2.12 192.0.2.13; do
  echo "== $ip"
  curl -sk --max-time 3 "https://$ip:6443/readyz?verbose" | grep -v '^\[+\]'
done
```

`-k` skips the check of the certificate. That is acceptable here because no credential is sent. The default role `system:public-info-viewer` lets everybody read `/livez`, `/readyz` and `/healthz`.

## Find your symptom

The second column is the title of a section in this file.

| First visible symptom | Section |
|---|---|
| `The connection to the server ... was refused`, a timeout, a TLS error, or a code such as 401, 429, 503 | kubectl cannot reach the API |
| Every second or third command fails | kubectl cannot reach the API, then API server not ready or restarting |
| `/readyz` answers 500, or the `kube-apiserver` container has a growing attempt number | API server not ready or restarting |
| `etcdserver: ...` in any error message | etcd unhealthy |
| Reads work, every write fails | etcd unhealthy (space alarm). If only one kind fails: admission webhook outage, or key service outage |
| New Pods are `Pending` without any event | Nothing gets scheduled or reconciled |
| A changed Deployment does nothing, deleted owners leave their Pods behind | Nothing gets scheduled or reconciled |
| One node is `NotReady` | A node is NotReady |
| All workers are `NotReady`, the control plane nodes are `Ready` | A node is NotReady, "Many nodes at once" |
| Pods are `Terminating` for hours, a replacement waits for its volume | Pods stuck on a dead node |
| Something stopped exactly one year after the installation or the last renewal | Certificates expired |
| `failed calling webhook` | Admission webhook outage |
| `Too many requests`, slow answers for some clients only | API overload |
| A namespace or a CRD is `Terminating` for more than some minutes | Namespace or CRD stuck terminating |
| Secrets cannot be created, all API servers are not ready, etcd is healthy | Key service outage |
| Names do not resolve in any namespace | DNS fails in the whole cluster |
| It began with an upgrade | After an upgrade |

## kubectl cannot reach the API

`kubectl` prints different texts for a failure *before* an HTTP answer and for an error that a server *sent*. The first kind begins with `The connection to the server` or `Unable to connect to the server:`. The second begins with `Error from server` (`staging/src/k8s.io/kubectl/pkg/cmd/util/helpers.go`). This is the first and most useful distinction.

> [!tip] First check that you are asking the right cluster
> `kubectl config current-context` and `kubectl config view --minify` show the server address in use. A wrong context, a proxy variable such as `HTTPS_PROXY`, or a disconnected VPN explains many "outages". The documentation page "Troubleshooting kubectl" begins with the same checks.

### No HTTP answer

| Text after the prefix | What it proves | Likely causes, most common first | Next check |
|---|---|---|---|
| `The connection to the server HOST was refused - did you specify the right host or port?` | A machine at this address answered with a reset. Nothing listens on the port | The API server process is down or restarting. Wrong port. The load balancer runs, but has no listener | The other API servers directly, then `crictl ps -a` on that machine |
| `dial tcp ADDRESS: i/o timeout` | Packets disappear | Machine off, firewall or security group, wrong address, VPN | The same port from another network. Another port on the same machine |
| `dial tcp ADDRESS: connect: no route to host` | A router or the last machine reports that the address cannot be reached | Machine off in the same network, a virtual address that nobody holds | Who owns the address? ([[05 - High Availability Control Planes]]) |
| `dial tcp: lookup NAME: no such host` | DNS on the *client* side fails | Wrong name, internal name used from outside | Resolve the name with a normal DNS tool |
| `net/http: TLS handshake timeout` | TCP works, but no TLS answer came within 10 s | A load balancer that accepts connections without a healthy server behind it, a server without free CPU, an MTU problem | The API server directly |
| `EOF` | The other side closed the connection without a word | A load balancer without healthy targets, an API server that is stopping | The list of healthy targets in the load balancer |
| `tls: failed to verify certificate: x509: ...` | The **client** rejects the server's certificate | See the next table | The certificate that the server shows |
| `getting credentials: exec: ...` | The program that delivers the credential failed. No request was sent | Missing plugin, expired login at the identity provider | Run the plugin named in the kubeconfig |

A refused connection is good news. It is fast, and it proves that the network and the machine work. A timeout says much less.

The three TLS texts have different causes, and only one of them is about expiry:

| Text after `x509:` | Meaning | Repair |
|---|---|---|
| `certificate has expired or is not yet valid` | The server's certificate is too old. Or the clock of the client is wrong | Compare the dates with both clocks, then renew |
| `certificate signed by unknown authority` | The kubeconfig contains another CA (certificate authority). Often the cluster was built again, or a proxy opens the TLS connection | Compare the fingerprints of both CAs. Get a new kubeconfig |
| `certificate is valid for ..., not ...` | You use a name or address that is not in the certificate | Use a listed name, or issue a certificate with the new one |

> [!danger] Do not "fix" TLS errors with `insecure-skip-tls-verify`
> With this setting your credentials go to whoever answers. An unknown authority can also mean that somebody sits in between. Find out which certificate is shown before you trust it.

Certificates and their renewal are in [[03 - Cluster PKI and Certificates]].

### An HTTP answer with an error code

An answer proves that TCP and TLS work and that *something* speaks HTTP. That something may still be the load balancer.

| Code | `kubectl` prints | Who said no, and why | Look at |
|---|---|---|---|
| 401 | `error: You must be logged in to the server (Unauthorized)` | Authentication. A credential was sent and is not accepted: expired, from another CA, revoked | The API server log, `Unable to authenticate the request`. [[02 - Authentication]] |
| 403 | `Error from server (Forbidden): pods is forbidden: User "jane" cannot list resource "pods" ...` | Authorization. The credential is fine, the rights are missing | The user name in the message. [[03 - Authorization and RBAC]] |
| 403 with `User "system:anonymous"` | the same | No credential arrived at all | An empty `user` in the kubeconfig, or a proxy that removes the client certificate |
| 403 with other text | the same prefix | An admission plugin: quota, Pod Security, a policy | [[05 - Admission Control, Webhooks and CEL Policies]] |
| 429 | `(TooManyRequests)` | Load protection, or a blocked eviction | The section "API overload" |
| 500 | `(InternalError)`, or without a reason: `Error from server: etcdserver: ...` | A webhook that cannot be called, or etcd | The text itself names the part |
| 503 | `(ServiceUnavailable)` | See the next table | |
| 504 | `(Timeout)` | A deadline passed. **The write may have happened** | See below |

A 401 and a 403 do not appear in `apiserver_request_total`, because the filters answer before the metric is counted. Use `authentication_attempts` and `authorization_attempts_total` ([[01 - The API Server Request Path]]).

A trap for the codes 429, 503 and 504: when the answer is plain text and not a Kubernetes `Status` object, client-go replaces it with a fixed sentence, for example `the server is currently unable to handle the request`. The original text is only visible with `kubectl -v=8`. It is worth the effort, because it separates the cases:

| 503 body | Source | Meaning |
|---|---|---|
| `service unavailable` | The aggregation layer in kube-apiserver | The APIService of this API group is not `Available`. All other groups work |
| `error trying to reach service: ...` | The same | The APIService looks fine, but this connection failed. The rest of the text is the network error |
| `the request has been made before all known HTTP paths have been installed, please try again` | An API server that is still starting | Retry. Your load balancer sends traffic too early |
| HTML, or a text you do not know | The load balancer or a proxy | No healthy API server behind it, from its point of view |

If `kubectl` works for Deployments but fails for `kubectl top` or one custom API, it is the first or second row, and the control plane itself is healthy. `kubectl get apiservices` shows the entry with `False`, and its reason: `ServiceNotFound`, `EndpointsNotFound`, `MissingEndpoints`, `FailedDiscoveryCheck` and others.

For 504 there are two texts from the server itself. `request did not complete within the allotted timeout` is the outer limit of 60 s, typical for large lists. `request did not complete within requested timeout - context deadline exceeded` is the limit of 34 s for writes, typical for slow webhooks and a slow etcd. After a 504 on a write, read the object before you repeat it.

## API server not ready or restarting

### Read the health endpoints correctly

| Endpoint | Question | Used by kubeadm's probes |
|---|---|---|
| `/livez` | Should this process be restarted? | Startup probe, liveness probe (every 10 s, 8 failures) |
| `/readyz` | Should it get traffic? | Readiness probe (every second, 3 failures) |
| `/healthz` | Old mixture of both, deprecated | None for the API server. kube-controller-manager asks it at its start |

On failure the answer has code 500 and lists every check:

```text
[+]ping ok
[-]etcd failed: reason withheld
[+]poststarthook/start-apiextensions-informers ok
...
readyz check failed
```

(Shortened. Assembled from the format strings in `staging/src/k8s.io/apiserver/pkg/server/healthz/healthz.go`.)

> [!info] Where the withheld reason is
> The reason goes to the server's log at verbosity 2. kubeadm sets no `-v`, so its API servers run at 0 and **do not log it**. There is a second way: each check has its own path, and that path prints the error. `kubectl get --raw /readyz/etcd` answers `internal server error: ...` with the text. The public role covers only the three main paths, so a request without credentials gets 403. Use an administrator's credential.

| Failed check | In | Meaning | Go to |
|---|---|---|---|
| `etcd` | both | etcd did not answer within 2 s | etcd unhealthy |
| `etcd-readiness` | `/readyz` | The same, with its own timeout | etcd unhealthy |
| `kms-providers`, or `kms-provider-0` and so on | `/readyz` | The key service or its plugin is not healthy | Key service outage |
| `informer-sync` | `/readyz` | An internal cache is not filled | Wait. If it stays: etcd, or the server's loopback connection |
| `poststarthook/<name>` | both | This start-up task has not finished | The server log. For `rbac/bootstrap-roles` and `storage-readiness`, usually etcd again |
| `autoregister-completion` | both | A built-in APIService is not yet available | Wait, then the log |
| `loopback-serving-certificate` | `/livez` | The internal certificate has expired after about 3 years without a restart | One restart |
| `shutdown` | `/readyz` | The process is stopping | Who stopped it? The kubelet journal |
| `log` | both | Logs could not be written for 2 minutes | A full or hanging disk |

If only `/readyz` fails, the process is alive, and a restart will not help. The full list of checks and the shutdown sequence are in [[01 - The API Server Request Path]].

### The container restarts, or is missing

Start on the machine with `crictl ps -a --name kube-apiserver`. The column ATTEMPT is the restart count.

| What you see | Likely cause | The check that separates it |
|---|---|---|
| **No container at all**, and the kubelet runs | The manifest is missing or invalid | Kubelet journal: `Could not process manifest file`. The kubelet stops the pod of a manifest that became invalid |
| No container at all, and the kubelet does not run | The kubelet or the runtime | The section "A node is NotReady" |
| Exits about 20 s after each start | It cannot connect to etcd | Its last lines contain `etcd grpc connection not ready: context deadline exceeded` |
| Exits within a second | A flag, a feature gate or a file | The last line names it: `unrecognized feature gate: NAME`, `cannot set feature gate NAME to false, feature is locked to true`, a missing certificate file, an invalid encryption or audit configuration |
| Runs for 70 to 85 s after etcd was lost, then restarts | The liveness probe contains the `etcd` check | etcd on this machine. With stacked etcd, each API server uses only its own member |
| Runs for minutes, then `OOMKilled` | Too little memory for the number of objects and watches | `crictl inspect <id>` shows the reason. The kernel log confirms it |
| Restarts during the start, before it is ready | The start-up tasks need longer than the startup probe allows | `/livez?verbose` shows unfinished `poststarthook/` entries |

After each failure the kubelet waits longer, up to 5 minutes. So an API server can stay down for some minutes after you repaired the cause. The log of the *last* attempt can also be empty because it has just begun. Read the attempt before.

**One server or all?** With three stacked control plane nodes, one restarting API server is almost always a problem of its own etcd member, its own files or its own certificates. All three at once means etcd has no quorum, or a shared change. The arithmetic and the timing are in [[05 - High Availability Control Planes]].

## etcd unhealthy

etcd stores everything, so its faults show up everywhere. A **quorum**, more than half of the members, must agree on each write. The mechanism is in [[01 - etcd Internals - Raft, MVCC and bbolt]], and the procedures are in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

### Three commands

`etcdctl` talks to etcd directly and does not need the API server. The certificate options below fit a kubeadm node. Later examples leave them out.

```bash
etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt \
  --key=/etc/kubernetes/pki/etcd/healthcheck-client.key \
  endpoint health --cluster

etcdctl endpoint status --cluster -w table
etcdctl alarm list
```

`--cluster` asks a member for the addresses of the others. Without a quorum that call itself can fail. Then list the endpoints by hand.

`endpoint health` reads a key through the quorum and then asks for alarms. In simple format it prints one of these lines per member, and ends with `unhealthy cluster` if any failed (from `etcdctl/ctlv3/command/printer_simple.go` and `ep_command.go`):

```text
https://192.0.2.11:2379 is healthy: successfully committed proposal: took = 9.1ms
https://192.0.2.12:2379 is unhealthy: failed to commit proposal: Active Alarm(s): NOSPACE
https://192.0.2.13:2379 is unhealthy: failed to commit proposal: context deadline exceeded
```

The three lines are illustrative and would not occur together: a `NOSPACE` alarm is reported by every member that answers.

etcd's own HTTP endpoints (port 2381 on 127.0.0.1 with kubeadm) divide the question:

| Path | Checks | Fails when |
|---|---|---|
| `/livez` | `serializable_read` | The member cannot read its own data. **It passes without a quorum** |
| `/readyz` | `data_corruption`, `serializable_read`, `linearizable_read`, `non_learner` | No quorum or no leader, a corruption alarm, or the member is still a learner |
| `/health` | Alarms, leader, a read | Also with `NOSPACE`: `{"health":"false","reason":"ALARM NOSPACE"}` |

So an etcd container can run without restarts while the cluster has no leader, and it can be ready while no write is possible.

### Which fault is it?

| Fault | Exact evidence | Reads | Writes |
|---|---|---|---|
| **No quorum** | `endpoint health` fails everywhere. Client errors `etcdserver: no leader`, `etcdserver: request timed out`. Log: `raft.node: ... lost leader ...`, `... is starting a new election at term ...`. `etcd_server_has_leader` is 0 | Only stale ones | Fail |
| **Slow disk** | Log: `slow fdatasync`, `apply request took too long`, `leader failed to send out heartbeat on time; took too long, leader is overloaded likely from slow disk`. Leader changes | Slow | Slow, some time out |
| **Space alarm** | `etcdserver: mvcc: database space exceeded`, `alarm list` shows `NOSPACE`. Log at the beginning: `message exceeded backend quota; raising alarm` | Work | Fail |
| **One lost member of three** | One endpoint unhealthy. The others log `prober detected unhealthy status` with its `remote-peer-id` | Work | Work |
| **Corruption alarm** | `etcdserver: corrupt cluster`, `alarm list` shows `CORRUPT` | Do not trust them | Fail |
| **Clock drift** | Log: `prober found high clock drift` when the difference is above 1 s | Work | Work |
| **Peer certificates** | Log: `rejected connection on peer endpoint` with the TLS error | As with a lost member | |

**No quorum.** In order of likelihood: machines are off or restarting together, a network partition, a full disk on several members, expired peer certificates after a restart. Bring the old members back. As soon as enough of them run, the cluster elects a leader without help. Do not change the membership while the quorum is missing, and do not restore a backup while the data of the old members still exists. Restoring is for lost data ([[07 - Backup, Restore and Disaster Recovery]]).

**Slow disk.** Compare `etcd_disk_wal_fsync_duration_seconds` with `etcd_disk_backend_commit_duration_seconds` for each member. The first delays every write of the cluster if the leader is affected. If both are good and leaders still change, look at the CPU and at `etcd_network_peer_round_trip_time_seconds`. Common causes are another program on the same disk, a cloud disk that has used up its burst credit, and large lists that read from etcd.

**Space alarm.** The alarm does not go away by itself, and waiting makes nothing better, because the API server's own compaction needs a write too. Look at the consequences first: Leases cannot be renewed, so the leaders of the controller manager and the scheduler stop after about 12 s. From then on nothing is repaired, and no dead node is marked. Then follow the documented order: compact, defragment each member **one after the other**, check the file size of every member, disarm the alarm, remove the cause.

**One lost member.** Everything works, and that is the danger: a second loss stops the cluster. Repair or replace the member today. Remove a dead member *before* you add its replacement, or the join fails with `etcdserver: unhealthy cluster`.

**Clock drift.** etcd elects leaders with elapsed time, not with the time of day, so drift alone does not stop it. The message matters because the same clocks decide whether certificates and tokens are valid. Repair the time synchronisation of that machine.

## Nothing gets scheduled or reconciled

The API answers, writes are accepted, and nothing follows. This means that the component that should react does not. Look at its Lease first, not at its Pod:

```bash
kubectl -n kube-system get lease kube-scheduler kube-controller-manager \
  -o custom-columns=NAME:.metadata.name,HOLDER:.spec.holderIdentity,RENEWED:.spec.renewTime
```

A **Lease** is a small API object that the leading copy renews about every 2 s. `HOLDER` begins with the host name of the leader.

| `renewTime` | Meaning |
|---|---|
| A few seconds old | A leader exists. The fault is inside it, or the object asks for something impossible |
| Older than about 24 s and not moving | **Nobody leads.** Look at all copies |
| Jumps between holders | Each leader fails after a short time |

### Nobody leads, and all Pods say Running

This is the most confusing case of this file, and an expired kubeconfig is its usual cause. The component loses its Lease, exits once, starts again, and then waits for ever with a credential that nobody accepts. The two components look different (derived from `cmd/kube-controller-manager/app` and `cmd/kube-scheduler/app/server.go`, with kubeadm's flags and probes):

| | kube-controller-manager | kube-scheduler |
|---|---|---|
| `kubectl get pods` | `Running`, `1/1`, one restart | `Running`, `0/1`, one restart |
| Why | Its only health path is `/healthz`, and a copy that does not lead reports healthy | It fills its caches before it competes for the Lease. Its `/readyz` waits for them with the check `sched-handler-sync` |
| Last useful log lines | `Attempting to acquire leader lease...`, then `Error retrieving lease lock` with `Unauthorized`, again and again | `Failed to watch` with `Unauthorized`. The line `Attempting to acquire leader lease...` **never appears** |
| Certificate | In `/etc/kubernetes/controller-manager.conf` | In `/etc/kubernetes/scheduler.conf` |

The table describes the copy that was leading. A standby whose certificate expires does not exit. It keeps its old state, `1/1` with no restart, and fails to take over. That is why three copies with certificates of the same age all stop working, and none of them looks broken.

`1/1 Running` therefore proves nothing about the controller manager. A controller manager from another installer can differ: without `--requestheader-client-ca-file` it must read its authentication settings from the API at start, and exits if it cannot.

If the log says `Forbidden` and not `Unauthorized`, the credential is valid but the default roles are missing or changed.

### The leader changes all the time, or crash-loops

| Log line | Component | Meaning |
|---|---|---|
| `Failed to renew lease`, then `leaderelection lost/stopped` | kube-controller-manager | It could not renew for 10 s and exits on purpose |
| `Failed to renew lease`, then `Leaderelection lost` | kube-scheduler | The same |
| `Error building controller context` with `failed to wait for apiserver being healthy` | kube-controller-manager | It became leader, and then `/healthz` of its API server was not good for 10 s |
| `Error initializing a controller` | kube-controller-manager | One controller could not be built. The whole process stops |
| `unrecognized feature gate: NAME` | Both | A gate that this version does not know |
| `Successfully acquired lease` | Both | It leads now. Look for what comes after |

A lost Lease is a symptom of a slow API server or etcd. If both components lose it at the same second, do not look at the components at all. Longer lease times hide the cause.

The third line deserves attention. `/healthz` also contains the check of the key service. During an outage of the key service, a controller manager that is already leading goes on, but **every new leader** fails this test and exits. See "Key service outage".

### A leader exists, and still nothing happens

- **Nothing is scheduled, and the Pods have events.** Then the scheduler works, and the event says what is missing. This is a workload question ([[04 - Troubleshooting Workloads]]).
- **Pods are `Pending` without events, and the scheduler leads.** Check `spec.schedulerName` of the Pod. A name that no scheduler serves is ignored in silence.
- **One controller is silent, others work.** Look for `Warning: skipping controller` and `Warning: controller is disabled` in the log, then at `workqueue_depth` for its queue. A `--controllers` list without `*` turns off everything that is not named.
- **Objects are created slowly.** Look for 429 and at the client-side limits ([[04 - The Built-in Controllers and the Cloud Controller Manager]]).
- **ReplicaSets exist, but no Pods.** The creation is refused. The event `FailedCreate` on the ReplicaSet shows by whom: quota, Pod Security or a webhook.

The election itself is explained in [[02 - Leader Election and Leases]].

## A node is NotReady

### False or Unknown?

The status of the condition `Ready` divides all causes into two groups. `kubectl get nodes` prints `NotReady` for both, so read the condition itself:

```bash
kubectl get node node-1 -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}: {.message}{"\n"}{end}'
kubectl -n kube-node-lease get lease node-1 -o jsonpath='{.spec.renewTime}{"\n"}'
```

| `Ready` | Reason and message | Written by | Meaning |
|---|---|---|---|
| `False` | `KubeletNotReady`, and a message with the failed check | The kubelet | The kubelet is alive and tells you what is wrong. **The answer is in the message** |
| `Unknown` | `NodeStatusUnknown`, `Kubelet stopped posting node status.` | The node lifecycle controller | Nobody has heard from the kubelet for 50 s. The API cannot tell you why. Go to the machine |
| `Unknown` | `NodeStatusNeverUpdated`, `Kubelet never posted node status.` | The same | The Node object exists, but no kubelet ever reported for it |
| `True`, although the machine is off | `KubeletReady` | An old report | Less than a minute has passed, or no controller manager leads |

The timing (40 to 60 s until `Unknown`, about 340 to 360 s until the Pods are deleted) is derived in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

### Ready is False: read the message

Several problems are combined into one message, in square brackets and separated by commas. The message is built from these parts (`pkg/kubelet/runtime.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/pleg/generic.go`):

| Part of the message | Cause | Check on the node | Mechanism |
|---|---|---|---|
| `container runtime network not ready: NetworkReady=false reason:NetworkPluginNotReady message:Network plugin returns error: cni plugin not initialized` | No usable CNI (Container Network Interface) configuration. The network plugin's agent has not run yet, or cannot start | Files in `/etc/cni/net.d`. The plugin's Pod: `crictl ps -a` | [[01 - The Network Model and CNI]] |
| `container runtime is down` | The runtime has given no good answer for 30 s | `systemctl status containerd`, `crictl info`. Kubelet log: `Container runtime sanity check failed` | [[04 - Container Runtimes - CRI, containerd and runc]] |
| `container runtime not ready: RuntimeReady=false ...` | The runtime answers, and reports a fault of its own | The text after it, `journalctl -u containerd` | The same |
| `PLEG is not healthy: pleg was last seen active ... ago; threshold is 3m0s` | The kubelet could not list all containers for 3 minutes. The runtime hangs or is very slow | Disk latency, number of containers, `crictl ps` with a stopwatch | [[01 - The Kubelet - Architecture and the Sync Loop]] |
| `container runtime status check may not have completed yet` | The kubelet has just started | Wait for a minute | |
| `node is shutting down` | A shutdown was announced. If the machine did not shut down, the kubelet still believes in it | The kubelet journal around that time | [[10 - Disruptions, Eviction and Graceful Shutdown]] |

The text after `message:` in the first row comes from containerd. CRI-O and other runtimes use their own.

**PLEG** is the pod lifecycle event generator, the part of the kubelet that compares the list of containers with the previous list. It is only the messenger. `PLEG is not healthy` nearly always means a slow disk or a hanging runtime, not a broken kubelet.

If `cni plugin not initialized` stays on a *new* node, look at the DaemonSet of the network plugin. If it appears on an *old* node, somebody removed or damaged the file, or the plugin's agent fails after an upgrade.

### Ready is Unknown: go to the machine

```mermaid
flowchart TD
  A{"Does the machine answer at all?"} -- "no" --> A1["Power, hardware, network. Section: Pods stuck on a dead node"]
  A -- "yes" --> B{"Does the kubelet process run?"}
  B -- "no, or it restarts" --> C["Journal: last lines before the exit"]
  B -- "yes" --> D{"What does the journal repeat?"}
  D -- "timeout or refused" --> D1["Path to the API endpoint"]
  D -- "Unauthorized or x509" --> D2["Certificate or clock"]
  D -- "node not found" --> D3["The Node object was deleted"]
  D -- "nothing new" --> D4["A hanging process: disk, CPU, memory"]
```

**The kubelet does not run.** The last error line names the cause. The common ones:

| Text in the journal | Cause | Repair |
|---|---|---|
| `validate CRI v1 runtime API for endpoint "..."` | The runtime does not run, its CRI (Container Runtime Interface) plugin is disabled, or the socket path is wrong | Start or configure the runtime |
| `failed to validate kubelet configuration` | A wrong value in the file or a drop-in | Correct it |
| `unrecognized feature gate: NAME` | A gate that was removed in this version | Remove it from the file and from the ConfigMap `kubelet-config` |
| `unable to load bootstrap kubeconfig: ... no such file or directory` | **Misleading.** The client certificate has expired, and the kubelet tries to bootstrap with a file that no longer exists. The line before says `part of the existing bootstrap client certificate in ... is expired` | See "Certificates expired" |
| `running with swap on is not supported` | Swap was turned on, often after a reboot | [[04 - Node Operating System, Kernel and Runtime Setup]] |

**The kubelet runs, but nothing arrives.** It repeats `Error updating node status, will retry` and `Failed to update lease`. The text after it separates the cases:

- *Refused or timeout.* Test the same address from the node, for example `curl -k https://api.example.com:6443/readyz`. If one node fails, it is routing or a firewall. If all workers fail, it is the endpoint.
- *`Unauthorized`.* The API server does not accept the certificate. Look at its dates and at the clock of the node.
- *`error getting node "node-1": node "node-1" not found`.* Somebody or something deleted the Node object: a person, a node autoscaler, or a cloud controller that could not find the machine. **A running kubelet does not create it again.** It registers only once per start. The Pods on the machine are removed from the API after 40 to 80 s, and the kubelet then stops their containers. Find out who deleted the object, then restart the kubelet.

**The kubelet process hangs.** `http://127.0.0.1:10248/healthz` answers `ok` as long as the process can serve HTTP. It does not test the main loop. The check `syncloop` is only in `/healthz` on port 10250.

**The clock is wrong.** A node whose clock is far off sees valid certificates as `expired or not yet valid`, and its log times lead you to the wrong place. `timedatectl` shows whether the clock is synchronised. The node's Lease is not affected, because the controller measures with its own clock.

### Pressure is not NotReady

| Condition | Reason when `True` | Effect |
|---|---|---|
| `MemoryPressure` | `KubeletHasInsufficientMemory` | Pods are evicted. Best-effort Pods are not placed here |
| `DiskPressure` | `KubeletHasDiskPressure` | Images and Pods are removed. The kubelet refuses nearly all new Pods |
| `PIDPressure` | `KubeletHasInsufficientPID` | Process IDs run out. Only with a configured threshold |

A node with one of these conditions stays `Ready`. It gets a `NoSchedule` taint. But a resource that is *really* used up can break the parts below: a full disk stops containerd and etcd from writing, and a node without memory answers so slowly that `PLEG` fails. So with `NotReady` and a disk at 100%, repair the disk first. The thresholds and the exact order of eviction are in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

On a full disk, look for the owner before you delete anything:

```bash
df -h; df -i                       # space and inodes
crictl imagefsinfo                 # what the runtime counts as images
du -xsh /var/log/pods /var/lib/kubelet/pods /var/lib/containerd
```

Never delete files under `/var/lib/containerd` by hand. The runtime's database would no longer fit the disk.

### Many nodes at once

If many nodes become `Unknown` in the same minute, the nodes are not the problem. In order of likelihood:

1. The load balancer or the DNS name of the API endpoint. Workers use it. In a kubeadm cluster, the kubelets of control plane nodes talk to their own API server. So **workers `NotReady` and control plane nodes `Ready`** points to the endpoint.
2. The API servers were overloaded, or down for long enough, and a leader now judges the nodes.
3. A webhook that matches `leases` and does not answer.
4. A kubelet configuration or a removed feature gate that was rolled out to all nodes.
5. Certificates that were issued on the same day and are not renewed.

You have about 5 minutes until Pods are deleted. The controller reduces the rate when at least 3 nodes and 55% of a zone are not ready, and stops for zones of up to 50 nodes as long as they are not failing completely. Nodes that were marked before that point are not protected.

## Pods stuck on a dead node

A dead node leaves Pods in `Terminating`, because only its kubelet can confirm that the containers have stopped. The control plane does not guess. A Deployment gets replacements anyway. A StatefulSet does not, because the name of the old Pod is still in use, and neither does anything that needs a volume attached to the dead node.

| Evidence | Meaning |
|---|---|
| Pod with `deletionTimestamp`, node `Unknown` | Waiting for the kubelet |
| New Pod in `ContainerCreating`, event `FailedAttachVolume` with `Waiting for detach for volume ... Volume is already used by pod(s) ...` | The old Pod still claims the volume. No timer runs |
| The same event with `Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` | The Pod object is gone, and the detach has not happened yet |
| `kubectl get volumeattachments` shows the old node | The same, from the side of the storage |

There is **one question to answer before any action: is the machine really off?** If it only lost its network, its processes may still write to the volume. Two writers can destroy the data.

| You know that | Action | The volume is free after about |
|---|---|---|
| The machine will return soon | Wait, or repair it. The kubelet finishes the work | |
| It is off, and it may return later | Set the taint `node.kubernetes.io/out-of-service` with the effect `NoExecute` on the Node. **Remove it after the node is back** | 0 to 20 s, then the detach |
| It is off for good | Delete the Node object | 40 to 80 s, then the detach |
| You do not know | First cut its power, its network or its access to the storage | |

> [!danger] A forced deletion proves nothing
> `kubectl delete pod NAME --force` removes the object without asking the node. The containers may still run. For a StatefulSet this can create two Pods with the same identity. It also does not free the volume at once: the forced detach follows after 6 minutes.

The complete timing for both kinds of workload is in [[05 - Node Lifecycle, Heartbeats and Failure Handling]], the volume side in [[03 - CSI and How Storage Drivers Work]], and the consequences for databases in [[06 - Running Stateful Workloads]].

## Certificates expired

Expiry has a typical pattern: nothing was changed, and something stopped at a round distance from the last installation, upgrade or renewal. kubeadm's certificates are valid for one year. An upgrade renews them, so clusters that are upgraded regularly never see this.

| What stopped | Certificate | Distinctive sign |
|---|---|---|
| `kubectl` for one person, 401 | The one in the kubeconfig | Others still work |
| Every client: `certificate has expired` | `apiserver.crt` | The API server itself runs without a complaint |
| API servers restart, etcd looks healthy | `apiserver-etcd-client.crt` or `etcd/server.crt` | kubeadm's etcd probes use plain HTTP, so an etcd with expired certificates stays green |
| Only `kubectl logs` and `exec`, 401 | `apiserver-kubelet-client.crt` | Everything else works |
| Only `kubectl top` and other aggregated APIs | `front-proxy-client.crt` | Several APIServices fail at the same time |
| Nothing is reconciled | `controller-manager.conf` | `1/1 Running`, old Lease |
| Nothing is scheduled | `scheduler.conf` | `0/1 Running` after its restart, old Lease |
| One node | `kubelet-client-current.pem` | The kubelet logs `The currently active client certificate has expired and the server is responsive, exiting.` |
| Everything together | A CA | Leaf certificates may still be valid |

**The order in which you notice them.** If all certificates were created together, `apiserver.crt` expires with the others, and then every client fails with `certificate has expired` before anybody asks about controllers. The silent cases (`controller-manager.conf`, `scheduler.conf`) appear when somebody renewed only some of the files. A component reads the certificate in its kubeconfig when it starts. So if the file *was* renewed and only the restart was forgotten, the leader heals itself with its one exit, but a standby keeps the old certificate (derived).

Three rules help with reading TLS errors:

- **The side that complains is the side that checked.** An `x509` error in the log of the API server, after `Unable to authenticate the request`, is about a *client's* certificate.
- `remote error: tls: ...` means that the *other* side rejected *your* certificate.
- "Expired" and "not yet valid" are one message. Compare the clocks before you issue anything.

`kubeadm certs check-expiration` lists the files of the node on which it runs. After `kubeadm certs renew`, the running processes still use the old certificates. Restart the control plane Pods, and repeat both steps on every control plane node. The full decision table and the repair of a kubelet are in [[03 - Cluster PKI and Certificates]].

## Admission webhook outage

An admission webhook is a program that the API server asks before it stores an object. If it cannot be reached and its `failurePolicy` is `Fail` (the default), the request fails with 500:

```text
Error from server (InternalError): error when creating "web.yaml": Internal error occurred: failed calling webhook "check.policy.example.com": failed to call webhook: Post "https://policy-webhook.policy-system.svc:443/validate?timeout=10s": context deadline exceeded
```

(Assembled from the format strings in the source, for illustration.) Read it from the end:

| End of the message | Cause |
|---|---|
| `connect: connection refused` | The Service has no ready Pod, or the Pod does not listen. By default the API server uses the cluster IP, and kube-proxy rejects connections to a Service without endpoints |
| `context deadline exceeded` | Too slow, or packets are dropped between the control plane and the Pod: firewall, NetworkPolicy, network plugin |
| `x509: ...` | The certificate of the webhook expired, or its CA in `caBundle` is old |
| `service "..." not found` | The program was uninstalled, and its configuration was left behind |

The user often does not see this message, because a controller sends the request. Then look at the events of the ReplicaSet, or in the API server log for `Failed calling webhook, failing closed`.

**What else breaks** depends on what the webhook matches. Matching `pods` stops every new Pod in the cluster. Matching `leases` takes the node heartbeats and the leader elections with it. Matching `delete` makes namespaces and Pods hang.

### The deadlock and the way out

A deadlock exists when the webhook must approve its own Pods, or those of the network plugin or DNS that it needs. It appears only when all copies are lost at once, for example after a full restart. Waiting never helps.

1. **Name it.** The message contains the name of the webhook. Find its configuration with `kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations`.
2. **Save it.** `kubectl get validatingwebhookconfiguration NAME -o yaml > saved.yaml`.
3. **Stop what would restore it**, such as a GitOps tool or the policy engine's own controller.
4. **Delete the configuration, or set its `failurePolicy` to `Ignore`.** This always reaches the API server, because webhooks are never called for objects that configure admission (`IsExemptAdmissionConfigurationResource`).
5. **Let the Pods start**, and check that the webhook answers.
6. **Restore the configuration.** Then look for objects that were created without the check.

> [!warning] Between step 4 and step 6 the rule does not exist
> If the webhook is a security control, everything created in this time was not checked. Keep the window short, tell the people responsible, and audit afterwards. Do not delete the configurations of *all* webhooks because one of them fails.

The design that avoids this (exclude the own namespace and `kube-system`, several copies, short timeouts, CEL policies inside the API server) is in [[05 - Admission Control, Webhooks and CEL Policies]].

## API overload

Overload looks different from an outage: health checks are good, and some clients get 429 or wait. The mechanism behind it is API Priority and Fairness, which divides the server's capacity into **priority levels** and queues.

First find out which 429 you have:

| Body (visible with `-v=8`) | Source |
|---|---|
| `Too many requests, please try again later.` with the headers `X-Kubernetes-PF-PriorityLevel-UID` and `X-Kubernetes-PF-FlowSchema-UID` | Priority and fairness |
| `storage is (re)initializing` | A watch cache is loading after a start or an etcd problem. Not overload |
| `Cannot evict pod as it would violate the pod's disruption budget.` | A PodDisruptionBudget. Not overload |
| `The apiserver is shutting down, please try again later.` | A server that stops, only with `--shutdown-send-retry-after` |

client-go repeats a 429 with a `Retry-After` header up to 10 times. So users first notice slowness, not errors.

Then find the level, then the client:

```text
# which level rejects, and why (queue-full, time-out, concurrency-limit)
sum by (instance, priority_level, flow_schema, reason) (rate(apiserver_flowcontrol_rejected_requests_total[5m]))
```

```bash
kubectl get --raw /debug/api_priority_and_fairness/dump_priority_levels
kubectl get --raw '/debug/api_priority_and_fairness/dump_requests?includeRequestDetails=1'
```

| Result | Reading |
|---|---|
| One level rejects, others are idle | One hot client. The protection works. Find the user in the request dump or in the audit log |
| All levels wait at once | The server or etcd is slow, so each request holds its place longer. Repair that first |
| One API server rejects, others are idle | Connections are distributed unevenly |
| Many seats, few requests | Expensive lists. Look for clients that list everything without `limit` |

A hot client is usually an agent on every node, a controller in an endless loop, or a script. The best repair is in the client. As first aid, give it a level of its own, so that it can only hurt itself ([[04 - API Priority and Fairness]]). Raising the global limits during an overload often makes it worse, because etcd or the memory was the real limit.

## Namespace or CRD stuck terminating

A namespace disappears only when the namespace controller has found and removed everything in it. Its conditions tell you what blocks. They are easy to misread, because `True` means a problem:

```bash
kubectl get namespace shop -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}: {.message}{"\n"}{end}'
```

| Condition with `True` | Reason | Meaning | Repair |
|---|---|---|---|
| `NamespaceDeletionDiscoveryFailure` | `DiscoveryFailed` | An aggregated API does not answer. **Every** namespace deletion in the cluster is blocked | Repair the API, or delete its leftover APIService |
| `NamespaceContentRemaining` | `SomeResourcesRemain` | Objects are left. The message lists types and numbers | Next row |
| `NamespaceFinalizersRemaining` | `SomeFinalizersRemain` | Those objects have finalizers. The message names them | Repair the controller that owns the finalizer |
| `NamespaceDeletionContentFailure` | `ContentDeletionFailed` | A delete request failed, or a Pod has not ended in time | Webhook, or a dead node |
| `NamespaceDeletionGroupVersionParsingFailure` | `GroupVersionParsingFailed` | Rare: an API with an invalid version name | The faulty extension |
| None is `True` | | A Pod is left, or the controller does not run | List the Pods, then check the Lease of the controller manager |

A **CRD** (CustomResourceDefinition) behaves in the same way with its instances. Its condition is `Terminating`, with the reason `InstanceDeletionInProgress`, `InstanceDeletionFailed` or `InstanceDeletionCheck`. The last one, with the message `could not confirm zero CustomResources remaining: ...`, means that an instance still exists after a minute, nearly always because of a finalizer. The usual story: the operator was uninstalled before its objects were deleted.

The repair is to bring the responsible controller back and let it finish. If it was installed in the terminating namespace, install it somewhere else, because no new Pod can be created there. How to remove a finalizer safely, and what is lost with each one, is in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

### Garbage collector and quota with a broken aggregated API

People often blame a dead aggregated API for objects that are not collected or quotas that do not go down. In v1.38 its effect on these two controllers is smaller than on namespaces (derived from `Sync` in `pkg/controller/garbagecollector/garbagecollector.go` and `pkg/controller/resourcequota/resource_quota_controller.go`):

| Controller | With an API group that does not answer | Log line |
|---|---|---|
| Garbage collector | Continues with all other groups. An object whose *owner* is in the failed group is not deleted | `failed to discover some groups` |
| Resource quota | Continues with the groups it can see and those it already watched | `Error during resource discovery` |
| Quota, when the list of APIs changes while one of its watches cannot start | The workers pause for up to 30 s for each change | `Timed out waiting for quota monitor sync` |
| Namespace controller | **Blocks every deletion** | Condition `NamespaceDeletionDiscoveryFailure` |

So if nothing at all is collected, look for a missing leader first. If quotas are only wrong for minutes, wait for the regular recalculation. If one type is never collected, check whether its CRD has a broken conversion webhook, since then its objects cannot be listed.

## Key service outage

With encryption at rest through KMS v2, the API server uses a key management service (KMS) through a plugin on the same machine. Its outage has a signature that nothing else has:

- **All** API servers become not ready together, `/livez` stays good, and etcd is healthy.
- `/readyz?verbose` shows `[-]kms-providers failed: reason withheld`. With a provider file that uses KMS v1 too and no automatic reload, the checks are named `kms-provider-0` and so on.
- Reading Secrets still works. Creating or changing them fails after about 3 minutes, with a text that contains `encryptedDEKSource with keyID hash ... expired at ...`.
- If the load balancer asks `/readyz`, it removes every server, and the outage looks like a complete one from outside.

> [!danger] Do not restart anything on the control plane during a KMS outage
> - **API servers.** The running processes keep the keys in memory and can still decrypt. A new process cannot, until the key service is back. Then no Secret can be read at all.
> - **The controller manager.** A new leader waits for `/healthz` of the API server, which contains the KMS check, and exits after 10 s. A leader that already works is not affected (derived from `CreateControllerContext` and `WaitForAPIServer`).

Repair in this order: the plugin's process and socket on each machine, the network path to the service, the plugin's credential, the key itself. If the load balancer has removed everything, reach one API server directly. Its answers are fine for all that is not a write to an encrypted type. The details are in [[08 - Secrets Management and Encryption at Rest]].

## DNS fails in the whole cluster

If names fail in every namespace but connections to IP addresses work, the cluster has a DNS problem that hits all workloads. Two checks tell you whether it is a *cluster* fault or a network fault:

1. Are the CoreDNS Pods `Ready`, and does the EndpointSlice of the Service `kube-dns` in `kube-system` contain them? CoreDNS that is `Pending` on a new cluster waits for a node that is `Ready`, so the network plugin is the cause.
2. Does the lookup fail from one node only, or from all? One node points to its kube-proxy or its network plugin.

Everything beyond this, from the resolver file in the Pod to the packet on the wire, is in [[05 - Troubleshooting Cluster Networking]]. How cluster DNS works is in [[07 - Cluster DNS and Service Discovery]].

## After an upgrade

| Symptom | Cause | Check and repair |
|---|---|---|
| kubeadm said that a component was upgraded successfully, but it does not work | kubeadm waits for a new mirror Pod and the phase `Running`. It does not ask the health endpoints. A container in a crash loop can satisfy both | Look at the restart count and the log of the component on **each** upgraded node |
| `unrecognized feature gate: NAME` | The gate was removed. 30 gates disappeared between v1.37 and v1.38, among them `NodeSwap` and `InPlacePodVerticalScaling` | Remove it from the manifest **and** from `kubeadm-config` or `kubelet-config`, or the next upgrade brings it back |
| `cannot set feature gate NAME to false, feature is locked to true` | The feature can no longer be turned off | The same |
| `no matches for kind "..." in version "..."` | The API version is not served any more, for example `resource.k8s.io/v1beta1` in v1.38 | Change the manifest. Look for clients in `apiserver_requested_deprecated_apis` before the *next* upgrade |
| One add-on fails, the core is healthy | It uses a removed API or does not support this version | Its log, then its support table |
| Pods stay `Pending`, although two of three schedulers "were fine" during the upgrade | The fault was present since the first node, and hidden by the old copies on the others | The scheduler's log on the first node |
| A node is `NotReady` after its kubelet was upgraded | A removed gate or flag in the kubelet's configuration, or a runtime that is too old | The kubelet journal |
| Settings are gone | Only the manifest file was edited, not `kubeadm-config` | Put them into the right place |

Because the faults of the first node are hidden by the others, check after **each** control plane node, not at the end. The method is in [[06 - Upgrades, Version Skew and API Deprecations]].

## Tools on the node

### crictl and what it talks to

`crictl` speaks CRI, the same protocol as the kubelet, and connects to the runtime's socket. It asks neither the kubelet nor the API server. That is why it works when both are down, and why it shows no desired state, only what exists on this machine.

Give it the socket. Without one it tries a list of known paths, which is slow. It is set in `/etc/crictl.yaml` or with a flag:

```bash
crictl --runtime-endpoint unix:///run/containerd/containerd.sock ps -a
```

| Command | Use |
|---|---|
| `crictl info` | Does the runtime answer? Conditions `RuntimeReady` and `NetworkReady` |
| `crictl pods` | Pod sandboxes with their state and attempt |
| `crictl ps -a` | Containers, also the stopped ones |
| `crictl logs <id>`, `crictl inspect <id>` | Log, exit code, reason, mounts |
| `crictl imagefsinfo` | Disk used by images |

`crictl` can also stop and remove containers and sandboxes. On a kubelet-managed node this is a restart at best: the kubelet sees the change and starts them again. Do not create Pods with it, because neither the kubelet nor the API knows about them.

### The journal

The kubelet and the runtime are systemd services, so their logs are in the journal, not under `/var/log/pods`.

```bash
journalctl -u kubelet --since "10:00" --until "10:15"
journalctl -u kubelet -b -1                 # the boot before this one
journalctl -u containerd -p warning
journalctl -k                               # kernel: OOM kills, disk errors, network cards
```

If you cannot log in, the kubelet can serve its own journal with the node log query. It needs `enableSystemLogQuery: true` in the kubelet's configuration, a working kubelet and a working API server ([[01 - Logging]]):

```bash
kubectl get --raw "/api/v1/nodes/node-1/proxy/logs/?query=kubelet"
```

### The kubelet's own endpoints

| Address | Needs | Tells you |
|---|---|---|
| `http://127.0.0.1:10248/healthz` | Access to the machine | The process can serve HTTP. Nothing more |
| `https://NODE:10250/healthz?verbose` | A credential with rights on `nodes/healthz` | `ping`, `log`, `syncloop` and others |
| `https://NODE:10250/configz` | `nodes/configz` | The configuration in force, after all drop-ins and flags |
| `https://NODE:10250/pods` | `nodes/pods` | What the kubelet believes it should run |

Through the API server the same paths are below `/api/v1/nodes/NODE/proxy/`. That way needs `nodes/proxy`, and this right is powerful: it also permits running commands in containers.

### A node debug pod, and its limits

`kubectl debug node/node-1 -it --image=IMAGE --profile=sysadmin` creates a Pod on the node with the host's PID, network and IPC namespaces and the host's root filesystem at `/host`. Without the profile the container is not privileged, and `chroot /host` fails (**Documented**: Debugging Kubernetes Nodes With Kubectl).

From the way the Pod is built (`staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go`) follows when it works (derived):

| Situation | Works? | Why |
|---|---|---|
| Node cordoned or tainted | Yes | `nodeName` is set, so the scheduler is not involved, and the Pod tolerates every taint |
| Scheduler down | Yes | The same |
| Network plugin broken, `cni plugin not initialized` | Yes, if the image can be pulled | A Pod in the host network needs no CNI |
| Kubelet or runtime down | **No** | They would have to start it |
| `DiskPressure` on the node | **No** | The kubelet refuses every Pod that is not critical |
| API server down | **No** | `kubectl` needs it |
| Pod Security level Baseline or Restricted in the namespace | **No** | Host namespaces and `hostPath` are forbidden there |

So it helps with a node that is *half* broken. For a node that is `Unknown` you need SSH or a console. Use an image that is already in your registry, and delete the Pod afterwards. It does not disappear by itself, and with `sysadmin` it is a door to the node.

## Common wrong turns

These actions are popular because they sometimes helped somebody. Each can make the situation worse.

| Action | Why it is tempting | What it really does | Better |
|---|---|---|---|
| Restarting everything at once | It feels like progress | Destroys the evidence. Three API servers with cold caches start together and load etcd at the worst moment | One copy, after you have saved its log |
| Restarting API servers during a KMS outage | They are "not ready" | They lose the keys in memory, and no Secret can be read any more | Repair the key service |
| Deleting the Lease to force a failover | Nobody seems to lead | A new leader can start at once, while the old one works on for up to 12 s: two leaders. If the leader is healthy, nothing is gained. If nobody can log in, a missing Lease does not help either | Stop the process that hangs. Repair the credential |
| `kubeadm reset` to "clean" a broken control plane node | It fixed a failed `init` once | Empties the etcd data directory **even if removing the member failed**. With a lost quorum this can delete the last good copy. It also empties `/var/lib/etcd` on a node without a local etcd manifest | Copy the data directory first. Use `reset` only on a node that you want to leave the cluster |
| Removing finalizers by hand | The object disappears at once | The clean-up never happens: disks, load balancers and DNS records remain. On a namespace, the content stays in etcd | Repair the controller. Remove a key only when you have done its work yourself |
| Writing to the `finalize` path of a namespace | A script from the internet | The same. The objects can reappear when the name is used again | Read the conditions |
| Defragmenting all etcd members with one command | It is one command | A member cannot answer during its defragmentation, and `etcdctl` goes on to the next member after its 5 s timeout. With stacked etcd, two of three API servers then have no member that answers. If a third member is already down, nothing answers | One member per command, a long timeout, the leader last |
| `etcdctl alarm disarm` first | The writes must work again | The alarm returns within seconds, because the file is still full. It also clears a `CORRUPT` alarm that you may not have seen | `alarm list`, then compact, defragment, disarm |
| Restoring a snapshot because etcd has no leader | A backup exists | All changes since the snapshot are lost, although the data of the members was fine | Start the old members again |
| Adding an etcd member while one is dead | More members, more safety | The quorum grows before the new member works. etcd refuses with `unhealthy cluster` | Remove the dead member first |
| `kubectl delete pod --force` on a dead node | The Pod is gone | It is gone from the API only. A StatefulSet can get two Pods with one identity | Prove that the machine is off, then use the taint |
| Deleting the Node object of a machine that runs | "It will register again" | Its Pods are deleted, and the kubelet does not register again until it is restarted | Restart the kubelet |
| Deleting all webhook configurations | One of them blocks | Turns off security controls, and nobody has the originals | Only the one named in the error, saved first |
| Longer timeouts for etcd elections and Leases | The leader changes too often | Hides a slow disk, and makes each real failover slower | Measure the disk first |
| Deleting a static pod with `kubectl` to restart it | It works for other Pods | It removes only the mirror object. The container runs on | Move the manifest out of the directory and back, or stop the container with `crictl` |

## Worked examples

> [!info] These examples are illustrative
> They are built from the defaults and the source of v1.38.0 as cited in this file and in the linked files. Nothing was run on a cluster. Request times are left out.

### Example 1: a year after the installation

A cluster with three control plane nodes was installed on 3 March. In February somebody renewed the files under `/etc/kubernetes/pki` one by one, restarted the API servers and etcd, and forgot `scheduler.conf` and `controller-manager.conf`. On 3 March at 10:00:00 their certificates expire.

| Time | What happens | What you can see |
|---|---|---|
| 10:00:00 to 10:00:02 | The leading controller manager renews its Lease every 2 s. The first attempt after the expiry gets 401 | Nothing |
| up to 10:00:12 | It repeats the attempt for 10 s, then exits with `leaderelection lost/stopped`. The scheduler does the same | Two restarts |
| 10:00:15 and later | The Leases expire. The standbys try to take over with certificates of the same age, and get 401 too | `renewTime` stands still at 10:00:00 |
| 10:05 | Somebody scales `web` from 3 to 5 | `kubectl scale` reports success. No new Pod |
| 14:00 | A node fails | It stays `Ready`, because nobody judges it. Its Pods are not replaced |

The path to the cause: writes work, so the API and etcd are fine. Nothing follows, so look at the Leases. Both are hours old. All six Pods are `Running`, and only the scheduler Pod that restarted shows `0/1`. The controller manager's log repeats `Error retrieving lease lock` with `Unauthorized`. `kubeadm certs check-expiration` on each node names the two files. After the renewal, the components are restarted on every node, and the first one leads after at most about 20 s: it must see the old Lease unchanged for 15 s, and tries every 2 to 4.4 s.

The lesson is in the last row of the table. The outage of 10:00 was harmless. It became an incident when a second thing failed.

### Example 2: all workers are NotReady

Nine nodes: three for the control plane, six workers, all in one zone. At 0 s the load balancer in front of the API servers fails.

1. The kubelets of the workers use the load balancer. Their Lease renewals fail. The kubelets on the control plane nodes use their local API server and continue.
2. At 40 to 60 s the controller manager, which also uses a local API server, marks the workers `Unknown`.
3. The part of the zone that is not ready is 6 of 9, or 67%. This is above 55%, at least 3 nodes are affected, and the zone has no more than 50 nodes. So the controller stops adding `NoExecute` taints. The first one or two workers can still get the taint, because at that moment fewer than 3 nodes were missing. Their Pods would be deleted at 340 to 360 s.
4. `kubectl` from outside fails as well, with `EOF`, a timeout or a refusal, depending on what is left of the load balancer. On a control plane node it works with an address of a local API server.

The pattern "workers `Unknown`, control plane `Ready`, applications work" is enough to name the load balancer. Nothing on the workers needs a repair. When the endpoint returns, the kubelets renew within seconds, and the taints disappear.

### Example 3: etcd reaches its space limit

A controller in a loop writes large objects. At 0 s the database file of one member reaches the quota.

| Time | Layer | Effect |
|---|---|---|
| 0 s | etcd | One member raises `NOSPACE`, and it applies to all members |
| 0 s | API server | Creates and updates fail with 500: `Error from server: etcdserver: mvcc: database space exceeded`. Reads work. All health checks are good |
| up to 12 s | Controller manager, scheduler | They cannot renew their Leases and exit. After the restart they log `Failed to update lease` |
| from 10 s | Kubelets | Lease renewals fail. Nobody is left to judge the nodes, so they stay `Ready` in the API |
| any time | User | `kubectl delete pod` fails too, because marking a Pod for deletion is a write |
| after the repair | All | A controller manager that has watched the old Lease for longer than 15 s takes over within one retry of at most 4.4 s. The new leader gives every node a fresh grace period of 50 s. The kubelets renew every 10 s, so no node is marked |

If you look only at the health endpoints, everything is green. The error text names the cause in the first minute.

### Example 4: six messages, six layers

| Message | Reasoning | Layer |
|---|---|---|
| `Unable to connect to the server: dial tcp 192.0.2.10:6443: i/o timeout` | No answer at all, on the address of the load balancer | Network, firewall or the load balancer machine |
| `The connection to the server 192.0.2.11:6443 was refused - ...` | The machine lives, the port is closed. The address is a node, not the load balancer | API server process on `cp-1` |
| `Error from server (ServiceUnavailable): the server is currently unable to handle the request (get nodes.metrics.k8s.io)` | An API server answered. The resource belongs to an aggregated API | The metrics server |
| `Error from server: etcdserver: request timed out` | The API server passed on the text of etcd | etcd: quorum or disk |
| `Error from server (Forbidden): nodes is forbidden: User "system:anonymous" cannot list resource "nodes" ...` | The server works. It received no credential | The kubeconfig |
| `container runtime network not ready: ... cni plugin not initialized` in a Node condition | The kubelet and the runtime both work | The network plugin on that node |

## Good practice

**Documented:**

- Run several control plane nodes and an etcd cluster with an odd number of members, and replace failed members immediately (Troubleshooting Clusters, Operating etcd clusters).
- Use the status code of `/livez` and `/readyz` for machines, and `?verbose` only for people (Kubernetes API health endpoints).
- Defragment etcd as rarely as possible, and one member at a time (Operating etcd clusters, etcd Maintenance).
- Confirm that a machine is off before you set the out-of-service taint, and remove the taint afterwards (Node Shutdowns).
- Exclude the webhook's own namespace and `kube-system` from webhooks (Admission Webhook Good Practices).

**Rule of thumb:**

- **Prepare for a day without the API.** Keep the addresses of all API servers, a way into each machine, `etcdctl` and `etcdutl` in the right version, and the certificate paths in a place that does not depend on the cluster. Test: stop the API servers of a test cluster and follow your own notes.
- **Alert on the silent faults**: age of the Leases of both leaders, certificates with less than 30 days left, APIServices that are not available, the etcd file size against the quota, failed calls to webhooks. None of them makes a Pod look broken. Test: cause each one in a test cluster and wait for the alert. The metric names are in [[02 - Metrics and Monitoring]].
- **Write down times.** "First error at 10:00:12" together with the timers in this series often names the mechanism.
- **Change one thing, then look.** Two repairs at once teach you nothing, and you will have to know which one to keep.
- **Ship the logs of the control plane and the kubelet off the machine.** The machine you need them from is the one that died.
- **After the incident, ask why the fault was silent**, not only why it happened.

## Failure modes

A short index of the layers. Details are in the sections above.

| Symptom | Cause | Fix |
|---|---|---|
| Connection refused | API server process down | Its container log on the machine |
| Timeout | Packets lost, machine off | Test each hop, starting from the client |
| `EOF` or TLS handshake timeout | Load balancer without a healthy server | Its target list against `/readyz` of each server |
| API server exits after 20 s, again and again | etcd unreachable from this machine | The local etcd member, its certificate |
| Writes fail, reads work, health is green | Space alarm in etcd | Compact, defragment one by one, disarm, remove the cause |
| All API servers not ready, etcd healthy | KMS outage | Repair the key service. No restarts |
| Components `Running`, nothing happens | Nobody leads: expired or rejected credential | Renew the kubeconfig, restart on every node |
| Components restart at the same second | Slow API server or etcd | Find the slow part |
| Node `Ready: False` | The message names it: runtime, PLEG, CNI | Repair that part |
| Node `Ready: Unknown` | Kubelet, machine or path | The journal on the machine |
| Kubelet repeats `node "..." not found` | The Node object was deleted | Find out by whom, then restart the kubelet |
| `Terminating` for hours | Dead node or finalizer | Prove that the machine is off, or repair the controller |
| `failed calling webhook` | The webhook's server | Repair it, or delete its configuration for a short time |
| 429 for one client | It uses up its priority level | Repair the client, isolate it |
| Every namespace deletion hangs | A dead aggregated API | Repair or delete the APIService |
| New component version loops at start | Removed or locked feature gate | Remove it from the manifest and from the stored configuration |

## Debugging

### The first five minutes

```mermaid
flowchart TD
  S["Copy the exact error and the time"] --> A{"kubectl gets an answer?"}
  A -- "no" --> B["/readyz of each API server directly"]
  B -- "one is good" --> B1["Use it with --server. Repair the load balancer or the others"]
  B -- "none is good" --> B2["On a control plane node: crictl ps -a, etcd first"]
  A -- "yes" --> C["Leases, nodes, APIServices, webhooks"]
  C --> D{"What is old, False or missing?"}
  D --> E["The section for it"]
```

If the API answers, these examples give a complete first picture:

```bash
kubectl get --raw '/readyz?verbose' | grep -v '^\[+\]'
kubectl -n kube-system get lease kube-scheduler kube-controller-manager
kubectl get nodes
kubectl get apiservices | grep -v True
kubectl -n kube-system get pods -o wide
kubectl get events -A --sort-by=.metadata.creationTimestamp | tail -40
```

### Is the picture current?

An old status looks like a healthy one. Before you trust `Ready` or `1/1 Running`, check that somebody is still updating it: the node's Lease, the Lease of the controller manager, and the restart count. If no controller manager leads, every node condition in the API is only the last word of its kubelet.

### Which log explains it?

| Question | Log |
|---|---|
| Why was my request refused? | API server, `Unable to authenticate the request`, `Failed calling webhook`. The audit log |
| Why does the API server restart? | The previous container of `kube-apiserver`, then etcd, then the kubelet |
| Why is nothing repaired? | The controller manager on **every** node, not only on the last leader |
| Why is the node `NotReady`? | The condition's message, then the kubelet's journal, then the runtime's |
| Who deleted it? | Only the audit log ([[03 - Events, Audit Logs and Tracing]]) |

### Where the docs and the code differ

Differences about single mechanisms are listed in the files of those mechanisms. These concern the method here:

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Individual health checks | "Kubernetes API health endpoints" shows `curl -k https://localhost:6443/livez/etcd` without a credential | The default role `system:public-info-viewer` covers only `/livez`, `/readyz`, `/healthz` and `/version` (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`) | With RBAC you get 403. Use `kubectl get --raw` as an administrator |
| Names of the checks | The same page shows older names in its examples | See [[01 - The API Server Request Path]] | Read the names from your own server |
| Log files | "Troubleshooting Clusters" names `/var/log/kube-apiserver.log`, `/var/log/kubelet.log` and others, and mentions `journalctl` for systemd | kubeadm's static pods write to standard error, so the files are under `/var/log/pods` (`cmd/kubeadm/app/phases/controlplane/manifests.go` sets no log file) | Use `crictl logs` for control plane Pods and the journal for the kubelet |
| Containers of a failed `init` | "Troubleshooting kubeadm" checks them with `docker ps` and `docker logs` | The kubelet uses a CRI runtime. Docker shows its containers only with the separate cri-dockerd | Use `crictl` |
| Pods of a dead node | "Troubleshooting Clusters": they are "no longer running", because they are evicted after five minutes | They are marked for deletion after about 340 to 360 s and stay `Terminating` until the kubelet or a proof confirms the end (`pkg/controller/tainteviction`, `pkg/controller/podgc`) | Do not read `Terminating` as "stopped" |

## Checklist

**During an incident**

- [ ] I have the exact text, the time, and the name of the affected server or node.
- [ ] I checked the context and the address that `kubectl` uses.
- [ ] I asked each API server directly, not through the load balancer.
- [ ] I know the state of etcd: quorum, alarms, file size.
- [ ] I looked at the `renewTime` of both leader Leases.
- [ ] For a node, I read the message of the `Ready` condition before I logged in.
- [ ] I saved logs and objects before each restart or deletion.
- [ ] I know what the action does if my theory is wrong.
- [ ] For a dead node, somebody has confirmed that the machine is off.

**Before the next one**

- [ ] Certificates, Leases, APIServices, webhook failures and the etcd size have alerts.
- [ ] Every person on call can log in to the control plane machines without the cluster.
- [ ] Control plane and kubelet logs are stored outside the cluster.
- [ ] The runbook contains the way out of a webhook deadlock and the etcd space procedure.
- [ ] A restore of etcd has been tested.

## Try it yourself

Use a throwaway cluster that you can afford to break, with access to its machines.

1. **Lose the leader's credential.** Make the kubeconfig of the controller manager unusable, and restart it. Goal: find the fault only from the outside, starting with a Deployment that does not scale. Observe the Lease, the `READY` column and the log. Then do the same with the scheduler and compare.
2. **Two kinds of NotReady.** Stop the container runtime on one node and the kubelet on another. Goal: predict the status, reason and message of both `Ready` conditions, and how long each takes to appear.
3. **Build a deadlock.** Register a webhook with `failurePolicy: Fail` for the creation of all Pods, whose Service has no Pod. Goal: read the cause from the error text of a ReplicaSet, and get out without turning off any other webhook.
4. **Block every namespace.** Create an APIService that points to a Service that does not exist, and delete an empty namespace. Goal: find the reason in the conditions. Observe what else is affected and what is not.

## Sources

**Kubernetes documentation** (kubernetes.io)

- Troubleshooting Clusters: /docs/tasks/debug/debug-cluster/
- Troubleshooting kubectl: /docs/tasks/debug/debug-cluster/troubleshoot-kubectl/
- Debugging Kubernetes Nodes With Kubectl: /docs/tasks/debug/debug-cluster/kubectl-node-debug/
- Debugging Kubernetes nodes with crictl: /docs/tasks/debug/debug-cluster/crictl/
- Troubleshooting kubeadm: /docs/setup/production-environment/tools/kubeadm/troubleshooting-kubeadm/
- Kubernetes API health endpoints: /docs/reference/using-api/health-checks/
- Operating etcd clusters for Kubernetes: /docs/tasks/administer-cluster/configure-upgrade-etcd/
- Node Shutdowns: /docs/concepts/cluster-administration/node-shutdown/
- Admission Webhook Good Practices: /docs/concepts/cluster-administration/admission-webhooks-good-practices/
- Certificate Management with kubeadm: /docs/tasks/administer-cluster/kubeadm/kubeadm-certs/

**Source code**, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0

- Client errors: `staging/src/k8s.io/kubectl/pkg/cmd/util/helpers.go`, `staging/src/k8s.io/apimachinery/pkg/api/errors/errors.go`, `staging/src/k8s.io/client-go/rest/request.go`
- Health checks: `staging/src/k8s.io/apiserver/pkg/server/healthz/healthz.go`, `staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`, `staging/src/k8s.io/apiserver/pkg/server/options/encryptionconfig/config.go`
- Storage connection: `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`
- 429, 503, 504: `staging/src/k8s.io/apiserver/pkg/server/filters/`, `staging/src/k8s.io/apiserver/pkg/util/notfoundhandler/not_found_handler.go`, `staging/src/k8s.io/kube-aggregator/pkg/apiserver/handler_proxy.go`, `pkg/registry/core/pod/storage/eviction.go`
- Webhooks: `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/`, `staging/src/k8s.io/kube-aggregator/pkg/apiserver/resolvers.go`
- Leaders: `cmd/kube-controller-manager/app/controllermanager.go`, `cmd/kube-scheduler/app/server.go`, `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`, `staging/src/k8s.io/controller-manager/app/helper.go`
- Kubelet: `pkg/kubelet/runtime.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/kubelet/pleg/generic.go`, `pkg/kubelet/certificate/`, `pkg/kubelet/eviction/eviction_manager.go`, `cmd/kubelet/app/server.go`
- Controllers: `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/namespace/deletion/status_condition_utils.go`, `pkg/controller/garbagecollector/garbagecollector.go`, `pkg/controller/resourcequota/resource_quota_controller.go`, `pkg/controller/volume/attachdetach/reconciler/reconciler.go`
- CRD deletion: `staging/src/k8s.io/apiextensions-apiserver/pkg/controller/finalizer/crd_finalizer.go`
- kubeadm: `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/phases/etcd/local.go`, `cmd/kubeadm/app/util/staticpod/utils.go`
- Node debugging: `staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go`, `profiles.go`

**Other projects**

- The GitHub repository `etcd-io/etcd` at tag v3.7.3: `etcdctl/ctlv3/command/ep_command.go` and `printer_simple.go`, `server/etcdserver/api/etcdhttp/health.go`, `server/etcdserver/api/rafthttp/probing_status.go`, `api/v3rpc/rpctypes/error.go`, and etcd's Maintenance page (etcd.io/docs/v3.7/op-guide/maintenance/)
- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/status.go`
- The GitHub repository `kubernetes-sigs/cri-tools` at tag v1.38.0: `cmd/crictl/`

## Self-check questions

1. `kubectl` reports `connection refused` for the load balancer's address in one incident and `i/o timeout` in another. What does each prove?
2. The controller manager's Pod is `Running` and `1/1`, but Deployments do not scale. What do you look at first, and why does the Pod look healthy?
3. After the same fault, why does a scheduler Pod show `0/1`?
4. `/readyz` fails with `[-]kms-providers failed: reason withheld` on all API servers. Which two restarts must you avoid, and why?
5. All six workers are `Unknown`, all three control plane nodes are `Ready`, and the applications work. What is broken, and why are the control plane nodes not affected?
6. The kubelet logs that it cannot find `bootstrap-kubelet.conf`. Is that file the problem?
7. A namespace that contained only ConfigMaps stays `Terminating`, with `NamespaceDeletionDiscoveryFailure`. Why does an unrelated API block it?
8. etcd has three members, one is dead, and the space alarm is active. In which order do you act, and which popular command would stop the cluster?

> [!success]- Answers
> 1. Refused: a machine answered, and nothing listens on that port. The network works. Timeout: packets disappear, so the machine is off or something drops them. It says nothing about the API server.
> 2. The `renewTime` of its Lease. A copy that does not lead reports healthy at `/healthz`, and there is no other probe. The log then shows whether its credential is refused.
> 3. The scheduler fills its caches before it competes for the Lease, and its `/readyz` waits for them. Without a valid credential the caches never fill.
> 4. The API servers, because a new process cannot get the keys and then no Secret can be read. The controller manager, because a new leader needs a good `/healthz`, which contains the same check, and exits.
> 5. The load balancer or name of the API endpoint. The kubelets of control plane nodes in a kubeadm cluster use their local API server.
> 6. No. Its client certificate has expired, so it tries to bootstrap again with a file that is deleted after the first join. The line before names the expired certificate. It needs a new client certificate.
> 7. The namespace controller cannot know whether the unreachable group has objects in the namespace. It refuses to finish as long as discovery is incomplete.
> 8. The alarm first, because it stops all writes now, while the dead member only took away the reserve. Compact, defragment the two living members one after the other, check the sizes, disarm. Then remove the dead member, and add its replacement after that. Defragmenting with one command for all members can block both living members at the same time, and then no member answers.

**Next:** [[Kubernetes/10 Extending Kubernetes/_landing]]
