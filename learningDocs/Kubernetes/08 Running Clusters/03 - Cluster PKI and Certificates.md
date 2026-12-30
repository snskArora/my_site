#kubernetes #operations #security

# Cluster PKI and Certificates

> [!abstract] What you will learn
> - Which certificate authorities a cluster has, and why there are three and not one.
> - Every certificate and key of a kubeadm cluster: subject, usages, signer, who shows it to whom, how long it lives, and what fails when it expires.
> - How the CertificateSigningRequest API works, what the built-in signers accept, and which requests are never approved automatically.
> - How a kubelet gets its first certificate and renews it, with the exact timing.
> - Which components pick up a new file by themselves and which need a restart.
> - What `kubeadm certs renew` covers, and what it leaves to you.
> - Why the CA rotation procedure has the order it has.
> - How to go from a symptom to the expired certificate.

## Summary

Every connection between cluster components uses TLS (Transport Layer Security), and most of them use it in both directions: the server proves its identity with a certificate, and so does the client. A **certificate** is a signed statement that says "this public key belongs to this name, for these uses, until this date". The signer is a **certificate authority** (CA). The whole arrangement of CAs, certificates and keys is called a **PKI**, a public key infrastructure. The format is X.509, and the general theory is in [[31 - TLS 1.3, Certificates and DTLS]].

Six facts carry most of this file:

1. **A kubeadm cluster has three CAs and one key pair without a CA.** The cluster CA signs component identities, the etcd CA guards the database, the front-proxy CA guards the aggregation layer. The service account key pair signs tokens, not certificates, and never expires.
2. **CAs live ten years, everything else one year.** Both are defaults and can be changed.
3. **The kubelet renews its own client certificate. Nothing else renews itself by default.** With `serverTLSBootstrap: true` the kubelet also asks for a new serving certificate in time, but each request waits for an approver that you must provide. kubeadm renews the control plane certificates during an upgrade, or when you run `kubeadm certs renew`. A control plane that is neither upgraded nor renewed for a year stops working.
4. **Kubernetes does not check revocation.** A leaked certificate is good until it expires or until its CA is removed.
5. **An expired certificate does not always fail at once.** The API server checks a client certificate on every request. Most other parties check only when a connection opens, so the failure can wait for the next reconnect or restart.
6. **Rotating a CA is a distribution problem.** Everybody must trust the new CA before anybody uses it, and nobody may still use the old one when it is removed.

How a certificate becomes a user name is in [[02 - Authentication]]. Tokens are in [[04 - Service Accounts and Workload Identity]]. This file describes Kubernetes v1.38.0 and uses kubeadm's names and paths. All paths without a leading slash are relative to `/etc/kubernetes/pki`.

## The trust relationships

### Three CAs, three questions

| CA | Question it answers | Who asks |
|---|---|---|
| Cluster CA, `ca.crt` | "Is this really the API server?" and "Which component or user is this?" | Every client of the API server; the API server; every kubelet |
| etcd CA, `etcd/ca.crt` | "May this client or peer touch the database?" | etcd members; the API server when it dials etcd |
| Front-proxy CA, `front-proxy-ca.crt` | "May this caller tell me who the user is?" | Extension API servers; the API server itself |

```mermaid
flowchart TB
  subgraph C["Cluster CA: ca.crt"]
    A1["apiserver.crt<br/>server"]
    A2["apiserver-kubelet-client.crt<br/>client"]
    A3["admin.conf, super-admin.conf<br/>client"]
    A4["controller-manager.conf, scheduler.conf<br/>client"]
    A5["kubelet-client-current.pem<br/>client, one per node"]
    A6["kubelet-server-current.pem<br/>server, only with serverTLSBootstrap"]
  end
  subgraph E["etcd CA: etcd/ca.crt"]
    E1["etcd/server.crt"]
    E2["etcd/peer.crt"]
    E3["etcd/healthcheck-client.crt"]
    E4["apiserver-etcd-client.crt"]
  end
  subgraph F["Front-proxy CA: front-proxy-ca.crt"]
    F1["front-proxy-client.crt"]
  end
  subgraph N["No CA"]
    S["sa.key signs tokens, sa.pub checks them"]
    K["kubelet.crt<br/>self-signed default"]
  end
```

The arrows of the next diagram show who dials whom, and which certificate each side shows.

```mermaid
flowchart LR
  U["kubectl"] -- "client: admin.conf" --> API["kube-apiserver<br/>server: apiserver.crt"]
  CM["kube-controller-manager"] -- "client: controller-manager.conf" --> API
  SC["kube-scheduler"] -- "client: scheduler.conf" --> API
  KL["kubelet"] -- "client: kubelet-client-current.pem" --> API
  API -- "client: apiserver-etcd-client.crt" --> ET["etcd<br/>server: etcd/server.crt"]
  ET -- "both sides: etcd/peer.crt" --> ET2["other etcd members"]
  API -- "client: apiserver-kubelet-client.crt" --> KS["kubelet port 10250<br/>server: kubelet.crt"]
  API -- "client: front-proxy-client.crt" --> EX["extension API server<br/>server: its own certificate"]
```

`kube-proxy`, CoreDNS and other pods are missing on purpose. With kubeadm they authenticate with service account tokens. They use the PKI only to verify the API server, with the CA in the file `ca.crt` that is mounted next to the token.

### Why not one CA for everything

A CA certificate in a trust file means "I accept *every* certificate this CA has signed". Sharing a CA therefore merges groups that should be separate.

- **etcd** gives full access to every client certificate its CA has signed, at least in the way kubeadm configures it. If the cluster CA were used, every kubelet certificate would open the database, and the API server's authorization would be bypassed.
- **The front proxy** may state any user name in HTTP headers. If the cluster CA were used, an ordinary client certificate could be mistaken for the proxy's. The page "Configure the Aggregation Layer" describes the opposite damage too: the API server checks the request-header CA first, finds a common name that is not on the allowed list, and kubelets and users can no longer log in.

> [!warning] Documented
> Do not reuse a CA that is used in a different context unless you understand the risks and the mechanisms to protect the CA's usage.

You can hang all three under one offline root as intermediate CAs. The documentation calls this a single root CA. Each trust file must then contain the *intermediate* for its purpose, not the common root. Otherwise the separation is gone (my conclusion from the rule above).

### The front proxy in one paragraph

When the API server forwards a request to an extension API server, it has already authenticated the user. It connects with `front-proxy-client.crt` and puts the user into `X-Remote-User`, `X-Remote-Group` and `X-Remote-Extra-*` headers. The extension server believes the headers only if the certificate comes from the front-proxy CA and its common name is on the allowed list, which kubeadm sets to `front-proxy-client`. It learns both from the ConfigMap `extension-apiserver-authentication` in `kube-system`, which a controller inside the API server keeps up to date. See [[01 - API Aggregation and Other Extension Points]].

## Every certificate and key

This is the full inventory. It is compiled from `certlist.go`, `kubeconfig.go` and the kubelet source. "Digital signature" is always set, and "key encipherment" is added for RSA keys, so the usages column names only the extended usage: **server** (server auth) or **client** (client auth).

| File | Subject | Usage | Signed by | Shown by, to | Default life | What fails when it expires, and how it shows |
|---|---|---|---|---|---|---|
| `ca.crt`, `ca.key` | `CN=kubernetes` | CA | Itself | Not shown; it is the trust anchor in the API server, kubelets, kubeconfig files, `kube-root-ca.crt` and `cluster-info` | 10 years | Every certificate under it stops verifying, whatever its own date. The whole cluster fails, and renewing leaf certificates does not help |
| `apiserver.crt` | `CN=kube-apiserver` | server | Cluster CA | API server, to all its clients | 1 year | New connections fail on the client side: `x509: certificate has expired or is not yet valid`. Open connections survive until they close. The API server pod stays healthy, because probes do not verify the certificate |
| `apiserver-kubelet-client.crt` | `CN=kube-apiserver-kubelet-client` | client | Cluster CA | API server, to kubelets | 1 year | `kubectl logs`, `exec`, `attach`, `port-forward` get 401 from the kubelet. Everything else works |
| `apiserver-etcd-client.crt` | `CN=kube-apiserver-etcd-client` | client | etcd CA | API server, to etcd | 1 year | At the next new connection etcd refuses the handshake. The `etcd` check in `/livez` fails, the kubelet restarts the API server, and it cannot start again |
| `front-proxy-ca.crt`, `.key` | `CN=front-proxy-ca` | CA | Itself | Trust anchor for request headers | 10 years | As `front-proxy-client.crt`, and renewing that one does not help |
| `front-proxy-client.crt` | `CN=front-proxy-client` | client | Front-proxy CA | API server, to extension API servers | 1 year | Aggregated APIs fail: the APIService becomes `Available=False` with reason `FailedDiscoveryCheck`. `kubectl top` and resource metrics for autoscaling stop, and namespace deletion hangs |
| `etcd/ca.crt`, `.key` | `CN=etcd-ca` | CA | Itself | Trust anchor for etcd | 10 years | No new etcd connection of any kind |
| `etcd/server.crt` | `CN=<node name>` | server, client | etcd CA | etcd, to API servers and tools | 1 year | The API server cannot open new etcd connections. The etcd pod stays healthy: its probes use plain HTTP on `127.0.0.1:2381` |
| `etcd/peer.crt` | `CN=<node name>` | server, client | etcd CA | etcd members, to each other | 1 year | A member that restarts or loses a connection cannot rejoin. Quorum can be lost member by member |
| `etcd/healthcheck-client.crt` | `CN=kube-etcd-healthcheck-client` | client | etcd CA | kubeadm's etcd client; you, with `etcdctl` | 1 year | `kubeadm upgrade` and joining a control plane node fail at their etcd steps. The running cluster does not notice |
| `sa.key`, `sa.pub` | None, a bare key pair | Signs and checks tokens | Nobody | `sa.key` is used by the API server and `kube-controller-manager`, `sa.pub` by the API server | No expiry | Nothing expires. Losing or changing it invalidates every service account token |
| `/etc/kubernetes/admin.conf` | `CN=kubernetes-admin, O=kubeadm:cluster-admins` | client | Cluster CA | You and kubeadm, to the API server | 1 year | `kubectl` says `You must be logged in to the server`. The cluster is fine |
| `/etc/kubernetes/super-admin.conf` | `CN=kubernetes-super-admin, O=system:masters` | client | Cluster CA | You, in an emergency. Only on the `kubeadm init` node | 1 year | You find out in the emergency |
| `/etc/kubernetes/controller-manager.conf` | `CN=system:kube-controller-manager` | client | Cluster CA | `kube-controller-manager`, to the API server | 1 year | It loses its Lease, exits once, and then waits as a non-leader. The pod is `Running`, but no controller works: Deployments create no Pods, dead nodes are not handled, certificate requests are not signed |
| `/etc/kubernetes/scheduler.conf` | `CN=system:kube-scheduler` | client | Cluster CA | `kube-scheduler`, to the API server | 1 year | New Pods stay `Pending` without any `FailedScheduling` event. After its restart the scheduler pod shows `0/1` ready, because its `/readyz` waits for caches that cannot fill (derived from `cmd/kube-scheduler/app/server.go`) |
| `/var/lib/kubelet/pki/kubelet-client-current.pem`, used by `/etc/kubernetes/kubelet.conf` | `CN=system:node:<node name>, O=system:nodes` | client | Cluster CA, through the certificates API | Kubelet, to the API server | 1 year, renewed automatically | The node becomes `NotReady`, the kubelet exits after about 5 minutes and cannot start again. Running containers continue |
| `/var/lib/kubelet/pki/kubelet.crt`, `.key` | `CN=<host>@<time>` | server | A throw-away CA made at the same moment | Kubelet, to the API server and metrics clients | 1 year, **not renewed** | By default nothing, because nobody verifies it. A client that verifies already rejected it before |
| `/var/lib/kubelet/pki/kubelet-server-current.pem` | `CN=system:node:<node name>, O=system:nodes` | server | Cluster CA, through the certificates API | Kubelet, only with `serverTLSBootstrap: true` | 1 year, renewal needs approval | The kubelet has no serving certificate. `kubectl logs` shows `remote error: tls: internal error` |
| In memory | Self-signed | server | Throw-away CA | `kube-controller-manager` and `kube-scheduler`, to metrics clients | 1 year, new at every start | A client that verifies could never do so. Probes do not verify |
| In memory | Self-signed | server | Throw-away CA | API server, to itself (loopback) | About 3 years, new at every start | Only an API server that runs for 3 years without a restart is affected |

### Details that the table hides

**Names in serving certificates.** A client compares the address it dialled with the subject alternative names (SANs) of the certificate, not with the common name. kubeadm puts these into `apiserver.crt`: the node name, `kubernetes`, `kubernetes.default`, `kubernetes.default.svc`, `kubernetes.default.svc.<cluster domain>`, the first address of the Service range, the advertise address, the host part of `controlPlaneEndpoint`, and everything in `apiServer.certSANs`. `localhost` is *not* in the list. The two etcd certificates contain the node name, `localhost`, the advertise address, `127.0.0.1` and `::1`.

**Why `etcd/server.crt` also has client usage.** etcd 3.2 introduced a requirement for it. A comment in `certlist.go` links the etcd issue and says that server usage alone should return once it is solved.

**The API server's rights at the kubelet.** `CN=kube-apiserver-kubelet-client` has no organization. Its rights come from a ClusterRoleBinding named `kubeadm:apiserver-kubelet-client`, which binds this user to the ClusterRole `system:kubelet-api-admin`. If somebody deletes the binding, `kubectl logs` fails with 403 instead of 401.

**Two administrator files.** `system:masters` bypasses authorization completely. `kubeadm:cluster-admins` is an ordinary group with a ClusterRoleBinding to `cluster-admin`, so its rights can be taken away by deleting the binding. That is the reason for the split. Never hand out either file.

**Which files are shared between control plane nodes.** The three CAs with their keys, and `sa.key` with `sa.pub`, must be identical on every control plane node. All other files belong to one node. `kubeadm init --upload-certs` copies only the shared set, encrypted, through the Secret `kubeadm-certs`, which expires after two hours.

**Validity.** kubeadm reads the lifetimes from its configuration:

```yaml
# not-validated: kubeadm configuration file, not a served API object
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
certificateValidityPeriod: 8760h
caCertificateValidityPeriod: 87600h
encryptionAlgorithm: RSA-2048
```

These are the defaults. Longer values are accepted with a warning. Other algorithms are `RSA-3072`, `RSA-4096`, `ECDSA-P256`, `ECDSA-P384`, and new in v1.38 the post-quantum signatures `ML-DSA-44`, `ML-DSA-65` and `ML-DSA-87`, which every component must support. New certificates are dated five minutes back, to allow for small clock differences.

## The certificates API

A **CertificateSigningRequest** (CSR) is a cluster-scoped object in `certificates.k8s.io/v1` that asks a named signer for a certificate. The private key never leaves the requester. Only the public key travels, inside a standard PKCS#10 request.

```yaml
apiVersion: certificates.k8s.io/v1
kind: CertificateSigningRequest
metadata:
  name: jane
spec:
  request: PGJhc2U2NCBvZiB0aGUgUEVNIHJlcXVlc3Q+
  signerName: kubernetes.io/kube-apiserver-client
  expirationSeconds: 86400
  usages:
    - digital signature
    - client auth
```

(The value of `request` is a placeholder and would be rejected.)

| Field | Meaning |
|---|---|
| `spec.request` | The PKCS#10 request, PEM text, encoded once more in base64. The API server checks its signature, which proves that the requester holds the key |
| `spec.signerName` | Who should sign. Required |
| `spec.expirationSeconds` | Wanted lifetime, at least 600. The signer may shorten it |
| `spec.usages` | What the certificate may be used for |
| `spec.username`, `uid`, `groups`, `extra` | Set by the API server from the authenticated caller. You cannot forge them |
| `status.conditions` | `Approved`, `Denied`, `Failed`. Each can only be `True`, and none can be removed. `Approved` and `Denied` exclude each other |
| `status.certificate` | The result. Cannot be changed once set |

The `spec` is immutable. This matters: what the approver has read is what the signer signs.

### Request, approve, sign: three separate rights

| Step | Subresource | Extra permission, checked by an admission plugin |
|---|---|---|
| Create the request | none | `CertificateSubjectRestriction` refuses `O=system:masters` for the signer `kubernetes.io/kube-apiserver-client` |
| Approve or deny | `/approval` | Verb `approve` on resource `signers` for this signer (`CertificateApproval`) |
| Write the certificate | `/status` | Verb `sign` on resource `signers` for this signer (`CertificateSigning`) |

The split exists because the three are different decisions. Any program may ask. Approval answers "should this identity exist?". Signing is mechanical, but needs the CA key. All three plugins are on by default.

A role for a team that may approve only kubelet serving certificates:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: kubelet-serving-approver
rules:
  - apiGroups: ["certificates.k8s.io"]
    resources: ["certificatesigningrequests"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["certificates.k8s.io"]
    resources: ["certificatesigningrequests/approval"]
    verbs: ["update"]
  - apiGroups: ["certificates.k8s.io"]
    resources: ["signers"]
    resourceNames: ["kubernetes.io/kubelet-serving"]
    verbs: ["approve"]
```

> [!danger] The right to approve is the right to create users
> The signer `kubernetes.io/kube-apiserver-client` signs *any* subject except the group `system:masters`. Somebody who can create and approve such requests can become `kubernetes-admin` in the group `kubeadm:cluster-admins`. Treat `approve` on this signer like cluster administration. See [[03 - Authorization and RBAC]].

### The built-in signers

| `signerName` | Signs | Subject | SANs | Usages | Approved automatically |
|---|---|---|---|---|---|
| `kubernetes.io/kube-apiserver-client` | Client certificates for the API server | Any; `system:masters` refused at creation | Allowed | Must include `client auth`; `digital signature` and `key encipherment` optional; nothing else | **Never** |
| `kubernetes.io/kube-apiserver-client-kubelet` | Kubelet client certificates | `O` exactly `system:nodes`, `CN` starts with `system:node:` | None allowed | `digital signature`, `client auth`, optionally `key encipherment` | Yes, if the requester has the right (below) |
| `kubernetes.io/kubelet-serving` | Kubelet serving certificates | As above | DNS or IP, at least one; no email or URI | `digital signature`, `server auth`, optionally `key encipherment` | **Never** |
| `kubernetes.io/legacy-unknown` | Anything, no promise of trust | Any | Allowed | Any | **Never**. Cannot be requested through `v1` |
| `kubernetes.io/kube-apiserver-serving` | API server serving certificates | - | DNS or IP | `server auth` | Not signed or approved by `kube-controller-manager`; the name labels a trust bundle |

None of them issues CA certificates. They copy subject and SANs, and drop all other extensions. Requests with ML-DSA keys are accepted with the gate `CertificateSigningRequestMLDSA` (new in v1.38, beta, on by default); such keys cannot have the usage `key encipherment`.

### The controllers behind it

Three controllers in `kube-controller-manager` do the work ([[04 - The Built-in Controllers and the Cloud Controller Manager]]).

**Approving** (`certificatesigningrequest-approving-controller`, alias `csrapproving`). It looks only at the signer `kube-apiserver-client-kubelet`. If the request has the right form, it asks the API server with a SubjectAccessReview whether the *requester* may `create` a virtual subresource:

| Virtual subresource | Situation | Condition | kubeadm grants it to |
|---|---|---|---|
| `certificatesigningrequests/selfnodeclient` | Renewal | The requester's user name equals the common name asked for | `system:nodes` |
| `certificatesigningrequests/nodeclient` | First certificate | None on the name | `system:bootstrappers:kubeadm:default-node-token` |

If the answer is no, the controller does *not* deny. It leaves the request `Pending`, so that another approver can decide, and tries again later with growing delays.

**Signing** (`certificatesigningrequest-signing-controller`, alias `csrsigning`). It runs one loop per signer and waits for `Approved`. It then checks the rules in the table above again. A violation gives the condition `Failed` with reason `SignerValidationFailure`. Otherwise it signs and writes `status.certificate`.

| Flag | Effect |
|---|---|
| `--cluster-signing-cert-file`, `--cluster-signing-key-file` | One CA for all four signers. Without a CA the controller does not run |
| `--cluster-signing-kubelet-client-*`, `-kubelet-serving-*`, `-kube-apiserver-client-*`, `-legacy-unknown-*` | A separate CA per signer. Cannot be combined with the general pair. A signer without files is then off |
| `--cluster-signing-duration` | Default 8760h. The *upper limit*, and the value used if `expirationSeconds` is empty |

The end date has two special rules (`pkg/controller/certificates/authority/policies.go`). It is never later than the end of the CA certificate. And the five minutes of back-dating are taken off the end for lifetimes of 8 hours or more, but added on top for shorter ones.

**Cleaning** (`certificatesigningrequest-cleaner-controller`, alias `csrcleaner`). Once an hour it deletes requests that were issued, denied or failed more than one hour ago, and pending requests older than 24 hours. Approved requests that nobody signed also go after 24 hours. Deleting a request does *not* revoke its certificate. It also means that the API is no archive: record what you approve in the audit log ([[03 - Events, Audit Logs and Tracing]]).

### Two related APIs

**ClusterTrustBundle** distributes CA certificates to pods, and **PodCertificateRequest** gives pods their own certificates through a projected volume, without an approval step. Both are stable and on by default since v1.37. They are explained in [[04 - Service Accounts and Workload Identity]]. For this file one use matters: `kube-controller-manager` publishes the cluster's API server CA as a bundle for the signer `kubernetes.io/kube-apiserver-serving`. New in v1.38 is an alpha signer for pods, `kubernetes.io/service-serving`, behind the gate `KubeServingCertificatesSigner` (off).

## The kubelet's certificates

### The first client certificate: TLS bootstrap

A new node has no identity, and copying a private key to every machine is what nobody wants to do. The answer is a weak, short-lived credential that is good for one thing: asking for a real one.

```mermaid
sequenceDiagram
  participant K as kubelet
  participant A as kube-apiserver
  participant P as csrapproving
  participant S as csrsigning
  K->>K: kubelet.conf missing or expired, read bootstrap-kubelet.conf
  K->>K: create a new private key (ECDSA P-256 by default)
  K->>A: create CSR, signer kube-apiserver-client-kubelet (bootstrap token)
  P->>A: SubjectAccessReview, may the requester create nodeclient?
  A-->>P: allowed
  P->>A: update /approval, Approved, reason AutoApproved
  S->>S: check subject and usages, sign with the cluster CA
  S->>A: update /status, certificate
  A-->>K: watch event with the certificate
  K->>K: write kubelet-client-DATE.pem, move the symlink kubelet-client-current.pem
  K->>A: register the Node, now as system:node:NAME
```

The bootstrap token authenticates as a member of `system:bootstrappers`. The ClusterRole `system:node-bootstrapper` lets that group create and read CSRs and nothing more. kubeadm deletes `bootstrap-kubelet.conf` as soon as the node has joined, so that the token does not stay on the disk.

Two properties follow from this design:

- **During bootstrap the token holder chooses the node name.** The approver cannot check it. Keep bootstrap tokens short-lived. kubeadm's default is 24 hours.
- **Afterwards the name is fixed.** The admission plugin `NodeRestriction` lets a kubelet create requests only for its own `system:node:<name>`.

The node where you run `kubeadm init` has no API server to ask yet. kubeadm therefore signs a certificate directly into `kubelet.conf`. The kubelet replaces it at once through the API, and kubeadm then changes `kubelet.conf` to point to `kubelet-client-current.pem`.

### Client certificate rotation

With `rotateCertificates: true` the kubelet runs a certificate manager (`client-go/util/certificate/certificate_manager.go`). The field is `false` by default, and kubeadm always sets it to `true`. The feature is stable.

**When.** After loading a certificate the manager picks one moment:

`deadline = notBefore + lifetime x (0.7 + r x 0.2)`, with `r` random between 0 and 1.

That is between 70% and 90% of the lifetime. The random part keeps a hundred nodes that joined together from asking together, for ever.

**How.** At the deadline the kubelet creates a *new* key and a CSR, authenticated with the old certificate. It waits up to 15 minutes for the result, writes the new file, moves the symlink, and closes its connections to the API server so that the next ones use the new certificate. This is noticed within 10 seconds.

**If it fails.** It tries five times with pauses of 2, 4, 8 and 16 seconds (plus up to 10%), and then every 32 seconds without end. Each try is a new CSR.

**If it never succeeds.** The kubelet keeps running with the old certificate until it expires. From then on the API server answers 401. If the kubelet has had no valid certificate for 5 minutes and the API server responds, it exits on purpose, with the message `No valid client certificate is found and the server is responsive, exiting.` The idea is that a restart may find new bootstrap credentials. On a kubeadm node there are none, so every restart ends with:

`failed to run Kubelet: unable to load bootstrap kubeconfig: stat /etc/kubernetes/bootstrap-kubelet.conf: no such file or directory`

That message names a missing file. The cause is an expired certificate.

If the API server does *not* respond, the kubelet stays up. An exit could not help then.

### The serving certificate

The kubelet's port 10250 needs a server certificate. There are three ways to get one:

| Way | Setting | Renewal |
|---|---|---|
| Self-signed | Default | None. The file is created if it is missing, not if it is expired |
| Your own files | `tlsCertFile`, `tlsPrivateKeyFile` | Yours. New files are loaded without a restart (`ReloadKubeletServerCertificateFile`, beta, on) |
| From the cluster | `serverTLSBootstrap: true` | The same manager and the same 70 to 90% rule (gate `RotateKubeletServerCertificate`, beta, on), but a person or program must approve every request |

By default the API server does not verify what the kubelet shows, because no common CA exists. The flag `--kubelet-certificate-authority` turns verification on, and then every kubelet needs a certificate from that CA. The order of that change is a worked example in [[12 - Cluster Hardening and Benchmarks]].

**Why no automatic approval?** The names and addresses in the request are claims of the node. `kube-controller-manager` cannot know whether `192.0.2.17` belongs to it. A stolen node identity could otherwise obtain a serving certificate for another node's address and receive the commands meant for that node. The documentation lists what an approver must check: the requester is `system:node:<name>` in `system:nodes`, the usages are only those of a server, and every SAN belongs to that node.

The requested SANs follow the addresses in the Node's status. If an address is added, the kubelet asks for a new certificate right away. If the node has no IP address yet, it does not ask at all.

## Which changes need a restart

> [!warning] Documented rule
> After `kubeadm certs renew`, restart the control plane pods. The documentation gives the reason: dynamic reload is not supported for all components and certificates.

The table shows what v1.38.0 does. It is derived from the source, and it explains why a forgotten restart sometimes goes unnoticed and sometimes does not. Use it to understand an incident, not to skip the restart.

| Component | File | Picked up without a restart? |
|---|---|---|
| API server | `apiserver.crt`, `ca.crt` as `--client-ca-file`, `front-proxy-ca.crt`, `front-proxy-client.crt` | Yes. The files are watched. A key that does not match its certificate is ignored until both are new |
| API server | `apiserver-kubelet-client.crt` | Yes, for new connections. Old connections are closed within 5 minutes |
| API server | `apiserver-etcd-client.crt` | Yes, for new connections. The etcd library reads the file at each handshake |
| API server | `etcd/ca.crt` | **No** |
| API server | `sa.key`, `sa.pub` | **No** |
| etcd | `etcd/server.crt`, `etcd/peer.crt` | Yes, for new connections |
| etcd | `etcd/ca.crt` | **No** |
| `kube-controller-manager`, `kube-scheduler` | Their `.conf` files | **No**. The certificate is embedded in the kubeconfig and read at start |
| `kube-controller-manager` | The CA pair for signing | Yes |
| `kube-controller-manager` | `--root-ca-file`, `--service-account-private-key-file` | **No** |
| kubelet | `clientCAFile` | Yes, since v1.36 (`ReloadKubeletClientCAFile`, beta, on) |
| kubelet | CA inside `kubelet.conf` | **No** |
| Pods with client-go | The mounted `ca.crt` | With client-go from v1.36 on, checked about every 5 minutes (`ClientsAllowCARotation`, beta, on). Older or other clients: usually no |

The two lines about `.conf` files are the trap. After a renewal without restarts the API server and etcd look fine. `kube-controller-manager` and the scheduler still hold the old certificate in memory and fail on the original expiry date, weeks later.

Static pods cannot be restarted with `kubectl delete`: that removes only the mirror object. The documented way is to move the manifest out of `/etc/kubernetes/manifests`, wait 20 seconds (the kubelet's `fileCheckFrequency`), move it back, and wait again. Do this one node at a time.

## Renewal with kubeadm

### What is covered

| | `kubeadm certs renew all` | `kubeadm upgrade` | `check-expiration` |
|---|---|---|---|
| Leaf certificates in `pki` | Yes | Yes | Yes |
| `admin.conf`, `super-admin.conf`, `controller-manager.conf`, `scheduler.conf` | Yes | Yes | Yes |
| The three CAs | **No** | **No** | Shown only |
| Kubelet client certificate | **No** | **No** | **Not shown** |
| Kubelet serving certificate | **No** | **No** | **Not shown** |
| `sa.key` | No, it has no expiry | No | Not shown |
| Your copies of `admin.conf` | **No** | **No** | **Not shown** |
| Other control plane nodes | **No**, run it on each | Each node when it is upgraded | **Not shown** |

An upgrade renews certificates as a side effect of upgrading the component that uses them. If you upgrade at least once a year, patch releases included, the control plane certificates never expire. `--certificate-renewal=false` switches this off. See [[06 - Upgrades, Version Skew and API Deprecations]].

### How renewal works

For each certificate kubeadm reads the old one, copies common name, organizations, SANs and usages, creates a **new key**, signs with the CA key on disk, and overwrites the files. It renews without looking at the expiry date. Three consequences:

- **A wrong SAN stays wrong.** Renewal does not read `certSANs`. To change the names, delete `apiserver.crt` and `apiserver.key` and run `kubeadm init phase certs apiserver` with the right configuration.
- **It works while the cluster is down.** Only the CA files are needed.
- **It then uses default settings.** Lifetime and key algorithm come from the ConfigMap `kubeadm-config`. If the API server cannot be reached, or `admin.conf` has expired, kubeadm prints `Falling back to default configuration` and issues one-year RSA-2048 certificates. If you use other values, or another certificate directory, pass `--config`.

### External CA mode

If `ca.crt` is present and `ca.key` is not, kubeadm switches to external CA mode. It then creates nothing that the CA would have to sign. You must provide every certificate and every kubeconfig file. `kubeadm certs generate-csr` creates the keys and the PKCS#10 requests with the right content for you to have signed.

The gain is that the most powerful key of the cluster is on no cluster machine. The price is often underestimated:

- `kubeadm certs renew` reports `Detected external ca, ... can't be renewed`. Renewal is your process.
- kubeadm sets the two `--cluster-signing-*` flags to empty, so **nobody signs kubelet certificates**. Rotation silently stops working, and every node expires a year after it joined, unless you run a signer. The documentation suggests a separate `kube-controller-manager` that runs only the signing controller and has access to the key, or another external signer.
- New nodes cannot finish TLS bootstrap without that signer.

## Rotating a CA

You rotate a CA because it approaches its end, or because its key may have leaked. kubeadm does not do it. The page "Manual Rotation of CA Certificates" describes the procedure for the cluster CA and the front-proxy CA. It assumes several API servers. With only one, each restart is an outage.

The principle has three phases, and every step belongs to one of them:

1. **Trust both.** Every verifier gets a bundle with the old and the new CA. Nothing uses the new CA yet, so nothing can fail.
2. **Switch.** Certificates are replaced one by one with ones from the new CA. Old and new work side by side.
3. **Trust only the new one.** This is possible only when no certificate of the old CA is in use.

| Documented step | Phase | Why here |
|---|---|---|
| 1. Copy the new CA certificates and keys to all control plane nodes | - | Preparation, no effect |
| 2. Give `kube-controller-manager` a `--root-ca-file` with both CAs, restart it | 1 | It publishes the CA to all pods. Pods must know the new CA before any API server shows a certificate from it |
| 3. Wait until the published CA data contains both | 1 | A pod that starts earlier trusts only the old CA |
| 4. Restart pods that use the in-cluster configuration | 1 | A running process may have read the old file at start |
| 5. Both CAs into `--client-ca-file` and `--kubelet-certificate-authority` of the API server | 1 | The API server must accept new client certificates before the first one exists |
| 6. The same for `--client-ca-file` of the scheduler | 1 | It verifies clients too |
| 7. New user certificates, both CAs in every kubeconfig file | 1, 2 | Possible only after step 5 |
| 8. `--root-ca-file` of the cloud-controller-manager | 1 | As step 2 |
| 9a. Restart extension API servers and webhook handlers | 1 | They must trust the new CA before 9c |
| 9b. Kubelets: both CAs in `clientCAFile` and in `kubelet.conf`, restart | 1 | The kubelet is both a client and a server of the API server |
| 9c. API servers one by one with new `apiserver.crt`, `apiserver-kubelet-client.crt`, `front-proxy-client.crt` | 2 | First use of the new CA. Every party already trusts both |
| 9d. Roll Deployments and DaemonSets | 2 | Catches pods that still trust only the old CA |
| 10. New CA in the ConfigMap `cluster-info` | 2 | Nodes that join from now on must trust it. The hash for `kubeadm join` changes as well |
| 11. Check the logs for TLS errors | - | Last moment to go back cheaply |
| 12. Remove the old CA everywhere | 3 | The API servers and kubelets stop accepting what it signed |

> [!warning] Four traps on a kubeadm cluster
> - **One file, three roles.** kubeadm uses `ca.crt` for `--root-ca-file`, `--client-ca-file` and `--cluster-signing-cert-file`. The signing file must contain exactly one certificate. If you turn `ca.crt` into a bundle, `kube-controller-manager` fails with `expected 1 certificate, found 2`. The documentation tells you to point `--client-ca-file` and `--cluster-signing-cert-file` to a separate copy of the new CA until the bundle is gone.
> - **Do not sign with the new CA too early.** From the moment the signing flag points to the new CA, every kubelet that renews gets a certificate from it. Every API server must already have both CAs in `--client-ca-file`, or that kubelet gets 401. (My addition.)
> - **Kubelet certificates are slow.** A kubelet that rotates by itself may keep its old certificate for up to 90% of a year. The page speaks only of kubelets *without* rotation. Before step 12, check the issuer on every node, and replace the certificate or the node where it is still the old one. Otherwise that node is locked out. (My addition.)
> - **The etcd CA is not covered.** The page does not describe it. The same three phases apply, but etcd and the API server read `etcd/ca.crt` only at start, so each phase needs its own rolling restart. (Derived from the source.)

> [!question] Verify after the last step
> Look at the ConfigMap `extension-apiserver-authentication` in `kube-system` and check that `client-ca-file` and `requestheader-client-ca-file` contain only the CAs you expect. Extension API servers take their trust from there.

If the key has leaked, the same order applies, but phase 3 is the goal and must come fast: until the old CA is removed, whoever has the key can create any user. The service account key is a separate matter with its own procedure in [[04 - Service Accounts and Workload Identity]].

## Worked examples

### Example 1: when does a kubelet renew?

> [!info] Illustrative
> Calculated from the signer's date rules and the manager's formula. The kubelet does not set `expirationSeconds`, so `--cluster-signing-duration` decides.

Default duration of 8760 hours, signed on day 0 at 12:00:

- `notBefore` = day 0, 11:55. `notAfter` = day 0, 12:00 + 365 days - 5 minutes = day 365, 11:55. Lifetime: exactly 365 days.
- Earliest deadline: 0.7 x 365 = **day 255.5**. Latest: 0.9 x 365 = **day 328.5**.
- Time left for repairs if renewal fails: between 109.5 and 36.5 days.

| `--cluster-signing-duration` | Renewal after signing | Time left if it fails |
|---|---|---|
| 8760h (default) | 255.5 to 328.5 days | 109.5 to 36.5 days |
| 24h | 16 h 43 min to 21 h 31 min | 7.2 to 2.4 hours |
| 1h | 40.5 to 53.5 minutes | 19.5 to 6.5 minutes |

The last row uses the rule for short lifetimes: 60 minutes plus 5 of back-dating is a lifetime of 65 minutes, and 0.7 x 65 - 5 = 40.5.

The right column is your allowed outage of `kube-controller-manager`. With 24 hours, a control plane failure over a night can cost you nodes.

**Restarts draw again.** The random number is not stored. A kubelet that restarts on day 300 picks a new one. 300 / 365 is 82.2% of the lifetime, so the chance that the new deadline is already in the past is (82.2 - 70) / 20 = 61%. After a maintenance restart of 100 old nodes, expect about 61 certificate requests at once. This is harmless.

### Example 2: a serving certificate that nobody approves

> [!info] Illustrative
> Derived from the manager's 15-minute wait, its retry pauses and the cleaner's 24-hour limit.

You set `serverTLSBootstrap: true` on 50 nodes and forget the approver.

1. Each kubelet creates a CSR for `kubernetes.io/kubelet-serving`. It stays `Pending`.
2. After 15 minutes the kubelet gives up on it and creates another, with a new key. That is about 4 per hour.
3. The cleaner removes pending requests after 24 hours. So each node settles at about 4 x 24 = 96 pending requests, and the cluster at about 4,800.
4. `kubectl logs` fails for every pod with `remote error: tls: internal error`, because the kubelets have no certificate to show.
5. You approve the oldest request of a node. Nothing happens: the kubelet no longer has the key for it, and waits for the *newest* one.

Lesson: approve the newest request per node, and only after checking its SANs. Approving all 4,800 with a one-liner is exactly the mistake the missing automation is meant to prevent.

### Example 3: the anniversary

> [!info] Illustrative
> A cluster built with kubeadm on 1 March, never upgraded, one control plane node. The order of events is derived from where each certificate is checked.

On 1 March of the next year all leaf certificates from `kubeadm init` expire within the same minute.

1. **At once:** every request with `admin.conf`, `controller-manager.conf` or `scheduler.conf` gets 401, because the API server checks the client certificate on each request. After 10 to 12 seconds without a renewed Lease, `kube-controller-manager` and the scheduler exit, restart, and wait.
2. **At once, for new connections:** clients refuse `apiserver.crt`. The kubelets of the other nodes have valid client certificates, because they renewed them during the winter, and their open connections still work. Their nodes look `Ready` for a while. Even a dead node would, because the controller that marks nodes has stopped.
3. **Later:** some connection between the API server and etcd is opened again. etcd refuses the client certificate. The API server fails its liveness check and does not come back.
4. **All the time:** the application pods run, and `kube-proxy` keeps its rules. Users of the application may notice nothing until a pod or node fails.

Repair, on the control plane node:

1. `kubeadm certs check-expiration` works offline and confirms the picture.
2. Back up `/etc/kubernetes`, then `kubeadm certs renew all`. The CA is still valid for nine years, so this works without the API server.
3. Restart the four static pods by moving their manifests: etcd first, then the API server, then the other two.
4. Copy the new `admin.conf` to wherever you use it.
5. Check that the kubelets reconnect. They need nothing new: the CA is the same.

With three control plane nodes joined on different days the failure is less clear: some API servers work and some do not, and errors depend on which one the load balancer picks.

### Example 4: a CA in its last year

> [!info] Illustrative
> Derived from the rule that the built-in signer never issues past the end of the CA.

The cluster CA has 100 days left. A kubelet renews and gets a certificate for 100 days instead of 365. It renews after 70 to 90 days, when the CA has 30 to 10 days left. The next certificate lives that long and is renewed at 70 to 90% of it, and so on. The requests come faster and faster and stop on the last day.

A growing number of CSRs per node is therefore an early sign of a CA near its end. `kubeadm certs renew` gives no such sign: it does not shorten anything, and `check-expiration` would show a leaf certificate with a date later than its CA. The earlier of the two dates counts.

## Good practice

- **Documented:** upgrade regularly. It keeps the control plane certificates fresh without extra work.
- **Documented:** keep the CA key off the machines or tightly protected, and do not share `admin.conf` or `super-admin.conf`. Create separate, limited credentials: `kubeadm kubeconfig user --client-name jane --org shop-dev --validity-period 24h`.
- **Documented:** use different CAs for clients and for the front proxy.
- **Documented:** in an external approver, check every SAN against an independent source.
- **Rule of thumb:** alert at 30 days for control plane certificates and at a year for CAs. For kubelets, alert below 9% of the lifetime (about 33 days): a healthy kubelet never gets there, because it renews at 10% at the latest. Test with a short `--cluster-signing-duration` in a scratch cluster.
- **Rule of thumb:** probe the serving certificates from outside, on every API server directly and not only through the load balancer. That is what clients see, and it also catches a missing restart.
- **Rule of thumb:** give people certificates only as a last resort, and then for hours. They cannot be revoked. Prefer an external login ([[02 - Authentication]]).
- **Rule of thumb:** keep a backup of the CAs and `sa.key` apart from the etcd backup, encrypted. Without them, a restored etcd is a cluster in which no node and no token is valid ([[07 - Backup, Restore and Disaster Recovery]]).
- **Rule of thumb:** put the CA end date into a calendar that outlives the team. Rehearse the rotation once while it is not urgent.
- **Rule of thumb:** keep clocks synchronised. A node that is more than five minutes behind can reject a fresh certificate as not yet valid.

## Failure modes

### Decision table for expiry incidents

Start with the symptom. "Verify" tells you how to be sure before you change something.

| Symptom | Likely certificate | Verify | Fix |
|---|---|---|---|
| `kubectl`: `You must be logged in to the server`, for one person | Their kubeconfig file | Dates in the file; another user still works | New credentials; after a renewal copy `admin.conf` again |
| `kubectl`: `Unable to connect to the server: tls: failed to verify certificate: x509: certificate has expired...` | `apiserver.crt` | `openssl s_client` to each API server | `kubeadm certs renew apiserver`, restart |
| The same text with `certificate signed by unknown authority` | Not expiry: wrong or rotated CA in the kubeconfig | Compare the CA fingerprints | Correct CA in the kubeconfig |
| The same text with `certificate is valid for ..., not ...` | Not expiry: a missing SAN | List the SANs | Reissue with `certSANs` |
| API server restarts again and again, etcd is healthy | `apiserver-etcd-client.crt` or `etcd/server.crt` | API server and etcd logs; dates of both files | Renew both, restart etcd, then the API server |
| Only `logs`, `exec`, `port-forward` fail with 401 | `apiserver-kubelet-client.crt` | The kubelet logs `Unable to authenticate the request due to an error` | Renew it, restart the API server |
| Only `logs` and `exec` fail, `tls: internal error` | Kubelet serving certificate not issued | Pending CSRs for `kubelet-serving` | Check and approve the newest one |
| `kubectl top` fails, an APIService is not available | `front-proxy-client.crt`, or the extension server itself | Message of the APIService; other aggregated APIs too? | Renew it, restart the API server |
| Changes to Deployments have no effect, all pods are `Running` | `controller-manager.conf` | Its log shows `Unauthorized`; the Lease `kube-controller-manager` in `kube-system` is old | Renew it, restart |
| New Pods `Pending` without events | `scheduler.conf` | As above, Lease `kube-scheduler` | Renew it, restart |
| One node `NotReady`, kubelet restarts, `bootstrap-kubelet.conf: no such file` | That kubelet's client certificate | Dates of `kubelet-client-current.pem` | New `kubelet.conf`, see below. Then find out why rotation failed |
| Many nodes one after the other | Rotation is broken for all | Pending or failed CSRs; does the signing controller run? | Repair signing or approval first, then the nodes |
| Everything at once, and leaf certificates are valid | A CA | `check-expiration`, lower table | CA rotation, with an outage |

**Repairing one kubelet (documented).** On the node, back up and remove `/etc/kubernetes/kubelet.conf` and `/var/lib/kubelet/pki/kubelet-client*`. On a control plane node with `ca.key`, run `kubeadm kubeconfig user --org system:nodes --client-name system:node:<name>` and check the server address in the result. Install it as `/etc/kubernetes/kubelet.conf` and restart the kubelet. When `kubelet-client-current.pem` exists again, point `client-certificate` and `client-key` in `kubelet.conf` to it and restart once more. If you skip that last part, the node depends on a certificate embedded in the file, which nobody renews.

### Other mistakes

| Symptom | Cause | Fix |
|---|---|---|
| Renewed a month ago, and it still expired | Control plane pods not restarted, or only one node renewed | Restart; repeat on every control plane node |
| Kubelet CSRs stay `Pending` | The ClusterRoleBinding for `selfnodeclient` or `nodeclient` is missing | Restore it (`kubeadm init phase bootstrap-token`) |
| CSRs are `Approved` but never `Issued` | No signing CA: external CA mode, or per-signer flags that leave this signer out | Configure a signer |
| CSR `Failed`, `SignerValidationFailure` | Subject, SANs or usages break the signer's rules | Read the message, create a new request |
| `kubeadm join` fails on the CA hash | The CA was rotated or the command is old | Create a new join command |
| All service account tokens are invalid after a rebuild | `sa.key` was created again | Restore the old pair |

## Debugging

```shell
# On a control plane node: everything kubeadm manages
kubeadm certs check-expiration

# Any certificate file: names, issuer, dates
openssl x509 -in /etc/kubernetes/pki/apiserver.crt -noout -subject -issuer -dates -ext subjectAltName

# The kubelet's client certificate (prints no key material)
openssl x509 -in /var/lib/kubelet/pki/kubelet-client-current.pem -noout -subject -issuer -dates

# The certificate inside a kubeconfig file
grep client-certificate-data /etc/kubernetes/scheduler.conf | awk '{print $2}' | base64 -d | openssl x509 -noout -subject -enddate

# What a server really shows, which can differ from the file
openssl s_client -connect 192.0.2.10:6443 </dev/null 2>/dev/null | openssl x509 -noout -subject -enddate

# Certificate requests, newest last
kubectl get csr --sort-by=.metadata.creationTimestamp
kubectl describe csr <name>

# The CA that pods receive
kubectl -n shop get configmap kube-root-ca.crt -o jsonpath='{.data.ca\.crt}' | openssl x509 -noout -fingerprint -sha256 -enddate
```

If the API server is down, use `crictl ps -a` and `crictl logs` on the node. In a file with several certificates, `openssl x509` reads only the first.

In the output of `check-expiration`, `!MISSING! super-admin.conf` is normal on every control plane node except the first, and also on the first if you moved the file away, as you should.

### Reading the direction of an error

The side that *complains* is the side that verified. This one rule solves most TLS puzzles.

| Text | Who rejected whom |
|---|---|
| `x509: certificate has expired or is not yet valid` in a **client's** log | The client rejected the server's certificate |
| The same text in the **API server's** log, after `Unable to authenticate the request` | The API server rejected a client certificate. `SN=` in the message is the serial number |
| `remote error: tls: expired certificate` | The *other* side rejected **my** certificate |
| `remote error: tls: unknown certificate authority` | The other side does not trust the CA of my certificate |
| `remote error: tls: internal error` from a kubelet | It has no serving certificate |

"Not yet valid" comes from the same check. If the dates look right, compare the clocks.

### Metrics

All are alpha in v1.38.0.

| Metric | Use |
|---|---|
| `apiserver_client_certificate_expiration_seconds` | Histogram of the remaining life of client certificates, one entry per request. Shows that *somebody* is near expiry, not who |
| `kubelet_certificate_manager_client_ttl_seconds` | Seconds left for the kubelet's client certificate |
| `kubelet_certificate_manager_server_ttl_seconds` | The same for serving certificates, only with `serverTLSBootstrap` |
| `kubelet_certificate_manager_client_expiration_renew_errors`, `kubelet_server_expiration_renew_errors` | Failed renewals. The best early warning |

> [!warning] The time-left metric jumps to infinity
> When a kubelet certificate has expired, v1.38.0 reports `+Inf` and not a negative number. An alert of the form "less than 7 days" falls silent at the moment of failure. Alert early, and add an alert on the renewal errors.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Group of the API server's kubelet client | kubeadm uses the group `kubeadm:cluster-admins` (PKI certificates and requirements) | No group. The user is bound to `system:kubelet-api-admin` (`cmd/kubeadm/app/phases/certs/certlist.go`, `cmd/kubeadm/app/phases/bootstraptoken/node/tlsbootstrap.go`). "Implementation details" agrees with the code | Do not delete the ClusterRoleBinding. Renewal copies the old subject, so a certificate from an older release keeps its group |
| Default common names | `kubernetes-ca`, `kubernetes-front-proxy-ca`, `kube-etcd`, `kube-etcd-peer` (same page) | `kubernetes`, `front-proxy-ca`, and the node name for both etcd certificates (`certlist.go`) | Do not search for the documented names |
| Signing controller name | `--controllers=csrsigner` (Certificate Management with kubeadm) | The name is `certificatesigningrequest-signing-controller`, alias `csrsigning` (`cmd/kube-controller-manager/app/certificates.go`). Unknown names are refused | Use the real name |
| Bundle in `--client-ca-file` of `kube-controller-manager` | Cannot be a bundle (Manual Rotation of CA Certificates) | A bundle is accepted. Only the signing certificate must be single (`pkg/controller/certificates/signer/ca_provider.go`) | Following the docs is safe |
| Where pods get the CA | From service account Secrets (same page) | From the ConfigMap `kube-root-ca.crt` in each namespace (`pkg/controller/certificates/rootcacertpublisher/publisher.go`). Secrets matter only for legacy tokens | In step 3, check the ConfigMaps |
| Restarts during CA rotation | Pods and kubelets must restart to load a new CA (same page) | Newer client-go and the kubelet's `clientCAFile` reload it; `kubelet.conf` does not | Restart anyway. You cannot know every client |
| External CA mode | Only for the root CA, not for other pairs (Certificate Management with kubeadm) | Renewal also detects a missing key of the front-proxy CA and the etcd CA (`cmd/kubeadm/app/phases/certs/renewal/manager.go`) | Do not rely on it |
| Source of data for renewal | Does not rely on `kubeadm-config` (same page) | True for names. Lifetime, algorithm and directory come from it, or from defaults (`cmd/kubeadm/app/cmd/certs.go`) | Pass `--config` if you changed them |
| When the bootstrap file is used | Only if `kubelet.conf` does not exist (Configuring each kubelet with kubeadm) | Also if the certificate in it is expired or unreadable (`pkg/kubelet/certificate/bootstrap/bootstrap.go`) | Explains the misleading "no such file" error |
| Time-left metrics of the kubelet | Negative if already expired (Kubernetes Metrics Reference) | `+Inf`, because an expired certificate counts as none (`certificate_manager.go`, `Current`) | See the warning above |

## Checklist

- [ ] I know the end date of all three CAs, and it is in a calendar.
- [ ] Control plane certificates are renewed by upgrades at least once a year, or by a scheduled renewal with restarts.
- [ ] Something outside the cluster checks the serving certificate of every API server.
- [ ] Failed kubelet renewals raise an alert.
- [ ] `super-admin.conf` is off the machines, in a safe place, and its end date is known.
- [ ] CA keys and `sa.key` are backed up, encrypted, apart from etcd.
- [ ] Few identities may `approve` for `kubernetes.io/kube-apiserver-client`.
- [ ] With `serverTLSBootstrap`, an approver exists and checks the SANs.
- [ ] In external CA mode, a signer for kubelet certificates runs.
- [ ] The CA rotation has been rehearsed.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Watch a rotation.** Goal: see the kubelet renew within an hour. Shorten the signing duration and get one kubelet to ask for a new certificate. Observe the CSR, its requester and approval message, and the files behind the symlink. Compare the time with the formula.
2. **Find the failing direction.** Goal: tell apart the two sides of a TLS error. Replace one leaf certificate with an expired one and restart what needs it. Predict which component will complain, and in which log.
3. **Ask for too much.** Goal: see the guards at work. Create requests with the group `system:masters`, with a wrong usage, and with a lifetime of five years. Observe at which stage each one is stopped or changed.

## Sources

Kubernetes documentation (kubernetes.io, read from the website repository, 2026-12-27):

- PKI certificates and requirements, `/docs/setup/best-practices/certificates/`
- Certificate Management with kubeadm, `/docs/tasks/administer-cluster/kubeadm/kubeadm-certs/`; kubeadm certs, `/docs/reference/setup-tools/kubeadm/kubeadm-certs/`; Implementation details, `/docs/reference/setup-tools/kubeadm/implementation-details/`; Troubleshooting kubeadm, `/docs/setup/production-environment/tools/kubeadm/troubleshooting-kubeadm/`; Configuring each kubelet in your cluster using kubeadm, `/docs/setup/production-environment/tools/kubeadm/kubelet-integration/`
- Certificates and Certificate Signing Requests, `/docs/reference/access-authn-authz/certificate-signing-requests/`
- TLS bootstrapping, `/docs/reference/access-authn-authz/kubelet-tls-bootstrapping/`; Configure Certificate Rotation for the Kubelet, `/docs/tasks/tls/certificate-rotation/`
- Manual Rotation of CA Certificates, `/docs/tasks/tls/manual-rotation-of-ca-certificates/`; Manage TLS Certificates in a Cluster, `/docs/tasks/tls/managing-tls-in-a-cluster/`; Issue a Certificate for a Kubernetes API Client Using a CertificateSigningRequest, `/docs/tasks/tls/certificate-issue-client-csr/`
- Configure the Aggregation Layer, `/docs/tasks/extend-kubernetes/configure-aggregation-layer/`; Communication between Nodes and the Control Plane, `/docs/concepts/architecture/control-plane-node-communication/`; Kubernetes Metrics Reference, `/docs/reference/instrumentation/metrics/`

KEPs (the GitHub repository `kubernetes/enhancements`, `keps/sig-auth`): 266 Kubelet client certificate bootstrap and rotation; 1513 Certificate signing request API; 2784 CSR duration; 4872 on hardening kubelet serving certificate validation (background on node impersonation, not in v1.38.0).

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `cmd/kubeadm/app/phases/certs/certlist.go`, `certs.go`, `renewal/manager.go`; `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`; `cmd/kubeadm/app/util/pkiutil/pki_helpers.go`; `cmd/kubeadm/app/cmd/certs.go`; `cmd/kubeadm/app/constants/constants.go`; `cmd/kubeadm/app/phases/controlplane/manifests.go`; `cmd/kubeadm/app/phases/etcd/local.go`; `cmd/kubeadm/app/phases/upgrade/staticpods.go`; `cmd/kubeadm/app/phases/copycerts/copycerts.go`
- `pkg/controller/certificates/` (`approver/sarapprove.go`, `signer/signer.go`, `signer/ca_provider.go`, `authority/policies.go`, `cleaner/cleaner.go`, `rootcacertpublisher/publisher.go`); `pkg/apis/certificates/helpers.go` and `validation/validation.go`; `plugin/pkg/admission/certificates/`; `plugin/pkg/admission/noderestriction/admission.go`
- `staging/src/k8s.io/client-go/util/certificate/certificate_manager.go` and `certificate_store.go`; `staging/src/k8s.io/client-go/transport/` (`transport.go`, `cert_rotation.go`, `ca_rotation.go`)
- `pkg/kubelet/certificate/kubelet.go`, `transport.go`, `bootstrap/bootstrap.go`; `cmd/kubelet/app/server.go`; `pkg/kubelet/kubelet.go`
- `staging/src/k8s.io/apiserver/pkg/server/dynamiccertificates/`; `staging/src/k8s.io/apiserver/pkg/authentication/request/x509/x509.go`; `staging/src/k8s.io/apiserver/pkg/server/options/serving_with_loopback.go`; `staging/src/k8s.io/kube-aggregator/pkg/controllers/status/remote/remote_available_controller.go`
- `vendor/go.etcd.io/etcd/client/pkg/v3/transport/listener.go` (etcd's TLS settings)

TLS alert texts: the GitHub repository `golang/go` at the version pinned in `.go-version`, `src/crypto/tls` and `src/crypto/x509`.

## Self-check questions

1. Why does a kubeadm cluster have a separate CA for etcd?
2. `admin.conf` expired this morning. Do the applications in the cluster notice?
3. You ran `kubeadm certs renew all` and nothing else. What fails, and when?
4. A kubelet got its certificate on 1 January for 365 days. In which period will it renew?
5. Why does Kubernetes approve kubelet client certificates automatically, but not kubelet serving certificates?
6. In a CA rotation, why must the old and the new CA be trusted together for a while?
7. A kubelet fails with `bootstrap-kubelet.conf: no such file or directory`. What do you check first?
8. An engineer with a client certificate leaves the company. What can you do about the certificate?

> [!success]- Answers
> 1. etcd accepts every client certificate from its CA with full access. With the cluster CA, every kubelet and user certificate would open the database and bypass authorization.
> 2. No. The file identifies an administrator. If the file came from `kubeadm init`, however, the other control plane certificates have the same age, so expect trouble within minutes.
> 3. `kube-controller-manager` and the scheduler keep the old certificate in memory and fail on the *old* expiry date. The API server and etcd usually pick up their new leaf certificates. The documented rule is to restart all of them.
> 4. Between 70% and 90% of 365 days: from day 255.5 to day 328.5, which is mid-September to late November.
> 5. For a client certificate, the requester can be compared with the name asked for, and a bootstrap token is meant for this purpose. For a serving certificate, the requested addresses are claims that the control plane cannot check, and a false one allows a node to impersonate another.
> 6. Verifiers and certificates cannot be changed at the same moment everywhere. If a server shows a certificate from the new CA to a client that trusts only the old one, the connection fails. Trusting both makes the order of the individual changes harmless.
> 7. The dates of `/var/lib/kubelet/pki/kubelet-client-current.pem`. The kubelet looks for the bootstrap file only because its own certificate is expired or unreadable. Then find out why the renewal failed.
> 8. You cannot revoke it. Remove the RBAC bindings of its user and groups, and wait for the expiry. If it carries `system:masters`, only a rotation of the CA helps.

**Next:** [[04 - Node Operating System, Kernel and Runtime Setup]]
