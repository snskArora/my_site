#homelab #kubernetes #microk8s #gitops #fluxcd #postgres #cloudnativepg #observability #victoriametrics #victorialogs #fluent-bit #grafana #airflow #dns #metallb #cert-manager

Hey all 👋

Episode 12 ended with the Pi out of the drawer, msi on a cable, and a "What Is Next" list with three items: the Dell comes back, the NodeMCU gets a home in `10.10.2.x`, and someday a third voter fills the hole in the HA story.

One out of three. The Dell came back. The NodeMCU is still waiting, and the hole is still a hole.

What happened instead started with one modest plan on 20 November: move Airflow's Postgres out of the Airflow chart and into a dedicated TimescaleDB replica set. A week later the cluster had a database operator, its own load-balancer IPs and DNS, metrics, logs, Grafana with twenty dashboards, real HTTPS, and Airflow back on top of all of it. TimescaleDB did not make the cut. Everything below lives in a public repo, [snskArora/lab](https://github.com/snskArora/lab).

Scope creep is a strong word. I prefer _moving in_. Episode 12 wired the house. This episode is the furniture.

---

## 🚚 Previously, Off Screen

The Dell got exactly the treatment Episode 12 promised, on a USB Ethernet adapter: a static `10.10.1.11`, its own `--node-ip`, and the worker's `provider.yaml` pointed at `10.10.1.10`. Calico needed nothing, because the subnet rule from Episode 12 already covered it. Both nodes are on copper now, and SSH goes straight to `10.10.x.x` from anywhere on the house network. The Pi is no longer a jump host. It is just the router, which is all it ever wanted.

---

## 🔍 The Audit

Before changing anything, a read-only pass over the repo, the live cluster and then each node. Highlights:

| Finding | What it meant |
| --- | --- |
| dell `NotReady` since 31 October | Every Longhorn volume degraded to its one copy on msi, pods stuck `Terminating`, Airflow's triggerer down for about 20 days |
| Airflow's database | 11 MB, 0 DAG runs, and the superuser password was the chart default: `postgres` |
| `postgresql.persistence.size: 10Gi` | Silently ignored. The subchart reads `primary.persistence.size`, so the volume was 8Gi |
| The Fernet key | Generated at install, never pinned. A rebuild would make any restored secrets unreadable |
| RBAC | Off. `--authorization-mode=AlwaysAllow`, so every pod's service account could do anything |
| journald | 3.6 GiB on msi, 3.0 GiB on dell, no cap |
| Free space in each node's LVM | About 374 GiB on msi and 135 GiB on dell, never allocated |

My plan also said _disable the in-cluster Prometheus_. The cluster audit found no Prometheus. No metrics-server either, no monitoring of any kind. The host audit found it: a Prometheus 2.37 snap, running on msi as a plain host service, outside Kubernetes, scraping who knows what since who knows when. You cannot disable what is not in the cluster. You can, however, `snap remove` it.

And the memory picture was humbling:
- **All pods, both nodes: 1.1 GiB.** Pods were not where the memory went.
- **kubelite** (MicroK8s's all-in-one control plane) used about 790 Mi on msi, and **Calico** about 330 Mi per node.
- **Envoy's proxy** requested 544 Mi and used 166 Mi. The scheduler holds back the full request, used or not.

So "reclaim as much CPU and memory as possible" was going to be less about killing processes and more about honest reservations.

---

## 🧹 Clearing the Floor

### Longhorn out, local-path in

I installed Longhorn to learn how storage controllers work, then parked that learning for later. Meanwhile it was keeping two copies of everything, and Postgres replication on top would have made it four copies of every write. So Longhorn went, and so did Airflow, which had 11 MB and zero DAG runs to lose.

The replacement is `local-path-provisioner`, pulled by Flux straight from its upstream tag, made the default class with a `Retain` policy. I wanted deleted volumes kept for three days and then freed, so a small CronJob runs at 04:00 and flips any volume released more than three days ago to `Delete`.

Uninstalling Longhorn cleanly turned out to be an exercise in ordering:

1. **Airflow out first.** Longhorn will not uninstall cleanly while its volumes are still mounted.
2. **Delete the old volumes while Longhorn is still running,** so it wipes its own data from both nodes.
3. **Suspend the Flux layer, then delete the Helm release by hand.** Otherwise Flux deletes the namespace at the same moment, and Longhorn's uninstall job cannot start in a namespace that is being deleted.
4. **Set `deleting-confirmation-flag`.** Longhorn refuses to uninstall without it, which is fair.
5. **Clean each node:** `/var/lib/longhorn`, iscsid, `open-iscsi`, with a dry run of the package removal first.

### Host prep

Phase 0 was one script, [`05-host-prep.sh`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/05-host-prep.sh), that only plans by default and changes things with `--apply`. From msi:

```plaintext
msi@msi:~$ bash ~/05-host-prep.sh --apply
APPLYING changes on msi
==> Storage: 200 GiB at /var/lib/local-path
    ubuntu-vg has 373.89 GiB free
  Logical volume "local-path" created.
...
==> journald: cap at 500 MiB (now: 3.6G)
==> Hold MicroK8s automatic refresh
General refreshes of "microk8s" held indefinitely
==> Remove unused snaps
    prometheus data: 40M
prometheus removed (snap data snapshot saved)
    etcd data: 12K
etcd removed (snap data snapshot saved)
    lxd data: 25M
...
lxd removed (snap data snapshot saved)
==> Remove unused base snaps
core18 removed
core20 removed
core26 removed
```

Two details I like. The bare mountpoint gets `chattr +i` before the volume is mounted on it, so if the volume ever fails to mount at boot, pods cannot quietly fill the root disk instead. And the fstab entry is `nofail`, so a missing volume costs me storage, not a node that refuses to boot.

| | msi | dell |
| --- | --- | --- |
| New storage | 196 GiB at `/var/lib/local-path` | 98 GiB |
| Journals | 3.6 GiB -> 491 MiB | 3 GiB -> 460 MiB |
| MicroK8s auto-refresh | held | held |
| Snaps removed | prometheus, etcd, lxd, core18, core20, core26 | none needed |

RAM freed: basically none. msi still used 2.6 GiB, because those snaps were tiny. The hosts were already lean. Reclaim lesson number one: measure before you promise.

The refresh hold matters more than it looks. With auto-refresh on, the MicroK8s snap could restart the control plane on its own schedule, and given this series, its schedule would be 3 AM during a power cut.

### Sidequest: the pod that Flux was not managing (it was)

The smallest change of the week: cloudflared's two replicas must now sit on different nodes (`required` anti-affinity, plus `maxSurge: 0` so an update does not hang looking for a third node). Afterwards I ran `flux get all` and cloudflared was not in it. Was Flux even deploying it?

It was. `flux get all` lists only Flux's own objects: sources, HelmCharts, HelmReleases, Kustomizations. Airflow and Longhorn showed up because each was a HelmRelease. cloudflared is a plain Namespace and Deployment applied by the `apps` Kustomization, so it hides inside that line. `flux tree kustomization apps` shows everything a Kustomization manages.

---

## 🔐 RBAC, Finally

`AlwaysAllow` had to go before anything got exposed. The script ([`06-enable-rbac.sh`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/06-enable-rbac.sh)) checks every component's identity first, then flips RBAC on and watches. It needs six clean health checks in a row within five minutes, or it runs `microk8s disable rbac` on its own. One of the checks is negative: cloudflared's service account must **not** be able to list secrets.

```plaintext
==> Enabling RBAC (control plane restarts on msi; running pods keep running)
Infer repository core for addon rbac
Enabling RBAC
Reconfiguring apiserver
Adding argument --authorization-mode to nodes.
Restarting apiserver
Restarting nodes.
The connection to the server 127.0.0.1:16443 was refused - did you specify the right host or port?
...
RBAC is enabled
==> Watching the cluster (up to 300s, needs 6 clean checks in a row)
    waiting: node not Ready: dell
    clean check 1/6
    clean check 2/6
    clean check 3/6
    clean check 4/6
    clean check 5/6
    clean check 6/6

==> RBAC is on
    --authorization-mode=RBAC,Node
    cluster roles: 79
```

The "connection refused" line is the API server restarting, not the end of the world. The check I actually cared about passed: cloudflared can no longer read secrets. My own `kubectl` kept working because the admin certificate bypasses RBAC.

One gap stays open on purpose. The kubelets still accept any valid service account token and then allow everything, so a pod could call port 10250 on its node. Locking that down restarts both kubelets, so it is in the backlog, after every other phase is verified.

---

## 🌐 DNS, Take Three

### `.lab` becomes `.sunny`

The plan was `grafana.lab`. Then I remembered `.lab` sits on ICANN's request list, and I did not want my internal names colliding with a real TLD someday. So the internal domain is now `.sunny`. For the record, `.sunny` is not reserved either. Only `.internal` is guaranteed to never go public. I am taking my chances.

### The design

Three addresses from a MetalLB pool on the lab subnet (L2 mode, `autoAssign: false`, so nothing grabs an IP by accident):

| VIP | What |
| --- | --- |
| `10.10.10.1` | Envoy Gateway, port 80 (NodePort 30080 kept as a fallback) |
| `10.10.10.2` | k8s_gateway, a tiny DNS server authoritative for `sunny.` |
| `10.10.10.3` | Postgres |

k8s_gateway publishes every HTTPRoute hostname. Putting `hostnames: [x.sunny]` on a route in git is all it takes to create a name. The Pi's dnsmasq keeps answering for the infrastructure names and hands everything under `.sunny` to the cluster:

```plaintext
interface=eth0
interface=wlan0
no-dhcp-interface=wlan0
...
domain=sunny
local=/lab/
server=/sunny/10.10.10.2
host-record=gw.sunny,10.10.0.1
host-record=msi.sunny,10.10.1.10
host-record=dell.sunny,10.10.1.11
```

`interface=wlan0` lets the house side ask the Pi for names. `no-dhcp-interface=wlan0` is non-negotiable: the house network is shared with flatmates, and a second DHCP server on it is how you make enemies. `local=/lab/` keeps stale `.lab` lookups from leaking to the internet.

The first bug was a classic. I set k8s_gateway's `apex` to `dns.sunny` and got `dns.sunny.sunny`. The apex is relative to the zone. It is `apex dns`.

### Sidequest: the typo that changed nothing

Mid-setup I fat-fingered a name and got a suspicious result:

```plaintext
╭─sunny@sunny ~/github/lab ‹main●›
╰─$ dig  k8s-gateway.dns.sunn
...
;; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 37051
...
;; AUTHORITY SECTION:
.                       600     IN      SOA     a.root-servers.net. nstld.verisign-grs.com. 2026112600 1800 900 604800 86400
;; SERVER: 192.168.0.1#53(192.168.0.1) (UDP)

╭─sunny@sunny ~/github/lab ‹main●›
╰─$ dig  k8s-gateway.dns.sunny
...
;; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 64313
...
;; AUTHORITY SECTION:
.                       600     IN      SOA     a.root-servers.net. nstld.verisign-grs.com. 2026112600 1800 900 604800 86400
;; SERVER: 192.168.0.1#53(192.168.0.1) (UDP)
```

A typo and the correct name, identical answers. Neither query reached anything that knew about `.sunny`. A `dig` without `@server` asks whatever is in `/etc/resolv.conf`, which was still the Archer, and the Archer asked the internet. The giveaway is the authority section: `. SOA a.root-servers.net` is the root servers saying "no such top-level domain." To them, `sunn` and `sunny` are equally fictional. `dig @10.10.10.2` asked the cluster directly and got the right answer.

### The outage

The goal was that every device in the house resolves `.sunny`, not just mine. The cleanest idea: point the Archer's upstream DNS at the Pi, with `1.1.1.1` as the secondary, so devices change nothing and the secondary covers the Pi being down.

I saved the setting. Then I lost DNS entirely.

Not just me. The whole house. I switched the setting back and everything returned. That one minute taught two things:

1. **The Pi ignored the Archer's own lookups.** It answered my workstation fine, so the problem was specific to queries the router itself sends. Best guess: the Archer sends them from its internet-facing address, not `192.168.0.1`, and the Pi's firewall only accepts `192.168.0.x`. Unconfirmed, because it no longer mattered, thanks to lesson two.
2. **The Archer's secondary DNS is decorative.** From the router's point of view the Pi was down, and it never fell back to `1.1.1.1`. So even with the firewall fixed, any Pi outage (a reboot, a dead SD card, Episode 5's favourite event) would take out DNS for the whole house, flatmates included.

Option dead.

### The detour that found the answer

My next idea was to skip names entirely: path-based routing on the Envoy IP, `10.10.10.1/grafana`, with Postgres keeping its own IP. And could a static route on the Archer put the Envoy IP behind a name?

No to the second one: a route moves packets, a name is a DNS answer, and the Archer's firmware has nowhere to hold a name. Path-based routing does work, but every app has to be told it lives under a path, all apps share one browser origin (and so one cookie jar), and it clashes with Grafana being served at the root on its public name.

The cleaner version of the same idea: **one wildcard record, routed by host.** In Cloudflare, once:

```plaintext
Type: A    Name: *.lab    IPv4: 10.10.10.1    Proxy: DNS only (grey cloud)
```

Every device in the house, with any DNS, resolves `grafana.lab.sanskararora.in` to `10.10.10.1` and lands on Envoy, which routes by hostname. Adding an app means adding an HTTPRoute, never another DNS record. The Pi is not involved, so the flatmates are safe when it dies. Cloudflare is just a public phone book holding a private number: no traffic goes through it, no public IP is involved, no tunnel is needed. From a phone on 4G the name resolves to an address that does not exist there, so it goes nowhere, which is exactly right. (Remember that sentence. It comes back at the end.)

The one thing to test was DNS rebinding protection. Some resolvers drop public answers that point at private IPs. The Archer does not:

```plaintext
dig +short test.lab.sanskararora.in                       -> 10.10.10.1
curl -s -o /dev/null -w '%{http_code}' http://test.lab... -> 404 (Envoy, no route yet)
```

So why not just put the `.sunny` records in Cloudflare? Because every lookup starts at the root and walks down:

```plaintext
grafana.lab.sanskararora.in
  root servers:  ".in? ask the .in registry"
  .in registry:  "sanskararora.in? its nameservers are Cloudflare's"
  Cloudflare:    "*.lab -> 10.10.10.1"

grafana.sunny
  root servers:  ".sunny? no such top-level domain"  -> NXDOMAIN, the walk stops here
```

Nobody can own anything under `.sunny`, so no public DNS host would ever be asked. `.sunny` only works on devices that are told directly "for `.sunny`, ask the Pi." That is now a runbook in the repo, [`runbooks/local-dns-devices.md`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/runbooks/local-dns-devices.md), with a section per OS and a list of devices that rely on the Pi.

Final shape: `*.lab.sanskararora.in` for every device in the house, `.sunny` for my own devices, the nodes and the pods. And pods needed no CoreDNS change at all. They already send unknown names to the node's resolver, which is the Pi, which forwards `.sunny` to k8s_gateway. A test pod proved it before I touched the CoreDNS add-on.

---

## 🐘 Postgres, Twice Over

### Not TimescaleDB, not a StatefulSet

Plain Postgres 18 won, because nothing I run needs TimescaleDB today. I had also asked for "a StatefulSet on each node," and the answer to "if not a StatefulSet, then what?" was worth the question. A StatefulSet updates pods in a fixed order without knowing which one is the primary. A Postgres operator needs to update the standbys first, move the primary role, then update the old primary. So operators either build on a StatefulSet or replace it.

**CloudNativePG** replaces it: one pod and one volume per instance, created by the operator directly, with an instance manager running as PID 1 in each pod. The operator runs two replicas, one per node, with leader election.

The honest limit, which applies to every Postgres operator on Kubernetes: elections go through the API server, and my API server lives only on msi. If dell dies, msi keeps serving. If msi dies, nothing can fail over, because the cluster is down anyway. Only the third node fixes that. The hole from Episode 12 again.

```yaml
spec:
  instances: 2
  imageName: ghcr.io/cloudnative-pg/postgresql:18.7-minimal-trixie@sha256:...
  affinity: {enablePodAntiAffinity: true, topologyKey: kubernetes.io/hostname, podAntiAffinityType: required}
  postgresql:
    synchronous: {method: any, number: 1, dataDurability: preferred}
  enableSuperuserAccess: true
```

Synchronous replication while both nodes are up, falling back to asynchronous when one is down, so a dead dell never stops writes on msi.

### `passwords.json`, and a script that did not deserve my trust (yet)

The first draft had no superuser. I wanted one, with every password written by a script ([`07-postgres-secrets.sh`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/07-postgres-secrets.sh)) into a gitignored JSON file. Then I made it the rule for every tool from now on, and asked the obvious question: is this script actually safe, and does it really only touch the `postgres` section?

The honest answer was _not quite_. It only changed the `postgres` section, but it rewrote the file in place, so a run cut off mid-write (Ctrl-C, a crash) could truncate the file and take every other tool's passwords with it. The fixed version:

```bash
save() {
  jq "$@" "$FILE" > "$FILE.tmp"
  [[ $(jq -S 'del(.postgres)' "$FILE") == "$(jq -S 'del(.postgres)' "$FILE.tmp")" ]] ||
    die "update would change sections other than postgres; nothing was written"
  mv -f "$FILE.tmp" "$FILE"
}
```

Write a temp copy, prove that everything outside its own section is unchanged, then swap it in with one atomic rename. A broken file is left alone, and an injected bug was blocked in testing. Passwords never appear on a command line. `.gitignore` says `passwords.json*`, so even the temp copy can never be committed. Every later script copies this pattern: the [Cloudflare token](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/08-cloudflare-dns-token.sh), [Grafana](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/09-grafana-secrets.sh) and [Airflow](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/12-airflow-secrets.sh) ones.

### The failover drill

Nothing used the database yet, which made it the cheapest moment to break it on purpose. A writer on my workstation inserted a row through `10.10.10.3` twice a second, and mid-stream I deleted the primary pod.

About three seconds of failed inserts. Zero confirmed writes lost. `pg-2` on dell got promoted, and the old primary rejoined as its replica. Synchronous replication earning its keep.

### The NodePort nobody asked for

`10.10.10.3` only accepts connections from `192.168.0.0/24` and `10.10.0.0/16`. Then a port check turned up something else: port **30409** open on both nodes, reaching the same Postgres, from anywhere. Kubernetes gives every LoadBalancer service a NodePort by default, and `loadBalancerSourceRanges` only guards the VIP. I proved it by connecting from a pod.

The fix is `allocateLoadBalancerNodePorts: false`, since MetalLB L2 does not need NodePorts. But Kubernetes does not take away a NodePort it already handed out. The quick fix was one `kubectl patch`, but Flux re-applies the cluster from git every ten minutes, and a fix that is not in git is a fix with a timer on it. The git route is `updateStrategy: replace` on that service, which makes CloudNativePG delete and recreate it from the spec. A few seconds of outage, port 30409 closed, and the service matches git forever after.

(Postscript in the logs: Flux does not actually manage that service, CloudNativePG does, so a patch would have stuck. Git was still the cleaner route.)

### Schemas, and a DBeaver moment

Every application I develop gets its own schema named after its role, and so does Airflow. Postgres's default `search_path = "$user", public` means the `airflow` user's tables land in `airflow.*` with zero app config, and no other role gets even read access. Tested: Airflow's tables land in its schema, `grafana` gets "permission denied," the superuser can do anything.

Then I connected DBeaver and saw one database and one schema. Panic, briefly. DBeaver only lists the database named in the connection unless you tick **Show all databases**. My bad.

---

## 📈 Metrics: Fifty-Two Thousand Series

VictoriaMetrics single-node scraping everything itself, plus node-exporter and kube-state-metrics. 30 days, every 30 seconds, all on msi. The lightest option, given the reclaim goal.

MicroK8s had a surprise here. kubelite runs the kubelet, API server and etcd in one process, so the kubelet's metrics page also carries API server and etcd series. The chart's default scrape config would have collected about **70,000 duplicate series**. So the lab got its own scrape jobs: an API server job that keeps the control-plane families (minus four huge latency histograms nobody reads), and a kubelet job that drops them.

For everything else, one convention:

```yaml
prometheus.io/scrape: "true"
prometheus.io/port: "9187"
```

Every app declares where its metrics live next to its own manifest, and one generic job finds it. Flux, Envoy, cloudflared, Postgres, the CloudNativePG operator and k8s_gateway all follow it. Flux object state (Ready, suspended, revision for every Kustomization and HelmRelease) comes through kube-state-metrics' custom resource config.

Result: 26 targets up, about 52,000 series, VictoriaMetrics using about 183 MiB.

A review of the live stack found two real bugs:

- **kube-state-metrics was lying about everything.** Through the generic job, every pod it reported showed up as namespace `monitoring` on node msi, because the scrape overwrote its labels with its own pod's. It now has a dedicated job with `honor_labels: true`.
- **dell lost 86 series.** The kubelet job dropped control-plane families on both nodes, but dell is a pure worker, so its copies were the only copies. The drop now applies only where the duplicate exists:

```yaml
metric_relabel_configs:
  - action: drop
    if: '{__name__=~"(apiserver|etcd|scheduler)_.+", node="msi"}'
```

A pre-push check also caught one that would have hung: the CloudNativePG operator runs two replicas that must sit on different nodes, and Kubernetes' default rollout starts the new pod before removing an old one. With two nodes, the new pod has nowhere to go, and the rollout waits forever. One pod at a time, like cloudflared.

---

## 🔒 Locked Out by My Own Website

Episode 7 was "Locked Out of My Own House." This time it was my own website doing the locking.

`http://metrics.lab.sanskararora.in` worked with curl and failed in every browser. Two causes stacked:

- **Envoy had no HTTPS at all.** Port 80 only, no certificate.
- **My main site sends `Strict-Transport-Security ... includeSubDomains; preload`.** Once a browser has visited `sanskararora.in`, it refuses plain HTTP on **every** subdomain. Including the ones that point at `10.10.10.1` in my living room.

So the lab got real certificates. cert-manager with Let's Encrypt, validated over **DNS-01**: the lab is not reachable from the internet, so Let's Encrypt cannot check it over HTTP. Instead, cert-manager proves ownership by writing a temporary TXT record through a Cloudflare API token scoped to one zone (`Zone/DNS/Edit`, `Zone/Zone/Read`). One wildcard certificate for `*.lab.sanskararora.in`, because Let's Encrypt publishes every certified name in public logs, and a wildcard reveals only `*.lab`.

Staging first, so a mistake could not burn rate limits, then production. Envoy got port 443 with the wildcard, port 80 now redirects `*.lab` to HTTPS, and `.sunny` stays plain HTTP. One subtlety: a catch-all listener on port 80 would have quietly served `metrics.lab` over plain HTTP instead of redirecting, so port 80 only answers names it was told about.

---

## 📊 Dashboards as Code

Grafana 13.3.2, with its settings in the Postgres `grafana` database (92 tables, no volume), its own login, and a home at `https://grafana.lab.sanskararora.in`. I wanted dashboards from git, and the choice was between two directions:

- **Git -> Grafana, one way.** Dashboard JSON lives in the repo, Kustomize turns each folder into a ConfigMap, and a sidecar in the Grafana pod loads changes within a minute. Grafana never touches git, and saving a git-managed dashboard in the UI is blocked.
- **Grafana's Git Sync**, where saving in the UI commits to a repo.

Git Sync on this repo was a hard no: a token that can write to this repo can change the whole cluster through Flux. One-way it is.

The dashboards come in two kinds. **Upstream** ones (Node Exporter Full, the dotdc Kubernetes views, Flux, Envoy Gateway, CloudNativePG, VictoriaMetrics, later VictoriaLogs) are vendored by a script ([`10-vendor-dashboards.py`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/10-vendor-dashboards.py)), pinned by version and sha256, with fixes applied so their queries match this lab's labels. **Homelab** ones are mine, split by topic instead of one giant board: Kubernetes, Flux, Networking, Data stores, then Logs and Airflow.

Then hand-editing JSON got old, so the boards moved to a small build tool, [`scripts/11-dashboards.py`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/11-dashboards.py), with a helper library, [`dashlib.py`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/dashboards/dashlib.py):

- **`build`** turns short Python definition files (22 to 51 lines each) into Grafana JSON and regenerates the ConfigMap list, so adding a dashboard means dropping in a file and running `build`.
- **Validation** on every build: JSON parses, uids are unique, each folder's ConfigMap stays under 900 KiB (ConfigMaps cap out at 1 MiB), and panels only use datasources that exist here.
- **`--live`** port-forwards to VictoriaMetrics and VictoriaLogs and runs every panel query, reporting the empty ones.
- **`check`** fails if anything generated is stale, ready for CI someday.

The validator paid for itself on its first run. Two upstream dashboards I had **already deployed**, Flux Cluster Stats and CloudNativePG, pointed some panels at a datasource uid `prometheus` that does not exist here. Those panels had been broken since the day they landed, and I had not noticed. The vendoring script now repoints them.

Twenty dashboards in five folders, all from git.

---

## 📜 Logs

VictoriaLogs for storage, Fluent Bit as a DaemonSet on both nodes, shipping every pod log plus the journald units that matter for this cluster: kubelite, containerd, k8s-dqlite, cluster-agent, apiserver-kicker, apiserver-proxy, and the kernel. Episode 11's whole mystery lived in those units. Next time, they are searchable.

I am a noob in observability, so before building any of it, three zero-to-hero learning docs went into my vault: VictoriaMetrics (about 19,000 words), VictoriaLogs (18,700) and Fluent Bit (16,000), each with labs and quizzes.

The docs also dug up defaults that would have quietly bitten:

- **VictoriaLogs reads a retention with no unit as months.** `14` is fourteen months. Always write `14d`.
- **The disk cap always keeps the last two days,** even when over the cap, so a 10 GiB cap gets a 15 GiB volume.
- **Fluent Bit drops data after one failed retry** by default. Now: unlimited retries, buffered on disk.
- **A 4xx from VictoriaLogs throws the batch away with no retry,** so a typo in the URL loses data silently. Checked straight after deploy.
- **Fluent Bit logs an info line on every successful send,** and then collects that line, and so on. Its outputs log at `warn`.
- **One very long line stops collection for that whole container** unless long lines are skipped.

The plan said gzip. Then a thought: why not zstd, similar or smaller size at similar compute? Both sides were checked in source (Fluent Bit 5.1.3 accepts `compress: zstd`, VictoriaLogs v1.54.0 decodes it) and tested end to end before it went in. The pipeline ships about 6.8 MB of raw logs an hour, stored at roughly 25x compression.

The day-one test that sold me: delete msi's Fluent Bit pod mid-stream while a test pod writes numbered lines. **585 lines sent, 585 arrived, none missing, none duplicated.**

VictoriaLogs has no login, so its UI got a route at `logs.lab.sanskararora.in` that only exposes `/select` (the UI and query API). `/insert`, `/internal` and `/metrics` return 404 from Envoy, so nobody on the house Wi-Fi can write or delete logs.

---

## 🌬️ Airflow Comes Home

With the database, logs and metrics in place, Airflow came back on top of them, at 4:29 AM. Episode 12 ended at 4:13 AM. Personal record.

- **Airflow 3.2.2** on chart 1.22.0, **LocalExecutor** instead of KubernetesExecutor: tasks run inside the scheduler pod, no pod per task.
- **Database:** the CloudNativePG `airflow` database, schema `airflow`.
- **DAGs:** git-sync over HTTPS from a public repo every 60 seconds, so no deploy key.
- **Secrets:** a script on the `passwords.json` pattern ([`12-airflow-secrets.sh`](https://github.com/snskArora/lab/blob/ee98251d689ee4dba0e49d991332765a9904fe66/scripts/12-airflow-secrets.sh)), including the **Fernet key, now pinned**, the problem the audit found on day one.
- **Task logs:** LocalExecutor copies every task log line to the scheduler's stdout, so Fluent Bit ships them to VictoriaLogs for 14 days. The UI keeps its own copy on a 256 MiB `emptyDir` for two hours, which is all I wanted there.

Two things went wrong on the way, both caught before they mattered.

**The script that would have rotated the Fernet key on every run.** A sandbox test of the secrets script found that its lookup read from the file's root instead of the `airflow` section, so every run would have generated a brand-new Fernet key. The exact bug the script was written to prevent. Fixed, re-tested, the second run changes nothing.

**The UI could not show task logs.** Airflow's UI fetches a running task's log from `http://<task hostname>:8793`, and with LocalExecutor that hostname is the scheduler pod's name, which is not in DNS for a Deployment pod. One setting fixed it: `hostname_callable: airflow.utils.net.get_host_ip_address`, so tasks record the pod IP instead. A test DAG ran green in about nine seconds, with its logs in the UI and in VictoriaLogs.

Then, polish. Airflow 3.2 can log JSON (`[logging] json_logs`), and once it does, `dag_id`, `task_id`, `run_id`, `try_number` and `level` become real fields in VictoriaLogs instead of text at the end of a line. Resource requests were resized from the first hour of real usage (scheduler about 412 Mi, API server 318 Mi, DAG processor 180 Mi). The Homelab / Airflow board runs 22 queries, all with data.

### The URL that worked everywhere except where I needed it

Airflow is also public, through the Cloudflare tunnel at `airflow.sanskararora.in`, same as Grafana. Except it was not working. Off the home network it loaded and loaded, forever. At home, the same URL quietly ended up on `airflow.lab.sanskararora.in`.

```plaintext
$ curl -sS -o /dev/null -w '%{http_code} -> %{redirect_url}\n' https://airflow.sanskararora.in/api/v2/auth/login
307 -> https://airflow.lab.sanskararora.in/auth/login/

$ getent hosts airflow.lab.sanskararora.in
10.10.10.1      airflow.lab.sanskararora.in
```

The page itself loaded fine. But a logged-out UI asks `/api/v2/auth/login` where to go, and Airflow built that answer from `[api] base_url`, which the deploy had set to the `.lab` name. So the public URL sent visitors to `10.10.10.1`. At home, that is Envoy, so it worked and I landed on `.lab`. On 4G, it is an address that does not exist, so the browser waited forever.

Remember the sentence from the DNS section? _From a phone on 4G the name resolves to an address that does not exist there, so it goes nowhere, which is exactly right._ Exactly right for the record. Exactly wrong for a redirect. A public name pointing at a private IP is a trap that only springs when you are away from home, which is the one place you cannot debug it from the couch.

The fix was deleting two lines. Airflow's own default for `base_url` is empty, so redirects stay on whichever name you came in on. Tasks reach the API through a separate setting, so they never cared. One commit, one push, and `airflow.sanskararora.in` now loads from anywhere, 4G included.

---

## 🧠 What This Taught Me

- **Audit before you plan.** The Prometheus I wanted to disable was not in the cluster, RBAC was off, a 10Gi volume was 8Gi, and the database superuser's password was `postgres`. None of that was in my mental model of my own cluster.
- **Reclaiming memory is mostly about reservations.** Removing snaps freed disk, not RAM. The real waste was requests far above usage, like 544 Mi reserved for 166 Mi used.
- **Fallback DNS only works if the device actually falls back.** My router's secondary DNS never fired. Test the failure path before the whole house depends on it, ideally not at 11 PM.
- **A route moves packets; only DNS gives names.** And a private name like `.sunny` only works on devices you configure, because the public DNS tree has nowhere to put it.
- **A public name with a private IP is great for a record and dangerous for a redirect.** Anything that builds absolute URLs from it breaks the moment you leave the house.
- **HSTS with `includeSubDomains` is a promise for every subdomain you will ever create.** Including the ones in your living room.
- **`loadBalancerSourceRanges` guards the VIP, not the NodePort.** Test access from the places you meant to block.
- **Your scrape config can lie about labels.** A generic job overwrote kube-state-metrics' labels, so every pod looked like it lived in `monitoring` on msi. Dashboards would have been confidently wrong.
- **A validator earns its keep on run one.** Two dashboards had been quietly broken since they were deployed.
- **Read the defaults that lose data.** Retention units, retry limits, 4xx handling, long lines. The quiet defaults are the expensive ones.
- **Break it on purpose while nothing depends on it.** The failover drill and the Fluent Bit restart test were cheap because the database and logs were still empty.
- **A script that writes a shared file should prove it only touched its own part.** Write a temp copy, compare everything else, swap with one rename. "It only changes its own section" is a hope until the script checks it.

---

## 🚀 What Is Next

**Cloudflare as code.** The tunnel's routes and the DNS records I added by hand (`*.lab`, `postgres`, the public names) move out of the Cloudflare dashboard and into git, with Pulumi in Go: a fresh tunnel, its routes and every record as code, with a plan to review before anything applies. That is next episode.

After that, the backlog is long and honest:

- A login wall in front of the metrics UI and the VictoriaLogs UI (Envoy Gateway `SecurityPolicy`).
- Alerting, so the dashboards stop being something I have to remember to look at.
- Postgres backups, waiting on somewhere to put them: the 2 TB of SSDs (1 TB per node) or a bucket.
- A key vault, and every secret moved onto it.
- Kubelet authorization, the RBAC gap left open on purpose.
- Flux reporting deployment status back to GitHub.

And the old list is still there. The NodeMCU is still waiting for its `10.10.2.x`. The third voter is still a hole.

---

## 💬 Final Thoughts

The mission was "get it ready with all basic tools and reclaim as much CPU and memory as possible." The honest scorecard: the tools are all here, and the reclaim was mostly disk, reservations and a Prometheus nobody was using. The new stack costs memory. What it bought is the ability to prove things.

In Episode 11, the cluster spent thirty-eight hours looking healthy while doing nothing, and I found out by accident. Now kubelite and dqlite's journals land in VictoriaLogs, every Flux object reports Ready or not, every node and pod has metrics, and twenty dashboards are one click away, all defined in git. The next time this cluster lies to me, I will at least have the logs of the process doing the lying.

And the discipline held. Every decision is written down with the options I turned down. Every password is in one file that no script can damage. Every change went through git, including the ones where a quick `kubectl patch` would have been easier. Moving in took a week. The furniture is assembled, labelled, and checked in.

Popcorn 🍿, coffee ☕, UPS 🔌, two laminated cards 🪪, chart-source bookmark 🔖, a domain 🌐, a DHCP reservation 📌, a Pi 🥧 with a sticky note that says _channel 48_, and now a `passwords.json` 🔑, gitignored, mode 600, with one section per tool and a script that will refuse to touch anyone else's.
