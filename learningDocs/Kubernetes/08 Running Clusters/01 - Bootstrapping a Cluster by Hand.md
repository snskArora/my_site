#kubernetes #operations #internals

# Bootstrapping a Cluster by Hand

> [!abstract] What you will learn
> - Every file, key, process and API object that must exist before a cluster runs its first pod, and which component consumes each one.
> - Why a cluster needs three certificate authorities and one separate key pair, and what each certificate says about its holder.
> - The few flags without which each control plane binary does not start, or starts in an unsafe state.
> - What the API server creates by itself on its first start, and what it leaves to others.
> - How a new node gets an identity from nothing more than a short token, step by step.
> - Why a node stays `NotReady` until a network plugin is installed, and why cluster DNS is always the last piece to come up.
> - How to tell, after each step, that it worked, and which kubeadm phase does the same step for you.

## Summary

A Kubernetes cluster is a set of ordinary Linux programs that trust each other. Starting the programs is the easy part. Most of the work of bootstrapping is giving each program an **identity** (a certificate or a token), telling it **whom to trust** (a certificate authority), and doing this in an order in which nothing needs something that does not exist yet.

The order is short:

1. Prepare the machines and choose three address ranges.
2. Create the certificate authorities, the certificates and the service account key pair.
3. Wrap client certificates into kubeconfig files, one per component.
4. Start etcd.
5. Start `kube-apiserver`. It fills the empty cluster with default objects.
6. Start `kube-controller-manager` and `kube-scheduler`.
7. Create the bootstrap token and the access rules that let nodes join.
8. On each node, start a container runtime and the kubelet. The kubelet trades the token for its own certificate and registers the node.
9. Install kube-proxy and a network plugin. The node becomes `Ready`.
10. Install cluster DNS, then run a workload.

The tool kubeadm does steps 2 to 8, plus kube-proxy and DNS. It does not install a runtime or a network plugin. This file uses kubeadm v1.38.0 as the reference for **what** a working cluster needs, because its source code names every certificate subject and every flag. [[02 - Building a Cluster with kubeadm]] covers kubeadm as a tool.

> [!info] What this file is, and is not
> It explains each artefact and shows short fragments. It is not an installation guide, and the fragments are not complete. Nothing here was run on a cluster. Values such as `cp-1` and `192.0.2.10` are examples. Where the text says "kubeadm sets", "kubeadm writes" or "kubeadm creates", the source is the kubeadm code at v1.38.0, under `cmd/kubeadm/app/`: certificates from `phases/certs/certlist.go`, kubeconfig files from `phases/kubeconfig/kubeconfig.go` and `cmd/phases/init/kubeconfig.go`, etcd flags from `phases/etcd/local.go`, control plane flags from `phases/controlplane/manifests.go`, kubelet settings from `componentconfigs/kubelet.go` and `phases/kubelet/`, the token and its bindings from `phases/bootstraptoken/`, kube-proxy and DNS from `phases/addons/`. Where the documentation describes kubeadm differently, the text follows the code, and the table near the end of this file lists the difference.

The components themselves are introduced in [[03 - Cluster Architecture]].

## Before the first file: machines and addresses

### What a machine needs

| Requirement | Why | How to tell |
|---|---|---|
| A supported kernel with cgroups | The kubelet and the runtime use cgroups, the kernel's resource groups, to account for and limit pods | Covered in [[04 - Node Operating System, Kernel and Runtime Setup]] |
| IPv4 (or IPv6) forwarding on | A node routes packets between its own network and its pods. By default Linux does not forward | `sysctl net.ipv4.ip_forward` prints 1 |
| Swap off, or tolerated on purpose | The kubelet refuses to start when swap is on, unless `failSwapOn: false` | `/proc/swaps` lists no device |
| A container runtime that speaks CRI v1 | The kubelet starts containers only through the Container Runtime Interface (CRI), a local gRPC API | The runtime's socket exists and `crictl info` answers |
| A unique node name that resolves consistently | The name becomes part of the node's certificate and of its Node object. The kubelet turns the host name into lower case, so a certificate made by hand must use lower case too | Compare the names of all machines |
| Open ports between machines | Components dial each other (table below) | A TCP connection from the right source succeeds |
| Correct time | Certificates and tokens have start and end times. kubeadm backdates its certificates by 5 minutes to allow for small clock differences | The time service reports that it is synchronised |

For its own checks, kubeadm asks for at least 2 CPUs and 1,700 MB of memory on a control plane machine.

These ports must be reachable: 6443 (API server, from everywhere), 2379 and 2380 (etcd, from API servers and other etcd members only), 10250 (kubelet, from the control plane), and whatever the network plugin needs. The full list is in [[03 - Cluster Architecture]].

### Three address ranges

Decide these before you create any certificate, because the second one ends up inside a certificate.

| Range | Example | Given to |
|---|---|---|
| Node network | `192.0.2.0/24` | Your machines. It exists already |
| Service range | `10.96.0.0/12` (kubeadm's default) | `kube-apiserver --service-cluster-ip-range`, and the controller manager |
| Pod range | `10.244.0.0/16` (kubeadm has no default) | `kube-controller-manager --cluster-cidr`, kube-proxy, and usually the network plugin |

They must not overlap. The flag reference states this for Services: the range must not overlap with any range assigned to nodes or pods. Two addresses in the Service range are fixed by convention:

- The **first** address, `10.96.0.1`, becomes the Service `kubernetes` in the namespace `default`. This is how pods reach the API server. The API server claims it itself.
- The **tenth** address, `10.96.0.10`, is where kubeadm puts cluster DNS. Every kubelet writes this address into the `resolv.conf` of pods that use cluster DNS.

Neither address exists on any machine. They work only once kube-proxy, or a replacement for it, has programmed the node ([[05 - kube-proxy and the Service Data Plane]]).

### Two ways to run the control plane

Before going on, choose how the four control plane programs are started.

| | systemd services | Static pods |
|---|---|---|
| What starts them | The init system, from a binary on disk | The kubelet, from manifests in a directory |
| Needs a runtime and a kubelet on the machine | No | Yes, and they must be configured first |
| Visible in the API | No | Yes, as read-only mirror pods |
| Upgrade | Replace the binary, restart | Change the image in the manifest |
| Used by | Clusters built by hand | kubeadm |

Both give the same cluster. The flags are the same, and so are the files. Static pods change one thing in the order: the kubelet of a control plane machine must start **before** the API server exists. That creates a small puzzle, which is solved below under "The first kubelet".

A control plane machine without kubelet, kube-proxy and pod network has a consequence that surprises people later. The API server must reach pods when it calls an admission webhook or an aggregated API. **Documented:** if kube-proxy does not run on the host of the API server, set `--enable-aggregator-routing=true`, which makes the API server send such requests to endpoint IPs instead of the cluster IP. The host still needs a route to the pod network.

In outline, a systemd unit for a control plane program looks like this:

```ini
[Unit]
Description=Kubernetes API server
After=network-online.target

[Service]
ExecStart=/usr/local/bin/kube-apiserver --etcd-servers=... --client-ca-file=... (more flags)
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`Restart` is the important line. In the first minutes a program may start before the thing it depends on, give up, and exit. A supervisor that starts them again is part of the design, not a workaround. With static pods, the kubelet plays this role.

## Trust: the certificate authorities and certificates

### What a certificate does here

Two programs that connect with TLS (Transport Layer Security, the encryption under HTTPS) can prove who they are with **certificates**. A certificate binds a public key to a name and is signed by a **certificate authority (CA)**. Whoever trusts the CA trusts the name. Kubernetes uses certificates in two roles:

- A **server certificate** proves that the server is the one the client wanted to reach. The client compares the address it dialled with the **subject alternative names (SANs)** in the certificate, which are DNS names and IP addresses.
- A **client certificate** is a login. The API server reads the **common name (CN)** as the user name and each **organization (O)** as a group.

The allowed role is written into the certificate as an *extended key usage*: `serverAuth`, `clientAuth` or both. A certificate with the wrong usage is refused, even if the CA is right.

So a subject such as this one is a complete identity:

```text
O = system:nodes, CN = system:node:node-1
```

There is no user database behind it. The API server believes the name because it trusts the CA. The other side of this simplicity is that whoever holds the CA's private key can create any user, including an administrator. See [[02 - Authentication]].

### Why three authorities

| CA | Common name with kubeadm | Who trusts it, and for what |
|---|---|---|
| Cluster CA (`ca.crt`) | `kubernetes` | Everyone. Clients use it to check the API server. The API server and the kubelets use it to accept client certificates |
| etcd CA (`etcd/ca.crt`) | `etcd-ca` | etcd uses it to accept clients and peers. The API server uses it to check etcd |
| Front proxy CA (`front-proxy-ca.crt`) | `front-proxy-ca` | Extension API servers, and the API server itself, use it to accept *requests that carry somebody else's identity in headers* |

One CA could technically sign everything. It would also merge three very different permissions:

- **etcd has no notion of a restricted Kubernetes user.** Any client certificate signed by the etcd CA has full access to the data ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]). If the cluster CA were also the etcd CA, every kubelet certificate would open the database.
- **The front proxy says "trust me, this request comes from user X".** The API server uses this when it forwards a request to an extension API server ([[01 - API Aggregation and Other Extension Points]]). A server accepts such headers only from a holder of a front proxy certificate. If the cluster CA were trusted for this, an ordinary client certificate might be enough to claim any user name. v1.38.0 guards against that mistake: it refuses to start if the two CA files overlap and `--requestheader-allowed-names` is empty.

**Documented:** the front proxy certificates are required only if you use an extension API server. kubeadm always creates them, so that adding one later needs no control plane change. metrics-server is a common extension API server, so in practice you will want them.

### The certificates

This is what kubeadm v1.38.0 creates, from `cmd/kubeadm/app/phases/certs/certlist.go`. Paths are relative to `/etc/kubernetes/pki`.

| File | Signed by | Subject | Usage | Presented by, to |
|---|---|---|---|---|
| `apiserver.crt` | Cluster CA | CN `kube-apiserver` | server | API server, to all clients |
| `apiserver-kubelet-client.crt` | Cluster CA | CN `kube-apiserver-kubelet-client` | client | API server, to kubelets |
| `apiserver-etcd-client.crt` | etcd CA | CN `kube-apiserver-etcd-client` | client | API server, to etcd |
| `front-proxy-client.crt` | Front proxy CA | CN `front-proxy-client` | client | API server, to extension API servers |
| `etcd/server.crt` | etcd CA | CN is the node name | server and client | etcd, to its clients |
| `etcd/peer.crt` | etcd CA | CN is the node name | server and client | etcd member, to other members |
| `etcd/healthcheck-client.crt` | etcd CA | CN `kube-etcd-healthcheck-client` | client | A person or script that runs `etcdctl` |

Two details in the table have reasons worth knowing:

- The etcd *server* certificate also carries `clientAuth`. A comment in the kubeadm source explains that etcd has required this since version 3.2. The peer certificate needs both because every member is a client and a server of the others.
- The health check certificate is a leftover in kubeadm. Its etcd probes now use a plain HTTP port on localhost. The certificate remains handy for `etcdctl`.

kubeadm's leaf certificates are valid for one year and its CAs for ten years, with 2,048-bit RSA keys, unless configured otherwise. Renewal is the subject of [[03 - Cluster PKI and Certificates]].

### The names in the API server's certificate

This certificate causes the most bootstrap failures, because it must contain **every** name and address that any client will ever dial. kubeadm puts in:

- the node name and the advertise address of the machine,
- `kubernetes`, `kubernetes.default`, `kubernetes.default.svc` and `kubernetes.default.svc.<cluster domain>`,
- the first address of the Service range, for clients inside pods,
- the shared control plane endpoint, such as a load balancer's name, if one is configured,
- anything you add.

If you expect to add a second control plane machine one day, put a stable DNS name into the certificate, and into every kubeconfig file, on the first day. Changing the address of a running cluster is far more work ([[05 - High Availability Control Planes]]).

### The service account key pair

`sa.key` and `sa.pub` are not a certificate, and no CA is involved. They are a bare key pair for **service account tokens**, the signed tokens with which pods log in to the API server. The API server signs tokens with the private key and checks them with the public key. The controller manager gets the private key too, only to fill older, Secret-based tokens.

All API servers of a cluster should use the same pair. A token signed by one is rejected by another that does not have the matching public key. See [[04 - Service Accounts and Workload Identity]].

### How to tell it worked

Before starting anything, check the files offline. `openssl x509 -noout -text -in apiserver.crt` prints subject, SANs, usage and dates. `openssl verify -CAfile ca.crt apiserver.crt` confirms the signature. Also confirm that each private key belongs to its certificate, and that keys are readable only by the account that runs the consumer.

> [!danger] Guard the CA keys
> `ca.key` can create an administrator that no RBAC rule can stop. The only programs that need it at run time are the controller manager, to sign node certificates, and you. The PKI page describes keeping CA keys away from the cluster entirely; then something else must sign node certificates.

## Kubeconfig files: identity plus address

A certificate says who a client is. It does not say where the API server is or which CA to trust. A **kubeconfig** file bundles the three: a *cluster* (address and CA), a *user* (credential) and a *context* that joins them ([[05 - kubectl and kubeconfig]]).

```yaml
apiVersion: v1
kind: Config
clusters:
  - name: kubernetes
    cluster:
      server: https://192.0.2.10:6443
      certificate-authority-data: "<cluster CA, base64>"
users:
  - name: system:kube-scheduler
    user:
      client-certificate-data: "<certificate, base64>"
      client-key-data: "<private key, base64>"
contexts:
  - name: system:kube-scheduler@kubernetes
    context:
      cluster: kubernetes
      user: system:kube-scheduler
current-context: system:kube-scheduler@kubernetes
```

kubeadm writes five of them to `/etc/kubernetes`. All client certificates inside are signed by the cluster CA and have the usage `clientAuth`.

| File | CN (user) | O (group) | Where its rights come from |
|---|---|---|---|
| `controller-manager.conf` | `system:kube-controller-manager` | none | Default ClusterRoleBinding for this user name |
| `scheduler.conf` | `system:kube-scheduler` | none | Default ClusterRoleBindings for this user name |
| `kubelet.conf` | `system:node:<node name>` | `system:nodes` | The Node authorizer, which understands this name pattern |
| `super-admin.conf` | `kubernetes-super-admin` | `system:masters` | Built in. This group bypasses authorization |
| `admin.conf` | `kubernetes-admin` | `kubeadm:cluster-admins` | A ClusterRoleBinding that kubeadm must create |

The user names of the scheduler and the controller manager are not free choices. The API server's default access rules name exactly these users. Spell one differently and the program connects, authenticates, and then gets 403 Forbidden for everything.

**Why two administrator files?** Membership of `system:masters` cannot be limited or taken away by RBAC (role-based access control), and a client certificate cannot be revoked. So the everyday file uses an ordinary group that is bound to the ClusterRole `cluster-admin`. Delete the binding and the file is powerless. But on an empty cluster that binding does not exist, and nobody with fewer rights may create it. The `system:masters` file breaks the circle: kubeadm uses it once to create the binding `kubeadm:cluster-admins`, and then uses `admin.conf`. By hand you do the same: one break-glass credential first, everything else through RBAC.

**Which address goes into which file?** kubeadm gives the administrators and the kubelets of worker nodes the shared control plane endpoint. The controller manager, the scheduler and the kubelet of a control plane machine get the API server on their own machine. They are never newer than the API server they talk to that way, which the version skew policy requires during an upgrade (the link between the two is my explanation).

A copy of the CA certificate sits inside every file, so replacing the CA means touching all of them.

**How to tell it worked:** `kubectl --kubeconfig <file> config view` shows the address and the user. The credential itself can be tested only once the API server runs, for example with `kubectl --kubeconfig <file> auth whoami`.

## etcd

etcd holds every object of the cluster, and it depends on nothing but its own certificates and a disk. That makes it the first process to start.

| Group | Flags kubeadm sets | Purpose |
|---|---|---|
| Identity | `--name`, `--initial-cluster`, `--initial-advertise-peer-urls` | Which member this is, and who the members are at the first start |
| Clients | `--listen-client-urls`, `--advertise-client-urls` | Port 2379, on localhost and on the machine's address |
| Peers | `--listen-peer-urls` | Port 2380, for the other members |
| Client security | `--cert-file`, `--key-file`, `--trusted-ca-file`, `--client-cert-auth=true` | Serve TLS, and **demand** a client certificate from the etcd CA |
| Peer security | `--peer-cert-file`, `--peer-key-file`, `--peer-trusted-ca-file`, `--peer-client-cert-auth=true` | The same between members |
| Data | `--data-dir=/var/lib/etcd` | The database. This directory *is* the cluster |
| Health | `--listen-metrics-urls=http://127.0.0.1:2381` | Metrics and health on localhost, without TLS |
| Tuning | `--snapshot-count=10000`, `--watch-progress-notify-interval=5s`, `--feature-gates=InitialCorruptCheck=true` | The second one helps the API server serve consistent reads from its cache. The third checks for data corruption at start |

`--client-cert-auth` defaults to false. Without it, anyone who can reach port 2379 can read and change every object, past all of Kubernetes' own checks. It is the most important flag in this table.

The `--initial-*` flags matter only when the data directory is empty. Afterwards the membership is part of the data. kubeadm v1.38.0 uses etcd 3.7.3. Operation, sizing and backup are in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

**How to tell it worked:** `etcdctl endpoint health` with the CA, the health check certificate and its key reports the member as healthy. The same command **without** a certificate must fail. At this point the database is empty.

## kube-apiserver

### Flags without which it does not start

From the validation code in v1.38.0, very little is strictly required:

- `--etcd-servers`
- `--service-account-issuer`
- `--service-account-signing-key-file` and `--service-account-key-file` (or an external signer instead of both)

An API server with only these flags is not usable, and not safe. Its authorization mode defaults to `AlwaysAllow`. It generates a serving certificate that no client trusts. It accepts no client certificates at all. The rest of the flags turn it into a real one.

### The flags that matter, by purpose

The values are those of kubeadm, shortened to the file name where it is a path.

**Storage: where the state lives**

| Flag | Value | Purpose |
|---|---|---|
| `--etcd-servers` | `https://127.0.0.1:2379` | The local member |
| `--etcd-cafile` | `etcd/ca.crt` | Check etcd's certificate |
| `--etcd-certfile`, `--etcd-keyfile` | `apiserver-etcd-client.*` | Log in to etcd |

**Serving: how clients reach it**

| Flag | Value | Purpose |
|---|---|---|
| `--secure-port` | 6443 (also the default) | The HTTPS port |
| `--advertise-address` | `192.0.2.10` | The address published behind the `kubernetes` Service. Must be reachable from pods |
| `--tls-cert-file`, `--tls-private-key-file` | `apiserver.*` | The serving certificate |

**Authentication: who is calling**

| Flag | Value | Purpose |
|---|---|---|
| `--client-ca-file` | `ca.crt` | Accept client certificates from the cluster CA |
| `--enable-bootstrap-token-auth` | `true` (default off) | Accept bootstrap tokens from new nodes |
| `--service-account-issuer` | `https://kubernetes.default.svc.cluster.local` | The issuer name in every token |
| `--service-account-signing-key-file` | `sa.key` | Sign tokens |
| `--service-account-key-file` | `sa.pub` | Check tokens |
| `--requestheader-*` | `front-proxy-ca.crt`, name `front-proxy-client`, headers `X-Remote-User`, `X-Remote-Group`, `X-Remote-Extra-` | Accept identities in headers from the front proxy only |

**Authorization and admission: what they may do**

| Flag | Value | Purpose |
|---|---|---|
| `--authorization-mode` | `Node,RBAC` (default `AlwaysAllow`) | Node: kubelets get only what their own pods need. RBAC: everyone else |
| `--enable-admission-plugins` | `NodeRestriction`, on top of the defaults | A kubelet may change only its own Node and the pods bound to it |
| `--allow-privileged` | `true` (default `false`) | Without it, validation refuses every privileged container, including kube-proxy's |

**Outgoing connections**

| Flag | Value | Purpose |
|---|---|---|
| `--kubelet-client-certificate`, `--kubelet-client-key` | `apiserver-kubelet-client.*` | Log in to kubelets for logs, exec and port forwarding |
| `--kubelet-preferred-address-types` | `InternalIP,ExternalIP,Hostname` | Dial nodes by IP first. The default tries the host name first, which fails if node names do not resolve |
| `--proxy-client-cert-file`, `--proxy-client-key-file` | `front-proxy-client.*` | Prove to extension API servers that a request comes from the front proxy |

**Addressing**

| Flag | Value | Purpose |
|---|---|---|
| `--service-cluster-ip-range` | `10.96.0.0/12` | The Service range. If it is missing, v1.38.0 uses `10.0.0.0/24` and logs that this default is deprecated |

That is the whole list. kubeadm does not turn on audit logging, encryption of Secrets at rest, or verification of the kubelets' serving certificates (`--kubelet-certificate-authority`). Those are decisions for you: [[12 - Cluster Hardening and Benchmarks]] and [[08 - Secrets Management and Encryption at Rest]].

> [!warning] A forgotten authorization mode is an open cluster
> With `AlwaysAllow`, everyone who can authenticate can do everything, and every node certificate and every pod's token can authenticate. **Documented:** anonymous access is enabled by default only when a mode other than `AlwaysAllow` is used. Set `Node,RBAC` before the first start.

### How to tell it worked

`kubectl --kubeconfig super-admin.conf get --raw='/readyz?verbose'` lists every internal check with `ok` or `failed`. `/livez`, `/readyz` and `/version` can also be read without a login, because a default role allows it. If the port does not even open, read the process log. An API server that cannot connect to etcd waits 20 seconds and then exits with `etcd grpc connection not ready`, before it listens (derived from `apiserver/pkg/storage/storagebackend/factory/etcd3.go`).

## What the API server creates by itself

A new cluster is not empty for long. After the port opens, the API server runs **post-start hooks**: small tasks that use the API server's own API, through an internal administrator connection. Each has a line in the `/readyz` output.

| Objects | Created by | Details |
|---|---|---|
| Namespaces `default`, `kube-system`, `kube-public`, `kube-node-lease` | `start-system-namespaces-controller` | Checked again every minute, and created again if missing |
| Default ClusterRoles, ClusterRoleBindings, Roles and RoleBindings | `rbac/bootstrap-roles` | Labelled `kubernetes.io/bootstrapping=rbac-defaults`. Missing rules are added again at every start. Only with the RBAC authorizer |
| PriorityClasses `system-node-critical` (2000001000) and `system-cluster-critical` (2000000000) | `scheduling/bootstrap-system-priority-classes` | Needed before any pod can use these names |
| FlowSchemas and PriorityLevelConfigurations | `priority-and-fairness-config-producer` | They sort requests into classes, such as `system-nodes`, and share out capacity. Maintained every minute. See [[04 - API Priority and Fairness]] |
| ServiceCIDR `kubernetes` | `start-kubernetes-service-cidr-controller` | The Service range as an object. Service addresses cannot be allocated without it |
| Service `kubernetes` in `default`, with its endpoints | `bootstrap-controller` | Only after `/readyz` returns 200. Each API server adds its own `--advertise-address`, and repeats this every 10 seconds |
| ConfigMap `extension-apiserver-authentication` in `kube-system` | `start-cluster-authentication-info-controller` | Publishes the client CA and the front proxy settings, so that other servers can apply the same trust |

Two of these are fatal if they fail. If the default roles or the priority classes cannot be written within 30 seconds, the process exits, because a cluster without them does not work.

**Why does the API server do this, and not an installer?** Because these objects belong to the version of the code. A new release needs new permissions for its own controllers, and adds them on its first start. No external tool has to know the list.

What is **not** there yet:

- **No default service account.** The controller manager creates `default` in every namespace. Until then the admission plugin `ServiceAccount` refuses every ordinary pod with `error looking up service account <namespace>/default`.
- **No `kube-root-ca.crt`.** This ConfigMap carries the CA certificate into every pod, and is also written by the controller manager.
- **No nodes, no DNS, no kube-proxy, no StorageClass.**

**How to tell it worked:** list namespaces, `clusterroles`, `priorityclasses` and `flowschemas`. `kubectl get svc kubernetes` shows the first address of the Service range.

## kube-controller-manager

One process with several dozen control loops ([[04 - The Built-in Controllers and the Cloud Controller Manager]]). For the bootstrap, five of them matter: the service account controller, the publisher of the root CA, the node controllers, the DaemonSet controller, and the pair that approves and signs node certificates.

| Purpose | Flags kubeadm sets |
|---|---|
| Reach the API | `--kubeconfig`, `--leader-elect=true` |
| Protect its own port 10257 | `--authentication-kubeconfig`, `--authorization-kubeconfig`, `--client-ca-file`, `--requestheader-client-ca-file`, `--bind-address=127.0.0.1` |
| Sign certificates | `--cluster-signing-cert-file=ca.crt`, `--cluster-signing-key-file=ca.key` |
| Service accounts | `--service-account-private-key-file=sa.key`, `--root-ca-file=ca.crt`, `--use-service-account-credentials=true` |
| Bootstrap tokens | `--controllers=*,bootstrapsigner,tokencleaner` |
| Pod addresses, only if a pod range is configured | `--allocate-node-cidrs=true`, `--cluster-cidr`, `--service-cluster-ip-range` |
| Name | `--cluster-name` |

The ones that need an explanation:

- **`--cluster-signing-*-file`** makes this process the online part of your CA. If no signing files are given, the signer does not start. Certificate requests are then approved but never answered.
- **`--use-service-account-credentials`** gives every controller its own service account, so each gets only the rights it needs and appears under its own name in the audit log. The process's own user, `system:kube-controller-manager`, then mainly creates those accounts and tokens for them. If you leave the flag off, all loops run as that user, which the default role does not give enough rights for, so you would have to grant more.
- **`--controllers`** needs the two extra names because the bootstrap signer and the token cleaner are off by default. `*` means "all that are on by default".
- **`--allocate-node-cidrs`** cuts one block per node out of the pod range, by default a /24 for IPv4, and writes it to the Node's `spec.podCIDR`. Some network plugins need it. Others manage addresses themselves ([[01 - The Network Model and CNI]]).

It can start before the API server. With leader election it simply keeps trying to take its Lease. This depends on the two CA flags in the second row, though: without `--requestheader-client-ca-file` the process looks up that setting in the cluster at start, and exits if the API server does not answer (derived from `apiserver/pkg/server/options/authentication.go`).

**How to tell it worked:** `https://127.0.0.1:10257/healthz` returns `ok`. The Lease `kube-controller-manager` in `kube-system` has a holder. Most telling: `kubectl get serviceaccounts -A` shows a `default` account in every namespace.

## kube-scheduler

The simplest of the four. kubeadm sets only `--kubeconfig`, `--authentication-kubeconfig`, `--authorization-kubeconfig`, `--leader-elect=true` and `--bind-address=127.0.0.1`. Its scheduling behaviour comes from built-in defaults or from a file given with `--config`. In that case the kubeconfig path belongs in the file, because `--kubeconfig` is then ignored.

It needs no certificates of its own beyond the kubeconfig. For its HTTPS port on 10259 it generates a self-signed certificate, as the controller manager does.

**How to tell it worked:** `https://127.0.0.1:10259/readyz` returns `ok`, and the Lease `kube-scheduler` has a holder. There is nothing to schedule on yet. A pod created now stays `Pending`, which is correct.

## Preparing the cluster for new nodes

The control plane runs. It has no way yet to accept a stranger. A new machine has no certificate, and it should not get the CA key to make one. Kubernetes solves this with **TLS bootstrapping**: a short-lived, weak credential whose only use is to ask for a proper one.

Two questions have to be answered, one for each direction:

1. **Discovery: how does the node trust the cluster?** It needs the CA certificate and the address.
2. **Bootstrap: how does the cluster trust the node?** It needs a reason to sign.

If you copy `ca.crt` to each node yourself, over a channel you trust, the first question is solved and you can skip the part about `cluster-info`.

### The bootstrap token

A token such as `abcdef.0123456789abcdef` has a public ID (6 characters) and a secret (16 characters). It is stored as a Secret in `kube-system`:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: bootstrap-token-abcdef
  namespace: kube-system
type: bootstrap.kubernetes.io/token
stringData:
  token-id: abcdef
  token-secret: 0123456789abcdef
  expiration: "2026-12-29T12:00:00Z"
  usage-bootstrap-authentication: "true"
  usage-bootstrap-signing: "true"
  auth-extra-groups: system:bootstrappers:kubeadm:default-node-token
```

(The documentation uses this value to show the format. Never use it.) The bearer becomes the user `system:bootstrap:abcdef` in the groups `system:bootstrappers` and those in `auth-extra-groups`. kubeadm's tokens live for 24 hours. Without `expiration`, a token is valid until you delete it.

### The access rules

The groups have no rights by default. The API server ships the ClusterRoles, but **nobody is bound to them**. An installer has to create these bindings, and by hand you do it yourself:

| Binding (kubeadm's name) | Who | Role | Allows |
|---|---|---|---|
| `kubeadm:kubelet-bootstrap` | Token group | `system:node-bootstrapper` | Create and read certificate requests |
| `kubeadm:node-autoapprove-bootstrap` | Token group | `system:certificates.k8s.io:certificatesigningrequests:nodeclient` | Have the **first** request approved automatically |
| `kubeadm:node-autoapprove-certificate-rotation` | `system:nodes` | `...:selfnodeclient` | Have later requests **for the same node name** approved automatically |
| `kubeadm:apiserver-kubelet-client` | User `kube-apiserver-kubelet-client` | `system:kubelet-api-admin` | The API server may use the kubelets' API |
| `kubeadm:get-nodes` | Token group | `kubeadm:get-nodes` (created too) | Lets kubeadm check that the node name is not already taken |

The first binding, for a hand-made cluster and in the form the documentation uses, is:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: create-csrs-for-bootstrapping
subjects:
  - kind: Group
    name: system:bootstrappers
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: system:node-bootstrapper
  apiGroup: rbac.authorization.k8s.io
```

The fourth binding has nothing to do with joining, but it is easy to forget. Without it, pods run but `kubectl logs` and `kubectl exec` fail with `Forbidden (user=kube-apiserver-kubelet-client, ...)`. The kubelet authenticated the API server correctly. It then asked that same API server whether this user may read logs, and the answer was no.

> [!tip] Automatic approval is a trade
> With the second binding, anyone who holds a valid token can get a certificate for **any** node name. If that is too much, leave the binding out and approve each request with `kubectl certificate approve` after checking it.

### The cluster-info ConfigMap

kubeadm answers the discovery question with a ConfigMap named `cluster-info` in the namespace `kube-public`. It contains a kubeconfig with only the CA certificate and the address. A Role lets the anonymous user read this one object.

A CA certificate read over an unverified connection proves nothing. So the bootstrap signer, a loop in the controller manager, adds a signature for every token that has `usage-bootstrap-signing`. The signature is keyed with the token's secret. A node that knows the token can check that the content came from somebody who also knows it. kubeadm adds a second check: a hash of the CA's public key, which the operator passes along with the token. It stops one holder of the token from impersonating the cluster to another.

## Bootstrapping a node

### The runtime

Install a container runtime, and check three settings: the CRI plugin is enabled, the cgroup driver is `systemd` on a systemd machine, and the CNI directories are where your network plugin will write. CNI is the Container Network Interface. By default the configuration is read from `/etc/cni/net.d` and the plugins from `/opt/cni/bin`. In v1.38 the kubelet asks the runtime for its cgroup driver, so the runtime's setting decides. The details are in [[04 - Container Runtimes - CRI, containerd and runc]] and [[04 - Node Operating System, Kernel and Runtime Setup]].

**How to tell it worked:** `crictl info` answers. It reports the network as not ready, which is expected.

### The kubelet's files

The kubelet runs as a system service, never as a pod, because it is what makes pods possible. It needs:

| File (kubeadm's path) | Content |
|---|---|
| `/etc/kubernetes/pki/ca.crt` | The cluster CA, to check callers of the kubelet's API |
| `/etc/kubernetes/bootstrap-kubelet.conf` | A kubeconfig with the API address, the CA and the **bootstrap token** |
| `/etc/kubernetes/kubelet.conf` | Does not exist yet. The kubelet will write it |
| `/var/lib/kubelet/config.yaml` | The `KubeletConfiguration`, mostly the same on all nodes |
| `/var/lib/kubelet/instance-config.yaml` | kubeadm only: this machine's runtime socket, which kubeadm merges into `config.yaml` |
| `/var/lib/kubelet/kubeadm-flags.env` | kubeadm only: the few flags that differ per node, such as a host name override or taints |

The settings that matter, with the values kubeadm chooses:

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous:
    enabled: false
  webhook:
    enabled: true
  x509:
    clientCAFile: /etc/kubernetes/pki/ca.crt
authorization:
  mode: Webhook
cgroupDriver: systemd
clusterDNS:
  - 10.96.0.10
clusterDomain: cluster.local
containerRuntimeEndpoint: unix:///run/containerd/containerd.sock
rotateCertificates: true
staticPodPath: /etc/kubernetes/manifests
```

- `authentication` and `authorization` protect port 10250. `Webhook` means that the kubelet asks the API server about each caller. Always set these. A kubelet configured with flags alone allows anonymous requests and permits everything.
- `clusterDNS` and `clusterDomain` go into every pod's `resolv.conf`. They must match the DNS Service you create later.
- `rotateCertificates` defaults to false. It makes the kubelet renew its client certificate before it expires.
- `staticPodPath` is needed only where the kubelet runs static pods.
- On machines with `systemd-resolved`, kubeadm also sets `resolvConf` to `/run/systemd/resolve/resolv.conf`. The usual `/etc/resolv.conf` there points at a local stub, which pods cannot use.

The packages add a **systemd drop-in**, a file that extends a unit without changing it. Its core, from the documentation, is:

```ini
[Service]
Environment="KUBELET_KUBECONFIG_ARGS=--bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf --kubeconfig=/etc/kubernetes/kubelet.conf"
Environment="KUBELET_CONFIG_ARGS=--config=/var/lib/kubelet/config.yaml"
EnvironmentFile=-/var/lib/kubelet/kubeadm-flags.env
ExecStart=
ExecStart=/usr/bin/kubelet $KUBELET_KUBECONFIG_ARGS $KUBELET_CONFIG_ARGS $KUBELET_KUBEADM_ARGS $KUBELET_EXTRA_ARGS
```

The empty `ExecStart=` clears the command of the base unit. The two kubeconfig flags together are what turns on TLS bootstrapping. (Do not confuse this drop-in with the kubelet's own drop-in directory, `--config-dir`, which holds pieces of `KubeletConfiguration`.)

### From token to certificate

```mermaid
sequenceDiagram
  participant K as kubelet on node-1
  participant A as API server
  participant P as Approver in the controller manager
  participant S as Signer in the controller manager
  K->>K: "no usable kubelet.conf, read bootstrap-kubelet.conf"
  K->>K: "generate a private key"
  K->>A: "create CertificateSigningRequest, using the token"
  A-->>P: "watch: new request"
  P->>A: "SubjectAccessReview: may this requester have nodeclient?"
  A-->>P: "allowed"
  P->>A: "set condition Approved"
  A-->>S: "watch: approved request"
  S->>S: "sign with ca.key"
  S->>A: "write status.certificate"
  A-->>K: "certificate"
  K->>K: "store it, use it from now on"
  K->>A: "create Node node-1, as system:node:node-1"
```

The important points, step by step:

1. **The key never leaves the node.** Only a **CertificateSigningRequest (CSR)** travels: the public key plus the wanted subject, `O = system:nodes, CN = system:node:node-1`, for the signer `kubernetes.io/kube-apiserver-client-kubelet`.
2. **The API server records who asked.** It fills `spec.username` and `spec.groups` with the identity behind the token. The requester cannot choose them.
3. **Approval is a permission check.** The approver looks at the form of the request, then asks the authorizer whether the requester may `create` the virtual subresource `certificatesigningrequests/nodeclient`. That is why approval is configured with an ordinary role binding. If the answer is no, the approver does nothing. It never denies, so that another approver, or a person, can still decide.
4. **Signing is a separate loop.** It acts only on approved requests, checks the subject and usages again, and signs with the cluster CA for at most one year (`--cluster-signing-duration`).
5. **The kubelet stores certificate and key** in `/var/lib/kubelet/pki`, and the link `kubelet-client-current.pem` points to the newest pair. `kubelet.conf` refers to that link, so a renewal does not have to change the kubeconfig.
6. **The token is no longer needed.** kubeadm deletes `bootstrap-kubelet.conf`. If you keep such a file, know that the kubelet returns to it when its certificate has expired.

With `rotateCertificates: true` this happens in the background: the kubelet starts, writes `kubelet.conf` at once, and waits for the certificate at the same time. So the existence of `kubelet.conf` does not prove that the bootstrap worked. The existence of `kubelet-client-current.pem` does.

The kubelet's **serving** certificate for port 10250 is a different matter. By default the kubelet signs one itself, and the API server does not check it. Requesting one from the cluster (`serverTLSBootstrap: true`) needs an approver of your own, because Kubernetes never approves those requests by itself. See [[03 - Cluster PKI and Certificates]].

### The first kubelet

On a control plane machine that uses static pods, this procedure cannot work. The kubelet must start the API server, so there is nobody to ask for a certificate. kubeadm therefore signs the certificate for `kubelet.conf` directly with the CA key, since it has the key at hand.

Once the API server is up, the kubelet replaces this certificate at once with one requested through the API (derived from `pkg/kubelet/certificate/kubelet.go`). The request is made as `system:node:cp-1`, so it is the *rotation* binding that gets it approved. kubeadm's last step for the kubelet, `kubelet-finalize`, changes `kubelet.conf` to point to the rotating file and restarts the kubelet.

Until the API server answers, this kubelet already runs the static pods. Its attempts to register the node fail and are repeated, with growing pauses of up to 7 seconds.

### Registration, and why the node is NotReady

With its certificate, the kubelet creates its own Node object. Then several components act on it in turn:

1. The admission plugin `TaintNodesByCondition` adds the taint `node.kubernetes.io/not-ready:NoSchedule` as the Node is created. A **taint** repels pods that do not tolerate it.
2. The controller manager writes `spec.podCIDR`, if it allocates node ranges.
3. The kubelet reports the condition `Ready` as `False`, with the reason `KubeletNotReady` and a message that contains `container runtime network not ready`.

The last point is not an error. The kubelet asks the runtime for its status, and the runtime reports `NetworkReady=false` as long as it finds no CNI configuration. Kubernetes ships no network plugin and does not guess one. Pods with `hostNetwork: true` already run in this state. All others would have no address, so the kubelet refuses to start them (event `NetworkNotReady`), and the taint keeps the scheduler from sending them.

**Installing the network plugin** normally means applying its manifests: a DaemonSet whose pods use the host network, tolerate the taint, copy binaries to `/opt/cni/bin` and write a configuration to `/etc/cni/net.d`. The runtime notices the file, the kubelet reports `Ready=True`, and the node controller removes the taint. Choosing a plugin is covered in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

**How to tell it worked:** `kubectl get csr` shows `Approved,Issued`. `kubectl get nodes` shows the node, first `NotReady`, then `Ready` once the plugin runs. `kubectl logs` for a pod on that node works, which tests the opposite direction.

### Marking control plane nodes

A control plane machine that runs a kubelet is a node like any other. kubeadm labels it `node-role.kubernetes.io/control-plane` and `node.kubernetes.io/exclude-from-external-load-balancers`, and adds the taint `node-role.kubernetes.io/control-plane:NoSchedule`. With systemd services and no kubelet there is no Node object and nothing to mark.

## kube-proxy

Pods can now start, but Service addresses do not work. kube-proxy turns Services into kernel rules on every node.

kubeadm runs it as a DaemonSet in `kube-system`, with these properties. Each has a reason:

| Property | Reason |
|---|---|
| Host network, tolerates every taint | Must run on nodes that are not ready, before any pod network exists |
| Privileged | Changes the node's packet filter rules |
| Priority class `system-node-critical` | Must not be displaced by workloads |
| Service account `kube-proxy`, bound to `system:node-proxier` | Reads Services, EndpointSlices and Nodes, nothing more |
| ConfigMap `kube-proxy` with a kubeconfig | Holds the **real** address of the API server |

The last row is another broken circle. A normal pod finds the API server through the Service address `10.96.0.1`. kube-proxy is what makes that address work, so it cannot use it. A network plugin that replaces kube-proxy has the same problem and needs the real address too.

By hand you can also run it as a system service on each node. Then it needs its own kubeconfig, with a client certificate for the user `system:kube-proxy`, to which the default binding `system:node-proxier` applies.

In its configuration, `clusterCIDR` is the pod range, and `mode` selects the kernel mechanism. kubeadm v1.38.0 writes `iptables` if you choose nothing.

**How to tell it worked:** `http://<node>:10256/healthz` returns 200. From the node, `https://10.96.0.1/version` answers, where before the connection timed out.

## Cluster DNS

DNS is an ordinary Deployment, and it is last because it needs everything before it: the controller manager to create its pods, the scheduler, a `Ready` node, the pod network, and kube-proxy, because CoreDNS reaches the API server through the `kubernetes` Service.

kubeadm creates:

- a ServiceAccount, and a ClusterRole `system:coredns` that may list and watch Services, EndpointSlices, Pods and Namespaces,
- a ConfigMap with the configuration file, called Corefile, for the domain `cluster.local`,
- a Deployment with two replicas of CoreDNS v1.15.0 that tolerates the control plane taint,
- a Service named `kube-dns` with the **fixed** cluster IP `10.96.0.10`.

The address must be fixed, because the kubelets already have it in their configuration. It must lie in the Service range and equal `clusterDNS`. Nothing checks this for you. See [[07 - Cluster DNS and Service Discovery]].

**How to tell it worked:** the CoreDNS pods are `Ready`. A lookup of `kubernetes.default.svc.cluster.local` from a pod returns `10.96.0.1`.

## The first workload

A two-replica Deployment with a Service tests the whole chain. Each observation proves something specific:

| Observation | Proves |
|---|---|
| Pods are created | Controller manager, its credentials, and the default service account |
| Pods get a node | Scheduler, and nodes without a blocking taint |
| Pods get an address and run | Kubelet, runtime, image pull, network plugin on that node |
| Pods on **different** nodes reach each other by IP | The network plugin across nodes |
| A pod reaches the Service's cluster IP | kube-proxy, EndpointSlices |
| A pod reaches the Service by name | Cluster DNS, and matching `clusterDNS` values |
| `kubectl logs` and `kubectl exec` work | The path from API server to kubelet, and its role binding |

## What must exist before what

```mermaid
flowchart TB
  R["Address ranges and node names"] --> CERT["Certificates and SA key pair"]
  CA["Certificate authorities"] --> CERT
  CERT --> KC["Kubeconfig files"]
  CERT --> E["etcd"]
  E --> API["kube-apiserver"]
  CERT --> API
  API --> DEF["Default namespaces, roles, priority classes"]
  DEF --> CM["kube-controller-manager"]
  DEF --> S["kube-scheduler"]
  KC --> CM
  KC --> S
  DEF --> TOK["Bootstrap token and role bindings"]
  RT["Container runtime"] --> KL["kubelet"]
  TOK --> CSR["Node certificate"]
  KL --> CSR
  CM -->|"approves and signs"| CSR
  CSR --> NODE["Node object, NotReady"]
  NODE --> KP["kube-proxy"]
  CM --> KP
  S --> KP
  NODE --> CNI["Network plugin"]
  KP -.->|"if it uses the Service address"| CNI
  CNI --> READY["Node Ready"]
  READY --> DNS["Cluster DNS"]
  KP --> DNS
  DNS --> W["First workload"]
```

With static pods, one more arrow leads from the first kubelet to etcd and the API server, and that kubelet gets its certificate directly from the CA.

The circles, and how each one is broken:

| Circle | Broken by |
|---|---|
| Pods need the API server, the API server is a pod | Static pods, or systemd |
| A certificate needs the API server, the API server needs the kubelet | The first kubelet certificate is signed directly |
| Creating a role binding needs rights, rights need a role binding | The group `system:masters` |
| A node needs a credential to ask for a credential | The bootstrap token |
| Trusting the CA certificate needs a trusted connection | The token signature and the CA key hash, or copying the file yourself |
| kube-proxy needs the API, the Service address needs kube-proxy | The real address in its kubeconfig |

### Each step and the kubeadm phase that automates it

In the order in which `kubeadm init` runs them in v1.38.0:

| Step in this file | kubeadm phase | Notes |
|---|---|---|
| Machine checks | `preflight` | Checks only. It changes no kernel settings |
| CAs, certificates, service account keys | `certs` | Existing files are kept |
| Kubeconfig files | `kubeconfig` | Five files |
| etcd | `etcd local` | Writes a manifest. Starts nothing |
| Three control plane components | `control-plane` | Writes manifests |
| First kubelet | `kubelet-start` | Now everything starts |
| Health checks | `wait-control-plane` | A first API request that must be answered within 1 minute, then up to 4 minutes for the kubelet, then up to 4 minutes for the components |
| (no counterpart by hand) | `upload-config` | Stores the kubeadm and kubelet configuration in ConfigMaps, for later joins and upgrades |
| Copying CA keys to other control plane machines | `upload-certs` | Skipped by default |
| Label and taint | `mark-control-plane` | |
| Token, role bindings, `cluster-info` | `bootstrap-token` | |
| Kubelet uses its rotating certificate | `kubelet-finalize` | |
| DNS and kube-proxy | `addon` | |
| Default namespaces, roles, priority classes, flow schemas | none | The API server does it |
| Administrator's role binding | none of its own | Created when a phase first needs the API |
| Runtime, network plugin, StorageClass | none | Your job |

On a new node, `kubeadm join` runs `preflight`, performs discovery, then `kubelet-start` and `kubelet-wait-bootstrap`.

## Worked examples

> [!info] How these examples were built
> They are illustrative. The arithmetic and the traces are derived from the v1.38.0 source and the documentation. Nothing was run.

### Example 1: from three ranges to certificate names and flags

Given: machine `cp-1` at `192.0.2.10`, Service range `10.96.0.0/12`, pod range `10.244.0.0/16`, domain `cluster.local`, shared name `api.example.com`.

1. **Overlap.** `10.96.0.0/12` covers `10.96.0.0` to `10.111.255.255`. `10.244.0.0/16` and `192.0.2.0/24` lie outside. Good.
2. **Fixed addresses.** Index 1 is `10.96.0.1` for the API server. Index 10 is `10.96.0.10` for DNS.
3. **SANs of `apiserver.crt`.** DNS: `cp-1`, `kubernetes`, `kubernetes.default`, `kubernetes.default.svc`, `kubernetes.default.svc.cluster.local`, `api.example.com`. IP: `10.96.0.1`, `192.0.2.10`.
4. **Nodes.** With a /24 per node, the pod range has 2^(24-16) = 256 blocks. Node 257 gets none: the controller manager records `CIDRNotAvailable`. A /16 is therefore a limit of 256 nodes, decided on day one.
5. **Kubelet.** `clusterDNS: [10.96.0.10]`, `clusterDomain: cluster.local`.

If somebody later chooses the Service range `10.32.0.0/16` in the flag but reuses the old certificate, the API server starts and `kubectl` works from outside. Every pod that uses the API fails, because it dials `10.32.0.1`, and the certificate names only `10.96.0.1`.

### Example 2: a node joins, and one binding is missing

`node-1` starts with a valid token. The binding to `system:node-bootstrapper` exists. The binding to `nodeclient` was forgotten.

1. The kubelet has no usable `kubelet.conf`. It reads the bootstrap file and generates a key.
2. It posts a CSR. The API server authenticates `system:bootstrap:abcdef`, RBAC allows `create`, and the object is stored.
3. The approver recognises a node client request and creates a SubjectAccessReview for `nodeclient`. The answer is no. It leaves the CSR alone.
4. `kubectl get csr` shows `Pending`. No Node object appears, because the kubelet has no identity with which to create one.
5. After 15 minutes the kubelet stops waiting for this request, generates a new key and posts another. Pending requests at intervals of about 15 minutes are the signature of this fault.
6. After 5 minutes without a certificate, the kubelet also starts to log `No valid client certificate is found but the server is not responsive`. This is misleading here: the server is fine, and only the approval is missing.
7. You create the missing binding. The approver retries ignored requests with growing pauses, or you run `kubectl certificate approve`. The signer signs, and the Node appears within seconds.

Compare an **expired token**. In step 2 the answer is 401 Unauthorized, and no CSR appears. The kubelet now knows that the server is alive, so after 5 minutes it exits, and systemd restarts it. No CSR and a restarting kubelet means authentication. A pending CSR means approval. An approved CSR without a certificate means the signer. (Steps 5 and 6 and this comparison are derived from `pkg/kubelet/certificate/transport.go` and `staging/src/k8s.io/client-go/util/certificate/certificate_manager.go`.)

### Example 3: how long the first start may take

kubeadm's static pod for the API server has a startup probe with `initialDelaySeconds: 10`, `periodSeconds: 10` and a failure threshold of 240 s / 10 s = 24. The probe fails for the 24th time at about 10 + 23 x 10 = 240 seconds, and the kubelet then restarts the container. kubeadm itself gives up on the components after the same 4 minutes. Before that, its first API request must be answered within 1 minute by default (`timeouts.kubernetesAPICall`), which is the tighter limit in v1.38.0; see [[02 - Building a Cluster with kubeadm]].

Inside that window, not everything goes smoothly, and it does not have to:

- The kubelet starts etcd and the API server together. There is no ordering between static pods.
- An API server that gets no connection to etcd within 20 seconds exits, and the kubelet restarts it.
- The controller manager and the scheduler wait for the API server by retrying their Lease. With kubeadm's flags they do not have to restart for this.

So an API server pod with a restart or two from the first minutes is no reason for concern. A count that keeps growing is.

## Good practice

- **Do it once by hand, then stop.** Building one throwaway cluster this way teaches you where everything is. For real clusters use a tool. (Rule of thumb. The knowledge pays off when a tool fails half way. The manual work does not repeat reliably.)
- **Put a DNS name in front of the API server from the start**, even for a single machine. **Documented** for kubeadm as `--control-plane-endpoint`. kubeadm cannot turn a cluster created without it into a highly available one.
- **Keep the three CAs separate, and their keys off the nodes.** Worker nodes need `ca.crt`, never `ca.key`.
- **Give everyday administrators RBAC-bound identities.** Lock the `system:masters` credential away. **Documented.**
- **Use one token per batch of nodes, with an expiry.** **Documented:** a holder of a signing token can forge `cluster-info` for other holders, so sharing one token widely is discouraged. Pin the CA key hash as well.
- **Verify each layer before you add the next.** The checks above take seconds, and a fault found three layers later takes hours.
- **Bind the scheduler and the controller manager to localhost**, as kubeadm does. Their flags default to all addresses.
- **Take an etcd snapshot as soon as the cluster works**, and store the CA keys with it, encrypted. See [[07 - Backup, Restore and Disaster Recovery]].
- **Write down the three address ranges.** The next person needs them, and changing them is hard.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `x509: certificate is valid for ..., not ...` | The dialled name or address is missing from the server certificate | Reissue `apiserver.crt` with all SANs |
| `x509: certificate signed by unknown authority` | The client's kubeconfig holds another CA, often from an earlier attempt | Rebuild the kubeconfig from the current `ca.crt` |
| API server exits with `--etcd-servers must be specified` or `service-account-issuer is a required flag` | Missing required flags | Add them |
| API server exits about 20 seconds after each start, `etcd grpc connection not ready` | Wrong etcd address or CA, or a client certificate not signed by the etcd CA | Test the same three files with `etcdctl` |
| Scheduler or controller manager logs 403 | Wrong CN in its certificate, or the default roles are missing | Compare with the kubeconfig table |
| 401 for a component | Certificate expired, not from the cluster CA, or without `clientAuth` | Reissue |
| No `default` service account, pods are refused | Controller manager is not running, or its controllers cannot log in | Read its log. Check its Lease |
| No CSR from a new node | Token expired or wrong, `--enable-bootstrap-token-auth` missing, or no network path | Check the kubelet log and the token's Secret |
| CSR stays `Pending` | No auto-approval binding, or the approver is not running | Create the binding, or approve by hand |
| CSR is `Approved` but never `Issued` | Controller manager has no signing files | Set `--cluster-signing-cert-file` and `--cluster-signing-key-file` |
| Kubelet exits: `running with swap on is not supported` | Swap is enabled | Disable it, or configure it on purpose |
| Node `NotReady`, `container runtime network not ready` | No CNI configuration yet | Install a network plugin |
| Network plugin cannot reach `10.96.0.1` | kube-proxy is missing, or the plugin was meant to replace it but does not know the real address | Start kube-proxy, or configure the address |
| CoreDNS `Pending` | No node is `Ready` | Install the network plugin first |
| Names do not resolve, IPs work | `clusterDNS` in the kubelet differs from the DNS Service address | Align them, then recreate the pods |
| `kubectl logs` fails with `Forbidden (user=kube-apiserver-kubelet-client` | Binding to `system:kubelet-api-admin` is missing | Create it |
| `kubectl logs` fails with `Unauthorized` | API server has no kubelet client certificate, or the kubelet has no `clientCAFile` | Set the missing one |

## Debugging

### Work from the bottom up

Higher layers report symptoms of lower ones. Find the lowest layer that is not healthy, and fix that one.

| Layer | Check | Healthy answer |
|---|---|---|
| 1. etcd | `etcdctl endpoint health` with certificates | healthy |
| 2. API server | `/readyz?verbose` | all checks `ok` |
| 3. Controller manager, scheduler | `/healthz` on 10257, `/readyz` on 10259, and the Leases | `ok`, a recent `renewTime` |
| 4. Runtime | `crictl info` | an answer |
| 5. Kubelet | `http://127.0.0.1:10248/healthz`, and `journalctl -u kubelet` | `ok` |
| 6. Node identity | `kubectl get csr`, `kubectl get nodes` | `Approved,Issued`, node listed |
| 7. Network | Condition `Ready` of the Node | `True` |
| 8. Services | `http://<node>:10256/healthz` | 200 |
| 9. DNS | Lookup of `kubernetes.default` from a pod | first Service address |

Layers 1 to 5 work without a working API, so use the machine: `crictl ps -a` and `crictl logs` for static pods, `journalctl` for services.

### Tell authentication from authorization

- **A TLS error**: the *client* does not trust the server, or the name does not match. Look at the server certificate and at the CA in the client's file.
- **401 Unauthorized**: the *server* does not accept the credential. Look at the CA, the dates, the token.
- **403 Forbidden**: the server knows exactly who this is. The message names the user. Look at the subject of the certificate and the role bindings.

`kubectl auth whoami` with a given kubeconfig prints the user and groups that the API server sees.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| API server's client certificate for kubelets | PKI certificates and requirements: O is `system:masters`; a note says kubeadm uses the group `kubeadm:cluster-admins` | No group at all. The user is bound to `system:kubelet-api-admin` (`phases/certs/certlist.go`, `phases/bootstraptoken/node/tlsbootstrap.go`) | The code's way grants less. The page "Implementation details" agrees with the code |
| One certificate for both serving and calling kubelets | Same page: `apiserver.crt` can also be used towards kubelets | kubeadm's `apiserver.crt` has only `serverAuth`, and a kubelet demands `clientAuth` (derived from `apiserver/pkg/server/dynamiccertificates/dynamic_cafile_content.go`) | Sharing works only if you issue a certificate with both usages. Use separate ones |
| Common names | Same page: `kubernetes-ca`, `kubernetes-front-proxy-ca`, `kube-etcd`, `kube-etcd-peer` | `kubernetes`, `front-proxy-ca`, and the node name for both etcd certificates (`certlist.go`) | Harmless. These names are not used as identities |
| Address used by controller manager and scheduler | Implementation details: `127.0.0.1` | The advertise address of the local API server (`phases/kubeconfig/kubeconfig.go`) | The certificate needs the advertise address. Localhost is not in it by default |
| Admission plugins, `--insecure-port=0` | Implementation details: kubeadm sets a list of plugins and `--insecure-port=0` | Only `NodeRestriction`; the others are defaults. The insecure port flag no longer exists (`phases/controlplane/manifests.go`) | Copying the old flag stops the API server |
| Node range size | Implementation details: kubeadm sets `--node-cidr-mask-size` | Not set. The default of 24 for IPv4 applies (`manifests.go`) | Set it yourself if /24 does not fit |
| Who can read `cluster-info` | Implementation details: the group `system:unauthenticated` | The user `system:anonymous` (`phases/bootstraptoken/clusterinfo/clusterinfo.go`) | Same effect for anonymous callers |
| Enabling bootstrap tokens | TLS bootstrapping: one passage says that no additional API server flags are needed, a later one says the flag is required | Off unless `--enable-bootstrap-token-auth` is set | Set the flag |
| When the kubelet bootstraps, and when `kubelet.conf` appears | TLS bootstrapping: if the file does not exist; it is written on approval | Also if its certificate is expired or unreadable. With `rotateCertificates`, the file is written before approval (`pkg/kubelet/certificate/bootstrap/bootstrap.go`) | Check `kubelet-client-current.pem`, not `kubelet.conf` |
| Order of `kubeadm join` | Configuring each kubelet: the bootstrap file is written after the kubelet has loaded its configuration | It is written before the kubelet starts (`cmd/phases/join/kubelet.go`) | Only matters when you read logs |
| Swap in kubeadm's checks | Implementation details: error | Warning (`preflight/checks.go`). The kubelet itself still refuses by default | A passed preflight does not mean the kubelet will start |

## Checklist

- [ ] Node, Service and pod ranges are written down and do not overlap.
- [ ] Node names are unique, forwarding is on, swap is handled, time is synchronised.
- [ ] Three separate CAs and one service account key pair exist, and the CA keys are protected.
- [ ] `apiserver.crt` contains every address and name in use, including the first Service address and a stable shared name.
- [ ] Every component has its own kubeconfig with the exact user name that Kubernetes expects.
- [ ] etcd refuses a client without a certificate.
- [ ] The API server runs with `Node,RBAC` and `NodeRestriction`.
- [ ] `/readyz` is `ok`, and the default namespaces and roles exist.
- [ ] Controller manager and scheduler hold their Leases, and every namespace has a `default` service account.
- [ ] Token, bootstrap bindings, rotation binding and the `system:kubelet-api-admin` binding exist.
- [ ] The kubelet refuses anonymous requests.
- [ ] Every node is `Ready`, and its CSR is `Approved,Issued`.
- [ ] The DNS Service address equals the kubelets' `clusterDNS`.
- [ ] Pod to pod across nodes, Service by IP, Service by name, and `kubectl logs` all work.
- [ ] Expired tokens are gone, the break-glass credential is stored offline, and a first etcd snapshot exists.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Read a cluster backwards.** Goal: from the files on a control plane machine alone, draw who presents which certificate to whom. Observe the subject, issuer, usage and SANs of each file, and find the flag that refers to it.
2. **Break approval.** Goal: remove the binding for automatic approval, then join a node. Observe the state of the CSR, the kubelet's log, and what changes after a manual approval.
3. **Watch a node before it has a network.** Goal: join a node to a cluster without a network plugin. Observe its conditions and taints, which pods run anyway, and in which order things change once you install the plugin.
4. **Let the API server repair itself.** Goal: remove one rule from a default ClusterRole in the throwaway cluster, then restart the API server. Observe what comes back, and explain which hook did it.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- PKI certificates and requirements: `/docs/setup/best-practices/certificates/`
- Generate Certificates Manually: `/docs/tasks/administer-cluster/certificates/`
- TLS bootstrapping: `/docs/reference/access-authn-authz/kubelet-tls-bootstrapping/`
- Authenticating with Bootstrap Tokens: `/docs/reference/access-authn-authz/bootstrap-tokens/`
- Using Node Authorization: `/docs/reference/access-authn-authz/node/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Implementation details (kubeadm): `/docs/reference/setup-tools/kubeadm/implementation-details/`
- kubeadm init and kubeadm init phase: `/docs/reference/setup-tools/kubeadm/kubeadm-init/`, `/docs/reference/setup-tools/kubeadm/kubeadm-init-phase/`
- Creating a cluster with kubeadm: `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`
- Installing kubeadm, and Configuring each kubelet in your cluster using kubeadm: `/docs/setup/production-environment/tools/kubeadm/install-kubeadm/`, `/docs/setup/production-environment/tools/kubeadm/kubelet-integration/`
- Production environment, and Container Runtimes: `/docs/setup/production-environment/`, `/docs/setup/production-environment/container-runtimes/`
- Component references: `/docs/reference/command-line-tools-reference/` (kube-apiserver, kube-controller-manager, kube-scheduler, kubelet, kube-proxy)
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Kubernetes API health endpoints: `/docs/reference/using-api/health-checks/`
- Configure the Aggregation Layer: `/docs/tasks/extend-kubernetes/configure-aggregation-layer/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Ports and Protocols, and Version Skew Policy: `/docs/reference/networking/ports-and-protocols/`, `/releases/version-skew-policy/`

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kubeadm/app/phases/`: `certs/certlist.go`, `kubeconfig/kubeconfig.go`, `etcd/local.go`, `controlplane/manifests.go`, `kubelet/`, `bootstraptoken/`, `addons/`, `markcontrolplane/`
- `cmd/kubeadm/app/`: `cmd/init.go`, `cmd/join.go`, `cmd/phases/`, `constants/constants.go`, `componentconfigs/kubelet.go`, `componentconfigs/kubeproxy.go`, `preflight/checks.go`, `util/pkiutil/pki_helpers.go`, `util/staticpod/utils.go`, `util/apiclient/wait.go`, `discovery/token/token.go`
- `pkg/controlplane/apiserver/options/` and `pkg/kubeapiserver/options/` (required flags and defaults), `pkg/controlplane/instance.go`, `pkg/controlplane/apiserver/server.go`, `pkg/controlplane/controller/`
- `pkg/registry/rbac/rest/storage_rbac.go`, `pkg/registry/scheduling/rest/storage_scheduling.go`, `pkg/registry/flowcontrol/rest/storage_flowcontrol.go` (post-start hooks)
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/`, `plugin/pkg/auth/authenticator/token/bootstrap/bootstrap.go`, `plugin/pkg/admission/serviceaccount/admission.go`, `plugin/pkg/admission/nodetaint/admission.go`
- `pkg/controller/certificates/`, `pkg/controller/bootstrap/`, `cmd/kube-controller-manager/app/`
- `pkg/kubelet/certificate/`, `cmd/kubelet/app/server.go`, `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/nodestatus/setters.go`

The GitHub repository `etcd-io/etcd` at tag v3.7.3: `server/etcdmain/help.go` (flag defaults).

## Self-check questions

1. Why does a cluster have a separate CA for etcd, and what would happen if the cluster CA were used for it?
2. Which address from the Service range must be in the API server's certificate, and who fails if it is missing?
3. Why does kubeadm create both `admin.conf` and `super-admin.conf`?
4. Which four settings does `kube-apiserver` v1.38.0 insist on, and why is a server with only those unsafe?
5. A new node's CSR is `Approved` but no certificate appears. Which program and which flags do you check?
6. Why can the first control plane kubelet not use TLS bootstrapping when the control plane runs as static pods?
7. Why must kube-proxy not use the address of the `kubernetes` Service?
8. In what order do network plugin, kube-proxy and CoreDNS become useful, and why is DNS last?

> [!success]- Answers
> 1. Any client certificate from the etcd CA has full access to all data. If the cluster CA served both, every kubelet certificate and every user certificate would open the database, past all API server checks.
> 2. The first one, for example `10.96.0.1`. Pods that use the API fail with a certificate error, while `kubectl` from outside still works.
> 3. `admin.conf` uses a group that gets its rights from an RBAC binding, so it can be disabled. That binding must first be created by somebody whose rights do not depend on RBAC, which is the `system:masters` user in `super-admin.conf`.
> 4. `--etcd-servers`, `--service-account-issuer`, `--service-account-signing-key-file` and `--service-account-key-file` (the last two can be replaced by an external signer). Authorization then defaults to `AlwaysAllow`, no client CA is configured, and the serving certificate is self-signed.
> 5. The controller manager. Its signing controller needs `--cluster-signing-cert-file` and `--cluster-signing-key-file`. It does not start without them.
> 6. The kubelet must start the API server, so no API exists to accept a CSR. Its first certificate is signed directly with the CA key.
> 7. That address works only after kube-proxy has programmed the node. It needs the real address of the API server.
> 8. kube-proxy can run first, on the host network. The network plugin makes the node `Ready`. CoreDNS needs both: a pod address and a schedulable node from the plugin, and the `kubernetes` Service address from kube-proxy.

**Next:** [[02 - Building a Cluster with kubeadm]]
