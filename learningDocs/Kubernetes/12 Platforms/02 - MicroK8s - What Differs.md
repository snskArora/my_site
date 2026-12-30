#kubernetes #platforms

# MicroK8s - What Differs

> [!abstract] What you will learn
> - Which Kubernetes version each MicroK8s channel provides today, and why the channel name decides how your cluster ages.
> - How one snap runs the whole control plane and the node agent in a single process, and what that does to restarts, logs and failures.
> - Where flags, certificates, kubeconfig files and runtime settings live, and which restart each change needs.
> - Which default flags differ from upstream and from kubeadm, including the one that switches authorization off.
> - What dqlite is, which etcd tools stop working, and what the built-in backup does and does not restore.
> - How many nodes give you high availability, which node holds a copy of the data, and what a second failure costs.
> - What each core add-on installs, and why an upgrade of MicroK8s does not upgrade it.
> - Which upstream assumptions fail here, and where MicroK8s fits.

## Summary

MicroK8s is Canonical's packaging of Kubernetes. The Kubernetes code is upstream, with small patches. The API, the workload kinds and `kubectl` behave as in the rest of this book. What differs is **how it is packaged, run, stored and updated**.

A **snap** is a package format for Linux. One file holds a program with everything it needs, and a daemon called **snapd** installs it, starts its services and updates it. MicroK8s is one snap. That single choice explains most of this file.

- **One process instead of many.** The API server, controller manager, scheduler, kubelet and kube-proxy run together in one service called kubelite. There are no static pods.
- **Another database.** The default datastore is **dqlite**, a replicated form of the SQLite database. A translator makes it look like etcd to the API server.
- **It updates itself.** snapd looks for a new revision four times a day and installs it. You must decide when that may happen.
- **Authorization is off by default.** Every authenticated client may do everything, pods included, until you run `microk8s enable rbac`.
- **Add-ons are scripts.** `microk8s enable <name>` applies a manifest or a Helm chart once. Nothing upgrades it later.

| Part of this book | Same as upstream | Different on MicroK8s |
|---|---|---|
| Workloads, API, `kubectl` | Everything built in | Events live 5 minutes, not 1 hour |
| Control plane | Same code | One process, flags in text files, port 16443 |
| Datastore | Same API semantics | dqlite, no etcd tools |
| Networking | Services, NetworkPolicy, CNI | Calico with VXLAN preinstalled, own address ranges |
| Storage | Claims, classes, CSI | No class by default, one simple add-on, other kubelet path |
| Security | RBAC, admission | RBAC and `NodeRestriction` off by default |
| Running clusters | Version skew policy | Snap channels, `microk8s join`, automatic refreshes |

> [!info] How to read the facts in this file
> The documentation and the Snap Store were read on **2026-12-28**, and parts of both again on **2026-12-29**. Source code is the GitHub repository `canonical/microk8s` at branch `1.37` (commit `de04007`, 2026-12-16), with `canonical/microk8s-core-addons` and `canonical/microk8s-community-addons` at their `1.37` branches (2026-12-16), `canonical/k8s-dqlite` v1.8.1 and `canonical/microk8s-cluster-agent` (commit `33e4ad0`). MicroK8s runs Kubernetes 1.37, so flags were checked against v1.37.4 where v1.38.0 could differ. "Derived from" marks something I read in code and not in the documentation. Nothing here was run.

## The snap: channels, confinement and refreshes

### Which channel has which Kubernetes

A **channel** is written `<track>/<risk>`. The track is a Kubernetes minor version, such as `1.37`. The risk is `stable`, `candidate`, `beta` or `edge`. The snap's version is the Kubernetes version it contains.

These are the revisions for amd64 on 2026-12-29. The arm64 versions were the same.

| Track | `stable` | `candidate` and `beta` | `edge` | In `stable` since |
|---|---|---|---|---|
| `1.35` | v1.35.6 | v1.35.6 | v1.35.12 | 2026-07-02 |
| `1.36` | v1.36.2 | v1.36.2 | v1.36.8 | 2026-06-30 |
| `1.37` | v1.37.4 | v1.37.4 | v1.37.4 | 2026-12-14 |
| `1.38` | no such track | | | |
| `latest` | v1.36.2 | v1.37.4 | v1.38.0 | 2026-06-24 |

Read three things from the table.

**There is no 1.38 channel yet.** The only place with v1.38.0 is `latest/edge`, published on 2026-12-16. That channel is for testing. The repository gained its 1.38 patches on 2026-12-08, so a track can be expected, but I found no date. For 1.37, the MicroK8s release on GitHub (2026-12-15) came 111 days after the upstream one (2026-08-26). For 1.36 it took 33 days (2026-04-22 to 2026-05-25). When a file in this book says "new in 1.38", MicroK8s does not have it in a stable channel.

**`latest` crosses minor versions.** It holds 1.36.2 today and will move to a later minor version one day, without asking you. A numbered track never does: its documentation promises only patch releases.

**A stable channel can be behind on patches.**

> [!warning] Compare the patch version, not only the track
> On 2026-12-29 `1.36/stable` held v1.36.2 and `1.35/stable` held v1.35.6, while upstream had released v1.36.8 and v1.35.12. Those upstream releases fix two vulnerabilities that the official Kubernetes CVE feed rates High: CVE-2026-126533 and CVE-2026-124275. v1.37.4 in `1.37/stable` contains the fixes. A held or lagging channel is a security decision. Compare `microk8s version` with the upstream patch releases every month.

**Documented:** name the channel at installation. The store metadata also names a "default track", which was `1.35` on 2026-12-28, while a store request without a channel was answered with `latest/stable`. An explicit channel removes the question:

```bash
sudo snap install microk8s --classic --channel=1.37/stable
```

### Classic or strict

**Confinement** is how much of the host a snap may touch.

| | Classic | Strict |
|---|---|---|
| Tracks | `1.37` | `1.37-strict` |
| Access | Like a normal package | Only through named permissions, called interfaces, enforced with AppArmor, seccomp and Linux namespaces |
| Installation | Needs `--classic` | No flag |
| Group for users | `microk8s` | `snap_microk8s` |
| Commands | Group members can run most of them | More of them need `sudo` |
| Does not work | | Workloads that need a shared mount with the host. The documentation names the add-ons `cilium`, `gpu` and `multus`. |

If a required interface is not connected, the strict snap reports itself as blocked and does not start (derived from `check_snap_interfaces` in `microk8s-resources/actions/common/utils.sh`). The rest of this file describes the classic snap.

### Automatic refreshes

A **refresh** replaces the installed revision with a newer one from the same channel. snapd checks four times a day and applies what it finds, with no notice to you.

What happens on the node:

```mermaid
sequenceDiagram
  participant D as snapd
  participant S as MicroK8s services
  participant H as Snap hooks
  participant K as API and pods
  D->>D: "Download the new revision"
  D->>S: "Stop the services"
  D->>D: "Copy the data directory to a new revision"
  D->>H: "Run post-refresh"
  D->>S: "Start the services"
  D->>H: "Run configure: adjust arguments, certificates"
  H->>S: "Restart kubelite if something changed"
  S->>K: "Restart pods that mount the snap's data, such as Calico"
```

The order of the snapd steps is simplified. The hooks and the last step are derived from `snap/hooks/` and `microk8s-resources/default-hooks/reconcile.d/10-pods-restart`. On a cluster with dqlite, the `configure` hook always ends with a kubelite restart, because it sets that flag whenever it finds the dqlite socket in the API server's arguments.

For the length of the refresh this node has no API server, no scheduler, no kubelet and no controller manager. On a single-node cluster, **the API is gone** for that time. Your containers are meant to keep running: the containerd service is declared with `stop-mode: sigterm`, so that only the main process is signalled. Do not build on that. The upgrade guide tells you to drain the node first.

Ways to control refreshes, all documented:

| Goal | Command | Know this |
|---|---|---|
| Hold MicroK8s for a time | `sudo snap refresh --hold=24h microk8s` | Without a duration the hold lasts forever |
| End the hold | `sudo snap refresh --unhold microk8s` | |
| Allow refreshes only in a window | `sudo snap set system refresh.timer=fri5,22:00-23:00` | Applies to **all** snaps on the machine |
| Delay all snaps | `sudo snap set system refresh.hold=<date>` | 90 days at most |
| Test a revision before the fleet gets it | A Snap Store Proxy | You release revisions to your machines yourself |

A hold does not block `sudo snap refresh microk8s`, because a refresh that names the snap always runs. That is what you want: hold the automatic ones, and refresh by hand, one node at a time.

> [!danger] A shared timer refreshes your nodes at the same time
> Nothing in MicroK8s coordinates refreshes between nodes. If three control plane nodes share one narrow window, they can restart together, and the datastore loses its majority for a while. Hold the snap on every node of a cluster and refresh one node after another. This follows from how snapd works per machine. It is my conclusion, not a sentence in the documentation.

## How the components run

### The services

| Service (`snap.microk8s.` + name) | What it is | Runs on |
|---|---|---|
| `daemon-kubelite` | API server, controller manager, scheduler, kube-proxy and kubelet | Every node. On worker nodes only kube-proxy and kubelet |
| `daemon-containerd` | The container runtime, v2.4.3 | Every node |
| `daemon-k8s-dqlite` | The datastore | Control plane nodes with the default datastore |
| `daemon-cluster-agent` | HTTPS service on port 25000 for joining and for remote changes | Every node |
| `daemon-apiserver-kicker` | A loop, every 5 s: reissue certificates after an address change, apply the CNI manifest, run hooks | Control plane nodes |
| `daemon-apiserver-proxy` | Local proxy to all API servers | Worker nodes |
| `daemon-etcd`, `daemon-flanneld` | etcd v3.6.15 and Flannel v0.28.10 | Only after `microk8s disable ha-cluster` |

Services that a node does not need are still installed. They look for a lock file and exit, so "inactive" is normal for them.

### kubelite: five components, one process

Since MicroK8s 1.21 a small extra program starts the usual components as threads of one process. It starts the API server first, waits up to 360 seconds until it answers, then starts the controller manager and the scheduler, then kube-proxy and the kubelet (derived from the patch `0000-Kubelite-integration.patch`).

The reason is size: one Go runtime and one copy of shared code need less memory than five. The documentation says that MicroK8s itself runs in about 540 MB. The price is **shared fate**:

- **Any restart is a restart of everything.** A changed scheduler flag also restarts the API server and the kubelet of that node.
- **Any fatal exit ends everything.** In the patch, each component's error calls `klog.Fatalf`, which ends the process. A controller manager that loses its Lease also exits, as upstream ([[02 - Leader Election and Leases]]). Upstream, that kills one container. Here it takes the API server and the kubelet with it, and systemd starts them again.
- **One log.** All five write to the same journal. Filter by the source file name in each line.

MicroK8s sets the leader election lease to 60 s and the renew deadline to 30 s, against 15 s and 10 s upstream. That makes a slow datastore less likely to cause such an exit (my reading of the purpose). The other side: if the node with the leading controller manager dies, another one takes over after about 60 seconds, not 15.

### No static pods

kubeadm runs the control plane as static pods ([[02 - Building a Cluster with kubeadm]]). MicroK8s sets no static pod directory. So:

- `kubectl get pods -n kube-system` shows no API server, no scheduler and no datastore.
- There is no `/etc/kubernetes/manifests`, and `kubeadm` commands do not apply.
- Logs come from the journal: `sudo journalctl -u snap.microk8s.daemon-kubelite`.
- Control plane nodes carry **no taint**, so your pods run on them.
- `kubectl get nodes` shows `<none>` under ROLES. The label is `node.kubernetes.io/microk8s-controlplane`, not `node-role.kubernetes.io/control-plane`. Charts that select or tolerate the upstream role find nothing.

### Where things live

`/var/snap/microk8s/current` is a link to the data of the running revision (`$SNAP_DATA`). `/var/snap/microk8s/common` is shared by all revisions (`$SNAP_COMMON`). `/snap/microk8s/current` holds the read-only programs.

| What | kubeadm cluster | MicroK8s |
|---|---|---|
| Component flags | `/etc/kubernetes/manifests`, `/var/lib/kubelet/config.yaml` | `/var/snap/microk8s/current/args/` (`kube-apiserver`, `kubelet`, `kube-proxy`, `kube-scheduler`, `kube-controller-manager`, ...) |
| Certificates and keys | `/etc/kubernetes/pki` | `/var/snap/microk8s/current/certs/` |
| Kubeconfig files | `/etc/kubernetes/*.conf` | `/var/snap/microk8s/current/credentials/` (`client.config` is the admin file) |
| Datastore | `/var/lib/etcd` | `/var/snap/microk8s/current/var/kubernetes/backend/` |
| Runtime socket | `/run/containerd/containerd.sock` | `/var/snap/microk8s/common/run/containerd.sock` |
| Runtime configuration | `/etc/containerd/config.toml` | `args/containerd-template.toml` |
| Registry settings | A directory you choose | `args/certs.d/<registry>/hosts.toml` |
| Images and layers | `/var/lib/containerd` | `/var/snap/microk8s/common/var/lib/containerd` |
| CNI configuration | `/etc/cni/net.d` | `args/cni-network/` |
| CNI programs | `/opt/cni/bin` | `/var/snap/microk8s/current/opt/cni/bin` |
| Kubelet directory | `/var/lib/kubelet` | `/var/snap/microk8s/common/var/lib/kubelet` |
| Add-on scripts | | `/var/snap/microk8s/common/addons/` |

At installation the snap links `/var/lib/kubelet`, `/etc/cni/net.d` and `/opt/cni/bin` to its own directories, but **only if those paths do not exist**. On a machine that once had another Kubernetes, the links are missing, and software with fixed upstream paths looks in the wrong place.

### Changing a flag

1. Edit the file in `args/`. One flag per line. Lines that begin with `#` are ignored.
2. Restart the service.
3. Repeat on every node that needs the change. **The files are local.** Only some commands, such as `microk8s enable`, spread a change to other nodes through the cluster agent.

| You changed | Restart | Effect on containers |
|---|---|---|
| Any of the five Kubernetes components | `sudo snap restart microk8s.daemon-kubelite` | They keep running |
| `k8s-dqlite` | `sudo snap restart microk8s.daemon-k8s-dqlite` | They keep running. This node's API server loses its datastore for a moment |
| `containerd`, `containerd-env`, `containerd-template.toml` | `sudo snap restart microk8s.daemon-containerd` | Meant to keep running |
| Everything, as most documentation pages show it | `microk8s stop`, then `microk8s start` | **All containers on the node are killed** |

The last row is derived from `microk8s-stop.wrapper`, which stops kubelite and then removes every container. It is a harder operation than its name suggests. **Rule of thumb:** restart the one service you changed. Drain the node before a full stop.

The files are templates for a shell-like format. `${SNAP_DATA}` and other variables are expanded, and quotes are removed. Edit `containerd-template.toml`, never `containerd.toml`: the second is written from the first at each start.

At every start a script also removes a list of flags that upstream has dropped, such as `--container-runtime`. The file `var/lock/no-arg-sanitisation` switches that off. A flag that is not on the list and no longer exists stops kubelite, and with it the whole node. Kubernetes 1.37 removed the kubelet flag `--containerd`, for example. The refresh removes it once, but a launch configuration that adds it again breaks the kubelet (1.37 release notes).

### Launch configurations

Since 1.27 a YAML file can set all of this at installation. MicroK8s reads the first file it finds, for example `/etc/microk8s.yaml`. The file applies to one node.

```yaml
version: 0.1.0
extraKubeAPIServerArgs:
  --authorization-mode: RBAC,Node
  --event-ttl: 1h
extraSANs:
  - k8s-api.example.com
addons:
  - name: dns
  - name: rbac
```

Your file **replaces** the built-in one. The built-in file enables the `dns` add-on, so name `dns` yourself, or the cluster starts without DNS.

## Default flags that differ

The MicroK8s column comes from `microk8s-resources/default-args/`, plus the arguments that `scripts/generate-cni.sh` adds at installation. "Upstream" means the component's own default. The kubeadm column is taken from kubeadm v1.38.0.

| Setting | MicroK8s 1.37 | Upstream | kubeadm | Why you care |
|---|---|---|---|---|
| **API server** | | | | |
| `--authorization-mode` | `AlwaysAllow` | `AlwaysAllow` | `Node,RBAC` | Any valid credential is an administrator |
| `--enable-admission-plugins` (in addition to the defaults) | `EventRateLimit` (one limit for the server: 5,000 per second, burst 20,000) | none | `NodeRestriction` | A node's credential is not limited to its own objects |
| `--anonymous-auth` | not set | `true` | not set | With `AlwaysAllow` the API server turns anonymous access off by itself. With RBAC it is on, as upstream |
| `--secure-port` | `16443` | `6443` | `6443` | Firewalls, kubeconfig files, scripts |
| `--service-cluster-ip-range` | `10.152.183.0/24` | must be set | `10.96.0.0/12` | About 250 Service addresses per cluster |
| `--service-node-port-range` | not set | `30000-32767` | not set | Same as upstream |
| `--event-ttl` | `5m` | `1h` | not set | Events disappear while you read them |
| `--service-account-issuer` | `https://kubernetes.default.svc` | must be set | `https://kubernetes.default.svc.cluster.local` | Token checks that compare the issuer |
| `--feature-gates` | `ListFromCacheSnapshot`, `SizeBasedListCostEstimate`, `DetectCacheInconsistency` all `false` | all on (beta) | not set | The snap calls them "misbehaving with dqlite". Some lists cost more |
| `--profiling` | `false` | `true` | not set | Stricter than upstream |
| `--kubelet-certificate-authority` | set | not set | not set | The API server verifies kubelets. Stricter than kubeadm |
| **Kubelet** | | | | |
| `--anonymous-auth` | `false` | `true` as a flag, `false` in a configuration file | `false` | |
| `--authorization-mode` | not set, so `AlwaysAllow` | `AlwaysAllow` as a flag, `Webhook` in a file | `Webhook` | Any client the kubelet authenticates may use its whole API |
| `--read-only-port` | `0` | `10255` as a flag | `0` | Closed |
| cgroup driver | not set in kubelet or containerd | `cgroupfs` | `systemd` | See below |
| `--eviction-hard` | memory 100Mi, `nodefs` 1Gi, `imagefs` 1Gi | memory 100Mi, `nodefs` 10%, `imagefs` 15%, inodes 5% | upstream defaults | Eviction starts much later, and nothing watches inodes |
| `--fail-swap-on` | `false` | `true` | not set | Starts on machines with swap |
| `--serialize-image-pulls` | `false` | `true` | not set | Images are pulled in parallel |
| certificate rotation | not set | off | on | The kubelet does not renew its certificate |
| **Controller manager and scheduler** | | | | |
| lease duration and renew deadline | `60s`, `30s` | `15s`, `10s` | not set | Slower takeover, fewer restarts |
| `--allocate-node-cidrs` | not set | `false` | `true` if you give a pod range | `spec.podCIDR` of a Node is empty. Calico manages addresses itself |
| **kube-proxy** | | | | |
| mode | not set | `iptables` on Linux | `iptables` | See [[05 - kube-proxy and the Service Data Plane]] |
| `--cluster-cidr` | `10.1.0.0/16` | not set | your pod range | The pod range of the whole cluster |

The kubelet runs from **flags only**, without a configuration file. That matters because several security defaults of the kubelet are weaker for flags than for a file. MicroK8s sets three of them itself (anonymous access, token authentication, read-only port), and leaves the authorization mode.

> [!danger] Every pod is a cluster administrator until you enable RBAC
> With `AlwaysAllow` an authenticated request is an allowed request. Each pod gets a service account token by default, so one compromised pod can read every Secret and create privileged pods. The documentation states the mode openly. Run `microk8s enable rbac` before the first workload, and test your charts with it: software that worked without RBAC may lack roles that nobody noticed.

`microk8s enable rbac` sets `--authorization-mode=RBAC,Node` on all control plane nodes and restarts the API servers. It does not add `NodeRestriction` and does not change the kubelet's authorization mode. The add-on `cis-hardening` does both, and also sets audit logging and `AlwaysPullImages`. It follows version 1.24 of the CIS benchmark and must be enabled on each node **before** it joins ([[12 - Cluster Hardening and Benchmarks]]).

**The cgroup driver.** The kubelet asks the runtime which driver to use. The containerd template does not set `SystemdCgroup`, so runc's option stays off and both use `cgroupfs` (derived from the template). The Kubernetes documentation recommends the `systemd` driver on machines where systemd manages cgroups, because two managers can become unstable under pressure. MicroK8s ships this combination and tests it, so I do not call it broken. Know it when you compare cgroup paths with [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

## The datastore: dqlite

### Architecture

```mermaid
flowchart LR
  A["API server (in kubelite)"] -- "etcd protocol, local unix socket" --> T["k8s-dqlite: translator"]
  T -- "SQL" --> D[("dqlite: SQLite + Raft")]
  D -- "Raft, TLS, port 19001" --> D2[("dqlite on node 2")]
  D -- "Raft, TLS, port 19001" --> D3[("dqlite on node 3")]
```

The API server can only speak to etcd ([[03 - Storage, Resource Versions and the Watch Cache]]). **k8s-dqlite** therefore implements the part of the etcd protocol that the API server uses, and turns each request into SQL. It began as a fork of **kine**, the translator that k3s uses. **dqlite** is SQLite, extended with the Raft consensus protocol ([[47 - State Replication, Consensus and Storage Protocols]]): a leader accepts writes, and a write counts when a majority of voters has it.

Each API server uses the k8s-dqlite on its own node. If that is not the leader, the request travels on to the leader.

Three things that etcd has and SQL lacks are rebuilt in the translator (documented in the repository's `docs/architecture.md`):

| Feature | How k8s-dqlite does it | Consequence |
|---|---|---|
| Watch | A loop reads new rows after each write, and at least once per second (derived) | One more moving part between a write and its event |
| Expiry of keys (Events, for example) | At start it loads the database, then follows all changes | The project calls this one of its main inefficiencies |
| Compaction | Every 5 minutes, by k8s-dqlite. The API server's own compaction request is answered but ignored (derived) | Nothing for you to configure |

It reports itself as etcd `3.5.13`, so that the API server uses watch progress notifications. That number is not a real etcd version.

### What etcd tools cannot do

k8s-dqlite calls its server "limited". It accepts the exact transactions that the API server sends. This table is derived from `pkg/limited/` and `pkg/endpoint/` at v1.8.1:

| etcd operation | Result with dqlite |
|---|---|
| `etcdctl snapshot save` | `snapshot is not supported` |
| `etcdctl defrag` | `defragment is not supported` |
| `etcdctl put`, `etcdctl del` | `put is not supported`, `delete is not supported` |
| `etcdctl get --keys-only` | `keysOnly is unsupported` |
| `etcdctl alarm list` | `alarm is not supported` |
| `etcdctl member list` | The membership service does not exist |
| `etcdutl` on the data files | They are not etcd files |

So the procedures in [[02 - etcd for Kubernetes - Data, Sizing and Operations]] do not apply. Neither do its metrics and alerts. k8s-dqlite has its own metrics endpoint, which is off by default (`--metrics`, address `127.0.0.1:9042`). There is no etcd space quota. k8s-dqlite checks for 10 MiB of free disk every 5 s, and its default action when space runs out is `none`. Watch the disk yourself.

### Consistency and performance

- **Writes** behave as with etcd: one leader, majority needed.
- **Reads can be stale in a rare case.** The dqlite documentation says that its transactions are serializable but not linearizable. A leader that was cut off can answer reads for up to one election timeout, "a few hundred milliseconds", before it notices. etcd confirms its leadership for a linearizable read ([[01 - etcd Internals - Raft, MVCC and bbolt]]).
- **The database is held in memory** and written to disk. Large clusters pay in RAM. The option `--disk-mode` exists, but the code says it "MUST NOT be used in production. Expect data loss."
- **Slow disks hurt.** The troubleshooting page names low disk performance as a cause of a slow or crashing API server and of unstable clusters, and shows the log line `Object stored in database` with a duration.

I found no published limits for nodes or objects, so I give none. Measure with your own load ([[08 - Scale Limits and Performance]]).

### Backup and restore

```bash
microk8s dbctl backup -o k8s-backup.tar.gz
microk8s dbctl restore k8s-backup.tar.gz
```

`dbctl` works on the default datastore only. The upgrade guide asks for a backup before every upgrade. How it works is derived from `scripts/wrappers/dbctl.py` and `pkg/migrator/` in k8s-dqlite: backup lists all keys and writes each key and value to a file. Restore writes them back, one by one, **into the running cluster**.

That differs from an etcd restore in ways that decide whether it helps you:

| Question | etcd snapshot restore | `microk8s dbctl restore` |
|---|---|---|
| Replaces the database? | Yes | No, it adds and overwrites |
| Objects created after the backup | Gone | **Still there** |
| Revisions | Must be raised by hand (`--bump-revision`) | Continue upwards, because each restore is a new write |
| Expiry times | Kept, leases are part of the snapshot | Lost. A restored Event has no expiry |
| One key fails | The restore fails | The error is logged and the restore goes on. Read the output |
| Cluster membership | Rebuilt | Not touched |

So `dbctl restore` is good for bringing back deleted objects, and for filling an **empty** new cluster. It is not a way to return to an exact earlier state.

The backup holds only the database. Save these beside it, encrypted, because a new cluster has other keys: `certs/`, `credentials/`, `args/` and any encryption configuration. Volume data is separate. Velero works as upstream ([[07 - Backup, Restore and Disaster Recovery]]).

### Using etcd instead

Two ways exist, and both are for **new** clusters:

1. **External etcd.** Remove `--etcd-servers` from the API server's arguments, add the addresses and certificates of your own etcd cluster, restart, and apply the CNI manifest again. The documentation highly discourages moving a running cluster. You get etcd's tools back and take over its operation.
2. **`microk8s disable ha-cluster --force`.** The node switches to a bundled single etcd and to Flannel. **It deletes everything in the cluster**, and other nodes can then join only as workers.

## Clusters and high availability

### Joining

```bash
microk8s add-node
microk8s join 192.0.2.11:25000/<token>/<fingerprint>
microk8s join 192.0.2.11:25000/<token>/<fingerprint> --worker
```

`add-node` runs on a member, `join` on the new machine. The new machine must be a fresh MicroK8s: what it held before is replaced. By default a token works once. `--token-ttl <seconds>` makes one that works repeatedly until it expires. The last part is the beginning of the certificate hash of the node you contact.

A joining **control plane** node receives the cluster's CA key, the service account signing key and the dqlite key (derived from the cluster agent's `v2/join`). A **worker** receives only signed certificates. Two rules follow: treat a join token like a root password, and run joins on a network that you trust. Every control plane node can act as the cluster's certificate authority.

The documentation asks for correct time on all nodes, and network access on the ports in this table:

| Port | Service |
|---|---|
| 16443/tcp | API server |
| 10250/tcp | Kubelet |
| 10257/tcp, 10259/tcp | Controller manager, scheduler |
| 19001/tcp | dqlite |
| 25000/tcp | Cluster agent |
| 4789/udp | Calico VXLAN |

### Who holds the data

By default every joined node is a control plane node. High availability starts by itself with the **third** one. dqlite gives each node one of three roles:

| Role | Has the data | Votes | Target number |
|---|---|---|---|
| Voter | Yes | Yes | 3 |
| Standby | Yes | No | up to 3 |
| Spare | **No** | No | the rest |

The documentation defines the roles. The target numbers are the defaults of the go-dqlite library, which k8s-dqlite does not change. `microk8s status` prints `high-availability: yes` when it finds more than two voters.

The roles below are derived from `app/roles.go` in go-dqlite v3.0.1, with all nodes healthy:

| Control plane nodes | Voters | Standbys | Spares | Can lose at once |
|---|---|---|---|---|
| 1 | 1 | 0 | 0 | 0 |
| 2 | **1** | 0 | 1 | Only the spare |
| 3 | 3 | 0 | 0 | 1 |
| 4 | 3 | 1 | 0 | 1 voter |
| 5 | 3 | 2 | 0 | 1 voter |
| 7 | 3 | 3 | 1 | 1 voter |

> [!danger] A second control plane node adds no safety
> In a two-node cluster one node holds the only copy of the database. The other is a spare **without** the data, although it runs a full control plane. If the voter's machine is lost for good, the cluster state is lost with it, and the second node cannot help. With two machines, make one a worker, or add a third.

**More nodes do not mean more voters.** With five etcd members you can lose two at once. With five or seven MicroK8s nodes you still have three voters, so two voters lost *at the same moment* stop the datastore. What extra nodes give you is repair. When one voter dies, the leader promotes a standby, which takes up to 30 seconds, and then you can lose another one.

A **failure domain** is a number that tells dqlite which nodes share a rack or a zone. It then spreads the voters. Set a different number per zone, on every node, in `args/ha-conf`:

```bash
echo "failure-domain=2" | sudo tee /var/snap/microk8s/current/args/ha-conf
```

### When a node is lost

- **The leader dies:** a new leader is elected in up to 5 seconds (documented).
- **A voter dies:** a standby is promoted in up to 30 seconds (documented), if there is one.
- **Pods on the node:** exactly as upstream, replaced after about 6 minutes with the default tolerations ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).
- **The node will never return:** run `microk8s remove-node <node> --force` on a surviving node. Without `--force` the command refuses while the node is registered in dqlite. For a planned removal, run `microk8s leave` on the node first, then `microk8s remove-node <node>` elsewhere.
- **The majority is lost for good:** the API stops. The page "Recover from a lost quorum" describes the repair: stop MicroK8s everywhere, copy the data directory, edit `cluster.yaml` on a survivor, run the bundled `dqlite` tool with `.reconfigure`, and copy the files to the other survivors. Rehearse it once before you need it.

### Reaching the API servers

A worker runs a small local proxy on port 16443 that spreads connections over all API servers. It refreshes its list every 30 seconds. You need no load balancer for the workers, which is better than kubeadm's default. Each control plane node talks to its own API server.

**Clients outside the cluster get no such help.** `microk8s config` writes the address of the one node where you run it. For a stable address, put a load balancer or a virtual IP in front of port 16443, and add its name to the certificate ([[05 - High Availability Control Planes]]).

## Networking

### Calico

The default network plugin is Calico with the **VXLAN** backend. VXLAN wraps each packet between nodes in a UDP packet ([[16 - Tunnels and Overlays]]). The manifest is applied from `args/cni-network/cni.yaml` when the API server first answers. NetworkPolicy works from the start ([[10 - Network Policies]]).

| Setting | Value |
|---|---|
| Pod range | `10.1.0.0/16` |
| Service range | `10.152.183.0/24` |
| API Service, DNS Service | `10.152.183.1`, `10.152.183.10` |
| Backend | `vxlan`, for all traffic between nodes |
| Node address detection | `first-found`, changed to `can-reach=<address>` when you form a cluster |
| Calico version in the 1.37 snap | **v3.29.3** |

> [!warning] The bundled Calico is old, and refreshes do not touch it
> Calico's own page for v3.29 lists Kubernetes 1.29 to 1.32 as tested. MicroK8s ships it with 1.37. Canonical tests the combination, Calico's project does not claim it. [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] describes v3.33.1, so features and field names there may be missing here. An upgrade of the snap leaves the running Calico as it is, by design. The documented way is to copy the new manifest from the snap, carry over your changes and apply it.

To change the pod range, edit both `cni.yaml` (`CALICO_IPV4POOL_CIDR`) and `args/kube-proxy` (`--cluster-cidr`), and do it before the first workload. `args/cni-env` holds the same values and the switches for dual-stack, but it is read only when the CNI is generated.

Calico is not the only choice. The add-on `kube-ovn` (1.13.8, core) replaces it. The community add-on `cilium` names version 1.15.2, far behind the version in this book. For current Cilium, install it with its own tools.

MicroK8s also adds firewall rules at each start: it accepts forwarded traffic of the pod range, and if `ufw` is active it allows the Calico interfaces. On systems with `firewalld` you must do this yourself (troubleshooting page).

### DNS

The `dns` add-on is the only one enabled on a new cluster (since 1.27). It installs CoreDNS 1.15.0 as the Service `kube-dns` ([[07 - Cluster DNS and Service Discovery]]). Differences from kubeadm:

- **One replica.** The manifest sets no count, and the default is 1. kubeadm uses 2. Scale it on any cluster with more than one node.
- The upstream servers are those of the host. If the add-on finds no usable `resolv.conf`, it falls back to `8.8.8.8` and `8.8.4.4`. Pass your own: `microk8s enable dns:192.0.2.53`.

### Ingress: now Traefik

ingress-nginx was retired upstream in March 2026 ([[08 - Ingress]]). MicroK8s had already moved: **since 1.35 the `ingress` add-on installs Traefik**, not NGINX.

| | 1.37 |
|---|---|
| Traefik | v3.7.17, Helm chart 42.3.1 |
| Runs as | DaemonSet in namespace `ingress`, host ports 80 and 443 on every node |
| IngressClasses | `public` (default), `traefik`, `nginx`. All three lead to Traefik |
| NGINX annotations | Common ones are read by Traefik's compatibility provider |
| Gateway API | CRDs v1.6.3 and a Gateway `traefik-gateway` in `ingress` ([[09 - The Gateway API]]) |
| Service | Type `LoadBalancer`, the chart's default. Its address stays pending without a load balancer. The host ports work anyway |

Two traps. A cluster upgraded from 1.34 keeps its old, unmaintained NGINX until you replace the add-on, because refreshes do not touch add-ons. And the class `nginx` no longer means NGINX: annotations with configuration snippets need a test.

> [!danger] `microk8s disable ingress` removes the Gateway API for everybody
> The script deletes the Gateway API CRDs, Traefik's CRDs and the namespace `ingress`. When a CRD is deleted, all its objects go too, including Gateways and routes of other controllers. If anything else in the cluster uses the Gateway API, back up those objects first, or remove Traefik in another way.

### Load balancers

There is no cloud controller, so a Service of type `LoadBalancer` stays pending. The `metallb` add-on installs MetalLB v0.16.2 from manifests, asks for an address range, and creates one `IPAddressPool` and one `L2Advertisement` ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]). For BGP or more pools, add MetalLB's own objects.

```bash
microk8s enable metallb:192.0.2.240-192.0.2.250
```

## Add-ons

An add-on is a pair of scripts, `enable` and `disable`, in a Git repository. Two repositories come with the snap: `core`, supported by the MicroK8s team, and `community`, which you switch on with `microk8s enable community`.

Core add-ons in 1.37, with the versions from the scripts and manifests:

| Add-on | Installs | Version | Upstream background |
|---|---|---|---|
| `dns` | CoreDNS | 1.15.0 | [[07 - Cluster DNS and Service Discovery]] |
| `rbac` | Nothing. Changes one API server flag | | [[03 - Authorization and RBAC]] |
| `ingress` | Traefik, Gateway API CRDs | 3.7.17, 1.6.3 | [[08 - Ingress]] |
| `metallb` | MetalLB | 0.16.2 | [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] |
| `hostpath-storage` | A provisioner and a default class | image 1.6.0 | [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] |
| `rook-ceph` | Rook operator, Ceph CSI drivers | 1.21.2 | Same |
| `mayastor` | OpenEBS Mayastor | 2.0.0 | Same |
| `registry` | Registry on `localhost:32000`, 20 GiB volume, enables `hostpath-storage` | 3.1.2 | |
| `metrics-server` | metrics-server | 0.9.1 | [[02 - Metrics and Monitoring]] |
| `observability` | Prometheus stack with Grafana, Loki, Tempo | charts 93.1.1, 2.10.3, 1.24.1 | Same |
| `cert-manager` | cert-manager | 1.21.3 | [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] |
| `nvidia` (alias `gpu`) | GPU Operator, Network Operator | 26.7.2, 26.7.1 | [[08 - Devices, GPUs and Dynamic Resource Allocation]] |
| `kube-ovn` | Kube-OVN in place of Calico | 1.13.8 | |
| `host-access` | A fixed address for the host, `10.0.1.1` | | |
| `cis-hardening` | Flags, file modes, kube-bench | CIS 1.24 | [[12 - Cluster Hardening and Benchmarks]] |
| `ha-cluster` | On by default: dqlite and Calico | | This file |

`helm` comes with the snap (v3.22.1). The `dashboard` add-on was removed in 1.36. `prometheus` and `storage` are old names, and `minio` is deprecated.

**Observability** in one paragraph: `metrics-server` is enough for `kubectl top` and the HorizontalPodAutoscaler. `observability` is a full stack that needs memory and volumes. The Grafana password is random since 1.37 and stands in the Secret `kube-prom-stack-grafana`. Because the control plane has no pods to discover, the script passes the addresses of all current nodes as scrape targets for the controller manager and the scheduler. Nodes that join later are not in that list (derived from the `enable` script).

### How add-ons age

This is the part that surprises people most:

1. **A refresh does not upgrade installed add-ons.** Documented. CoreDNS or MetalLB stays at the version from the day you enabled it.
2. **The scripts themselves do not follow the refresh.** The repository under `common/addons/core` is copied once, at installation. Get the new scripts with `sudo microk8s addons repo update core`. The 1.28 release notes mention this step. That nothing else does it is derived from the `configure` and `post-refresh` hooks.
3. **The documented upgrade is disable, then enable.** That is an outage of the function, and for some add-ons a loss of data or objects. `disable hostpath-storage` offers to delete all volumes. `disable dns` stops name resolution in the whole cluster.

**Rule of thumb:** use add-ons to learn, to test and for small clusters. For anything you must upgrade on your own schedule, install the project's chart yourself, with GitOps if you have it ([[03 - GitOps and Progressive Delivery]]). Test: ask who will upgrade cert-manager next month, and with which command. If nobody knows, do not use the add-on.

## Storage

A new cluster has **no StorageClass**. `microk8s enable hostpath-storage` creates `microk8s-hostpath` and makes it the default:

| Property | Value | Consequence |
|---|---|---|
| Location | `/var/snap/microk8s/common/default-storage` on the node of the first pod | On the system disk, unless you change it |
| Node affinity | Bound to that node | The pod can never move. Lose the node, lose the data |
| Size | Not enforced | One claim can fill the disk |
| Reclaim policy | `Delete` (`--reclaim-policy=Retain` at enabling) | Deleting the claim deletes the data |
| Binding mode | `WaitForFirstConsumer` | As it should be for local data |
| Expansion, snapshots | No | |

The add-on itself warns that it is not suitable for production. A second class can use another disk:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: ssd-hostpath
provisioner: microk8s.io/hostpath
reclaimPolicy: Retain
parameters:
  pvDir: /mnt/ssd-disk
volumeBindingMode: WaitForFirstConsumer
```

For data that must survive a node, use a replicated backend or an external one: `rook-ceph`, `mayastor`, NFS, or a CSI driver of your own. **CSI drivers need the kubelet's real path.** If `/var/lib/kubelet` on the node is not a link, set the driver's kubelet directory to `/var/snap/microk8s/common/var/lib/kubelet` ([[03 - CSI and How Storage Drivers Work]]).

## Access and certificates

### Commands and users

`microk8s kubectl` is upstream `kubectl` with the admin kubeconfig. It does not read `~/.kube/config`. `microk8s config` prints that kubeconfig for use elsewhere. `microk8s helm` does the same for Helm. On worker nodes these commands refuse to work.

The admin identity is a **client certificate** with the user name `admin` and the group `system:masters` (derived from `create_user_certificates`). Clusters from before 1.28 use a static token instead and keep it through upgrades. `system:masters` is allowed before RBAC is asked. You cannot limit or revoke this certificate. You can only replace the CA.

> [!warning] The `microk8s` group means root
> Members can read the admin kubeconfig. A cluster administrator can start a privileged pod on any node. Add only people who may be root on every node. Give everyone else their own certificate or OIDC login with RBAC roles ([[02 - Authentication]], [[03 - Authorization and RBAC]]).

### Certificates

The model is that of [[03 - Cluster PKI and Certificates]], with fewer files. Lifetimes are derived from `actions/common/utils.sh`:

| Certificate | Valid | Renewed by |
|---|---|---|
| `ca.crt`, `front-proxy-ca.crt` | 10 years | `microk8s refresh-certs --cert ca.crt`. Nodes must leave and join again |
| `server.crt` (the API server) | **1 year** | `sudo microk8s refresh-certs --cert server.crt` |
| `front-proxy-client.crt` | **1 year** | `sudo microk8s refresh-certs --cert front-proxy-client.crt` |
| `client.crt` (admin), `kubelet.crt`, `proxy.crt`, `scheduler.crt`, `controller.crt` | 10 years | With the CA |
| `cluster.crt` (dqlite) | 10 years | |

On a single node, the server certificate is also reissued when the machine's addresses change. That is not a quiet operation: the kicker stops kubelite, kills every container on the node and starts the services again, and the kubelet then re-creates the pods' containers (derived from `microk8s-resources/wrappers/apiservice-kicker`). On clustered nodes a lock file switches the reissue off.

> [!question] Verify that your one-year certificates are renewed
> I found no code in the 1.37 branch that renews `server.crt` because time has passed, and `microk8s inspect` checks only `ca.crt`. Check each control plane node with `sudo microk8s refresh-certs -c`, put the date in your calendar or monitoring, and see whether it moves after a refresh.

To add a name for the API server, add a line such as `DNS.6 = k8s-api.example.com` to `certs/csr.conf.template` and renew `server.crt`, on each control plane node.

## Upgrades between minor versions

Patch releases arrive by refresh. A minor upgrade is a **change of channel**. The documented order:

1. Read the upstream and the MicroK8s release notes. Check removed APIs ([[06 - Upgrades, Version Skew and API Deprecations]]).
2. Back up with `microk8s dbctl backup`.
3. Check that all nodes are `Ready` and that status says `high-availability: yes`.
4. Go **one minor version at a time**. Skipping is not tested.
5. Take **one node at a time, control plane nodes first**, then workers, which may go in small batches.
6. For each node: drain it from another node, refresh, wait, check, uncordon.
7. **Before the next control plane node**, wait until status shows `high-availability: yes` and lists all datastore masters again.

```bash
microk8s kubectl drain k8s-1 --ignore-daemonsets --delete-emptydir-data
sudo snap refresh microk8s --channel=1.37/stable
microk8s status --wait-ready
microk8s kubectl uncordon k8s-1
```

8. After the last node, bring the rest up to date: the add-on scripts, the add-ons, and Calico. MicroK8s does none of that.

Because the API server and the kubelet of a node are one process, they always change version together. On a control plane node the kubelet uses the local API server, so it is never newer than the server it talks to. Workers can reach *any* API server through their proxy, which is why they come last.

### Going back

`sudo snap revert microk8s` returns to the previous revision. By default snapd keeps two revisions. The upgrade guide offers this for a node that misbehaves, while another page says that downgrading is not tested or supported. Treat it as an emergency exit.

> [!danger] A revert also takes the database back in time
> snapd keeps one copy of `/var/snap/microk8s/<revision>` per revision and returns to the old one. The snap documentation says that databases often live in the `common` directory and are not reverted. MicroK8s keeps dqlite in the **revision** directory. So a reverted node starts with its data from the moment of the refresh (derived from both). On a single node, every object that was created after the refresh is gone from the API. In a cluster, the node depends on the others to bring its copy up to date. Take a `dbctl backup` before you revert.

## Upstream assumptions that do not hold

| Upstream assumption | On MicroK8s |
|---|---|
| A new cluster enforces RBAC | Off until `microk8s enable rbac` |
| Control plane components are pods | Threads in one host service. Logs are in the journal |
| Restarting the scheduler is harmless | It restarts the API server and the kubelet too |
| Control plane nodes are tainted and carry a role label | No taint, another label |
| Versions change when I decide | snapd refreshes four times a day unless you hold it |
| The API is on port 6443 | 16443 |
| `etcdctl` works, and snapshots are my backup | No etcd. Use `microk8s dbctl` |
| A restore returns the exact old state | It merges into the running cluster |
| A second control plane node makes the cluster safer | It holds no data |
| Five control plane nodes survive two failures | Only if they come one after the other |
| Events stay for an hour | Five minutes |
| Upgrading the cluster upgrades CoreDNS | No add-on is upgraded, and Calico neither |
| `/etc/kubernetes`, `/var/lib/etcd`, `/run/containerd` exist | Everything is under `/var/snap/microk8s` |
| Each Node has a `podCIDR` | Empty. Calico assigns blocks |
| The class `nginx` means ingress-nginx | It is Traefik since 1.35 |
| Eviction starts at 10% or 15% free disk | At 1 GiB, and never for inodes |
| Restarting services leaves containers alone | `microk8s stop` kills them |
| Reverting software keeps my data | The datastore goes back too |

## Where it fits

All of this is **Rule of thumb**, from the facts above.

| Situation | Fit | Why |
|---|---|---|
| Learning Kubernetes on one machine | Good, after `enable rbac` | One command, real API. Learn the etcd and kubeadm parts elsewhere |
| Continuous integration, throwaway clusters | Good | Fast to create. Pin the channel |
| Edge devices, shops, small sites | Good | Small, self-updating, survives one node loss with three nodes |
| A small internal platform, 3 to 10 nodes | Reasonable | If you hold refreshes, enable RBAC, use replicated storage and own the add-ons |
| Preparing for an exam or a job with kubeadm | Poor | Paths, tools and failures differ |
| Strict change control | Only with a hold or a store proxy | Automatic updates are the default |
| Many teams, large clusters | Poor | No separate datastore nodes, shared fate per node, no published scale figures. Consider external etcd or another distribution ([[10 - Cluster Lifecycle Tools and Distributions]]) |
| Newest Kubernetes on day one | Poor | See the channel table |

Test for your own case: kill one node, refresh one node, restore one backup. If the results are acceptable to you, it fits.

## Worked examples

> [!info] These examples are illustrative
> They are built from the documentation, the scripts and the arithmetic shown. No output was captured from a cluster. Node names and addresses are invented.

### Example 1: one flag, step by step

You want Events to live one hour on a three-node cluster.

1. On `k8s-1` you change `--event-ttl=5m` to `--event-ttl=1h` in `args/kube-apiserver`. Nothing happens yet. The file is read only at start.
2. You run `sudo snap restart microk8s.daemon-kubelite`. systemd ends the process. This node's API server, scheduler, controller manager, kube-proxy and kubelet stop together.
3. Containers keep running, because containerd was not touched. kube-proxy's rules stay in the kernel, so Services still work.
4. If `k8s-1` led the controller manager or the scheduler, another node takes the lead within about 60 s.
5. kubelite starts. The API server connects to the local dqlite socket. When it answers, the other components follow.
6. New Events written **through this API server** get the longer lifetime. Those written through `k8s-2` and `k8s-3` still get 5 minutes.
7. You repeat steps 1 to 5 on the other two nodes, one after the other.

On a kubeadm cluster, steps 2 to 4 would restart only the API server pod.

### Example 2: how full may the disk get?

A node has one 100 GB disk for everything.

| | Threshold | Eviction starts at |
|---|---|---|
| Upstream `imagefs.available<15%` | 15 GB free | 85 GB used |
| Upstream `nodefs.available<10%` | 10 GB free | 90 GB used |
| MicroK8s `<1Gi` for both | about 1.07 GB free | about 98.9 GB used |

On a single disk upstream reacts at 85 GB. MicroK8s waits almost 14 GB longer. The gain is usable space on small machines. The cost is a short warning time: at 100 MB/s, 1.07 GB is full in about 11 seconds, and the kubelet checks every 10 s. The datastore sits on the same disk. To get the upstream behaviour, write **all** thresholds into the flag, because the flag replaces the whole set:

```text
--eviction-hard="memory.available<100Mi,nodefs.available<10%,imagefs.available<15%,nodefs.inodesFree<5%,imagefs.inodesFree<5%"
```

### Example 3: losing nodes, one by one or together

A cluster has five control plane nodes: voters A, B, C and standbys D, E. A majority of 3 voters is 2.

| Event | Online voters | Result |
|---|---|---|
| A dies | B, C | 2 of 3: the datastore works |
| Within 30 s | B, C, D | D is promoted. A is demoted |
| B dies later | C, D | 2 of 3: works. Then E is promoted |
| *Instead:* A and B die in the same second | C | 1 of 3: **no majority, the API stops**, although three machines run |

In the last case D and E hold the data but may not vote, and nobody can promote them without a majority. With a five-member etcd, the same double failure leaves 3 of 5, and the cluster works.

### Example 4: a surprise at three in the morning

A single-node cluster follows `1.37/stable` with default settings. A new revision appears.

1. At one of its four daily checks, snapd downloads the revision and stops the MicroK8s services.
2. It copies the revision's data directory, with the dqlite database inside, and starts the new revision.
3. The hooks run and restart kubelite once more. Pods that mount the snap's data, such as `calico-node`, are restarted.
4. Your monitoring reports that the API is down, and that new connections to some pods were slow. No person did anything.

How to prove it afterwards: `snap changes` lists an auto-refresh at that time. How to prevent it: a hold, plus a calendar entry to refresh by hand.

## Good practice

- **Documented: name the channel, and hold what you cannot watch.** Install from a numbered track. On clusters, hold the snap and refresh node by node.
- **Documented: enable RBAC.** Do it first. It is much harder later.
- **Documented: back up before each upgrade** with `microk8s dbctl backup`, and copy the file off the node.
- **Documented: drain before you refresh a node of a cluster.**
- **Rule of thumb: three control plane nodes, the rest workers.** Three give you a majority of voters, and a fourth and fifth give you automatic repair. Beyond that a control plane node only costs memory. Test: stop one voter and watch the roles in `microk8s status`.
- **Rule of thumb: keep your changes to `args/` in a script or launch configuration.** The files are per node and nobody reconciles them. Test: compare the files of two nodes.
- **Rule of thumb: set RBAC, eviction thresholds, DNS replicas and event lifetime on day one.** These four defaults suit a laptop more than a service.
- **Rule of thumb: put `certs/`, `credentials/` and backups under the same protection as root passwords.** They contain the CA key and the admin certificate.
- **Rule of thumb: give the datastore a fast disk, and keep volumes off it.** `hostpath-storage` writes to the same filesystem as dqlite by default. Test: watch the API latency while a pod writes a large file.
- **Rule of thumb: write portable manifests.** Do not depend on the class `public`, the class `microk8s-hostpath` or port 32000 in application charts. Set them per environment.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The API was away for a minute, nobody changed anything | Automatic refresh | `snap changes`. Hold the snap and plan refreshes |
| kubelite restarts again and again after an edit | A misspelled or removed flag. It ends all five components | Read the last lines of the journal, correct the file |
| `unknown flag: --containerd` on 1.37 | An old launch configuration sets it | Remove it from the configuration and from `args/kubelet` |
| `Insufficient permissions to access MicroK8s.` | The user is not in the group | Use `sudo`, or add the user if that person may be root |
| `This MicroK8s deployment is acting as a node in a cluster.` | The command ran on a worker | Run it on a control plane node |
| `high-availability: no` with three nodes | One is a worker, or a voter is not up | Check the listed datastore nodes |
| API slow, `Object stored in database` with seconds in the journal | Slow disk under dqlite | Faster disk, fewer writers on it |
| Everything stops when one of two nodes dies | Two control plane nodes, one voter | Three control plane nodes, or one and a worker |
| Charts fail with forbidden errors after `enable rbac` | They never had the roles they need | Add the roles. Do not switch RBAC off |
| Pods cannot reach each other or the internet | Host firewall, or `FORWARD` policy `DROP` | Allow the Calico interfaces and the pod range |
| A CSI driver's pods run but mounts fail | It uses `/var/lib/kubelet`, which is not a link here | Set the driver's kubelet directory |
| Service `LoadBalancer` stays pending | No load balancer is installed | `metallb`, or use the host ports of the ingress |
| `x509` errors from clients after about a year, or after an address change | `server.crt` expired or lacks the name | `refresh-certs -c`, then renew `server.crt` |
| Gateway objects vanished | `microk8s disable ingress` removed the CRDs | Restore CRDs and objects from your manifests |
| After an upgrade the add-on is still old | Add-ons are not upgraded | Update the add-on repository, then the add-on |
| Objects are missing after `snap revert` | The datastore went back with the revision | Restore from `dbctl` or from Git |

## Debugging

Start at the host, because the control plane is not in the cluster. These commands only read:

```bash
microk8s version
snap changes
microk8s status
sudo microk8s refresh-certs -c
sudo journalctl -u snap.microk8s.daemon-kubelite -n 200
sudo journalctl -u snap.microk8s.daemon-k8s-dqlite -n 200
sudo journalctl -u snap.microk8s.daemon-containerd -n 200
sudo microk8s ctr containers ls
```

Order of questions:

1. **Did a refresh happen?** `snap changes` first. It explains many "sudden" problems.
2. **Is the datastore up?** Without a dqlite majority the API server does not become ready. Look at `daemon-k8s-dqlite` before kubelite.
3. **Which component wrote the line?** All five share the kubelite journal. The source file name in each line shows it.
4. **Is it the platform or Kubernetes?** If the API answers, continue with [[04 - Troubleshooting Workloads]] and [[06 - Troubleshooting Clusters and Nodes]]. Replace their paths with those from the table in this file, and "look at the static pod" with "read the journal".

`sudo microk8s inspect` collects service states, logs, arguments and network settings in one archive under `/var/snap/microk8s/current`. It also prints warnings about the firewall, memory and kernel modules. Read the archive before you send it to anyone: it describes your cluster in detail.

For a node debug pod, `microk8s kubectl debug node/<name>` works as upstream. For containers without the API, use `microk8s ctr`. `crictl` is not included.

### Where the docs and the code differ

"Docs" here are the MicroK8s and snap documentation. "Code" is the 1.37 branch, or the store.

| Topic | What the docs say | What 1.37 does | What it means for you |
|---|---|---|---|
| kubelite | "Configuring services": the daemon runs the components "as subprocesses" | They are threads of one process (`0000-Kubelite-integration.patch`) | One fatal error ends all of them |
| Login to the API | "Services and ports": clients need a password from a static file, and a static token file is active by default | New clusters use client certificates. No token file is configured (`default-args/kube-apiserver`). The 1.28 release notes say so too | Do not look for `known_tokens.csv` on a new cluster |
| Open ports | Same page: kubelet port 10255 (read-only), scheduler 10251 and controller manager 10252 (insecure) | `--read-only-port=0`. The insecure ports no longer exist upstream | Do not open them in a firewall |
| Installing without a channel | "Selecting a snap channel": you get the current stable version, and later only patch releases | The store answers with `latest/stable`, which moves to new minor versions. The release notes for 1.28 say that those users are upgraded automatically | Always name the track |
| Speed of patches | Same page: stable follows upstream after about a week | `1.36/stable` had been at v1.36.2 since 2026-06-30 while upstream was at v1.36.8 | See the warning in the channel section |
| Data after a revert | Snap documentation: databases are often in a common directory and not reverted | dqlite is in the revision directory (`default-args/k8s-dqlite`) | See the danger box about reverts |
| Disk mode of dqlite | The launch configuration reference shows `--disk-mode: "true"` in its full example | k8s-dqlite logs that it must not be used in production and to expect data loss (`pkg/server/server.go`) | Do not copy that example |
| Add-on `dns` | "Addons": deploy it, it should always be enabled | The built-in launch configuration enables it. The launch configuration page says this | Nothing to do on a new cluster |
| Add-on `ingress` | Available on amd64, arm64, POWER and S390 | `addons.yaml` lists amd64 and arm64 only | Install another controller on the others |
| MetalLB with ingress | The MetalLB page selects pods with `name: nginx-ingress-microk8s` | The pods are Traefik's since 1.35, and the chart creates its own `LoadBalancer` Service | That example Service has no endpoints. Do not use it |
| Add-on `minio` | Only before 1.35 | Still in the 1.37 repository, marked deprecated | Do not start with it |

> [!warning] Two of these rows can lose data
> The disk mode example and the revert behaviour are not details. Neither is announced on the page where you would meet it.

## Checklist

- [ ] I know my track, my patch version and how far it is behind upstream.
- [ ] Refreshes are held or scheduled, and no two nodes of a cluster refresh together.
- [ ] RBAC is enabled on every control plane node, and I decided on `cis-hardening` before joining nodes.
- [ ] The cluster has one or at least three control plane nodes, never two.
- [ ] A recent `dbctl` backup, the `certs/`, `credentials/` and `args/` directories are stored off the node.
- [ ] I have restored a backup into an empty cluster once.
- [ ] I know the expiry date of `server.crt` on each control plane node.
- [ ] Eviction thresholds, DNS replicas and event lifetime are set on purpose.
- [ ] No important data is in `microk8s-hostpath` without a backup of its own.
- [ ] Someone owns the upgrade of each add-on and of Calico.
- [ ] Only people who may be root are in the `microk8s` group.

## Try it yourself

These need throwaway machines that you can afford to break.

1. **Shared fate.** Goal: see what one process means. Change a harmless scheduler flag on a single node and restart the right service. Observe which components start again, what happens to running containers, and how long the API is away.
2. **Roles on the move.** Goal: watch dqlite repair itself. Build a cluster of four control plane nodes and note voters and standbys. Switch off a voter. Observe the roles over the next minute, then switch off a second node.
3. **What a restore is not.** Goal: understand `dbctl`. Take a backup, then create one object, delete another and change a third. Restore. Observe which of the three changes was undone.
4. **Two identities.** Goal: feel the difference RBAC makes. From inside a pod, list the Secrets of another namespace with the pod's own token, before and after enabling RBAC. Observe the answers.

## Sources

MicroK8s documentation, published at canonical.com/microk8s/docs and maintained as topics on discuss.kubernetes.io (read 2026-12-28 as raw text, date of the page's last change in brackets):

- Release notes (2026-12-16), Upgrading a MicroK8s cluster (2026-12-16), Introduction to MicroK8s (2026-12-16)
- Upgrading MicroK8s (2023-09-22), Snap refreshes (2023-05-31), Selecting a snap channel (2024-04-19), Strict confinement (2023-05-29)
- Configuring MicroK8s services (2022-08-26), Services and ports (2023-04-24), Command reference (2022-08-03), Launch configurations and their reference (2023)
- Clustering with MicroK8s (2025-01-29), High availability (2024-11-18), Recover from lost quorum (2022-06-28), Using an external etcd (2023-08-21)
- MicroK8s CNI configuration (2023-05-26), Addon: Ingress (2026-02-02), Addon: MetalLB (2023-01-23), Addon: Hostpath storage (2023-01-20), Addon: dns
- MicroK8s add-ons (2026-06-02), How to manage addons (2023-04-11), Multi-user MicroK8s (2024-08-07), CIS hardening and assessment (2026-05-06), Troubleshooting (2024-04-23)

Snap documentation, snapcraft.io/docs (read 2026-12-29): Manage updates, Channels and tracks, Data locations, Create data snapshots, Revisions, Snap confinement. Snap Store channel map of `microk8s` through the public store interface (read 2026-12-28 and 2026-12-29).

Source code:

- the GitHub repository `canonical/microk8s` at branch 1.37: `snap/snapcraft.yaml`, `snap/hooks/`, `microk8s-resources/default-args/`, `microk8s-resources/microk8s.default.yaml`, `microk8s-resources/actions/common/utils.sh`, `microk8s-resources/wrappers/`, `microk8s-resources/default-hooks/`, `scripts/wrappers/` (`dbctl.py`, `join.py`, `status.py`, `addons.py`, `refresh_certs.py`), `scripts/generate-cni.sh`, `scripts/calico/upgrade.py`, `upgrade-scripts/000-switch-to-calico/resources/calico.yaml`, `build-scripts/components/`
- the GitHub repository `canonical/microk8s-core-addons` at branch 1.37: `addons.yaml` and the `enable` and `disable` scripts under `addons/`
- the GitHub repository `canonical/microk8s-community-addons` at branch 1.37: `addons.yaml`
- the GitHub repository `canonical/microk8s-cluster-agent` at commit 33e4ad0: `pkg/api/v2/join.go`, `pkg/proxy/`, `pkg/snap/snap.go`
- the GitHub repository `canonical/k8s-dqlite` at tag v1.8.1: `docs/architecture.md`, `docs/configuration.md`, `pkg/limited/`, `pkg/endpoint/endpoint.go`, `pkg/server/server.go`, `pkg/backend/`, `pkg/migrator/`
- the GitHub repository `canonical/go-dqlite` at tag v3.0.1: `app/options.go`, `app/roles.go`
- the GitHub repository `traefik/traefik-helm-chart` at tag v42.3.1: `traefik/values.yaml`
- the GitHub repository `kubernetes/kubernetes` at tags v1.37.4 and v1.38.0: `pkg/kubeapiserver/options/authentication.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`, `cmd/kubelet/app/options/options.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/componentconfigs/kubelet.go`

Other pages:

- dqlite documentation, canonical.com/dqlite/docs: Consistency model, Frequently asked questions (read 2026-12-29)
- Calico v3.29 documentation, docs.tigera.io: System requirements (read 2026-12-29)
- kubernetes.io, repository state of 2026-12-27: Container Runtimes `/docs/setup/production-environment/container-runtimes/`, Admission Control in Kubernetes `/docs/reference/access-authn-authz/admission-controllers/`, Version Skew Policy `/releases/version-skew-policy/`, and the official CVE feed

## Self-check questions

1. You change one flag of the scheduler on a MicroK8s node. Which components restart, and what happens to the running containers?
2. A colleague joins a second control plane node "for safety" and stops there. What have you gained, and what can you still lose?
3. Five control plane nodes run. Two of the voters lose power at the same moment. Does the API survive? Would a five-member etcd?
4. You restore a `dbctl` backup from this morning. A Deployment created at noon is still there. Is that a bug?
5. The cluster was upgraded from 1.36 to 1.37. Which parts of it did *not* change version, and why?
6. Why is a pod's service account token more dangerous on a fresh MicroK8s cluster than on a fresh kubeadm cluster?
7. Why does `snap revert` on a single-node cluster deserve a backup first?
8. Which channel would you choose for a small production cluster on 2026-12-29, and what would you do on each node after the installation?

> [!success]- Answers
> 1. API server, controller manager, scheduler, kube-proxy and kubelet of that node, because they are one process. Containers keep running if you restart only `daemon-kubelite`. `microk8s stop` would kill them.
> 2. A second API server, but no safety. With two nodes dqlite keeps one voter, and the other node is a spare without the data. If the voter's machine is lost, the cluster state is lost. Three nodes are the minimum for high availability.
> 3. No. dqlite has three voters whatever the number of nodes, and one of three is no majority. A five-member etcd keeps three of five and survives. If the failures are more than about 30 seconds apart, MicroK8s survives too, because a standby is promoted in between.
> 4. No. The restore writes the saved keys into the running datastore. It does not delete keys that are not in the backup.
> 5. The add-ons, such as CoreDNS, the running Calico, and the local copy of the add-on scripts. A refresh replaces the snap's programs. What was applied to the cluster stays as it is.
> 6. Authorization mode is `AlwaysAllow`, so every authenticated request is allowed. With kubeadm, RBAC is on, and the default service account can do almost nothing.
> 7. dqlite lives in the data directory of the revision. The revert returns to the older directory, so objects created after the refresh disappear from the API.
> 8. `1.37/stable`, which is current with upstream patches on that date. Then: hold the snap, enable RBAC, decide on `cis-hardening` before joining, set eviction thresholds, and note the expiry date of the server certificate.

**Next:** [[03 - GKE and AKS - What Differs]]
