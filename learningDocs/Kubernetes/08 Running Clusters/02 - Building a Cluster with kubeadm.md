#kubernetes #operations

# Building a Cluster with kubeadm

> [!abstract] What you will learn
> - What kubeadm is responsible for, and what it leaves to you.
> - What a machine needs before kubeadm runs, and what each preflight check really tests.
> - Every phase of `kubeadm init` in order, with what exists after each one.
> - How a machine joins as a worker node or as a control plane node, including token discovery, the signature on `cluster-info` and the CA hash.
> - The kubeadm configuration API: its kinds, its versions, its defaults, and how kubelet and kube-proxy settings travel with it.
> - Which files kubeadm leaves on a node, which objects it leaves in the cluster, and who reads them.
> - What `kubeadm reset` removes, what it keeps, and where it can delete more than you expect.
> - Where the documentation and the v1.38.0 code differ.

## Summary

kubeadm is the official command-line tool that turns prepared machines into a Kubernetes cluster. It is a program that you run, not a service. It does its work and exits. After that, the kubelet on each machine keeps the cluster running.

Three commands do most of the work:

- `kubeadm init` creates the first control plane node. It writes certificates, kubeconfig files and static pod manifests, starts the kubelet, waits for the control plane, and then stores its configuration in the new cluster.
- `kubeadm join` adds a machine, as a worker node or as another control plane node. It first makes sure that it talks to the right cluster, and then the kubelet obtains its own certificate.
- `kubeadm reset` undoes most of this on one machine.

Four ideas explain the rest:

1. **kubeadm acts only on the machine where it runs, plus the API server.** It never logs in to another machine. This is a stated constraint of its design (KEP-2502). Everything that one node must tell another goes through the cluster, in ConfigMaps and Secrets.
2. **The work is a list of phases.** Each phase can be run alone or skipped. The phases of `init` run in a fixed order because each needs what the previous ones made.
3. **Trust goes both ways when a node joins.** The node must know that the control plane is genuine, and the control plane must accept the node. A bootstrap token helps with both.
4. **The scope is small on purpose.** kubeadm gives you a control plane, kube-proxy and cluster DNS. It does not prepare the operating system, install a network plugin, provide a load balancer, or make backups.

This file describes kubeadm v1.38.0. Paths that start with `app/` are under `cmd/kubeadm/` in the Kubernetes repository. What each certificate, flag and object is *for* is explained in [[01 - Bootstrapping a Cluster by Hand]]. This file explains who creates them, when, and what can go wrong.

## Terms used here

| Term | Meaning |
|---|---|
| CA (certificate authority) | A key pair whose signature makes other certificates trusted |
| Static pod | A pod that a kubelet starts from a local file, without the API server ([[03 - Cluster Architecture]]) |
| CRI (Container Runtime Interface) | The gRPC interface between the kubelet and the container runtime ([[04 - Container Runtimes - CRI, containerd and runc]]) |
| CNI (Container Network Interface) | The plugin interface that gives pods their network ([[01 - The Network Model and CNI]]) |
| CSR (certificate signing request) | A request to sign a public key for a named identity. Kubernetes has an API object for it |
| TLS bootstrap | The kubelet uses a temporary credential to request its own client certificate |
| Bootstrap token | A short-lived secret such as `abcdef.0123456789abcdef`. The first part is its public ID, the second part is secret |
| Discovery | The step of `kubeadm join` that finds and verifies the cluster |
| Certificate key | A random AES key (AES is a symmetric cipher) that encrypts certificates while they are stored in the cluster for a joining control plane node |
| Advertise address | The IP address of one API server instance |
| Control plane endpoint | One stable address, usually of a load balancer, in front of all API servers |
| Stacked etcd | etcd runs on the control plane nodes themselves. The alternative is external etcd |

## What a machine needs first

kubeadm checks the machine but does not prepare it. These are the documented requirements (Installing kubeadm, Container Runtimes) with the reason for each:

| Need | Why | More |
|---|---|---|
| Linux with a supported kernel, glibc, 2 GB of memory, 2 CPUs for a control plane node | The binaries are dynamically linked, and the components need room | [[04 - Node Operating System, Kernel and Runtime Setup]] |
| Full network connectivity between machines, required ports open | Every component talks over the network | Port table in [[03 - Cluster Architecture]] |
| A unique hostname, MAC address and `product_uuid` | Cloned virtual machines can have identical values, and the installation may fail | |
| A container runtime that implements CRI v1 | The kubelet cannot start any pod without it | [[04 - Container Runtimes - CRI, containerd and runc]] |
| The same cgroup driver in runtime and kubelet: `systemd` on a systemd machine | Two managers of one cgroup tree become unstable under pressure | See below |
| Swap off, or a kubelet configured for it | By default the kubelet refuses to start when swap is on | See below |
| `net.ipv4.ip_forward = 1` | The node must route packets between pods and the network | [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] |
| The kubelet, kubeadm and usually kubectl, with matching versions | kubeadm does not install or upgrade the kubelet | [[06 - Upgrades, Version Skew and API Deprecations]] |

**Cgroup driver.** A cgroup is the kernel object that limits a group of processes. If you leave `cgroupDriver` empty, kubeadm writes `systemd` into the kubelet configuration. But the kubelet asks the runtime for its driver and uses that answer when the runtime supports the question (`RuntimeConfig`). So the setting that counts is the one in the runtime.

**Swap.** The kubeadm check only warns. The kubelet is stricter: with its default `failSwapOn: true` it does not start. So if you ignore the warning, `kubeadm init` gets as far as waiting for a kubelet that never becomes healthy. Turn swap off, or put the swap settings into the `KubeletConfiguration` that you pass to kubeadm.

**Kernel modules and other sysctls.** kubeadm v1.38 checks IP forwarding and nothing else of this kind. A network plugin or a kube-proxy mode can need more, for example `br_netfilter`. That is between you and the plugin.

**Before `init`, the kubelet restarts every few seconds.** The packaged service starts it with a configuration file that does not exist yet. The documentation calls this crash loop expected. It ends when kubeadm writes the file.

### Which versions fit together

| Pair | Rule in v1.38 |
|---|---|
| kubeadm and the control plane version | The same minor version, or one older. For kubeadm 1.38: 1.38 or 1.37 |
| kubeadm and the kubelet on that machine | The same minor version, or up to three older. The kubelet must never be newer than the API server |
| kubeadm for `join` | The same minor version that last created or upgraded the cluster with kubeadm |

> [!warning] `kubeadm join` does not catch a kubelet that is too new
> The check that compares the kubelet with the control plane version runs only in `kubeadm init`. During `join`, kubeadm calls the same check without a control plane version, so it tests only the lower limit (derived from `addCommonChecks` and `JoinNodeChecks` in `app/preflight/checks.go`). Pin the kubelet package yourself.

## How kubeadm is organised

| Command | What it does |
|---|---|
| `kubeadm init` | Creates the first control plane node |
| `kubeadm join` | Adds a worker node or a control plane node |
| `kubeadm reset` | Reverts the local changes on a best-effort basis |
| `kubeadm upgrade` | Moves a node or the cluster to a new version |
| `kubeadm token` | Creates, lists and deletes bootstrap tokens |
| `kubeadm config` | Prints defaults, validates and migrates configuration files, lists and pulls images |
| `kubeadm certs` | Checks and renews certificates, creates a certificate key |
| `kubeadm kubeconfig` | Writes kubeconfig files for additional users |

`init`, `join`, `reset`, `upgrade apply` and `upgrade node` are all built on one small workflow engine (`app/cmd/phases/workflow/runner.go`). It has an ordered list of phases, and some phases have sub-phases. From this follow three practical features:

- `kubeadm init phase <name>` runs one phase alone. This is how you regenerate a manifest or a certificate later.
- `--skip-phases` or the field `skipPhases` leaves phases out. Skipping a parent skips its children too. A wrong phase name is an error, not a no-op.
- A failure stops the whole run at that phase. **There is no rollback.** Files that were already written stay, and the next `kubeadm init` fails in preflight because it finds them. The documented way back is `kubeadm reset`.

`--dry-run` writes the files to a temporary directory under `/etc/kubernetes/tmp`, prints what it would do, and changes nothing else on the machine.

Existing files are respected. If a certificate and its key are already in the certificates directory, kubeadm verifies them against their CA and uses them. The same holds for kubeconfig files with the right CA. This is how you bring your own CA: put it in place before `init`. If you provide only `ca.crt` without its key, and all other certificates and kubeconfig files, kubeadm works in external CA mode and signs nothing ([[03 - Cluster PKI and Certificates]]).

## `kubeadm init`, phase by phase

Before the first phase, kubeadm builds its configuration. It reads flags or the `--config` file, fills in static defaults, and then fills in values that it finds on the machine: the hostname as node name, the address of the interface with the default route as advertise address, the runtime socket, and a random bootstrap token. If you give no Kubernetes version, it asks `https://dl.k8s.io` for the latest stable release. It never picks a minor version newer than itself, and without internet access it falls back to its own version after a timeout of 10 seconds.

```mermaid
flowchart TD
  A["1 preflight"] --> B["2 certs"]
  B --> C["3 kubeconfig"]
  C --> D["4 etcd"]
  D --> E["5 control-plane"]
  E --> F["6 kubelet-start"]
  F --> G["7 wait-control-plane"]
  G --> H["8 upload-config"]
  H --> I["9 upload-certs (only with --upload-certs)"]
  I --> J["10 mark-control-plane"]
  J --> K["11 bootstrap-token"]
  K --> L["12 kubelet-finalize"]
  L --> M["13 addon"]
  M --> N["14 show-join-command"]
  subgraph files ["Only local files, no API server yet"]
    B
    C
    D
    E
  end
  subgraph api ["Objects written through the API server"]
    H
    I
    J
    K
    M
  end
```

1. **`preflight`** checks the machine and pulls the images. The checks are listed in the next section. Images are pulled here so that a slow download does not use up the waiting time later.
   *After it:* seven images are on the machine. Nothing else has changed.

2. **`certs`** creates three CAs and seven certificates signed by them, plus the key pair for service account tokens. With external etcd, the etcd CA and its certificates are skipped. CA certificates are valid for 10 years, all others for 1 year. Both can be changed in the configuration.
   *After it:* `/etc/kubernetes/pki` is complete. The full list with subjects is in [[03 - Cluster PKI and Certificates]].

3. **`kubeconfig`** creates five kubeconfig files, each with an embedded client certificate: `admin.conf`, `super-admin.conf`, `kubelet.conf`, `controller-manager.conf` and `scheduler.conf`. The two administrator files point to the control plane endpoint. The other three point to the API server on this machine.
   *After it:* every component has an identity, but nothing is running.

4. **`etcd`** (sub-phase `local`) creates the data directory `/var/lib/etcd` and writes `etcd.yaml`. It is skipped with external etcd. Its flags are explained in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].
   *After it:* one manifest is in `/etc/kubernetes/manifests`.

5. **`control-plane`** writes `kube-apiserver.yaml`, `kube-controller-manager.yaml` and `kube-scheduler.yaml`.
   *After it:* four manifests exist. The kubelet does not read them yet, because it has no configuration.

6. **`kubelet-start`** stops the kubelet, writes `kubeadm-flags.env`, `instance-config.yaml` and `config.yaml` in `/var/lib/kubelet`, and starts it again. The service is stopped first so that it does not read half-written files.
   *After it:* the kubelet runs and starts the four static pods.

7. **`wait-control-plane`** first makes the administrator account usable, and then waits for health.
   - The certificate in `admin.conf` belongs to the group `kubeadm:cluster-admins`, which has no rights in a new cluster. kubeadm tries to create the ClusterRoleBinding of that name with `admin.conf`. When the API server answers "forbidden", kubeadm creates it with `super-admin.conf`, whose group `system:masters` always has full rights.
   - Then it asks the kubelet for `/healthz` on `127.0.0.1:10248`, for up to 4 minutes.
   - Then it asks kube-apiserver and kube-scheduler for `/livez` and kube-controller-manager for `/healthz`, for up to 4 minutes.

   *After it:* the control plane works, and `admin.conf` is an administrator through RBAC (role-based access control). Since Kubernetes stores this right in a binding, you can take it away again. A certificate in `system:masters` cannot be restricted (KEP-4214).

8. **`upload-config`** stores the `ClusterConfiguration` in the ConfigMap `kubeadm-config` and the kubelet settings in the ConfigMap `kubelet-config`, both in `kube-system`. It also creates the RBAC rules that let nodes and bootstrap tokens read them.
   *After it:* other machines can learn how this cluster is configured.

9. **`upload-certs`** does nothing unless you pass `--upload-certs`. With it, kubeadm encrypts the shared CAs and keys and stores them in the Secret `kubeadm-certs`. See the section on joining a control plane node.

10. **`mark-control-plane`** patches the Node object. It adds the labels `node-role.kubernetes.io/control-plane` and `node.kubernetes.io/exclude-from-external-load-balancers`, and the taint `node-role.kubernetes.io/control-plane:NoSchedule`.
    *After it:* ordinary pods are not scheduled here, and cloud load balancers leave this node out.

11. **`bootstrap-token`** creates the token as a Secret, the RBAC rules for joining, and the public ConfigMap `cluster-info` in the namespace `kube-public`.
    *After it:* other machines can join.

12. **`kubelet-finalize`** changes `kubelet.conf`. The file so far contains the certificate that kubeadm made, which is valid for one year and would never change. The kubelet has meanwhile copied it to its own store, where it rotates it. kubeadm replaces the embedded data with the path `/var/lib/kubelet/pki/kubelet-client-current.pem` and restarts the kubelet.
    *After it:* a kubelet restart uses the newest certificate, not the original one.

13. **`addon`** installs CoreDNS (a Deployment with 2 replicas, the Service `kube-dns`, a ConfigMap) and kube-proxy (a DaemonSet and a ConfigMap) through the API server.
    *After it:* kube-proxy runs. The CoreDNS pods stay `Pending`. **This is expected**: the node is not ready until a network plugin is installed.

14. **`show-join-command`** prints the commands for the next machines. The command for control plane nodes is printed only if you set a control plane endpoint.

> [!warning] In v1.38.0 the API server must answer within 1 minute, not 4
> The documentation says that `kubeadm init` waits up to 4 minutes for the control plane. In v1.38.0, the first action of `wait-control-plane` is the ClusterRoleBinding request described in phase 7. It is repeated for only `timeouts.kubernetesAPICall`, which is 1 minute by default. If the API server is slower than that, `init` fails before the 4-minute waits even begin (derived from `app/cmd/phases/init/waitcontrolplane.go`, `Client()` in `app/cmd/init.go` and `EnsureAdminClusterRoleBinding` in `app/phases/kubeconfig/kubeconfig.go`). On slow machines, raise `kubernetesAPICall` as well as `controlPlaneComponentHealthCheck`.

### Why this order

- **Files before processes.** Phases 2 to 5 need no running component. So everything the kubelet will need is complete before it starts.
- **Static pods solve the starting problem.** The API server runs in a pod, and normally a pod needs an API server. The kubelet can start a pod from a file, so it breaks the circle ([[01 - The Kubelet - Architecture and the Sync Loop]]).
- **The configuration is uploaded only after health is proven.** A failed `init` therefore leaves no half-true record in the cluster.
- **kubeadm talks to the local API server.** During `init`, it loads `admin.conf` but replaces the address with the local advertise address. The control plane endpoint may be a load balancer that does not route yet.
- **Add-ons come last,** because they are ordinary API objects and need controllers and a scheduler to become pods.

### What the static pods have in common

All four run in `kube-system` with `hostNetwork: true`, because no pod network exists yet. They have the priority class `system-node-critical` and the seccomp profile `RuntimeDefault`. They carry the labels `component` and `tier: control-plane`. Their CPU requests are 250m for the API server, 200m for the controller manager, 100m for the scheduler and 100m for etcd. Together that is 650m, a third of a 2-CPU machine.

Two annotations matter to kubeadm itself. `kubeadm.kubernetes.io/kube-apiserver.advertise-address.endpoint` on the API server pod and `kubeadm.kubernetes.io/etcd.advertise-client-urls` on the etcd pod tell later kubeadm runs where the instances are. Older versions kept this list in a `ClusterStatus` object. It was removed because it could become wrong (KEP-2506).

If kubeadm's own environment has variables that end in `_proxy`, such as `HTTPS_PROXY`, it copies them into the control plane pods and kube-proxy. A forgotten proxy variable in your shell so becomes part of the cluster.

## Preflight checks

A check returns errors, warnings or both. Errors stop kubeadm. `--ignore-preflight-errors=<name>` turns the errors of that check into warnings. The name is the word in brackets in the output, and case does not matter. The value `all` does this for every check, which is rarely wise.

The table was derived from `app/preflight/checks.go` and `checks_linux.go` for Linux. "init" means the first control plane node, "worker" a worker join, and "cp-join" the additional checks when a control plane node joins (it also runs the worker checks, except the one for `ca.crt`).

| Name | What it tests | Result | When |
|---|---|---|---|
| `IsPrivilegedUser` | The user is root. Runs first, alone | Error | All |
| `NumCPU`, `Mem` | At least 2 CPUs and 1700 MB of memory | Error | init, cp-join |
| `KubernetesVersion` | The requested version is not newer than kubeadm's minor version | Warning | init, cp-join |
| `KubeletVersion` | The kubelet is at most three minor versions older than kubeadm. In `init`, it is also not newer than the control plane | Error | init, worker |
| `CRI` | The runtime socket answers and the runtime reports that it is ready | Error | init, worker |
| `ContainerRuntimeVersion` | The runtime supports `RuntimeConfig` (containerd 1.x does not) | Warning | init, worker |
| `SystemVerification` | Kernel options, cgroup controllers, kernel version | See below | init, worker |
| `Swap` | `/proc/swaps` lists a device | Warning | init, worker |
| `FileContent--proc-sys-net-ipv4-ip_forward` | IP forwarding is on. The IPv6 variant exists too | Error | init; worker only if the endpoint is an IP address |
| `FileExisting-losetup`, `-mount`, `-cp` | The program is in the search path | Error | init, worker |
| `FileExisting-getent` | Same, needed for user namespaces | Warning | init, worker |
| `Hostname` | The node name is valid and resolves | Warning | init, worker |
| `Service-kubelet` | The service exists and is enabled | Warning | init, worker |
| `Firewalld` | The firewalld service is active | Warning | init, cp-join |
| `Port-6443`, `-10259`, `-10257` | API server, scheduler and controller manager ports are free | Error | init, cp-join |
| `Port-10250` | The kubelet port is free | Error | init, worker |
| `Port-2379`, `-2380` | etcd ports are free on the node address | Error | init, cp-join, local etcd |
| `DirAvailable--var-lib-etcd` | The etcd data directory is missing or empty | Error | init, cp-join, local etcd |
| `FileAvailable--etc-kubernetes-manifests-…` | None of the four manifests exists | Error | init, cp-join |
| `FileAvailable--etc-kubernetes-kubelet.conf`, `…bootstrap-kubelet.conf` | The machine has not joined already | Error | worker |
| `FileAvailable--etc-kubernetes-pki-ca.crt` | No old CA certificate | Error | worker, not cp-join |
| `HTTPProxy`, `HTTPProxyCIDR` | Connections to the API server, the Service range and the pod range would not use a proxy | Warning | init, cp-join; workers only `HTTPProxy` |
| `ExternalEtcdVersion` | External etcd is 3.5.24 or newer | Error | init, external etcd |
| `ExternalEtcdClientCertificates` | The configured files exist | Error | init; cp-join without a certificate key |
| `ImagePull` | All images can be pulled | Error | init, cp-join |

`SystemVerification` runs three validators from the project `kubernetes/system-validators` (v1.12.1):

- **Error:** a required kernel option is off (for example `CONFIG_NAMESPACES` or `CONFIG_MEMCG`), or no kernel configuration file can be found at all.
- **Error:** a required cgroup controller is missing.
- **Error:** the machine uses cgroup v1 and the kubelet is 1.35 or newer. The kubelet itself would refuse to start too, unless you set `failCgroupV1: false`.
- **Warning:** the kernel version is not on the supported list, or an optional feature is missing.

> [!warning] A worker node can pass preflight without IP forwarding
> kubeadm tests `ip_forward` during a worker join only if you give the API server's address as an IP. With a DNS name, or with file discovery, the test is not made (derived from `JoinNodeChecks`). The node joins, and pod traffic then fails, unless the network plugin turns forwarding on.

## Joining a worker node

The command that `init` prints has three pieces of information: an address, a token, and a hash.

```bash
kubeadm join api.cluster.example.com:6443 --token abcdef.0123456789abcdef \
  --discovery-token-ca-cert-hash sha256:<64 hexadecimal digits>
```

### Step by step

```mermaid
sequenceDiagram
  participant K as "kubeadm on the new machine"
  participant A as "API server"
  participant L as "kubelet on the new machine"
  participant C as "kube-controller-manager"
  K->>K: "worker preflight checks"
  K->>A: "GET ConfigMap cluster-info, anonymous, server not verified"
  A-->>K: "CA certificate, server address, signatures"
  K->>K: "check signature with the token, check CA hash"
  K->>A: "GET cluster-info again, server verified with that CA"
  K->>A: "GET kubeadm-config, kube-proxy, kubelet-config, with the token"
  K->>K: "write bootstrap-kubelet.conf and ca.crt"
  K->>A: "GET Node with my name: not Ready and in use?"
  K->>L: "write configuration, restart"
  L->>A: "create CSR, with the token"
  C->>A: "approve, then sign the CSR"
  A-->>L: "client certificate"
  L->>A: "create Node, with the certificate"
  K->>K: "kubelet.conf is usable: delete bootstrap-kubelet.conf"
```

The phases of `kubeadm join` are `preflight`, `control-plane-prepare`, `check-etcd` (hidden in the help text), `kubelet-start`, `etcd-join`, `kubelet-wait-bootstrap`, `control-plane-join` and `wait-control-plane`. On a worker node, only three of them do anything:

1. **`preflight`** runs the checks. Then it performs discovery, which is part of this phase. Then it reads the cluster's configuration with the identity of the token. No images are pulled.
2. **`kubelet-start`** does the following:
   - It writes `/etc/kubernetes/bootstrap-kubelet.conf` with the token, and `/etc/kubernetes/pki/ca.crt`.
   - It asks for a Node with the same name. If one exists and is `Ready`, it stops with an error. Two kubelets with one name would overwrite each other's status. A Node that exists but is not ready is accepted, so that you can reinstall a dead machine under its old name.
   - It writes the kubelet's files and restarts the service.
3. **`kubelet-wait-bootstrap`** waits up to 4 minutes for the kubelet's health endpoint, and then up to 5 minutes until `/etc/kubernetes/kubelet.conf` and the certificate it names can be loaded. In every case, success or failure, it deletes `bootstrap-kubelet.conf`.

**What the kubelet does in the meantime.** It finds no `kubelet.conf`, so it uses the bootstrap file. It creates a key pair and a CertificateSigningRequest. The token makes it the user `system:bootstrap:<token id>` in the group `system:bootstrappers:kubeadm:default-node-token`. kubeadm bound this group to a role that lets the approving controller accept such requests automatically. The signing controller signs with the cluster CA, by default for one year. From then on the kubelet is `system:node:<name>`, and it rotates the certificate itself.

> [!info] "This node has joined the cluster" does not mean that the node is ready
> kubeadm waits for the credential, not for the Node condition `Ready`. A node without a working network plugin joins successfully and stays `NotReady`.

One detail surprises people. **The address on the command line is used only for discovery.** The kubelet gets the server address from the `cluster-info` ConfigMap, which was copied from `admin.conf`, so it is the control plane endpoint. If that endpoint is wrong or not reachable from the new machine, discovery works and the join fails later.

## Discovery: how the new machine knows it is the right cluster

At the start, the machine has no CA certificate, so it cannot verify any server. Somebody on the network could answer in place of the API server and hand out a false CA. The machine would then run whatever pods the attacker sends. Discovery prevents this.

### The signature on `cluster-info`

The ConfigMap `cluster-info` in the namespace `kube-public` holds a small kubeconfig with the CA certificate and the server address. Anyone may read it without logging in, because kubeadm grants this one object to the user `system:anonymous`. It contains nothing secret.

It also contains one signature per bootstrap token, under the key `jws-kubeconfig-<token id>`. JWS (JSON Web Signature) is a standard format for signatures. The algorithm here is HMAC-SHA256, a checksum that needs a shared secret. The secret is the second part of the token. The controller `bootstrap-signer-controller` in kube-controller-manager maintains these signatures. It adds one when a token appears, and removes it when the token expires or is deleted. kubeadm turns this controller on. It is off by default.

With a token and a CA hash, `kubeadm join` does this (`app/discovery/token/token.go`):

1. It reads `cluster-info` over TLS *without* verifying the server.
2. It waits until a signature for its token ID is present. It tries every 5 seconds for up to 5 minutes, because a new token is signed a moment after it is created.
3. It computes the signature itself and compares. Now it knows: whoever made this content has the token.
4. It computes the SHA-256 hash of the CA's public key and compares it with the hash you gave. Now it knows: this is the CA you meant.
5. It connects a second time, and now verifies the server with that CA. It reads `cluster-info` again and requires exactly the same content.

### Why the hash is needed as well as the token

HMAC is symmetric. Whoever can check the signature can also create it. Every machine that ever received the token could therefore sign a false `cluster-info` and impersonate the control plane towards the next machine. The CA hash closes this gap. It is a fingerprint of a public key, so it is not secret, and knowing it does not help an attacker. For this reason, kubeadm refuses token discovery without a hash unless you explicitly ask for it.

### The four options

| Option | The trust comes from | If the token leaks | When it fits |
|---|---|---|---|
| Token and CA hash (`--token`, `--discovery-token-ca-cert-hash`) | The hash, which you carry over a safe channel | Others can join nodes, but cannot impersonate the control plane | The default, and right for most clusters |
| Token without hash (`--discovery-token-unsafe-skip-ca-verification`) | Only the token | Others can join nodes, **and** can impersonate the control plane to joining machines if they control the network | Only if you cannot know the CA before the machines start. Creating the CA in advance is better |
| Local file (`--discovery-file path`) | The way the file reached the machine | Depends on what the file contains | Automated provisioning |
| HTTPS address (`--discovery-file https://…`) | The CAs that the operating system trusts, and whoever controls that web server | Same as for a file | Provisioning with an internal web server that you protect well |

A discovery file is an ordinary kubeconfig with a server and a CA. If it also contains a credential, that credential is used for TLS bootstrap, and the file is a secret. If not, you also pass `--tls-bootstrap-token`.

If you do not want `cluster-info` to be public, you can delete the RoleBinding `kubeadm:bootstrap-signer-clusterinfo` and use file discovery. Documented on the kubeadm join page. Restricting anonymous access in the API server has the same effect on token discovery ([[02 - Authentication]]).

### What a bootstrap token can do

Treat a token as a real credential while it lives. The group behind it can:

- create a CSR for a kubelet and get it approved automatically, which means joining a machine;
- read Node objects by name;
- read the ConfigMaps `kubeadm-config`, `kubelet-config` and `kube-proxy`;
- read the Secret `kubeadm-certs`, if it exists. Its content is encrypted with the certificate key.

The default lifetime is 24 hours. A lifetime of 0 means that the token never expires. **Documented** ways to be stricter: delete the ClusterRoleBinding `kubeadm:node-autoapprove-bootstrap` and approve each CSR by hand, or delete tokens as soon as the machines have joined.

## Joining a control plane node

Another control plane node needs the same CAs and the same service account key as the first one. Otherwise its API server would reject certificates and tokens that the others accept. It also needs a **control plane endpoint**. kubeadm refuses to add a control plane node if the cluster was created without `controlPlaneEndpoint`, and the documentation says that converting such a cluster is not supported. So set it at the first `init`, even if it is only a DNS name for one machine.

### Getting the shared keys to the new machine

You can copy the files yourself, or let kubeadm carry them (KEP-2502):

1. On the first node, `--upload-certs` makes kubeadm generate a certificate key of 32 random bytes and print it. The key is not stored in the cluster.
2. kubeadm encrypts `ca.crt`, `ca.key`, `sa.pub`, `sa.key`, the front proxy CA and the etcd CA with AES-256-GCM (an encryption mode that also detects changes). With external etcd, it takes the etcd client certificate and key instead of the etcd CA.
3. It creates a second bootstrap token with a lifetime of 2 hours and no permitted usage. The Secret `kubeadm-certs` gets an owner reference to this token's Secret.
4. After 2 hours, `token-cleaner-controller` deletes the token, and the garbage collector deletes `kubeadm-certs` with it. The extra token is only a timer. Kubernetes has no lifetime field for Secrets, so kubeadm uses the one kind of Secret that is cleaned up ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).
5. The new machine passes `--certificate-key`, reads the Secret with its bootstrap token, and decrypts it.

> [!danger] Token plus certificate key equals the whole cluster
> Someone who has a valid bootstrap token and the certificate key can read the private key of the cluster CA while `kubeadm-certs` exists. With that key, one can create a certificate for any identity. Do not store the printed command in a ticket, a chat or a shell history that others can read.

If the two hours are over, `kubeadm init phase upload-certs --upload-certs` on an existing control plane node uploads the files again with a **new** key.

### Step by step

1. **`preflight`** does everything a worker join does. Then it checks for a control plane endpoint and, without a certificate key, for the shared files on disk. Then it runs the control plane checks and pulls the images.
2. **`control-plane-prepare`** downloads and decrypts the shared files. Then it creates the certificates that belong to this machine, `admin.conf`, `controller-manager.conf` and `scheduler.conf`, and three manifests. It does not create `super-admin.conf`; only `init` does.
3. **`check-etcd`** requires a healthy majority of etcd members before it touches anything.
4. **`kubelet-start`** is the same as for a worker, with one difference: the kubelet's server address is changed to the API server **on this machine**. The static pods start, but this API server cannot become healthy, because its etcd does not exist yet.
5. **`etcd-join`** adds the machine to etcd as a learner, a member that receives data but has no vote. It writes `etcd.yaml`, waits until the member has started, and promotes it to a voting member. Each step may take up to 2 minutes. It is skipped with external etcd.
6. **`kubelet-wait-bootstrap`** can succeed only now. The local API server works, so the kubelet can send its CSR through it.
7. **`control-plane-join`** adds the same labels and taint as `init`.
8. **`wait-control-plane`** waits for all three local components, up to 4 minutes.

**Why the kubelet talks to its own API server.** In a rolling upgrade, a new machine may have a newer kubelet than the old API servers. Through the load balancer, that kubelet could reach an older API server, which the version skew policy forbids. With the local one, the versions always match (KEP-4471). The price: when the local API server is down, this node becomes `NotReady`, although the cluster is fine. The KEP names this risk.

**Why a learner first.** Adding a voting member changes the majority at once. In a cluster with one member, the majority becomes two, and etcd stops until the new member has started and connected. A learner does not count, so a machine that never comes up does not harm the cluster (KEP-3614). etcd allows one learner at a time by default. If several control plane nodes join together, kubeadm repeats the request for up to 2 minutes, so join them one after another.

What does **not** come along: patches, and any file that `extraVolumes` refers to, such as an audit policy. The flags come from `kubeadm-config`, so the new API server gets `--audit-policy-file`, but the file itself must already be on the machine. How many nodes you need and what fails when one is lost is in [[05 - High Availability Control Planes]].

## The configuration API

Flags are enough for a trial. For anything you want to repeat, use a file with `--config`. It is a YAML file with one or more documents. The types look like Kubernetes objects, but only kubeadm reads them. The API server does not serve them.

### Kinds

| Kind | Used by | Scope | Main content |
|---|---|---|---|
| `InitConfiguration` | `init` | This node, this run | Bootstrap tokens, node registration, local API endpoint, certificate key, phases to skip, patches, timeouts |
| `ClusterConfiguration` | `init`, then stored | Whole cluster | Version, networks, endpoint, component flags and volumes, etcd, images, certificate settings |
| `JoinConfiguration` | `join` | This node | Discovery, node registration, optional `controlPlane` |
| `ResetConfiguration` | `reset` | This node | Certificates directory, runtime socket, force, unmount flags |
| `UpgradeConfiguration` | `upgrade` | This run | One section each for `apply`, `node`, `plan` and `diff` |
| `KubeletConfiguration` | `init` | All kubelets | The kubelet's own type, `kubelet.config.k8s.io/v1beta1` |
| `KubeProxyConfiguration` | `init` | All kube-proxy pods | kube-proxy's own type, `kubeproxy.config.k8s.io/v1alpha1` |

`init` needs an `InitConfiguration` or a `ClusterConfiguration`, or both. A `join` file is read only for its `JoinConfiguration`. Other documents are ignored with a warning, because the kubelet settings come from the cluster.

### Versions

| Version of `kubeadm.k8s.io` | State in v1.38.0 |
|---|---|
| `v1beta4` | The current version. Used for reading, writing and for `kubeadm-config` |
| `v1` | Unfinished. In the code since v1.37 and marked experimental. `init`, `join` and `upgrade` reject it. Do not use it yet |
| `v1beta3` and older | Rejected. `v1beta3` was deprecated in v1.31 and removed in v1.37. Use a kubeadm 1.35 or 1.36 binary with `kubeadm config migrate` to convert an old file |

**The state of `v1`.** No API server serves any of these versions, so "current" only means what kubeadm reads and writes. The v1.37 changelog calls `v1` a placeholder that cannot be used yet, and the v1.38 changelog calls it "still disabled (WIP)", work in progress. The documentation has a reference page for `v1beta4` and none for `v1`. In the source, `v1` is registered behind `v1beta4` in priority, its package comment still has open TODO items, and `init`, `join` and `upgrade` stop with `experimental API spec: … is not allowed`. The flag `--allow-experimental-api` exists only for `kubeadm config validate` and `migrate`. In v1.38.0, `migrate` still writes `v1beta4` even with that flag. `kubeadm reset` is the exception that would accept a `v1` file (derived from `app/util/config/common.go`, `app/apis/kubeadm/scheme/scheme.go` and `app/cmd/reset.go`).

The types of `v1` differ from `v1beta4` in one point so far: a field `mergeMethod` on arguments. `append` and `prepend` join your value to kubeadm's value, and empty means replace. In `v1beta4` there is no such choice: your value always **replaces** kubeadm's value of the same name. If you set `enable-admission-plugins` and leave out `NodeRestriction`, that protection is gone ([[12 - Cluster Hardening and Benchmarks]]).

### A small example

Two files for a cluster with a stable endpoint. The first is for `kubeadm init` on `cp-1`:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: InitConfiguration
nodeRegistration:
  name: cp-1
  kubeletExtraArgs:
    - name: node-ip
      value: 192.0.2.11
localAPIEndpoint:
  advertiseAddress: 192.0.2.11
timeouts:
  kubernetesAPICall: 4m0s
---
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: v1.38.0
clusterName: example
controlPlaneEndpoint: api.cluster.example.com:6443
networking:
  serviceSubnet: 10.96.0.0/16
  podSubnet: 10.244.0.0/16
apiServer:
  extraArgs:
    - name: profiling
      value: "false"
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
containerLogMaxSize: 50Mi
---
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
mode: nftables
```

The second is for `kubeadm join` on another control plane node. Without the `controlPlane` section it would describe a worker node:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
nodeRegistration:
  name: cp-2
discovery:
  bootstrapToken:
    apiServerEndpoint: api.cluster.example.com:6443
    token: abcdef.0123456789abcdef
    caCertHashes:
      - sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
controlPlane:
  localAPIEndpoint:
    advertiseAddress: 192.0.2.12
  certificateKey: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

The fields were checked against the Go types in `app/apis/kubeadm/v1beta4/types.go`. The token, hash and key are placeholders. Such a file contains secrets, so protect it and delete it afterwards.

> [!warning] A misspelled field is only a warning
> `kubeadm init` and `kubeadm join` print a warning for an unknown or duplicate field and go on without it. A typing error in `podSubnet` gives you a cluster without a pod range. `kubeadm config validate --config <file>` treats the same problem as an error, so run it first (derived from the parameter `strictErrors` in `app/util/config/`).

`--config` cannot be combined with most other flags. Allowed are, among others, `--ignore-preflight-errors`, `--dry-run`, `--node-name`, `--upload-certs` and all `--skip-…` flags. Not allowed are for example `--certificate-key`, `--control-plane` and `--patches`; they have fields. There is no field for `--upload-certs`.

### Defaults worth knowing

| Field | Default |
|---|---|
| `kubernetesVersion` | `stable-1`, resolved as described above |
| `networking.serviceSubnet` | `10.96.0.0/12`. This is also the largest range that kubeadm accepts for IPv4 |
| `networking.podSubnet` | Empty. Then no node gets a pod range from Kubernetes |
| `networking.dnsDomain` | `cluster.local` |
| `localAPIEndpoint.bindPort` | 6443 |
| `certificatesDir` | `/etc/kubernetes/pki` |
| `imageRepository` | `registry.k8s.io` |
| `encryptionAlgorithm` | `RSA-2048`. Also `RSA-3072`, `RSA-4096`, `ECDSA-P256`, `ECDSA-P384`, and new in v1.38 `ML-DSA-44`, `-65` and `-87`, which every component must support |
| `certificateValidityPeriod`, `caCertificateValidityPeriod` | 8760h (1 year), 87600h (10 years) |
| `etcd.local.dataDir` | `/var/lib/etcd` |
| `nodeRegistration.taints` | Not set: the control plane taint. An empty list `[]` means no taint |
| `nodeRegistration.criSocket` | Detected. If several known sockets answer, kubeadm stops and asks you to choose |
| `nodeRegistration.imagePullPolicy`, `imagePullSerial` | `IfNotPresent`, `true` |
| `timeouts` | `controlPlaneComponentHealthCheck` 4m, `kubeletHealthCheck` 4m, `kubernetesAPICall` 1m, `etcdAPICall` 2m, `tlsBootstrap` 5m, `discovery` 5m, `upgradeManifests` 5m |

Image versions that kubeadm v1.38.0 uses for Kubernetes v1.38.0: the four Kubernetes images with tag `v1.38.0`, etcd `3.7.3-0`, CoreDNS `v1.15.0` and pause `3.10.2`. The pause image is really chosen by the container runtime. kubeadm pulls its own version and warns if the runtime is configured with another one. `kubeadm config images list` prints the list for your configuration, which you need for an installation without internet access.

If you set `podSubnet`, kubeadm gives it to kube-controller-manager as `--cluster-cidr` with `--allocate-node-cidrs=true`, and to kube-proxy as `clusterCIDR`. Whether your network plugin uses it depends on the plugin.

### Kubelet and kube-proxy settings

The two component types are not part of `ClusterConfiguration`. kubeadm holds them beside it in memory and stores each in its own ConfigMap. When you leave fields empty, kubeadm fills in some of its own values before the component's defaults apply:

- **Kubelet:** `staticPodPath`, `clusterDNS` (the 10th address of the Service range), `clusterDomain`, the client CA file, anonymous access off, webhook authentication and authorization on, health endpoint on `127.0.0.1:10248`, `cgroupDriver: systemd`. `rotateCertificates` is always set to true, even if you write false.
- **kube-proxy:** `bindAddress`, `clusterCIDR`, the kubeconfig path, and `mode: iptables` if you give no mode.

If you override a value that kubeadm considers important, it warns and accepts yours.

kubeadm also remembers whether *you* or *it* wrote these settings. A ConfigMap that contains only generated values gets the annotation `kubeadm.kubernetes.io/component-config.hash` with a checksum. If the content no longer matches the checksum, or there is none, kubeadm treats it as yours (`app/componentconfigs/checksums.go`). This matters when a component's configuration version changes: generated content can be regenerated, but yours must be migrated by you.

**Settings for one node only** can go to three places. They are listed here from weakest to strongest:

1. `/var/lib/kubelet/config.yaml`, which is the cluster-wide content plus your patches plus `instance-config.yaml`.
2. `kubeletExtraArgs`, written to `/var/lib/kubelet/kubeadm-flags.env`. Flags win over the file.
3. `KUBELET_EXTRA_ARGS` in `/etc/default/kubelet` (or `/etc/sysconfig/kubelet`). The packaged service puts it last. kubeadm never touches this file.

`instance-config.yaml` holds one field, `containerRuntimeEndpoint`, because the socket can differ per machine. Older versions kept it as an annotation on the Node (KEP-4656). It is applied after your patches, so a patch cannot change the endpoint. Set `criSocket` instead.

### Patches

For changes that `extraArgs` cannot express, such as resource limits or a label on a static pod, kubeadm can patch what it generates. You name a directory in `patches.directory` or `--patches`. The file names carry the meaning: `target[suffix][+patchtype].extension`, for example `kube-apiserver0+merge.yaml`.

- **Target:** `kube-apiserver`, `kube-controller-manager`, `kube-scheduler`, `etcd`, `kubeletconfiguration`, `corednsdeployment` or `kubeproxydaemonset`.
- **Patch type:** `strategic` (the default), `merge` or `json`. They are explained in [[06 - Declarative Management and Server-Side Apply]].
- **Suffix:** any text. It decides the order.

Files with an unknown target are skipped, with a line in the output. The feature is marked beta in the documentation.

> [!warning] Patches live only on your disk
> kubeadm does not store patches in the cluster. If you leave them out at the next `kubeadm upgrade`, the regenerated manifests lose them without an error. Keep the directory on every control plane node and under version control.

### Feature gates of kubeadm

kubeadm has its own feature gates. They are not the gates of Kubernetes components, which you pass through `extraArgs` or the component configuration. In v1.38.0 there is exactly one:

| Gate | Stage | Default | Effect |
|---|---|---|---|
| `RootlessControlPlane` | Alpha since v1.22, deprecated since v1.31 | Off | Runs the control plane containers as separate non-root users |

It is to be replaced by user namespaces. The gates `ControlPlaneKubeletLocalMode`, `EtcdLearnerMode`, `NodeLocalCRISocket`, `WaitForAllControlPlaneComponents` and `PublicKeysECDSA` are gone, and an unknown gate is an error. The behaviour of the first four is now always on. ECDSA keys are chosen with `encryptionAlgorithm`.

## What kubeadm leaves behind

### On a control plane node

```text
/etc/kubernetes/
├── admin.conf                      administrator, group kubeadm:cluster-admins
├── super-admin.conf                emergency administrator, only on the init node
├── kubelet.conf                    identity of this node, points to the local API server
├── controller-manager.conf         identity of kube-controller-manager
├── scheduler.conf                  identity of kube-scheduler
├── manifests/                      static pods, watched by the kubelet
│   ├── etcd.yaml                   not with external etcd
│   ├── kube-apiserver.yaml
│   ├── kube-controller-manager.yaml
│   └── kube-scheduler.yaml
├── pki/
│   ├── ca.crt, ca.key              cluster CA                               (shared)
│   ├── sa.pub, sa.key              signs service account tokens             (shared)
│   ├── front-proxy-ca.crt, .key    CA for aggregated APIs                   (shared)
│   ├── apiserver.crt, .key         serving certificate of the API server
│   ├── apiserver-kubelet-client.crt, .key    API server to kubelet
│   ├── apiserver-etcd-client.crt, .key       API server to etcd
│   ├── front-proxy-client.crt, .key          API server to aggregated APIs
│   └── etcd/
│       ├── ca.crt, ca.key          etcd CA                                  (shared)
│       ├── server.crt, .key        serving certificate of etcd
│       ├── peer.crt, .key          etcd to etcd
│       └── healthcheck-client.crt, .key      used by kubeadm to reach etcd
└── tmp/                            dry-run output and upgrade backups, if any

/var/lib/etcd/                      all cluster data (stacked etcd)

/var/lib/kubelet/
├── config.yaml                     kubelet configuration, final result
├── instance-config.yaml            runtime socket of this machine
├── kubeadm-flags.env               variable KUBELET_KUBEADM_ARGS
└── pki/                            written by the kubelet, not by kubeadm
    ├── kubelet-client-<time>.pem   client certificate and key
    ├── kubelet-client-current.pem  link to the newest one
    └── kubelet.crt, kubelet.key    self-signed serving certificate
```

"Shared" files must be identical on all control plane nodes. The others are created on each machine.

### On a worker node

```text
/etc/kubernetes/
├── kubelet.conf                    written by the kubelet after TLS bootstrap
└── pki/ca.crt                      cluster CA certificate, no key

/var/lib/kubelet/                   the same files as above
```

No private key of a CA and no administrator credential ever reaches a worker node. `bootstrap-kubelet.conf` exists only during the join.

The file that ties the kubelet to all this comes from the kubeadm *package*, not from the program: `/usr/lib/systemd/system/kubelet.service.d/10-kubeadm.conf`. It passes the paths of the two kubeconfig files and of `config.yaml`, and it reads the two environment files. If you install the binaries without a package manager, you must create it yourself.

### In the cluster

| Object | Namespace | Written in phase | Read by |
|---|---|---|---|
| ConfigMap `kubeadm-config` (key `ClusterConfiguration`) | `kube-system` | `upload-config` | Only kubeadm: `join`, `upgrade`, `reset` |
| ConfigMap `kubelet-config` (key `kubelet`) | `kube-system` | `upload-config` | kubeadm: `join`, `upgrade`. **Not** the kubelet |
| ConfigMap `kube-proxy` (keys `config.conf`, `kubeconfig.conf`) | `kube-system` | `addon` | kube-proxy pods, as a volume; kubeadm |
| ConfigMap `coredns` (key `Corefile`) | `kube-system` | `addon` | CoreDNS pods |
| ConfigMap `cluster-info` | `kube-public` | `bootstrap-token` | `kubeadm join`, without login |
| Secret `bootstrap-token-<id>` | `kube-system` | `bootstrap-token` | API server (authentication), signing controller, cleaning controller |
| Secret `kubeadm-certs` | `kube-system` | `upload-certs`, optional | `kubeadm join` for control plane nodes |

`kubeadm-config` contains no tokens and no node-specific settings. It also contains no kubelet or kube-proxy settings.

> [!warning] Editing these ConfigMaps changes nothing by itself
> `kubeadm-config` and `kubelet-config` are records for the next kubeadm run. After an edit, you must regenerate or edit the files on each node (`kubeadm init phase …`, `kubeadm upgrade node phase kubelet-config`) and restart what uses them. The other direction is just as important: if you edit only a manifest on a node, the next upgrade overwrites it from `kubeadm-config`. Documented under "Reconfiguring a kubeadm cluster".

The RBAC objects that make joining and daily operation possible:

| Binding | Gives | To |
|---|---|---|
| `kubeadm:cluster-admins` | `cluster-admin` | Group `kubeadm:cluster-admins` (`admin.conf`) |
| `kubeadm:kubelet-bootstrap` | Create CSRs | Bootstrap tokens |
| `kubeadm:node-autoapprove-bootstrap` | Automatic approval of the first client certificate | Bootstrap tokens |
| `kubeadm:node-autoapprove-certificate-rotation` | Automatic approval of renewals | Group `system:nodes` |
| `kubeadm:get-nodes` | Read a Node | Bootstrap tokens |
| `kubeadm:nodes-kubeadm-config`, `kubeadm:kubelet-config` | Read these two ConfigMaps | Bootstrap tokens and nodes |
| `kubeadm:apiserver-kubelet-client` | Full access to the kubelet API | The API server's client certificate |
| `kubeadm:node-proxier` | `system:node-proxier` | ServiceAccount `kube-proxy` |

## Installing a network plugin

This is the first thing to do after `init`, and it is your choice. The plugin comes as manifests or a Helm chart that you apply with `admin.conf`. Three points decide whether it works:

- **Ranges.** The pod range must not overlap the Service range or any network that nodes or clients use. If the plugin expects node ranges from Kubernetes, set `podSubnet` at `init`. If it has its own default range, make the two agree.
- **One plugin per cluster.** Two sets of files in `/etc/cni/net.d` lead to surprises. See the note on `reset` below.
- **Order.** Install it before you join many nodes, so that a mistake is cheap.

Success is visible in two places: the node becomes `Ready`, and the CoreDNS pods change from `Pending` to `Running`. Choosing a plugin is covered in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

Both CoreDNS replicas usually end up on the first node, because it was the only one at that time. The documentation recommends a rollout restart of the `coredns` Deployment after the next node has joined.

If your plugin replaces kube-proxy, set `proxy.disabled: true` in `ClusterConfiguration`, or skip the phase `addon/kube-proxy`. kubeadm then stores the field for you, so that upgrades do not bring kube-proxy back. `dns.disabled` does the same for CoreDNS.

## `kubeadm reset`

`reset` is a best-effort cleanup of one machine. It asks for confirmation unless you pass `--force`, and it has three phases:

1. **`preflight`** checks that you are root.
2. **`remove-etcd-member`** removes this machine from the etcd member list and empties the etcd data directory.
3. **`cleanup-node`** stops the kubelet, unmounts everything below `/var/lib/kubelet`, removes all pod containers through the runtime, and deletes the content of `/etc/kubernetes/manifests`, `/etc/kubernetes/pki` and `/var/lib/kubelet` and the kubeconfig files.

| Not removed | Consequence | What to do |
|---|---|---|
| The Node object | It stays in the cluster as `NotReady` | Drain before the reset, delete the Node after it |
| `/etc/cni/net.d` | A new cluster with another plugin may read the old configuration | Delete it by hand |
| iptables, nftables and IPVS rules | Harmless in most cases | A reboot, or kube-proxy with `--cleanup` |
| `$HOME/.kube/config` copies | Still a valid administrator credential, if the cluster lives on | Delete it |
| `/etc/kubernetes/tmp` | Old backups and dry-run output remain | `--cleanup-tmp-dir` |
| Other nodes, load balancer entries, volumes | Nothing outside this machine is touched, except the etcd member | Your own procedure |

> [!danger] `kubeadm reset` can delete etcd data that you did not expect
> Two cases follow from `app/cmd/phases/reset/removeetcdmember.go` in v1.38.0:
> - **Removing the member fails**, for example because etcd has lost its majority. kubeadm prints a warning, and then it empties the data directory anyway. If this machine has the last good copy, take a snapshot or copy the directory before you run `reset`.
> - **The machine does not run kubeadm's local etcd.** If there is no `etcd.yaml`, kubeadm falls back to the default path and empties `/var/lib/etcd` on this machine, if it exists. This also happens with external etcd, although the documentation says that no etcd data is deleted in that case. The same is true for a worker node. It matters only on machines that also run their own etcd in that path. Use `--skip-phases=remove-etcd-member` there.

With external etcd on *other* machines, the data stays. A new `kubeadm init` with the same endpoints then finds the objects of the old cluster.

## `kubeadm upgrade` in outline

`kubeadm upgrade` reuses the same building blocks. `kubeadm upgrade apply` runs on one control plane node. Its phases are `preflight`, `control-plane`, `upload-config`, `kubeconfig`, `kubelet-config`, `bootstrap-token`, `addon` and `post-upgrade`. `kubeadm upgrade node` runs on every other node and does the local part. Both read `kubeadm-config`, so its content must be true. Upgrades also renew certificates by default. The procedure and its order are in [[06 - Upgrades, Version Skew and API Deprecations]].

## What kubeadm does not do

| Not done by kubeadm | Consequence if you forget it | Where to read |
|---|---|---|
| Prepare the operating system, install the runtime and the kubelet | Preflight fails, or the node is unstable | [[04 - Node Operating System, Kernel and Runtime Setup]] |
| Install a network plugin | Nodes stay `NotReady`, DNS stays `Pending` | [[01 - The Network Model and CNI]], [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] |
| Provide a load balancer for the API servers | The endpoint is a single machine | [[05 - High Availability Control Planes]] |
| Provide load balancers for Services | `LoadBalancer` Services stay pending | [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] |
| Back up etcd or the CA keys | A lost machine can mean a lost cluster | [[07 - Backup, Restore and Disaster Recovery]] |
| Defragment etcd or set its quota | etcd runs with its default limits | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| Turn on audit logging | No record of who did what | [[03 - Events, Audit Logs and Tracing]] |
| Encrypt Secrets in etcd | Anyone with the database can read them | [[08 - Secrets Management and Encryption at Rest]] |
| Sign the kubelets' serving certificates | Clients cannot verify a kubelet | [[12 - Cluster Hardening and Benchmarks]] |
| Renew control plane certificates without an upgrade | They expire after one year | [[03 - Cluster PKI and Certificates]] |
| Install storage, metrics or an ingress controller | The matching features do not work | Their own files in this series |
| Notice changes and correct them | Nodes drift apart over time | [[10 - Cluster Lifecycle Tools and Distributions]] |
| Create machines | You need your own automation | [[10 - Cluster Lifecycle Tools and Distributions]] |

The last two are the reason why larger tools use kubeadm as a building block. kubeadm covers one step, on one machine, well.

## Worked examples

> [!info] These examples are illustrative
> They were derived by reading the v1.38.0 source. Nothing was run, and no output was captured. Error texts are quoted from the source.

### Example 1: what the example configuration produces

Take the first configuration file above and follow the values.

**Addresses.** The Service range is `10.96.0.0/16`.

- The `kubernetes` Service gets the first address, `10.96.0.1`.
- Cluster DNS gets the tenth, `10.96.0.10`. kubeadm writes it into the Service `kube-dns` and into `clusterDNS` for every kubelet.

**Names in the API server's certificate** (`GetAPIServerAltNames`):

- DNS: `cp-1`, `kubernetes`, `kubernetes.default`, `kubernetes.default.svc`, `kubernetes.default.svc.cluster.local`, `api.cluster.example.com`
- IP: `10.96.0.1`, `192.0.2.11`

If clients will use another name or address, add it to `apiServer.certSANs` before `init`. Adding it later means creating a new certificate.

**How many nodes fit.** The pod range is a /16, and kube-controller-manager gives each node a /24 by default for IPv4.

- Number of node ranges: 2^(24 − 16) = 256.
- Addresses in each: 2^(32 − 24) = 256, enough for the default limit of 110 pods per node.

kubeadm rejects a pod range if the node mask is more than 16 bits longer. A `/7` with /24 per node is refused, a `/8` is accepted. Changing the range later is not a kubeadm function, so choose it with growth in mind.

**Which server each file names:**

| File | Server |
|---|---|
| `admin.conf`, `super-admin.conf` | `https://api.cluster.example.com:6443` |
| `kubelet.conf`, `controller-manager.conf`, `scheduler.conf` on `cp-1` | `https://192.0.2.11:6443` |
| `cluster-info`, and so `kubelet.conf` on every worker node | `https://api.cluster.example.com:6443` |
| kube-proxy's kubeconfig | `https://api.cluster.example.com:6443` |

So worker nodes depend on the load balancer, and control plane nodes do not.

### Example 2: `init` on a slow machine

A machine with a slow disk needs 90 seconds until the API server answers. All timeouts have their defaults.

| Time after the kubelet start | What happens |
|---|---|
| 0 s | `wait-control-plane` begins. kubeadm sends the ClusterRoleBinding request with `admin.conf`. The connection is refused. It repeats every 0.5 s |
| 60 s | `kubernetesAPICall` is over. `init` stops |
| 90 s | The API server becomes healthy. Nobody is waiting any more |

The error begins like this: `error execution phase wait-control-plane: cannot obtain client without bootstrap: could not bootstrap the admin user in file admin.conf: unable to create ClusterRoleBinding`. It looks like a permission problem, but it is a timeout. The text at the end, such as a refused connection, shows the real cause.

With `timeouts.kubernetesAPICall: 4m0s`, as in the example configuration, the first request succeeds in reaching the server at 90 s. The answer is "forbidden", so kubeadm creates the binding with `super-admin.conf`. The health checks follow, with their own 4 minutes each.

The control plane of the failed attempt keeps running, because the kubelet does not know that kubeadm gave up. A second `kubeadm init` fails in preflight: the ports are in use and the manifests exist. Fix the timeout, run `kubeadm reset`, and start again.

### Example 3: the second control plane node

`cp-1` runs alone. `cp-2` joins with a certificate key.

| Step | Voting members | Learners | Majority | What works |
|---|---|---|---|---|
| Before | 1 | 0 | 1 | The cluster, through `cp-1` |
| `kubelet-start` on `cp-2` | 1 | 0 | 1 | On `cp-2`, the API server restarts repeatedly: it looks for etcd on `127.0.0.1:2379`, and nothing listens |
| `etcd-join` adds the learner | 1 | 1 | 1 | The cluster is not affected |
| The learner has caught up and is promoted | 2 | 0 | 2 | Both members are now needed |
| `kubelet-wait-bootstrap` | 2 | 0 | 2 | The local API server is healthy, the kubelet gets its certificate through it |
| `control-plane-join`, `wait-control-plane` | 2 | 0 | 2 | `cp-2` has its labels and taint |

The majority of 2 is 2, so a cluster with two members survives the loss of **none**. It is more fragile than one with a single member. Add the third node soon: the majority of 3 is 2, so one may fail.

If `cp-2` had died after `kubelet-start`, nothing in etcd would have changed. If it had died as a learner, the entry would remain and block the next learner, but the cluster would go on. After the promotion, its loss stops etcd.

### Example 4: the join command from yesterday

At 10:00, `kubeadm init --upload-certs` prints two join commands. The bootstrap token lives for 24 hours, and the Secret `kubeadm-certs` for 2 hours.

| Attempt | Token | `kubeadm-certs` | Result |
|---|---|---|---|
| 11:00, control plane | Valid | Exists | Works |
| 12:30, control plane | Valid | Deleted | Discovery works. `control-plane-prepare` fails: `Secret "kubeadm-certs" was not found in the "kube-system" Namespace. This Secret might have expired.` |
| 12:30, worker | Valid | Not needed | Works |
| 11:00 next day, worker | Expired | Not needed | Preflight waits 5 minutes, then fails |

The last case is confusing, because the command seems to hang. The signature for this token has been removed from `cluster-info`. kubeadm cannot tell "not signed yet" from "no longer signed", so it waits for the whole `timeouts.discovery`. The error then says `could not find a JWS signature in the cluster-info ConfigMap for token ID`. The fix is a new token with `kubeadm token create --print-join-command`. The CA hash stays the same as long as the CA does.

## Good practice

- **Set `controlPlaneEndpoint` at the first `init`,** as a DNS name. **Documented.** You cannot add control plane nodes without it, and a name can later point to a load balancer.
- **Use a configuration file, and keep it in version control without its secrets.** **Rule of thumb:** a file can be reviewed and repeated, a command line cannot. Test it by building a second cluster from it.
- **Run `kubeadm config validate` before `init`.** It turns silent warnings into errors.
- **Pin the package versions** of kubeadm, kubelet and kubectl. **Documented.** An unplanned kubelet upgrade can break the version rules.
- **Move `super-admin.conf` to a safe place** after `init`, and do not hand out `admin.conf`. **Documented.** Create separate kubeconfig files for people, or use a login system ([[02 - Authentication]]).
- **Always join with the CA hash.** **Documented** as the default mode.
- **Create short-lived tokens when you need them,** instead of one that never expires.
- **Copy `/etc/kubernetes/pki` to a safe, encrypted place** on the first day, and set up etcd snapshots before the first real workload.
- **Keep `kubeadm-config` true.** After every manual change of a manifest, make the same change there. **Rule of thumb:** compare them with `kubeadm upgrade diff` before an upgrade.
- **Clear proxy variables, or set `NO_PROXY`** for the node, pod and Service ranges, before you run kubeadm.
- **Join control plane nodes one at a time,** and check etcd between two joins.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `[ERROR CRI]: could not connect to the container runtime` | The runtime is stopped, its CRI plugin is disabled (common with containerd packages), or the socket path is wrong | Start or configure the runtime, or set `criSocket` |
| `init` fails with `cannot obtain client without bootstrap` | The API server did not answer within 1 minute | Read its container log. If it is only slow, raise `timeouts.kubernetesAPICall` |
| `[kubelet-check] The kubelet is not healthy after …` | Swap is on, a kubelet option is wrong, or cgroup v1 is in use | `journalctl -u kubelet` shows the reason in its last lines |
| Control plane containers restart again and again after `init` | Often different cgroup drivers in runtime and kubelet, or a wrong flag in `extraArgs` | Set the runtime to `systemd`; read the container log |
| Node `NotReady`, CoreDNS `Pending` after `init` | No network plugin yet | Expected. Install one |
| A second `init` fails with `Port 6443 is in use` and `already exists` | Remains of the first attempt | `kubeadm reset`, then `init` |
| `join` seems to hang, then reports a missing JWS signature | The token has expired or was mistyped in its ID | Create a new token |
| `failed to verify JWS signature of received cluster info object, can't trust this API Server` | The secret part of the token is wrong, or somebody else answers | Compare the token. If it is right, check whom you are talking to |
| `cluster CA found in cluster-info ConfigMap is invalid` | The hash belongs to another cluster, or somebody else answers | Compute the hash again from `ca.crt` on a control plane node |
| `join` stops with `unable to add a new control plane instance to a cluster that doesn't have a stable controlPlaneEndpoint address` | `init` ran without an endpoint | kubeadm does not support converting such a cluster. Plan a new one with an endpoint |
| `a Node with name … and status "Ready" already exists in the cluster` | Two machines have the same hostname | Rename the new one, or delete the old Node if that machine is gone |
| `join` waits for TLS bootstrap and fails after 5 minutes | The control plane endpoint in `cluster-info` is not reachable from this machine, or nobody approves the CSR | Look at `kubectl get csr`: no entry means network, a pending entry means approval |
| Changes in a manifest are gone after an upgrade | `kubeadm-config` was not changed, or `--patches` was left out | Put the change into the right place |

## Debugging

Work from the outside to the inside. First find the phase, then the component.

1. **Read the last line in brackets** of the output, such as `[wait-control-plane]`. It names the phase.
2. **Repeat with `-v=5`.** Many decisions, for example why discovery retries, are printed only at higher verbosity.
3. **Look at the kubelet:** `systemctl status kubelet` and `journalctl -xeu kubelet`.
4. **Look at the containers** when the API server is down: `crictl ps -a` and `crictl logs <id>`, with the runtime socket as `--runtime-endpoint`. The log files are also in `/var/log/pods`.
5. **Look at the files.** Is a manifest missing? Does `kubelet.conf` name the right server?
6. **Look at the cluster**, once the API server answers: `kubectl get nodes`, `kubectl get csr`, `kubectl -n kube-system get pods`, and `kubectl -n kube-system get configmap kubeadm-config -o yaml`.
7. **Repeat one phase**, for example `kubeadm init phase preflight` or `kubeadm join phase preflight`, after a fix.

A method for a cluster that worked before and is now broken is in [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

Many of these come from the page "Implementation details", which has not followed the code everywhere. Differences about admission plugins, `--insecure-port` and etcd's addresses are already logged in [[12 - Cluster Hardening and Benchmarks]], [[03 - Cluster Architecture]] and [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

| Topic | What the docs say (page) | What v1.38.0 does (path under `cmd/kubeadm/app`) | What it means for you |
|---|---|---|---|
| Waiting for the control plane in `init` | Up to 4 minutes (Implementation details) | The first API request is repeated for only 1 minute (`cmd/phases/init/waitcontrolplane.go`, `cmd/init.go`) | Raise `kubernetesAPICall` on slow machines |
| `reset` with external etcd | No etcd data is deleted (kubeadm reset) | `/var/lib/etcd` on this machine is emptied if it exists (`cmd/phases/reset/removeetcdmember.go`) | See the danger note above |
| Swap | Error (Implementation details) | Warning (`preflight/checks.go`) | The kubelet fails later instead |
| Kernel version too old | Error (Implementation details, Installing kubeadm) | A warning. Missing kernel options are an error | Read the warnings |
| Invalid hostname | Error (Implementation details) | Warning | Fix it anyway |
| Required programs | `ip`, `iptables`, `mount`, `nsenter`, and warnings for `ethtool`, `tc`, `touch` (Implementation details); a warning about `ebtables` (Troubleshooting kubeadm) | `losetup`, `mount`, `cp`; a warning for `getent`; `conntrack` only for a control plane older than v1.32 (`preflight/checks_linux.go`) | Old advice to install `ethtool` for kubeadm is obsolete |
| Ports checked | 10250, 10251, 10252, and 2379 (Implementation details) | 10250, 10259, 10257, 2379 and 2380 | Use the newer numbers in firewall rules |
| Manifests directory | An error if the directory is not empty (Implementation details) | Only the four manifest files are checked | Other static pods may be there |
| Oldest kubelet | One minor version older (Implementation details, Installing kubeadm) | Three (`constants/constants.go`). The version skew pages agree with the code | Three is right |
| Checks for ABAC and webhook files | Listed as errors (Implementation details) | They do not exist | kubeadm does not check these files |
| Files of the `kubeconfig` phase in `init` | `bootstrap-kubelet.conf` for the kubelet (Implementation details) | `kubelet.conf` with a client certificate. The bootstrap file exists only during `join` | No bootstrap on the first node |
| Controller manager flags for the pod range | `--cluster-cidr` and `--node-cidr-mask-size` (Implementation details) | `--cluster-cidr`, `--allocate-node-cidrs` and `--service-cluster-ip-range`. No mask size | Set the mask yourself if /24 does not fit |
| `cloud-provider` parameter | Passed to the API server (Implementation details) | Not there | Configure it with `extraArgs` and `kubeletExtraArgs` |
| Who may read `cluster-info` | The group `system:unauthenticated` (Implementation details) | The user `system:anonymous` (`phases/bootstraptoken/clusterinfo/clusterinfo.go`) | Look for the user when you search bindings |
| Labels on control plane nodes | One label (Implementation details) | Two; the second excludes the node from external load balancers (`phases/markcontrolplane/markcontrolplane.go`) | Matters for single-node clusters |
| Content of `kubeadm-flags.env` | Also the cgroup driver (kubelet integration) | Only `register-with-taints`, `hostname-override` and your extra arguments (`phases/kubelet/flags.go`) | Do not look for the driver there |
| Detecting the cgroup driver | The kubelet cannot do it (kubelet integration) | It can, if the runtime supports it. The page Container Runtimes says so too | Set the driver in the runtime |
| Order during `join` | The kubelet is restarted, then `bootstrap-kubelet.conf` is written (kubelet integration) | The file is written first (`cmd/phases/join/kubelet.go`) | Only matters when you debug |
| Order of the instance configuration | Applied before user patches (kubeadm init) | After them (`phases/kubelet/config.go`) | A patch cannot change the runtime endpoint |
| Repeated flags in `extraArgs` | Not supported (Customizing components) | Supported since `v1beta4`. The reference page says so | You can pass a flag twice |
| Patch targets | Six (Customizing components) | Seven, with `kubeproxydaemonset` (`util/patches/patches.go`) | kube-proxy can be patched |
| Configuration file for `init` | Must contain a `ClusterConfiguration` (kubeadm init) | An `InitConfiguration` alone is enough (`util/config/initconfiguration.go`) | The rest gets defaults |

## Checklist

- [ ] Every machine has a unique hostname, a CRI v1 runtime with the `systemd` driver, IP forwarding, and swap off or configured.
- [ ] kubeadm, kubelet and control plane versions fit together, and the packages are pinned.
- [ ] `controlPlaneEndpoint` is set to a DNS name.
- [ ] Pod, Service and node ranges do not overlap, and the pod range has room to grow.
- [ ] The configuration file passes `kubeadm config validate`.
- [ ] No unwanted proxy variable is set in the shell that runs kubeadm.
- [ ] A network plugin is installed, all nodes are `Ready`, and CoreDNS runs on more than one node.
- [ ] `super-admin.conf` is stored away from the machine.
- [ ] `/etc/kubernetes/pki` is backed up, and etcd snapshots run on a schedule.
- [ ] Patches and files for `extraVolumes` are on every control plane node.
- [ ] Join tokens are short-lived, and no join command with a certificate key is stored anywhere.
- [ ] Audit logging and encryption at rest have been decided, not forgotten.

## Try it yourself

You need throwaway machines that you can afford to break. Do not use a cluster that anyone needs.

1. Run only the phases that write files (`certs`, `kubeconfig`, `etcd`, `control-plane`) and look at each file before anything runs. Goal: be able to say for every file who will read it.
2. Join a worker node while you watch CertificateSigningRequests from another terminal. Goal: see the requester's name, the approval, and the later identity of the node.
3. Create a token with a lifetime of a few minutes, and watch the `cluster-info` ConfigMap when it is created and after it has expired. Goal: see the signature appear and vanish.
4. Install no network plugin at first, and note the conditions of the node and the events of the CoreDNS pods. Goal: recognise this state immediately in the future.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- "Installing kubeadm", `/docs/setup/production-environment/tools/kubeadm/install-kubeadm/`
- "Creating a cluster with kubeadm", `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`
- "Creating Highly Available Clusters with kubeadm", `/docs/setup/production-environment/tools/kubeadm/high-availability/`
- "Customizing components with the kubeadm API", `/docs/setup/production-environment/tools/kubeadm/control-plane-flags/`
- "Configuring each kubelet in your cluster using kubeadm", `/docs/setup/production-environment/tools/kubeadm/kubelet-integration/`
- "Troubleshooting kubeadm", `/docs/setup/production-environment/tools/kubeadm/troubleshooting-kubeadm/`
- "Container Runtimes", `/docs/setup/production-environment/container-runtimes/`
- "kubeadm init", "kubeadm join", "kubeadm reset", "kubeadm config", "kubeadm token" and "Implementation details", under `/docs/reference/setup-tools/kubeadm/`
- "kubeadm Configuration (v1beta4)", `/docs/reference/config-api/kubeadm-config.v1beta4/`
- "Authenticating with Bootstrap Tokens", `/docs/reference/access-authn-authz/bootstrap-tokens/`
- "Reconfiguring a kubeadm cluster", "Adding Linux worker nodes" and "Certificate Management with kubeadm", under `/docs/tasks/administer-cluster/kubeadm/`
- "Version Skew Policy", `/releases/version-skew-policy/`; "Swap memory management", `/docs/concepts/cluster-administration/swap-memory-management/`

Enhancement proposals (GitHub repository `kubernetes/enhancements`, `keps/sig-cluster-lifecycle/kubeadm/`):

- KEP-2502: Certificates copy for join --control-plane
- KEP-2506: Remove ClusterStatus from kubeadm-config
- KEP-3614: Use etcd's learner mode in kubeadm
- KEP-4214: Separate super-user kubeconfig for kubeadm
- KEP-4471: Make a control-plane's kubelet point to the local API Server on kubeadm join
- KEP-4656: Add kubelet instance configuration to configure CRI socket for each node

Source code (GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `cmd/kubeadm/app/cmd/init.go`, `join.go`, `reset.go`, `config.go`, `token.go`, `upgrade/apply.go`, `upgrade/node.go`, and `cmd/kubeadm/app/cmd/phases/`
- `cmd/kubeadm/app/preflight/checks.go`, `checks_linux.go`; `vendor/k8s.io/system-validators/validators/`
- `cmd/kubeadm/app/apis/kubeadm/v1beta4/types.go`, `defaults.go`, `doc.go`; `cmd/kubeadm/app/apis/kubeadm/v1/`; `cmd/kubeadm/app/apis/kubeadm/validation/validation.go`
- `CHANGELOG/CHANGELOG-1.37.md`, `CHANGELOG/CHANGELOG-1.38.md` (entries for kubeadm)
- `cmd/kubeadm/app/util/config/`, `cmd/kubeadm/app/componentconfigs/`, `cmd/kubeadm/app/constants/constants.go`, `cmd/kubeadm/app/features/features.go`, `cmd/kubeadm/app/images/images.go`
- `cmd/kubeadm/app/discovery/`, `cmd/kubeadm/app/phases/`, `cmd/kubeadm/app/util/etcd/etcd.go`, `cmd/kubeadm/app/util/patches/patches.go`, `cmd/kubeadm/app/util/apiclient/wait.go`, `cmd/kubeadm/app/util/staticpod/utils.go`, `cmd/kubeadm/app/util/version.go`
- `pkg/controller/bootstrap/bootstrapsigner.go`, `staging/src/k8s.io/cluster-bootstrap/token/jws/jws.go`
- `cmd/kubelet/app/server.go` and `staging/src/k8s.io/client-go/util/certificate/` (the kubelet's certificate store)

## Self-check questions

1. Why does `kubeadm init` write the static pod manifests before it starts the kubelet?
2. A new cluster shows its only node as `NotReady` and the CoreDNS pods as `Pending`. Is `init` broken?
3. The token already proves that `cluster-info` is genuine. Why does kubeadm also want a CA hash?
4. You join with `--token` and a load balancer address that works, but the kubelet cannot reach the API server. How is this possible?
5. Why must etcd join before the kubelet of a new control plane node can finish its TLS bootstrap?
6. You edited `kube-apiserver.yaml` on all control plane nodes six months ago. What happens at the next upgrade?
7. What makes the Secret `kubeadm-certs` disappear after two hours?
8. You want to rebuild a control plane node whose etcd cluster has lost its majority. Why is `kubeadm reset` a dangerous first step?

> [!success]- Answers
> 1. The API server itself runs as a static pod. The kubelet can start it from a file without an API server, so the files must be complete when the kubelet starts.
> 2. No. kubeadm installs no network plugin. Without one, the node is not ready, and CoreDNS cannot be scheduled. Install a plugin.
> 3. The signature is symmetric: everyone who has the token can create it. A machine that joined earlier could forge a `cluster-info`. The hash identifies one CA, and knowing it does not allow anyone to forge anything.
> 4. The address on the command line is used only for discovery. The kubelet uses the server address inside `cluster-info`, which is the control plane endpoint from `init`. That one is not reachable or does not resolve.
> 5. The kubelet of a control plane node talks to the API server on its own machine. With stacked etcd, that API server needs the local etcd member. Without etcd, no healthy API server, and so no place to send the CSR.
> 6. kubeadm generates new manifests from `kubeadm-config` and your patches. If the change is in neither of them, it is lost.
> 7. Its owner is a bootstrap token Secret with a lifetime of two hours. The token cleaner deletes that Secret, and the garbage collector then deletes `kubeadm-certs`.
> 8. Removing the member fails without a majority, and kubeadm then empties the data directory anyway. That directory may be the last good copy. Save it first.

**Next:** [[03 - Cluster PKI and Certificates]]
