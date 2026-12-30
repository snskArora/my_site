#kubernetes #security #operations

# Cluster Hardening and Benchmarks

> [!abstract] What you will learn
> - Which settings of each component decide how exposed a cluster is, what Kubernetes v1.38.0 does by default, and what kubeadm changes.
> - Why a kubelet can be wide open or well protected with the same binary, depending only on how it was configured.
> - Which ports a cluster opens, on which addresses, and who should be able to reach each one.
> - How to check the settings of a running component instead of trusting its documentation.
> - Which hardening changes break something, and what to prepare before you make them.
> - What the CIS Kubernetes Benchmark covers, how kube-bench tests it, and why a passing check can be wrong and a failing check harmless.
> - What you can and cannot harden on a managed control plane.

## Summary

Hardening means removing access and features that a system does not need. In Kubernetes most of it is configuration, not new software: a few dozen flags and fields, some file permissions, and firewall rules. [[01 - The Kubernetes Threat Model and Attack Paths]] explains what an attacker wants. This file is the companion for the operator: component by component, what to set, what the default is, why it matters and how to check it.

Six facts explain most of the work:

1. **Upstream defaults favour compatibility.** Started without options, `kube-apiserver` authorizes every request and records no audit log. A kubelet started with flags only accepts anonymous callers and allows them everything.
2. **An installer closes the worst gaps, but not all.** kubeadm turns on RBAC (role-based access control), the Node authorizer, `NodeRestriction`, mutual TLS (Transport Layer Security) for etcd, and safe kubelet authentication. It does not turn on audit logging or encryption at rest, it leaves profiling on, and it does not make the API server verify kubelet certificates.
3. **The API server's checks protect only the API server.** etcd, the kubelet, the container runtime socket and the static pod directory are separate doors. They need their own locks and a firewall.
4. **A setting is what the process runs with.** A file, a flag and a default can disagree. Check the running component.
5. **Some hardening breaks things.** Turning off anonymous access stops the health probes of a kubeadm API server. Order and preparation matter.
6. **A benchmark compares settings with a list.** It finds drift. It does not know your threat model, and it does not know whether your permissions are sensible.

This file describes Kubernetes v1.38.0. "Default" means the upstream binary with no configuration. "kubeadm" means the static pod manifests and configuration that kubeadm v1.38 writes, read from its source.

## How to work through this file

Order the work by what an attacker gains. This order is mine:

| Order | Close this first | Because |
|---|---|---|
| 1 | Network access to etcd, and etcd without client certificates | It is the whole cluster, with no further check |
| 2 | Kubelets with anonymous access or `AlwaysAllow` | Command execution in every pod of the node |
| 3 | An API server that is reachable by everybody, or with mode `AlwaysAllow` | Every other control depends on it |
| 4 | Missing audit log | You cannot investigate what you did not record |
| 5 | Workload controls: pod security levels, network policy, RBAC review | This is where most real mistakes are made |
| 6 | Encryption at rest, certificate verification, profiling, file modes | Second lines of defence |

The columns in the tables below are always the same: the setting, the default in v1.38.0, what kubeadm sets, why it matters. A dash in the kubeadm column means that kubeadm does not set it, so the default applies.

## kube-apiserver

The API server is the main gate. [[01 - The API Server Request Path]] describes its internals.

### Who may call, and what they may do

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `--authorization-mode` or `--authorization-config` | `AlwaysAllow` if neither is given | `Node,RBAC` | Without it every authenticated caller is an administrator ([[03 - Authorization and RBAC]]) |
| `--anonymous-auth` | `true` | - | Requests without a credential become `system:anonymous`. RBAC then decides. The risk is a binding that gives this user too much |
| `--token-auth-file` | Not set | - | Static tokens lie in clear text on disk and change only with a restart. Do not use them |
| `--client-ca-file` | Not set | Cluster CA | Everybody with a certificate from this certificate authority (CA) is a valid user. There is no way to revoke one certificate |
| `--enable-bootstrap-token-auth` | `false` | `true` | Needed to join nodes. Remove tokens when they are no longer needed |
| `--enable-admission-plugins` | Adds to the plugins that are on by default | `NodeRestriction` | Without `NodeRestriction` a node can change other nodes' objects |
| `--service-account-lookup` | `true` | - | Checks that the ServiceAccount behind a token still exists. Leave it on |
| `--service-account-extend-token-expiration` | `true` | - | Default pod tokens stay valid for up to a year ([[04 - Service Accounts and Workload Identity]]) |

If the mode is `AlwaysAllow`, the API server switches anonymous access off and logs a warning. That is a safety net, not a configuration: any valid credential is still enough for everything.

> [!warning] `--anonymous-auth=false` stops a kubeadm API server
> kubeadm gives the API server pod HTTPS probes on `/livez` and `/readyz`. They carry no credential. With anonymous access off, the answer is 401, the probe fails, and the kubelet restarts the container again and again. The first worked example shows the timing. Restrict anonymous access to named paths instead, as described next.

The better control is the `anonymous` section of an `AuthenticationConfiguration` file, passed with `--authentication-config`. It keeps the health endpoints open and closes everything else, even if somebody later writes a careless binding:

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
anonymous:
  enabled: true
  conditions:
    - path: /livez
    - path: /readyz
    - path: /healthz
```

The flag `--anonymous-auth` must then be absent. `kubeadm join` with token discovery also reads one ConfigMap anonymously. [[02 - Authentication]] names the extra path and explains the file in full.

### Data and records

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `--audit-policy-file` | Not set: no events are recorded | - | Without a policy there is no record at all |
| `--audit-log-path` | Not set: the log backend is off | - | A policy without a backend also records nothing |
| `--audit-log-maxage`, `-maxbackup`, `-maxsize` | 366 days, 100 files, 100 MB (since v1.36) | - | They limit disk use and also how far back you can look |
| `--encryption-provider-config` | Not set: Secrets are stored in plain form | - | Protects etcd files and backups ([[08 - Secrets Management and Encryption at Rest]]) |
| `--etcd-cafile`, `--etcd-certfile`, `--etcd-keyfile` | Not set | Set, for its local etcd | Mutual TLS to etcd |

### Connections and surface

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `--bind-address`, `--secure-port` | `0.0.0.0`, 6443 | Port 6443 | It listens on every interface. Limit the callers with a firewall |
| `--tls-cert-file`, `--tls-private-key-file` | Not set: self-signed | Certificate from the cluster CA | Clients must be able to verify the server |
| `--tls-min-version` | TLS 1.2 | - | TLS 1.3 only is possible if every client supports it |
| `--tls-cipher-suites` | Go's default list | - | It affects TLS 1.2 only. Go does not let you configure the suites of TLS 1.3 |
| `--kubelet-certificate-authority` | Not set: kubelet certificates are not verified | - | Somebody on the network path can pose as a kubelet |
| `--kubelet-client-certificate`, `--kubelet-client-key` | Not set | Set | The API server's identity towards kubelets |
| `--profiling` | `true` | - | Serves `/debug/pprof/` on the secure port. Callers need permission, but the endpoint reveals internals and costs CPU |
| `--debug-socket-path` | Not set | - | A profiling socket with no authentication or authorization. Leave it unset |
| `--enable-logs-handler` | `false` | - | Would serve log files under `/logs`. Leave it off |
| `--disable-pod-subresources` | Empty | - | New in v1.38. Removes chosen pod subresources for everybody |
| `--allow-privileged` | `false` | `true` | See below |

**`--allow-privileged` is not the control you want.** kube-proxy and most network plugins need privileged containers, so a real cluster sets it to `true`. Decide per namespace who may use them, with [[06 - Pod Security - Security Contexts and Pod Security Standards]].

**`--disable-pod-subresources` is a blunt but strong tool.** Accepted values are `attach`, `dynamic`, `ephemeralcontainers`, `eviction`, `exec`, `log`, `portforward`, `proxy` and `resize`. `binding` and `status` cannot be disabled. RBAC can only grant, so one wrong binding can bring `exec` back. This flag cannot be undone through the API. It also hits administrators and tools: without `eviction`, for example, `kubectl drain` cannot use the eviction API and its protection by PodDisruptionBudgets.

**Why is the kubelet certificate not verified by default?** By default each kubelet creates its own self-signed certificate at first start, and the API server knows no authority that could vouch for it. Making verification the default would break every cluster that has not set up serving certificates. The second worked example shows the order of the steps.

### How to check

| Method | Shows | Limits |
|---|---|---|
| Read `/etc/kubernetes/manifests/kube-apiserver.yaml` on each control plane node | What the kubelet was told to start | A systemd setup keeps the flags elsewhere |
| `ps -ef` on the control plane node | What the process really received | Does not show defaults |
| `kubectl -n kube-system get pod -l component=kube-apiserver -o yaml` | The flags, through the mirror pod | Only with static pods |
| `kubectl get --raw /flagz` | All flags including defaults | Beta, on by default since v1.36 (`ComponentFlagz`). Needs permission on that URL; the ClusterRole `system:monitoring` has it |

With several API servers, check every one. A load balancer sends you to any of them, and one forgotten server with old flags is enough.

## etcd

Access to etcd is equivalent to root in the cluster (documented). etcd has no idea of Kubernetes users. [[02 - etcd for Kubernetes - Data, Sizing and Operations]] covers its operation.

| Setting | Default in etcd v3.7 | kubeadm | Why it matters |
|---|---|---|---|
| `--cert-file`, `--key-file` | Not set | Set | TLS for clients |
| `--client-cert-auth`, `--trusted-ca-file` | `false`, not set | `true`, etcd CA | Without them, anybody who reaches the port reads and writes everything. Setting the CA file alone also turns the check on |
| `--peer-cert-file`, `--peer-key-file` | Not set | Set | TLS between members |
| `--peer-client-cert-auth`, `--peer-trusted-ca-file` | `false`, not set | `true`, etcd CA | Stops a stranger from joining as a member |
| `--auto-tls`, `--peer-auto-tls` | `false` | - | Generated certificates encrypt, but they prove no identity |
| `--listen-client-urls` | Local host only | Local host **and** the node's address | The second address is reachable from the network |
| `--listen-metrics-urls` | Not set | `http://127.0.0.1:2381` | Plain HTTP for metrics and health, so keep it on the local host |
| `--tls-min-version` | `TLS1.2` | - | As above |

The etcd documentation says plainly that it does not enable these features by default, and that a cluster without them can expose its data to any client.

Three rules go beyond the flags:

- **Give etcd its own certificate authority.** etcd trusts *every* client certificate from its CA. If that is the cluster CA, every kubelet certificate opens the database. kubeadm creates a separate one.
- **Treat every etcd client key as an administrator credential.** That includes keys that are used only for health checks and backups.
- **Firewall ports 2379 and 2380** to API servers, members and the backup tool.

**Why not use etcd's own permissions?** etcd has users and roles, but the documentation notes that there is no widely accepted implementation of them for Kubernetes, and that etcd authentication is not planned for Kubernetes. All policy lives in the API server, so the only useful distinction at etcd is "API server" or "not".

**Check:** read the etcd manifest or process flags. Then list the listening addresses with `ss -ltnp` on the machine, and test from an ordinary node that ports 2379 and 2380 do not answer.

## kube-controller-manager

This process holds two of the most valuable keys in the cluster: the key that signs service account tokens, and usually the key of the cluster CA ([[03 - Cluster PKI and Certificates]]).

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `--use-service-account-credentials` | `false` | `true` | Each controller gets its own identity with its own small role. Otherwise all share one powerful identity, and the audit log cannot tell them apart |
| `--bind-address` | `0.0.0.0` | `127.0.0.1` | Port 10257 is only for local probes and monitoring |
| `--profiling` | `true` | - | As for the API server |
| `--authentication-kubeconfig`, `--authorization-kubeconfig` | Not set | Set | Lets it check callers of its own port with the API server |
| `--authorization-always-allow-paths` | `/healthz,/readyz,/livez` | - | These paths need no permission. Do not add `/metrics` |
| `--root-ca-file` | Not set | Cluster CA | The CA that is handed to pods, so that they can verify the API server |
| `--service-account-private-key-file` | Not set | Set | Signs legacy tokens. The file must be readable by this process only |
| `--cluster-signing-duration` | 8760 hours (one year) | - | Upper limit for certificates issued through the certificates API. Shorter limits the use of a stolen one |

**Check:** the manifest, the process, and `ss -ltnp` for the address on port 10257.

## kube-scheduler

The scheduler holds less, but it can decide where pods run and evict others.

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `--bind-address` | `0.0.0.0` | `127.0.0.1` | Port 10259 is only for local use |
| Profiling: `enableProfiling` in the configuration file, or the deprecated flag `--profiling` | `true` | - | The flag is **ignored** when `--config` is used. Then only the file counts |
| `--authentication-kubeconfig`, `--authorization-kubeconfig` | Not set | Set | As above |
| `--authentication-tolerate-lookup-failure` | `true` | - | If the lookup of the authentication settings fails, the scheduler starts anyway and may treat all callers as anonymous. The hardening guide recommends `false` |

With `false`, the scheduler does not start if it cannot read those settings from the API server. That is safer, and it adds a dependency at start-up. Test a cold start of the control plane before you rely on it.

The scheduler hardening guide adds two points about its use. Review third-party scheduler plugins, because one plugin at `filter` can make every node unsuitable and one at `permit` can hold pods back. And do not let users label nodes, since labels steer placement ([[03 - Placement - Affinity, Taints and Topology Spread]]).

## kubelet

The kubelet runs as root on every node and serves an API that can run commands in containers. It deserves the most attention, because there are many of them and they are easy to forget.

### Two sets of defaults

The same binary has two sets of defaults:

| Setting (field / flag) | Flags only, no file | With a configuration file | kubeadm |
|---|---|---|---|
| `authentication.anonymous.enabled` / `--anonymous-auth` | `true` | `false` | `false` |
| `authentication.webhook.enabled` / `--authentication-token-webhook` | `false` | `true` | `true` |
| `authorization.mode` / `--authorization-mode` | `AlwaysAllow` | `Webhook` | `Webhook` |
| `readOnlyPort` / `--read-only-port` | `10255` | `0` (off) | `0` (off) |

**Why two?** The open values are the old command-line defaults. When the file format arrived, it could start with safe values because no existing setup used it. Changing the flags would have broken clusters that depend on them. The function that restores the open values is called `applyLegacyDefaults` in `cmd/kubelet/app/options/options.go`.

> [!warning] A kubelet started with flags only is open to the network
> Anybody who reaches port 10250 can then use its API, including the endpoints that run commands. Use a configuration file, and write the four values above into it explicitly. That way nobody has to know which default applies.

With `Webhook` authorization, the kubelet sends a `SubjectAccessReview`, an API object that asks "may this user do that?", to the API server. Kubelet permissions are therefore ordinary RBAC rules on the subresources of `nodes`. Answers are cached: 5 minutes for "yes", 30 seconds for "no". A revoked permission can work on a node for up to 5 minutes longer.

The read-only port serves plain HTTP without any check. It has no endpoint that runs commands. It does serve the full specification of every pod on the node, plus metrics, and pod specifications often contain secrets in environment variables.

### Settings that matter

| Field | Default (with a file) | kubeadm | Why it matters |
|---|---|---|---|
| `address`, `port` | `0.0.0.0`, 10250 | - | Limit the callers with a firewall |
| `authentication.x509.clientCAFile` | Not set | Cluster CA | Lets the API server prove who it is |
| `rotateCertificates` | `false` | `true` | Renews the client certificate before it expires |
| `serverTLSBootstrap` | `false`: self-signed serving certificate | - | Needed if the API server is to verify kubelets |
| `tlsMinVersion`, `tlsCipherSuites` | TLS 1.2, Go's defaults | - | As for the API server |
| `enableDebuggingHandlers` | `true` | - | Serves `exec`, `attach`, logs and port forwarding. `false` closes them all, and `kubectl logs` and `exec` stop working for this node |
| `enableProfilingHandler`, `enableDebugFlagsHandler` | `true` | - | Not needed in normal operation |
| `enableSystemLogQuery` | `false` | - | Lets authorized users read node logs through the API. The reference advises enabling it only when needed |
| `seccompDefault` | `false` | - | `true` gives containers the runtime's default system call filter unless they ask for something else ([[07 - Sandboxing and Runtime Security]]) |
| `podPidsLimit` | `-1`: no limit per pod | - | One pod can use up all process IDs of the node |
| `protectKernelDefaults` | `false`: the kubelet changes kernel settings itself | - | `true` makes the kubelet stop with an error if the node is not prepared |
| `staticPodPath` | Not set | `/etc/kubernetes/manifests` | Anybody who writes there runs pods outside admission. Unset it on nodes that need no static pods |
| `allowedUnsafeSysctls` | Empty | - | Kernel settings that pods may change |

> [!info] A setting that no longer does anything
> Many hardening lists still name `streamingConnectionIdleTimeout`. The field has been deprecated since v1.34, and the configuration reference says that it has no effect any more. In v1.38.0 the code sets its default and reads it nowhere else.

### Permissions for monitoring

Do not give a monitoring agent `nodes/proxy`. Some kubelet endpoints that run commands begin with an HTTP `GET`, so even `get` on `nodes/proxy` is enough to run commands (documented). Since v1.36, fine-grained kubelet authorization (`KubeletFineGrainedAuthz`) is stable and always on, so narrow permissions are enough:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: node-metrics-reader
rules:
  - apiGroups: [""]
    resources: ["nodes/metrics", "nodes/stats"]
    verbs: ["get"]
```

The other narrow subresources are `nodes/pods`, `nodes/healthz`, `nodes/configz`, `nodes/log` and `nodes/checkpoint`. The last two are powerful in their own way: one reads logs of the node, the other writes the memory of a container to disk.

### How to check

`/configz` shows the configuration that the running kubelet uses, after file, drop-in directory and flags have been merged:

```bash
kubectl get --raw "/api/v1/nodes/<node>/proxy/configz"
```

The request goes through the API server's node proxy, so the *user* needs `nodes/proxy`. Do this as an administrator, not from an agent. From outside the node, a request without a credential should be refused with 401:

```bash
curl -sk -o /dev/null -w '%{http_code}\n' https://<node-address>:10250/pods
```

401 means that anonymous access is off. 403 means that it is on and that authorization refused the caller. 200 means that the kubelet is open. (Derived from the order of the kubelet's checks.)

## kube-proxy

kube-proxy has a small surface. Its own API permissions are narrow, but it runs with high privileges on each node.

| Setting | Default | kubeadm | Why it matters |
|---|---|---|---|
| `metricsBindAddress` | `127.0.0.1:10249` | - | Plain HTTP without authentication. It also serves `/configz`, the full configuration. People open it to all addresses for monitoring; then firewall it |
| `healthzBindAddress` | `0.0.0.0:10256` | - | Load balancers need it. It reveals only health |
| `enableProfiling` | `false` | - | If on, it is served on the metrics address |
| `nodePortAddresses` | Empty: depends on the mode | - | Restricts the node addresses on which NodePort Services answer |

kubeadm runs it as a DaemonSet with a privileged container on the host network, so whoever can change that DaemonSet or its ConfigMap in `kube-system` controls every node. That is one more reason to keep `kube-system` for administrators. Modes and data path are in [[05 - kube-proxy and the Service Data Plane]].

**Check:** the ConfigMap `kube-proxy` in `kube-system`, and `ss -ltnp` on a node for port 10249.

## Files on the machines

On a control plane node, reading a few files is as good as being an administrator. kubeadm v1.38 creates them with these modes, all owned by root:

| Path | Contains | Mode from kubeadm |
|---|---|---|
| `/etc/kubernetes/manifests/*.yaml` | Control plane pods. Writing here runs any pod | 0600, new directory 0700 |
| `/etc/kubernetes/*.conf` | Administrator and component credentials | 0600 |
| `/etc/kubernetes/pki/**/*.key` | Private keys, including the CA | 0600 |
| `/etc/kubernetes/pki/**/*.crt` | Certificates, which are public | 0644 |
| `/var/lib/etcd` | All cluster data | 0700 |
| `/var/lib/kubelet/config.yaml` | Kubelet configuration | **0644** |
| `/run/containerd/containerd.sock` | Control over all containers | Set by the runtime, not by kubeadm |

The kubelet configuration contains no secret, so being readable is a small matter. Being writable by others would be a serious one.

> [!warning] `super-admin.conf` bypasses RBAC
> This file holds a certificate in the group `system:masters`, which no RBAC change can restrict. Move it off the machine to a protected place. The checklist in the documentation says that nobody should use this group after the cluster has been set up, except in an emergency.

The control plane containers run as root by default. kubeadm's feature gate `RootlessControlPlane` runs them as separate users, but it is still alpha and off. kubeadm does give these pods the `RuntimeDefault` seccomp profile.

## The node operating system, in outline

[[04 - Node Operating System, Kernel and Runtime Setup]] goes into detail. From a security point of view:

| Measure | Why | Basis |
|---|---|---|
| Few packages, few services, no ordinary users | Less to attack and less to patch. An image-based operating system with a read-only root helps | Rule of thumb. Test: list listening ports and installed packages, and justify each |
| No login for daily work | Root on a node means every Secret and token on it | Documented (API Server Bypass Risks) |
| Current kernel, runtime and `runc` | All containers share the kernel. A flaw there defeats correct pod settings | Rule of thumb. Test: measure the days between a fix and your last updated node |
| Block unused kernel modules | An unprivileged process can cause some network modules to load just by opening a socket | Documented (Securing a Cluster), with `dccp` and `sctp` as examples |
| SELinux or AppArmor enabled and enforcing | A second barrier after a container escape | Documented (Security Checklist) |
| Runtime socket for root only | The socket is control over the node | Documented (API Server Bypass Risks) |
| Limits on process IDs, and reserved resources for system services | A runaway pod should not stop the kubelet | Documented (Process ID Limits And Reservations) |
| Logs sent off the machine | An attacker with root can edit local logs | Documented for audit logs (Securing a Cluster) |

**Replace nodes instead of repairing them.** A node that is rebuilt from an image every few weeks loses unnoticed changes, and gets its patches at the same time. This is my advice; test it by checking that you can replace any node during working hours.

## Network exposure

The list of ports is in [[03 - Cluster Architecture]]. This table asks a different question: on which address does the component listen, and who should get through?

| Port | Component | Listens on (default) | Listens on (kubeadm) | Protection of its own | Allow from |
|---|---|---|---|---|---|
| 6443 | API server | All addresses | All addresses | TLS, authentication, authorization | Nodes, control plane, administrators' networks |
| 2379 | etcd clients | Local host | Local host and node address | None by default; client certificates with kubeadm | API servers, backup tool |
| 2380 | etcd peers | Local host | Node address | None by default; peer certificates with kubeadm | etcd members |
| 2381 | etcd metrics | Off | Local host | None, plain HTTP | Same host |
| 10250 | kubelet | All addresses | All addresses | Depends on configuration, see above | Control plane, metrics-server, monitoring |
| 10255 | kubelet, read-only | All addresses (flags only), else off | Off | **None**, plain HTTP | Nobody. Turn it off |
| 10248 | kubelet health | Local host | Local host | None | Same host |
| 10249 | kube-proxy metrics | Local host | Local host | None, plain HTTP | Same host |
| 10256 | kube-proxy health | All addresses | All addresses | None | Load balancers |
| 10257 | Controller manager | All addresses | Local host | TLS, authentication, authorization | Same host |
| 10259 | Scheduler | All addresses | Local host | TLS, authentication, authorization | Same host |
| 30000-32767 | NodePort Services | Node addresses | Node addresses | Whatever the application has | Only the clients you intend |

```mermaid
flowchart LR
  ADM["Administrators and CI"] -- "6443" --> API["kube-apiserver"]
  NODE["Nodes and pods"] -- "6443" --> API
  API -- "2379, client certificate" --> ETCD[("etcd")]
  API -- "10250, client certificate" --> KUBELET["kubelet"]
  MON["Monitoring"] -- "10250, token" --> KUBELET
  LB["Load balancers"] -- "NodePort, 10256" --> NODE2["Node"]
  POD["Ordinary pods"] -. "block" .-> ETCD
  POD -. "block" .-> KUBELET
  NET["Internet"] -. "block" .-> API
```

Points that are easy to miss:

- **Do not expose the API server, the kubelet or etcd to the internet** (documented, Security Checklist). The same page warns that many managed clusters have a public API endpoint by default. Use an allow list, a private endpoint or a bastion host, which is a hardened machine that is the only way in.
- **Pods are inside your perimeter.** A firewall between subnets does not see a pod that calls the kubelet of its own node. Limit pod egress as well ([[10 - Network Policies]]), and know that policies often do not apply to pods on the host network.
- **Kubernetes opens NodePorts by itself.** Whoever can create Services can open a port on every node. A quota on `services.nodeports` set to 0 prevents that in a namespace ([[11 - Multi-Tenancy]]).
- **The network plugin has its own ports.** Overlay, routing and agent ports depend on the plugin ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]).
- **In a cloud, block the metadata address for pods** unless they need it ([[01 - The Kubernetes Threat Model and Attack Paths]]).

## Audit logging and admission plugins: what to switch on

**Audit logging.** You need a policy *and* a backend; one without the other records nothing. Record at least metadata for everything, never record the bodies of Secrets, and send the log to another system. A starting policy is in [[01 - The Kubernetes Threat Model and Attack Paths]]. Levels, stages and tuning are in [[03 - Events, Audit Logs and Tracing]].

With the default mode `blocking`, the API server writes each event before it answers, so a slow disk slows the API. `blocking-strict` even refuses requests whose first audit record cannot be written. Choose it only if a missing record is worse for you than a missing API.

**Admission plugins.** [[05 - Admission Control, Webhooks and CEL Policies]] lists all of them. For hardening:

| Plugin | Default | Recommendation |
|---|---|---|
| `NodeRestriction` | Off (kubeadm: on) | Always on. Documented |
| `PodSecurity` | On | Leave it on, and label the namespaces. Without labels it restricts nothing |
| `DenyServiceExternalIPs` | Off | On, unless you use `externalIPs`. Documented |
| `CertificateSubjectRestriction`, `CertificateApproval`, `CertificateSigning` | On | Leave them on |
| `AlwaysPullImages` | Off | For shared nodes. Each pod start then depends on the registry. See [[09 - Image and Supply Chain Security]] for the newer alternative |
| `ImagePolicyWebhook` | Off | Only if you run such a service; a policy engine is more common ([[10 - Policy Engines - Kyverno and Gatekeeper]]) |
| `EventRateLimit` | Off, alpha | Rarely needed. API Priority and Fairness already limits clients ([[04 - API Priority and Fairness]]) |

## A hardened kubeadm configuration

This is a starting point that puts the settings above together. It assumes that the files under `/etc/kubernetes/hardening` exist on every control plane node before kubeadm runs. The fields were checked against the `v1beta4` types in the kubeadm source.

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
apiServer:
  extraArgs:
    - name: enable-admission-plugins
      value: NodeRestriction,DenyServiceExternalIPs
    - name: authentication-config
      value: /etc/kubernetes/hardening/authentication.yaml
    - name: encryption-provider-config
      value: /etc/kubernetes/hardening/encryption.yaml
    - name: audit-policy-file
      value: /etc/kubernetes/hardening/audit-policy.yaml
    - name: audit-log-path
      value: /var/log/kubernetes/audit/audit.log
    - name: profiling
      value: "false"
  extraVolumes:
    - name: hardening
      hostPath: /etc/kubernetes/hardening
      mountPath: /etc/kubernetes/hardening
      readOnly: true
      pathType: Directory
    - name: audit-log
      hostPath: /var/log/kubernetes/audit
      mountPath: /var/log/kubernetes/audit
      pathType: DirectoryOrCreate
controllerManager:
  extraArgs:
    - name: profiling
      value: "false"
scheduler:
  extraArgs:
    - name: profiling
      value: "false"
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous:
    enabled: false
  webhook:
    enabled: true
authorization:
  mode: Webhook
readOnlyPort: 0
seccompDefault: true
podPidsLimit: 4096
serverTLSBootstrap: true
enableProfilingHandler: false
enableDebugFlagsHandler: false
```

> [!warning] In `extraArgs` your value replaces kubeadm's value
> With `v1beta4`, an entry in `extraArgs` overrides the default of the same name. If you write `enable-admission-plugins: DenyServiceExternalIPs`, you silently switch `NodeRestriction` off. Always repeat it.

Three lines need preparation. `serverTLSBootstrap: true` needs somebody to approve certificates, see the second worked example. `authentication.yaml` must include the path that `kubeadm join` needs. `podPidsLimit: 4096` is only an example; measure your workloads first.

## Published guidance and how to use it

Three public sources are worth knowing. They overlap, and none replaces the others.

| Source | What it is | Good for | Limits |
|---|---|---|---|
| Kubernetes **Security Checklist**, with the hardening guides for authentication, the scheduler and dynamic resource allocation | Short pages in the official documentation, kept with each release | A first pass. It covers workloads and people, not only flags | It says itself that a checklist is not sufficient |
| **Kubernetes Hardening Guide** by the US agencies NSA and CISA (National Security Agency; Cybersecurity and Infrastructure Security Agency) | A technical report. First published in August 2021, version 1.1 in March 2022, version 1.2 in August 2022 | The reasoning behind the measures, for readers outside the Kubernetes world | It is older than many current features and defaults |
| **CIS Kubernetes Benchmark** by the Center for Internet Security | A numbered list of checks for the settings of a cluster | Repeatable measurement and audits | Settings only, and it follows Kubernetes with a delay |

According to the Kubernetes project's review, the NSA and CISA guide names three sources of compromise: supply chain risks, malicious threat actors and insider threats. The sections that the review discusses are pod security, network separation and control plane hardening, log auditing, and upgrading. The review also corrects a detail: the scheduler and controller manager use other ports than the guide says. Check any flag, port or API in it against the documentation of your version.

> [!question] Verify against current documentation
> The version history of the NSA and CISA guide above comes from the Kubernetes blog (update of November 2023) and from the CISA announcement (last revised on 30 August 2022). The report itself could not be downloaded while this file was written, so nothing here is quoted from it. Check whether a newer version exists before you rely on it.

### The CIS Kubernetes Benchmark

The benchmark is a document. kube-bench, an open source tool by Aqua Security, turns it into automatic checks. The description below is taken from the check files of kube-bench v0.17.0. Its newest general set implements **benchmark version 2.0**, which the tool maps to Kubernetes 1.34 and 1.35. On 2026-12-28 the CIS website already listed version 2.1.0. The tool's mapping does not name Kubernetes 1.38. For an unknown version it steps back to the nearest older one it knows, so a 1.38 cluster is judged by the rules for 1.35 (`cmd/common.go`).

| Section | Checks | What it tests | How |
|---|---|---|---|
| 1 Control plane | 60 | 1.1: modes and owners of files (21). 1.2: API server flags (30). 1.3: controller manager (7). 1.4: scheduler (2) | Runs `stat` and `ps` on the machine |
| 2 etcd | 7 | TLS and client certificates for clients and peers | `ps` |
| 3 Control plane configuration | 5 | Which login methods people use; whether an audit policy exists and is useful | Mostly questions for a human |
| 4 Worker nodes | 25 | 4.1: file modes (10). 4.2: kubelet (14). 4.3: kube-proxy (1) | `stat`, `ps`, the kubelet's configuration file |
| 5 Policies | 34 | RBAC, pod security, network policy, secrets, image provenance, namespaces | `kubectl` queries and human judgement |

That makes 131 checks. In this set, 65 are scored. The others are recommendations that need judgement.

CIS also sorts recommendations into **profiles**. Level 1 is a base that should not disturb operation. Level 2 is "defense in depth" for environments where security matters most, and it can cause problems if applied without care. The kube-bench files do not contain the level of a check, so look it up in the benchmark.

| Result in kube-bench | Meaning |
|---|---|
| `PASS` | The test found what it looked for |
| `FAIL` | A scored check did not |
| `WARN` | An unscored check did not, or the check is manual. A manual check **always** gives `WARN` |
| `INFO` | The check was skipped |

### Why a result is not yet a finding

kube-bench reads the text of a command line or a file. It does not ask the component. Reading its rules next to the v1.38.0 defaults shows both kinds of error.

A **pass** that proves less than you think:

| Check | Passes when | But |
|---|---|---|
| 1.3.7 and 1.4.2, bind address | The flag is `127.0.0.1` **or absent** | Absent means `0.0.0.0` for both components |
| 4.2.4, read-only port | It is 0 **or absent** | Absent means 10255 if the kubelet has no configuration file |
| 2.7, unique CA for etcd | `--trusted-ca-file` is set | It does not compare the CA with the cluster CA |
| 1.2.16, audit log path | The flag is set | The policy may still drop everything important |

A **failure** that is harmless, or outdated:

| Check | Fails or warns when | But |
|---|---|---|
| 1.2.1, anonymous access | `--anonymous-auth` is not `false` | The configuration file with path conditions is the better solution, and `false` breaks kubeadm's probes |
| 1.2.7 and 1.2.8, Node and RBAC | They are missing from `--authorization-mode` | With `--authorization-config` that flag must be absent |
| 1.2.17 and 1.2.18, audit log age and backups | The flags are absent | Since v1.36 the defaults are 366 days and 100 files |
| 1.4.1, scheduler profiling | `--profiling=false` is absent | With `--config`, the flag is ignored and the file decides |
| 1.1.12, owner of the etcd directory | It is not `etcd:etcd` | kubeadm runs etcd as root by default, so the directory belongs to root |
| 4.2.5, streaming idle timeout | It is set to 0 | The setting has no effect any more |

None of this makes the tool bad. It means that a person must read each result once, decide, and write the decision down.

### What a benchmark cannot see

- **Who can do what.** It can tell you that RBAC is on. It cannot tell you that a build pipeline has more rights than it needs.
- **Paths between systems.** Cloud permissions, registry access and the CI system are outside.
- **Network reality.** It reads a bind address. It does not try to connect from another subnet.
- **Known vulnerabilities.** A cluster with perfect settings and an old kernel still passes.
- **Time.** It is a snapshot. The next change can undo it.

### Using one sensibly

1. **Choose the set that fits.** Managed platforms and several distributions have their own sets, because paths and responsibilities differ.
2. **Run it and read everything once.** Sort each result: fix, accept with a reason, or not applicable.
3. **Record the exceptions** next to the configuration, with an owner and a date. kube-bench can leave out checks with `--skip`.
4. **Fix the source, not the machine.** Change the kubeadm configuration, the node image or the cluster template. A manual `chmod` is gone with the next node.
5. **Run it regularly and compare with last time.** The *change* is the signal. The percentage is not a measure of security.
6. **Read the release notes at each upgrade.** Flags disappear and defaults change, as the tables above show.

> [!warning] The scanner itself is a privileged workload
> The example Job of kube-bench uses the host's process namespace and mounts `/etc/kubernetes`, `/var/lib/kubelet` and `/var/lib/etcd` read-only. On a control plane node these contain the keys of the cluster. Pin the image by digest, run it in an administrators' namespace, and delete it afterwards. Pod Security level `baseline` rejects it, which is correct.

### Managed platforms

On a managed cluster the provider runs the control plane. The kube-bench documentation says that the control plane nodes of GKE, EKS, AKS and ACK cannot be inspected with it. CIS therefore publishes separate benchmarks for these platforms. In the kube-bench sets for EKS, GKE and AKS, the section "Control Plane Components" contains no checks, and a section "Managed Services" is added: registry scanning, cloud identity, key management, cluster networking, authentication.

| Area | Usually the provider | Usually you |
|---|---|---|
| API server flags, etcd, scheduler, controller manager | Yes | Only the options that the provider offers |
| Audit logs | Produces them | Switch them on, store them, read them |
| Who can reach the API endpoint | Offers the setting | Choose it |
| Encryption of Secrets with your own key | Offers it | Decide and manage the key |
| Kubelet and node system | Depends on the node type | Upgrades, custom images, instance credentials |
| RBAC, pod security, network policy, workloads | No | Yes, all of it |

This split is a summary of mine. Read your provider's shared responsibility page, and [[01 - EKS - What Differs]], [[02 - MicroK8s - What Differs]] or [[03 - GKE and AKS - What Differs]].

## Staying current

Settings age slowly, versions age quickly. A few facts for planning, as of 2026-12-28:

- Version 1.38 was released on 2026-12-16 and reaches its end of life on 2028-02-28. The first patch, 1.38.1, is planned for 2027-01-12.
- The project maintains the three most recent minor versions. After that there are no security fixes, however good the configuration.
- Patch releases come about once a month. They contain fixes, not features, so take them quickly.
- Etcd, the container runtime, the network plugin, the operating system and all add-ons have their own release cycles and their own announcements.

Procedures are in [[06 - Upgrades, Version Skew and API Deprecations]]. How to follow vulnerability announcements is in [[01 - The Kubernetes Threat Model and Attack Paths]].

Unused alpha and beta features belong here too. "Securing a Cluster" advises switching off features that you do not use. Check that a feature gate still exists before you set it, because an unknown gate stops the component.

## Worked examples

> [!info] These examples are illustrative
> They were derived by reading the v1.38.0 source, the kubeadm templates and the rules of kube-bench v0.17.0. Nothing was run, and no output was captured.

### Example 1: the flag that takes the control plane down

An administrator follows a checklist and adds `--anonymous-auth=false` to the API server manifest of a kubeadm cluster.

1. The kubelet notices the changed file in `/etc/kubernetes/manifests` and starts a new API server.
2. The server starts correctly. The kubelet sends the startup probe, `GET /livez`, without a credential.
3. No authenticator finds a credential, and anonymous access is off. The answer is 401.
4. An HTTP probe succeeds only with a status from 200 to 399. The probe fails.
5. kubeadm's startup probe waits 10 s, then tries every 10 s and allows 24 failures (4 minutes divided by 10 s).
6. After about 4 minutes the kubelet kills the container and starts it again. The cycle repeats, with growing pauses.

The confusing part is that the API works for people with credentials during those 4 minutes. A quick test looks good, and the failure comes later. With several control plane nodes, the damage is limited to the first one, if you change one at a time and wait at least 10 minutes.

**The fix:** remove the flag and use the `anonymous` section with the health paths. The probes get their answer, and every other path returns 401.

### Example 2: making the API server verify kubelets

The goal is `--kubelet-certificate-authority`. In the wrong order this breaks `kubectl logs` and `exec` for the whole cluster, because no kubelet has a certificate that the API server can verify.

1. **Set `serverTLSBootstrap: true`** in the `kubelet-config` ConfigMap and in `/var/lib/kubelet/config.yaml` on each node. Restart the kubelets. Each one now creates a CertificateSigningRequest (CSR), a request object for a certificate, for the signer `kubernetes.io/kubelet-serving`.
2. **Approve the requests.** Kubernetes does not approve them automatically, on purpose. The built-in controllers cannot know whether the addresses in a request really belong to that node. A stolen kubelet identity could otherwise get a certificate for somebody else's address. Compare the names and addresses with your inventory, or use an approver that does.
3. **Verify every node.** Every kubelet must present a certificate from the cluster CA. One forgotten node is one node without logs.
4. **Set the flag** to `/etc/kubernetes/pki/ca.crt`, one API server at a time. Test `kubectl logs` for a pod on several nodes.
5. **Plan the renewal.** The certificates last one year by default, and each renewal needs approval again. Without a process, the problem returns in a year.

If step 5 is not realistic, protect the path in another way, for example with the Konnectivity service or a private network ([[03 - Cluster Architecture]]).

### Example 3: how far back does the audit log go?

The audit log has the default limits: 100 MB per file, 100 old files, 366 days. An API server records 200 events per second with an average of 1.5 kB.

- Data rate: 200 × 1.5 kB = 300 kB per second.
- One file fills in 100,000 kB ÷ 300 kB/s ≈ 333 s, about 5.6 minutes.
- 100 old files hold 100 × 333 s ≈ 33,300 s, about **9.3 hours**.
- Disk use is limited to about 10.1 GB per API server.

The setting says 366 days. The real history is less than half a day, because the file count is reached first. An attacker who works on Friday evening is no longer in the log on Saturday morning. Ship the log to another system continuously, and treat the local files as a buffer only.

### Example 4: what a benchmark reports about a new kubeadm cluster

Take the scored checks of sections 1 and 2, and compare each rule with the flags and file modes that kubeadm v1.38 writes. The cluster uses kubeadm's local etcd and no extra options.

| Check | Expected | Reason | Decision |
|---|---|---|---|
| 1.1.12 etcd directory owner | `FAIL` | etcd runs as root | Accept, with a note |
| 1.2.5 kubelet certificate authority | `FAIL` | Not set | Fix, in the order of example 2 |
| 1.2.15, 1.3.2, 1.4.1 profiling | `FAIL` | On by default | Fix, three flags |
| 1.2.16 audit log path | `FAIL` | No audit log | **Fix first.** This is the most important gap in the list |
| 1.2.17, 1.2.18, 1.2.19 audit limits | `FAIL` | Flags absent | Set explicitly. The defaults are reasonable, the check cannot know that |
| 1.2.30 token extension | `FAIL` | `true` by default | Fix after checking that all clients re-read their token |
| Everything else in sections 1 and 2 that is scored | `PASS` | kubeadm sets it | None |

That is 10 failures of 53 scored checks. In section 4, check 4.1.9 also fails, because kubeadm writes the kubelet's configuration file with mode 0644.

Now look at what the list does *not* say. Encryption at rest is missing too, but check 1.2.27 is unscored, so it appears only as one `WARN` among many. Counting failures would have put the owner of a directory above unencrypted Secrets.

## Good practice

- **Write security-relevant values down even if they match the default.** Rule of thumb: defaults differ between flags and files, and they change between versions. To test it, compare your configuration with `/configz` and `/flagz`.
- **Change one control plane node at a time, and wait.** Rule of thumb: some failures show up only after probes have run out, as in example 1.
- **Keep backups of manifests outside `/etc/kubernetes/manifests`.** Documented: the kubelet starts every file there.
- **Use separate certificate authorities** for the cluster, for etcd and for the front proxy. Documented for etcd. kubeadm does all three.
- **Protect the CA key.** Documented: the checklist asks for an offline CA or a managed one with access control. kubeadm can work without the key on the machine (external CA mode); you then sign certificates elsewhere.
- **Review access at least every 24 months, and keep certificates under 3 years.** Documented in the checklist as upper limits. Aim for much less.
- **Test the firewall from the attacker's side.** Rule of thumb: from an ordinary pod and from an ordinary machine in the network, try 2379, 10250 and 10255. A rule that nobody has tested is a hope.
- **Harden the template.** Rule of thumb: if the setting is not in the code that builds your nodes, it will be missing on the next one.
- **Give each accepted risk an owner and an expiry date.** Rule of thumb: exceptions without a date become the standard.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| API server restarts every few minutes after hardening; probes report 401 | `--anonymous-auth=false` with kubeadm's probes | Remove the flag. Use the `anonymous` section with health paths |
| API server does not start after a flag was added | Unknown flag or feature gate, a file that is not mounted into the pod, or `--anonymous-auth` together with an `anonymous` section | Read the container log with `crictl` on the node. Add the volume |
| `kubectl logs` and `exec` fail with a certificate error, everything else works | `--kubelet-certificate-authority` is set, but kubelets still have self-signed certificates | Finish the kubelet serving certificates first |
| The same, one year later, on some nodes | Renewal requests were never approved | Approve them after checking. Automate it |
| New nodes cannot join | Anonymous access to `cluster-info` is blocked | Add the path to the conditions |
| `NodeRestriction` is off after adding another plugin | The kubeadm value was replaced, not extended | List all wanted plugins |
| metrics-server or Prometheus gets 401 from kubelets | Webhook authentication is off, so tokens are not accepted | Set `authentication.webhook.enabled: true` |
| The same agents get 403 | The permission on `nodes/metrics` or `nodes/stats` is missing | Grant that, not `nodes/proxy` |
| Kubelet does not start after `protectKernelDefaults: true` | A kernel setting differs from what the kubelet expects | Set the values named in its log on the node |
| Applications fail after `seccompDefault: true` | They use a system call that the default profile blocks | Give this workload its own profile |
| Control plane node runs out of disk | Audit log on the root disk | Separate volume, smaller limits, shipping |
| A setting is right in the file but not in effect | A flag overrides the file, or the process was not restarted | Compare with `/configz`. Restart |

## Debugging

### Is the setting active?

```mermaid
flowchart TD
  A{"Which component?"} -- "API server, controller manager, scheduler" --> B["Read the process flags or /flagz"]
  A -- "kubelet" --> C["Read /configz of that node"]
  A -- "etcd" --> D["Read the process flags on its machine"]
  B --> E{"As intended?"}
  C --> E
  D --> E
  E -- "no" --> F["Find who sets it: manifest, file, drop-in, installer"]
  E -- "yes" --> G["Test the effect from outside"]
  F --> H["Fix the template, then roll out"]
```

Commands for a machine that you are responsible for. They only read:

```bash
# Which addresses are the components listening on?
ss -ltnp | grep -E ':(2379|2380|2381|6443|1024[89]|1025[0-9])\b'

# Flags of the running control plane processes
ps -ef | grep -E 'kube-(apiserver|controller-manager|scheduler)|etcd' | grep -v grep

# Owners and modes of the important files
stat -c '%a %U:%G %n' /etc/kubernetes/manifests/*.yaml /etc/kubernetes/*.conf /var/lib/kubelet/config.yaml
```

And through the API:

```bash
# What may an anonymous caller do?
kubectl auth can-i --list --as=system:anonymous --as-group=system:unauthenticated

# Kubelet certificate requests that wait for approval
kubectl get csr
```

The scheduler and controller manager answer on the local host only. If the output shows them on `0.0.0.0` or `*`, their bind address is still the default.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Idle timeout for streaming | The kubelet flag reference says that idle connections are closed. The configuration reference says that the field has no effect | `streamingConnectionIdleTimeout` is defaulted and never used (`pkg/kubelet/apis/config`) | Do not count on it. This file follows the configuration reference |
| Kubelet defaults | "Kubelet authentication/authorization", "API Server Bypass Risks" and "Securing a Cluster" describe the open defaults | True for flags only. With a file the defaults are safe (`pkg/kubelet/apis/config/v1beta1/defaults.go`) | Set the values explicitly |
| Kubelet subresources | The table on "Kubelet authentication/authorization" does not list `/statusz` and `/flagz`, so they would fall under `proxy` | `/statusz` is checked as `nodes/statusz`, `/flagz` as `nodes/configz` (`pkg/kubelet/server/auth.go`) | Grant the narrow subresource for these pages |
| Admission plugins set by kubeadm | "Implementation details" lists seven more, among them `PersistentVolumeLabel` | kubeadm sets only `NodeRestriction`; the others are on by default, and `PersistentVolumeLabel` does not exist any more (`cmd/kubeadm/app/phases/controlplane/manifests.go`, `pkg/kubeapiserver/options/plugins.go`) | Do not copy the list. An unknown plugin name stops the API server |
| `--insecure-port=0` with kubeadm | "Implementation details" says that it is set | The flag does not exist | Do not add it. An unknown flag stops the API server |

The difference about etcd's listening address with kubeadm is logged in [[03 - Cluster Architecture]].

## Checklist

API server and data:

- [ ] Authorization is `Node,RBAC` or an equivalent configuration file, on every API server.
- [ ] Anonymous access is limited to health paths, and to `cluster-info` if needed.
- [ ] `NodeRestriction` is on, and `DenyServiceExternalIPs` unless the feature is used.
- [ ] An audit policy and a backend are configured, and the log leaves the machine.
- [ ] Secrets are encrypted at rest, and backups too.
- [ ] etcd requires client and peer certificates, has its own CA, and only API servers reach it.

Nodes:

- [ ] Every kubelet uses a configuration file with anonymous off, webhook on, mode `Webhook`, read-only port 0.
- [ ] Nobody has `nodes/proxy` for monitoring.
- [ ] Seccomp is on by default, and there is a limit on process IDs per pod.
- [ ] Only the control plane and monitoring reach port 10250. I have tested this from a pod.
- [ ] Nodes are replaced regularly, with current kernel and runtime.

Operation:

- [ ] `super-admin.conf` is not on the control plane machines.
- [ ] Controller manager and scheduler listen on the local host only, and profiling is off.
- [ ] A benchmark runs regularly, and every exception has a reason, an owner and a date.
- [ ] The cluster runs a supported minor version with a recent patch.

## Try it yourself

These need a throwaway cluster that you can afford to break, with access to its control plane machine.

1. **Find the difference.** Goal: see what your installer decided. Compare the running flags of the API server with the defaults in this file. Observe which settings differ, and explain each one.
2. **Look from outside.** Goal: test your firewall. From an ordinary pod, try to connect to the etcd, kubelet and read-only ports of a node. Observe which ones answer, and with which status.
3. **Judge a benchmark.** Goal: practise reading results. Run a benchmark tool and choose five failures and five passes. For each, find out what the rule really tests, and decide whether the result matters for you.
4. **Break it and repair it.** Goal: experience example 1. Turn anonymous access off completely and watch the API server for ten minutes. Observe when it is restarted. Then reach the same security goal without the outage.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Security Checklist: `/docs/concepts/security/security-checklist/`
- Hardening Guide - Authentication Mechanisms, Scheduler Configuration, Dynamic Resource Allocation: `/docs/concepts/security/hardening-guide/`
- Kubernetes API Server Bypass Risks: `/docs/concepts/security/api-server-bypass-risks/`
- Securing a Cluster: `/docs/tasks/administer-cluster/securing-a-cluster/`
- Authenticating (anonymous requests): `/docs/reference/access-authn-authz/authentication/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- TLS bootstrapping: `/docs/reference/access-authn-authz/kubelet-tls-bootstrapping/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Certificate Management with kubeadm: `/docs/tasks/administer-cluster/kubeadm/kubeadm-certs/`
- Customizing components with the kubeadm API: `/docs/setup/production-environment/tools/kubeadm/control-plane-flags/`
- kubeadm Implementation details: `/docs/reference/setup-tools/kubeadm/implementation-details/`
- Operating etcd clusters for Kubernetes: `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- Auditing: `/docs/tasks/debug/debug-cluster/audit/`
- Ports and Protocols: `/docs/reference/networking/ports-and-protocols/`
- z-pages (`/flagz`, `/statusz`): `/docs/reference/instrumentation/zpages/`
- Process ID Limits And Reservations: `/docs/concepts/policy/pid-limiting/`
- Command-line references for kube-apiserver, kube-controller-manager, kube-scheduler, kube-proxy and kubelet: `/docs/reference/command-line-tools-reference/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Patch Releases: `/releases/patch-releases/`
- Blog, "A Closer Look at NSA/CISA Kubernetes Hardening Guidance" (2021-10-05, updated November 2023): `/blog/2021/10/05/nsa-cisa-kubernetes-hardening-guidance/`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controlplane/apiserver/options/options.go`, `cmd/kube-apiserver/app/options/options.go`, `pkg/kubeapiserver/options/` (serving, authentication, authorization, plugins)
- `staging/src/k8s.io/apiserver/pkg/server/options/` (audit, serving, feature, authentication, authorization), `staging/src/k8s.io/apiserver/pkg/server/config.go`, `staging/src/k8s.io/apiserver/pkg/server/secure_serving.go`
- `cmd/kube-controller-manager/app/options/options.go`, `cmd/kube-scheduler/app/options/options.go`, `cmd/kube-scheduler/app/options/deprecated.go`
- `cmd/kubelet/app/options/options.go`, `cmd/kubelet/app/server.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/kubelet/server/server.go`, `pkg/kubelet/server/auth.go`
- `pkg/proxy/apis/config/v1alpha1/defaults.go`, `cmd/kube-proxy/app/server.go`
- `pkg/registry/core/pod/subresources.go`
- kubeadm: `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/phases/etcd/local.go`, `cmd/kubeadm/app/componentconfigs/kubelet.go`, `cmd/kubeadm/app/phases/kubelet/config.go`, `cmd/kubeadm/app/util/staticpod/utils.go`, `cmd/kubeadm/app/util/arguments.go`, `cmd/kubeadm/app/features/features.go`
- `CHANGELOG/CHANGELOG-1.34.md`, `CHANGELOG/CHANGELOG-1.36.md`, `CHANGELOG/CHANGELOG-1.38.md`

Other projects and publishers:

- etcd v3.7 documentation, "Transport security model" and "Configuration options", from the GitHub repository `etcd-io/website`, `content/en/docs/v3.7/op-guide/`, read 2026-12-28
- kube-bench: the GitHub repository `aquasecurity/kube-bench` at tag v0.17.0, `cfg/config.yaml`, `cfg/cis-2.0/`, `cfg/eks-1.8.0/`, `cfg/gke-1.9.0/`, `cfg/aks-1.8/`, `check/check.go`, `check/test.go`, `cmd/common.go`, `docs/`, `job.yaml`
- CIS: "CIS Kubernetes Benchmarks" page (`cisecurity.org/benchmark/kubernetes`) and "CIS Benchmarks FAQ" for the profile levels, read 2026-12-28. The benchmark document itself was not read
- CISA alert "Updated: Kubernetes Hardening Guide", 2022-03-15, last revised 2022-08-30, `cisa.gov/news-events/alerts/2022/03/15/updated-kubernetes-hardening-guide`, read 2026-12-28

## Self-check questions

1. Two nodes run the same kubelet version. One rejects anonymous requests, the other accepts them. Nobody set the value on either. How is that possible?
2. Why does `--anonymous-auth=false` break a kubeadm cluster only after some minutes, and what do you use instead?
3. kubeadm protects etcd with client certificates. Why do you still need a firewall in front of port 2379?
4. You add `DenyServiceExternalIPs` through kubeadm's `extraArgs`. Which protection might you lose?
5. kube-bench reports `PASS` for the scheduler's bind address. How can the scheduler still listen on all addresses?
6. The audit log keeps files for 366 days, but an event from yesterday is gone. Explain.
7. Why does Kubernetes not approve kubelet serving certificates automatically?
8. On a managed cluster you cannot see the API server's flags. Name four hardening tasks that are still yours.

> [!success]- Answers
> 1. One uses a configuration file, where anonymous access defaults to off. The other is started with flags only, where the old open defaults apply.
> 2. The probes have no credential and get 401. The API answers other clients until the startup probe has failed 24 times, about 4 minutes. Use the `anonymous` section of the authentication configuration, limited to the health paths.
> 3. Every certificate from the etcd CA gives full access, so one leaked key is enough if the port is reachable. The kubeadm etcd listens on the node's address as well. The firewall is a second, independent barrier.
> 4. `NodeRestriction`. Your value replaces kubeadm's, so you must list both.
> 5. The rule also passes when the flag is absent, and the default without the flag is `0.0.0.0`.
> 6. The number of files is limited too. At a high event rate 100 files of 100 MB are used up within hours, long before the age limit matters.
> 7. The built-in controllers cannot verify that the requested addresses and names belong to that node. Automatic approval would let a stolen node identity obtain certificates for other machines.
> 8. For example: who can reach the API endpoint, RBAC, pod security levels, network policies, switching on and storing audit logs, node upgrades, instance credentials, encryption with your own key.

**Next:** [[13 - Break-Glass and Emergency Access]]
