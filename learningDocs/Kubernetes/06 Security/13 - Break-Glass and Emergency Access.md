#kubernetes #security #operations

# Break-Glass and Emergency Access

> [!abstract] What you will learn
> - What break-glass access is, and why a cluster needs a way in that does not depend on its normal login.
> - A lockout matrix: which credential still works in which failure, and why.
> - What the group `system:masters` bypasses, what it does not bypass, and how broken webhooks and policies can still be repaired.
> - How to create an emergency credential, how long it should live, and how to store and split it when it cannot be revoked.
> - How to record and alert on every use with an audit rule and one query.
> - What to do step by step before, during and after an emergency, and one recovery recipe for each lockout.
> - How to give people more rights for an hour in normal work, so that the emergency credential stays rare.
> - What changes on EKS, GKE, AKS and MicroK8s, and the minimum for a small team or a homelab.

## Summary

**Break-glass access** is a prepared way to act as administrator when the normal login or the normal permissions fail. The name comes from the fire alarm behind a small pane of glass: anyone may use it in an emergency, and everyone can see afterwards that it was used.

A request to the Kubernetes API passes three gates: authentication (who are you?), authorization (may you?) and admission (is this change acceptable?). A lockout is a fault at one of the gates, or a server that does not answer at all. Each fault leaves a different way in:

1. **The login is broken.** Use a credential that the API server can check without the login system, such as a client certificate.
2. **The permissions are broken.** Use a certificate in the group `system:masters`, which is allowed before RBAC (role-based access control) or any authorization webhook is asked.
3. **Admission refuses everything.** A special credential does not help. What helps is a design rule: webhooks and policies stored in the API are never applied to webhook configurations and admission policies themselves, so an administrator can always remove them.
4. **The API server does not run.** No API credential helps. You need a shell on a control plane node.

So a self-managed cluster needs **two** prepared paths: a stored administrator certificate, and a node login that does not depend on the same identity provider. A managed cluster needs a prepared identity at the cloud provider.

The price of the certificate is that **Kubernetes cannot revoke it**. It works until it expires or until its certificate authority (CA) is replaced. Everything about lifetime, storage and alerting below follows from that one fact.

> [!info] How this file marks commands
> `# CHANGES STATE` marks every command that changes the cluster, a file on a control plane node, or a cloud account. Commands without the mark only read, or write a file on your own machine. All names and addresses are examples, and nothing here was run on a cluster.

## What break-glass is, and what it is not

| | Daily administration | Temporary elevation | Break-glass |
|---|---|---|---|
| When | Always | A planned or approved task | The normal way is broken, or too slow for the damage in progress |
| Identity | Your own, from the identity provider | Your own, with more rights for a limited time | A shared emergency identity |
| Depends on | Identity provider, RBAC, network | The same, plus an approval tool | As little as possible |
| How often | Every day | Every week | Almost never, plus practice |
| An alert when used | No | A record is enough | Yes, always |

If people use the emergency credential every week, the daily permissions are wrong. Fix those, or use the temporary elevation described below.

The documentation uses the same word. The "Security Checklist" says that after bootstrapping neither users nor components should authenticate as `system:masters`, and that the group "should only be used as a break-glass mechanism". The kubeadm pages describe `super-admin.conf` in the same way.

**The rule for the design is independence.** For every emergency path, ask what it needs. The usual hidden circles are:

- The node login (SSH) uses the same identity provider as the cluster.
- The password manager, the wiki with the runbook, or the VPN runs *inside* the cluster.
- The kubeconfig names the load balancer, and the load balancer is what failed.
- The credential plugin in the kubeconfig needs the identity provider.
- The only person who knows the place of the credential is on holiday.

## What the superuser group bypasses

A client certificate with the organization `system:masters` puts its holder into that group. The API server builds its authorizer chain with one fixed entry in front that allows every request from this group (`pkg/kubeapiserver/authorizer/reload.go`). The page "Authorization" says it in words: the group bypasses any restriction imposed by RBAC or webhooks.

| Check | Bypassed? | Source |
|---|---|---|
| RBAC, the Node authorizer, authorization webhooks | **Yes** | `pkg/kubeapiserver/authorizer/reload.go`, page "Authorization" |
| The escalation checks when you write roles and bindings | **Yes** | `EscalationAllowed` in `pkg/registry/rbac/escalation_check.go` |
| The queues of API Priority and Fairness | **Yes**, FlowSchema `exempt` | `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`, [[04 - API Priority and Fairness]] |
| Authentication | **No**. The certificate must be valid and its CA trusted | [[02 - Authentication]] |
| Admission webhooks and admission policies | **No** | [[05 - Admission Control, Webhooks and CEL Policies]] |
| Built-in admission: Pod Security levels, quotas, protected namespaces | **No** | the same |
| Object validation, immutable fields, finalizers | **No** | [[01 - The API Server Request Path]] |
| Auditing | **No**. Requests are recorded if the policy says so | [[03 - Events, Audit Logs and Tracing]] |
| etcd without a quorum | **No** | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |

So a member of `system:masters` can still be told that a Pod violates a Pod Security level, or that a webhook did not answer.

### Repairing admission itself

This is the most useful detail of the whole topic. If a webhook refused *every* write, how could you delete the webhook?

The API server treats six kinds in the group `admissionregistration.k8s.io` as exempt: ValidatingWebhookConfiguration, MutatingWebhookConfiguration, ValidatingAdmissionPolicy, ValidatingAdmissionPolicyBinding, MutatingAdmissionPolicy and MutatingAdmissionPolicyBinding (`IsExemptAdmissionConfigurationResource` in `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/predicates/rules/rules.go`, and `isExcludedFromAPIHooks` in `.../plugin/policy/generic/plugin.go`). The page "Manifest-Based Admission Control" gives the reason: "to prevent circular dependencies".

| A write to one of the six kinds is checked by | Applies? |
|---|---|
| Authentication and authorization | **Yes**. You need the right to change these objects |
| Webhooks configured through the API | **No** |
| Admission policies configured through the API | **No** |
| Webhooks and policies loaded from files on the API server | **Yes** |
| Other built-in plugins | None of the plugins under `plugin/pkg/admission` refers to this group (derived from the v1.38.0 source) |
| Object validation | **Yes** |

Three consequences:

- **Anyone with `cluster-admin` can remove a broken webhook.** You do not need `system:masters` for that.
- **A policy from a file can close this exit.** With manifest-based admission control (beta, on by default since v1.37), the only repair is to edit the file on every control plane node.
- **The exemption covers only these six kinds.** The policy objects of an engine such as Kyverno or Gatekeeper are custom resources, and custom resources *are* sent to webhooks. If the engine is broken, remove the webhook configuration first, not the engine's policy.

### A deliberate hole in a webhook

A webhook can be built with its own break-glass. The page "Dynamic Admission Control" shows this match condition:

```yaml
# not-validated: fragment of a webhook entry
matchConditions:
  - name: breakglass
    expression: '!authorizer.group("admissionregistration.k8s.io").resource("validatingwebhookconfigurations").name("my-webhook.example.com").check("breakglass").allowed()'
```

The webhook is skipped for callers who have the invented verb `breakglass` on this configuration. Two things to know before you copy it. A role with the verb `*` includes every verb, so everybody with `cluster-admin` is skipped too, and so is `system:masters` (derived from how RBAC matches `*` and from the authorizer chain). And the exemption is for the *caller*: Pods that a controller creates for you are requested by the controller, which does not have the verb.

Pod Security Admission can exempt user names in its configuration file, with the same limit for controllers ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).

## The lockout matrix

The columns are the ways in:

- **A. Superuser certificate:** a client certificate with `O=system:masters`, such as kubeadm's `super-admin.conf`.
- **B. RBAC-bound certificate:** a client certificate whose group gets its rights from a binding, such as kubeadm's `admin.conf` (group `kubeadm:cluster-admins`).
- **C. Token:** a bound ServiceAccount token, or an entry in the static token file. It is assumed to be bound to `cluster-admin`.
- **D. OIDC login:** a person who logs in through the identity provider. OIDC is OpenID Connect, a standard for logins with signed tokens.
- **E. Node shell:** root on a control plane node, through a login that does not use the same identity provider.
- **F. Cloud path:** the provider's own identity system on a managed cluster.

| # | Failure | A. Superuser | B. RBAC cert | C. Token | D. OIDC | E. Node shell | F. Cloud path |
|---|---|---|---|---|---|---|---|
| 1 | Identity provider down | Yes | Yes | Yes | Only until the token expires; no new login | Yes | Yes, unless your cloud login uses the same provider |
| 2a | New `AuthenticationConfiguration` rejected while the server runs | Yes | Yes | Yes | As before: the old file stays active | Yes | Not your file |
| 2b | `AuthenticationConfiguration` invalid at start | **No** on this server | **No** | **No** | **No** | **Yes** | Not your file |
| 2c | File valid, but the mapping is wrong | Yes | Yes | Yes | **No**: 401, or 403 under another name | Yes | Yes |
| 3 | RBAC binding deleted or wrong | **Yes** | **No** if it was the binding of this group | Only if its own binding survived | Only if its own binding survived | Yes | Yes, if it grants rights beside RBAC |
| 4a | Authorization webhook *before* RBAC fails, policy `Deny`, or it denies all | **Yes** | **No** | **No** | **No** | Yes | Not your file |
| 4b | Authorization webhook fails with `NoOpinion`, or stands after RBAC | Yes | Yes | Yes | Yes | Yes | Not your file |
| 5a | Admission webhook or policy from the API refuses everything | Can remove it | Can remove it | Can remove it | Can remove it | Yes | Can remove it |
| 5b | Admission policy from a file refuses its own repair | **No** | **No** | **No** | **No** | **Yes** | Not your file |
| 6a | This client certificate expired | **No** | **No** | Yes | Yes | Yes | Yes |
| 6b | The API server's certificate expired | Client refuses | Client refuses | Client refuses | Client refuses | **Yes** | Provider's task |
| 7a | Load balancer unreachable | Yes, with a direct address | Yes, with a direct address | Yes, with a direct address | Yes, with a direct address | Yes | Provider's task |
| 7b | All API servers down | **No** | **No** | **No** | **No** | **Yes** | Provider's task |
| 8 | etcd without a quorum | No writes; soon nothing | The same | The same | The same | **Yes** | Provider's task |

A static token entry with the group `system:masters` behaves like column A in rows 3 and 4a, because the superuser rule looks at the group, not at the kind of credential. "Yes" in column E means that you can repair the failure from the node, not that the API answers.

### Why each row is so

| Row | Reason | Source |
|---|---|---|
| 1 | The API server checks a certificate against a local CA file and a ServiceAccount token against local keys. An OIDC token is checked against cached provider keys, so an existing token works until it expires. After a restart the server has no keys, and every OIDC token gets a 401 until the provider answers | [[02 - Authentication]]; `pkg/kubeapiserver/options/authentication.go` |
| 2a | The reload loop validates the new file first. On an error it logs, counts a failed reload and keeps the old authenticators | `ApplyTo` in the same file |
| 2b | At start the same error is returned and the process exits: `failed to load authentication configuration from file` or `invalid authentication configuration` | `ToAuthenticationConfig` in the same file |
| 2c | Each authenticator works alone. A wrong claim mapping affects only tokens of that issuer | [[02 - Authentication]] |
| 3 | The superuser rule is code, not a binding. Everybody else depends on an object that somebody can delete | `pkg/kubeapiserver/authorizer/reload.go` |
| 4a | A deny ends the chain. A failing webhook with `failurePolicy: Deny` counts as a deny with an error, which the client sees as HTTP 500. A clear deny is a 403 | `reload.go`; `staging/src/k8s.io/apiserver/pkg/endpoints/filters/authorization.go` |
| 4b | "No opinion" passes the request to the next authorizer. What RBAC allows first never reaches a later webhook | [[03 - Authorization and RBAC]] |
| 5a, 5b | The exemption described above | `rules.go`, `generic/plugin.go`; page "Manifest-Based Admission Control" |
| 6a | The authenticator verifies the certificate's dates on every request | `staging/src/k8s.io/apiserver/pkg/authentication/request/x509/x509.go` |
| 6b | Your client verifies the server before it sends a credential | [[03 - Cluster PKI and Certificates]] |
| 7a | The load balancer only forwards. kubeadm puts each node's advertise address into that node's serving certificate, so the direct address is accepted | [[03 - Cluster PKI and Certificates]] |
| 8 | Authentication and RBAC work from memory for a while. Writes and consistent reads need the quorum, and only stale reads are answered. On kubeadm clusters the kubelet restarts the API server after 70 to 85 s, and the new process cannot start without etcd | [[05 - High Availability Control Planes]] |

> [!warning] Row 2a turns into row 2b
> A rejected file does no harm today. The next restart, perhaps during an upgrade at night, reads the same file as its *start* configuration and the API server does not come up. Alert on `apiserver_authentication_config_controller_automatic_reloads_total` with status `failure`, and never leave a rejected file in place. The authorization file behaves in the same way.

### What to read from the matrix

- **E covers every row, and A is the independent second path.** A works from anywhere while the API runs, needs no node login, and leaves a name in the audit log. E is the only way when no API server answers.
- **B is enough for rows 1, 2a, 2c, 4b, 5a and 7a,** and it can be revoked by deleting its binding. Use it first and keep A for rows 3 and 4a.
- **C covers row 6a and proxies.** A load balancer that ends TLS drops client certificates but passes tokens on.
- **The GitOps controller is a seventh way in.** It holds its own ServiceAccount token. If its own binding still exists, reverting a commit repairs the cluster in rows 1 and 3 without any login (my derivation; it does not help in rows 2b, 4a, 5b, 7b and 8).

### Which way in?

```mermaid
flowchart TD
  S["Your normal login fails"] --> Q1{"Does the API endpoint answer at all?"}
  Q1 -- "no" --> Q2{"Does one API server answer directly?"}
  Q2 -- "yes" --> LB["Load balancer: use the direct address"]
  Q2 -- "no" --> NODE["Node shell"]
  Q1 -- "TLS error: expired" --> CERT["Node shell: renew the certificates"]
  Q1 -- "401" --> AUTHN["Login broken: RBAC-bound certificate"]
  Q1 -- "403, User ... cannot ..." --> Q3{"Does the RBAC-bound certificate work?"}
  Q3 -- "yes" --> FIX["Repair bindings with it"]
  Q3 -- "no" --> SUPER["Superuser certificate"]
  Q1 -- "500 on every request" --> SUPER
  Q1 -- "reads work, writes name a webhook or policy" --> ADM["Any administrator: remove the configuration"]
```

## The credential types compared

| | Superuser certificate | RBAC-bound certificate | ServiceAccount token | Static token file | Node shell |
|---|---|---|---|---|---|
| Needs RBAC data | No | Yes | Yes | Only if not in `system:masters` | No |
| Needs etcd content | No | The binding | The ServiceAccount and the binding | No | No |
| Lifetime | Fixed when signed | Fixed when signed | Fixed when issued. At least 10 minutes; the server may shorten it | None | Your SSH rules |
| Revoke only this one | **Impossible** | Not the certificate, but its rights: delete the binding | Delete the ServiceAccount (ends all its tokens) | Edit the file, restart every API server | Remove the SSH key |
| Name in the audit log | The common name you chose | The common name you chose | `system:serviceaccount:<namespace>:<name>` | As in the file | **None** for work on the node |
| Lost when | The CA is rotated | The CA is rotated, or the binding goes | The signing key changes or the object is deleted | The flag is removed | The machine is gone |
| My advice | One, sealed | The first choice for people | For managed clusters and TLS-ending proxies | Do not use. The documentation advises against it in production | Always have it |

> [!warning] A cluster-admin ServiceAccount is easy to borrow
> Whoever may create tokens for it, or may run Pods in its namespace, gets its rights. The default role `edit` allows both. Put an emergency ServiceAccount alone in a namespace where nobody has a role, and prefer to create the binding only when it is needed.

**A node shell on the control plane is more than all of them.** It gives access to the CA key (unless you use external CA mode), to etcd and to the static pod manifests. Whoever has it can sign a new administrator certificate. So the stored certificate adds no power for these people. It adds an *independent path* that works from outside. Protect the node login at least as well as the certificate.

### Stored or signed on demand

| | Stored credential | Signed on demand on a control plane node |
|---|---|---|
| Needs in the emergency | The safe, and network access to the API | Node login, and `ca.key` on the node |
| Lifetime | Months | An hour |
| Risk while nothing happens | A copy can leak unnoticed | None beyond the CA key, which is there anyway |
| Work | Rotation on a calendar | None |
| Fits | On-call people without node access; external CA mode | Small teams that all have node access |

Signing on demand is the better security if everybody who may break the glass also has the node login. Many small clusters need nothing else. Keep a stored credential if the node login could fail together with the cluster.

## Creating the credential

You need the cluster CA key, so this happens on a control plane node, or wherever you keep the key.

### With kubeadm

`kubeadm init` already created one: `/etc/kubernetes/super-admin.conf`, subject `O=system:masters, CN=kubernetes-super-admin`, valid for one year by default, and only on the node where `init` ran. **Documented:** move it to a safe place ([[02 - Building a Cluster with kubeadm]]).

I prefer an own credential for each period, because the name then tells you in the audit log *which* copy was used:

```bash
# On a control plane node. Writes only to the file you name.
umask 077
kubeadm kubeconfig user \
  --config cluster-config.yaml \
  --client-name breakglass-2027q1 \
  --org system:masters \
  --validity-period 2160h > breakglass-2027q1.conf
```

- `--validity-period` is counted from now. The default is one year.
- `--config` takes a file with the ClusterConfiguration. It gives the server address and the certificate directory. **Keep a copy of this file outside the cluster**: the documented way to read it is the ConfigMap `kubeadm-config`, and you cannot read a ConfigMap while you are locked out. If `--config` is missing, kubeadm uses defaults, and the result may name the wrong address.
- `--org breakglass-admins` instead of `system:masters` gives the RBAC-bound variant. It needs this binding, created in advance:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: breakglass-admins
subjects:
  - kind: Group
    name: breakglass-admins
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: cluster-admin
  apiGroup: rbac.authorization.k8s.io
```

If the file `super-admin.conf` is lost, `kubeadm init phase kubeconfig super-admin --config cluster-config.yaml` writes a new one to `/etc/kubernetes` (`# CHANGES STATE` on that node). It does not check an existing file for expiry: a file with the same CA is kept as it is (`createKubeConfigFileIfNotExists` in `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`). To renew an existing file, use `kubeadm certs renew super-admin.conf`. Both renewals and `kubeadm upgrade` only touch the file on the node, never your copy in the safe.

### With standard tools

This works on every self-managed cluster. The certificate needs three things: a common name, the organization, and client authentication as its usage.

```bash
umask 077
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out breakglass.key
openssl req -new -key breakglass.key -subj "/O=system:masters/CN=breakglass-2027q1" -out breakglass.csr
printf 'keyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > client.ext

# Where the CA key is. Writes breakglass.crt and a serial number file beside the CA certificate.
openssl x509 -req -in breakglass.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 90 -sha256 -extfile client.ext -out breakglass.crt
```

I ran these commands with a throwaway CA (OpenSSL 3.5.6), and `openssl verify -purpose sslclient` accepted the result. No API server was involved.

**The certificates API cannot issue this one.** The admission plugin `CertificateSubjectRestriction` rejects a CertificateSigningRequest for the signer `kubernetes.io/kube-apiserver-client` that asks for `system:masters`. For the RBAC-bound variant the API works, with `spec.expirationSeconds` of at least 600 ([[03 - Cluster PKI and Certificates]]).

### A kubeconfig that survives a load balancer

Give the emergency file one entry for each API server beside the normal endpoint:

```yaml
# not-validated: client configuration file, not a served API object
apiVersion: v1
kind: Config
clusters:
  - name: endpoint
    cluster:
      server: https://api.cluster.example.com:6443
      certificate-authority-data: <base64 of ca.crt>
  - name: cp-1-direct
    cluster:
      server: https://192.0.2.11:6443
      certificate-authority-data: <base64 of ca.crt>
users:
  - name: breakglass-2027q1
    user:
      client-certificate-data: <base64 of breakglass.crt>
      client-key-data: <base64 of breakglass.key>
contexts:
  - name: EMERGENCY
    context: {cluster: endpoint, user: breakglass-2027q1}
  - name: EMERGENCY-cp-1
    context: {cluster: cp-1-direct, user: breakglass-2027q1}
current-context: EMERGENCY
```

A loud context name is worth having, because many shells show it in the prompt.

## Lifetime, storage and splitting

### No revocation, and what follows

Kubernetes keeps no list of issued client certificates and checks no revocation list. A certificate stops working only when it expires, or when its CA is removed from the file behind `--client-ca-file`. For an RBAC-bound certificate you can delete the binding. For `system:masters` there is no binding that counts. So a leaked superuser certificate means a **CA rotation**, which touches every component and every kubeconfig ([[03 - Cluster PKI and Certificates]]).

| Question | Consequence |
|---|---|
| How long should it live? | As long as your rotation period plus a reserve. The lifetime is also the longest time a stolen copy works if nobody notices |
| When do I replace it? | On a calendar date, before the end, and after every use |
| What does a CA rotation do to it? | It ends it. When the old CA leaves the trust file, the certificate is refused. When the servers use the new CA, the CA data in the stored file no longer fits. **Reissuing the emergency file is a step of every CA rotation** |
| What does a restore of etcd do to it? | Nothing. A certificate is not stored in etcd. Bindings and ServiceAccounts go back to the state of the backup |

The checklist in the documentation allows leaf certificates up to three years. For a credential that cannot be revoked I suggest much less.

**Rule of thumb:** a lifetime of 90 days, replaced every 60 days. The reserve of 30 days covers one missed date. Why: three months is short enough to be a real limit, and the rotation doubles as a test of the procedure. Test: the replacement was done on time three times in a row. If not, automate it or choose a longer period, because an expired emergency credential is worse than an old one.

### Storage

1. **Encrypt the file.** The page "Authentication Mechanisms" notes that the private key of a client certificate cannot be protected by a password. Encrypt the whole kubeconfig with a tool your team already uses.
2. **Keep it outside the cluster and outside the identity provider it is meant to replace.** A sealed envelope with a USB stick in a safe is a valid choice. So is a password manager with its own login.
3. **Keep the runbook, the cluster configuration file and the addresses of all API servers with it.** Print the runbook.
4. **Note the end date and the fingerprint outside.** Whoever checks the date must not need to open the seal.
5. **Have two copies in two places.** Not more: each copy is a chance to leak.

### Splitting between people

Kubernetes has no "two people must agree" for a certificate. You split what protects it.

| Method | How | Cost |
|---|---|---|
| Two parts | Group 1 holds the encrypted file, group 2 the passphrase | One missing group blocks everything |
| Threshold | The passphrase is divided with a secret sharing scheme (Shamir's method), and any *k* of *n* parts restore it | Needs a tool, and practice |
| One person, loud alarm | One on-call person can open it, and everybody is notified | Relies on the alarm |

Example 2 below calculates how a split changes your chance to get in. For a small team, one person with a loud alarm is often the honest choice.

## Recording and alerting on use

An emergency credential without an alarm is a back door. You need three parts: an audit rule, a query, and the log outside the machine.

### The audit rule

Put these rules **first** in the policy, because the first match decides:

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
omitManagedFields: true
rules:
  - level: Metadata
    users: ["system:apiserver"]
  - level: Metadata
    userGroups: ["system:masters", "breakglass-admins"]
    resources:
      - group: ""
        resources: ["secrets", "configmaps", "serviceaccounts/token"]
      - group: authentication.k8s.io
        resources: ["tokenreviews"]
  - level: Request
    userGroups: ["system:masters", "breakglass-admins"]
  # Your normal rules follow here.
```

I compared each field with `staging/src/k8s.io/apiserver/pkg/apis/audit/v1/types.go`, and the matching with `audit/policy/checker.go`. The reasons for the order:

- **Rule 1.** The API server calls itself as `system:apiserver`, which is also in `system:masters`. Without this rule its own traffic would be recorded with bodies. The level is `Metadata` and not `None` on purpose: someone who signs a certificate with that name must still appear.
- **Rule 2** keeps secret values out of the log.
- **Rule 3** records what was changed, health checks included. Any use is interesting.
- **Do not omit `ResponseStarted`.** A failed login appears only at that stage. An expired emergency certificate gives a 401 without a user name, so rules with `users` or `userGroups` cannot match it. Your general rules must catch it.

A policy change needs a restart of the API server. See [[03 - Events, Audit Logs and Tracing]] for backends and for the danger of a misspelled field.

> [!info] Impersonation takes another path
> `userGroups` matches the *real* caller. An administrator who runs `kubectl --as=x --as-group=system:masters` matches the rules for their own name, and the target stands in `impersonatedUser`. The query below looks at both.

### The query

Save this as `breakglass.jq`:

```text
def emergency: (.groups // []) | any(. == "system:masters" or . == "breakglass-admins");
def cred: .user.extra["authentication.kubernetes.io/credential-id"][0]? // "none";
select((.user | emergency) or ((.impersonatedUser // {}) | emergency))
| select(.user.username != "system:apiserver" or cred != "none")
| [.stageTimestamp, .user.username, cred, (.sourceIPs // [] | last), .verb, .requestURI, .responseStatus.code]
| @tsv
```

```bash
jq -r -f breakglass.jq audit.log
```

The second `select` drops the API server's own requests. These use an internal token without a credential ID, while every client certificate carries one (`staging/src/k8s.io/apiserver/pkg/server/config.go`, `.../authentication/request/x509/x509.go`). I tested the filter on a handmade log file with one line for each case, not on a real log.

The credential ID of a certificate is `X509SHA256=` and the SHA-256 hash of the certificate. Calculate it when you create the certificate, and store it with the end date:

```bash
echo "X509SHA256=$(openssl x509 -in breakglass.crt -outform DER | sha256sum | cut -d' ' -f1)"
```

**Turn the query into an alert** in your log system: any result pages a second person, not only the one on call. If something in your cluster uses the group every day, the first week shows it. Move that component to its own role. Then two more alerts are useful: a known *retired* fingerprint appears, and the credential is due for replacement.

What the audit log does not show: work on the node itself, direct access to etcd, and calls to the kubelet's own API. For the node login, send the login records of the machine to the same place.

## Using it: the procedure

**Before you open the seal**

1. Say what is broken, with the exact error text. Use the flowchart above. A 401 for one person is not an emergency.
2. Try the cheaper ways: a colleague's login, the RBAC-bound certificate, a revert in Git.
3. Tell a second person, and write down the time, the reason and both names. If the matter allows it, the second person stays on the call and reads along.

**During**

4. Work in a separate terminal, on a trusted machine, with the credential in memory instead of on the disk if you can:

```bash
umask 077
export KUBECONFIG=/dev/shm/breakglass-2027q1.conf
kubectl auth whoami
kubectl config current-context
```

5. Save every object before you change it, with `kubectl get ... -o yaml`.
6. Stop what would undo your repair, such as the automatic sync of the one GitOps application concerned.
7. Make the **smallest** change that restores the normal way in. Repair the login, not the application. Then log in normally and do the rest with your own name.
8. Note each command and its time. The audit log will confirm the list.

> [!danger] Do not make the emergency permanent
> Typical leftovers are a ClusterRoleBinding for one's own user, `AlwaysAllow` in the authorization mode, a disabled admission plugin, and a kubeconfig in the home directory. Each one solves the incident and stays for years.

## Closing it

1. **Check that the normal login works for two different people.** Only then continue.
2. **End your sessions.** Close open `exec`, `port-forward` and watch commands, because they outlive a credential. Delete the decrypted file.
3. **Replace the credential.** Decide with this table:

| What happened to the credential | Action |
|---|---|
| Used on a trusted machine, and all copies are deleted | Issue a new one. The old one stays valid until its end date, so alert on its fingerprint |
| RBAC-bound, and you doubt who has a copy | Create a new group name with a new binding, reissue, delete the old binding |
| `system:masters`, and you doubt who has a copy | Rotate the CA. Nothing less ends it |
| ServiceAccount token | Delete the ServiceAccount and create it again |
| `ca.key` may have been copied | Rotate the CA, and treat the cluster as compromised |

4. **Review the audit trail.** Run the query for the time window on the logs of *all* API servers. Compare it with the notes. Explain every line that is not in the notes.
5. **Search for leftovers.** New bindings, new ServiceAccounts and tokens, changed webhook configurations, changed files on the nodes. Compare the files of all control plane nodes.
6. **Reconcile with Git.** Bring every change that should stay into Git, then switch the sync on again and read the difference it reports *before* it applies. Otherwise the tool restores the fault, or your repair exists only in the cluster ([[03 - GitOps and Progressive Delivery]]).
7. **Write it down**, on one page: what failed, which path was used, what changed, what stays open, and what would have made break-glass unnecessary.
8. **Seal the new credential, and test it** with `kubectl auth whoami`. The alarm must go off.

## The drill

Practise in a throwaway cluster that nobody needs, built like the real one. Never inject these faults in production. One person breaks something and says nothing. Another gets only the runbook and the sealed credential.

| Drill | Fault to inject | Passed when |
|---|---|---|
| 1. Login gone | Make the issuer address unreachable from the API servers, then restart one | The person is in with a certificate, and can explain why existing sessions still worked on the other servers |
| 2. Binding gone | Delete the binding of the daily administrators | The binding is restored with the superuser certificate |
| 3. Webhook deadlock | A webhook on all writes with `Fail` and no server behind it | The configuration is found by name, saved and removed |
| 4. Server does not start | A syntax error in a configuration file of one API server, then a restart | The fault is found in the container log on the node |
| 5. Load balancer gone | Block its address | The direct address is used, without looking it up in the cluster |
| 6. Expired credential | Put an expired copy into the safe | The person notices it from the notes, and knows the second path |

Measure three times: until somebody has a working credential, until the normal login works again, and until the alarm was seen. Write down what was missing in the runbook. That list is the result of the drill.

In production, practise the harmless part: open the seal, run `kubectl auth whoami`, see the alarm, and rotate. **Rule of thumb:** do this at each planned rotation. Why: it tests storage, validity, network path and alarm at the same time. Test: ask the person who received the alarm.

## Temporary elevated access in normal work

Good temporary access keeps the glass whole. The idea is called just-in-time access: nobody has administrator rights all day, and everybody can get them for an hour with a reason.

**Kubernetes has no expiry for bindings.** RoleBinding and ClusterRoleBinding have no field for it in v1.38.0 (`staging/src/k8s.io/api/rbac/v1/types.go`), and I found no enhancement proposal for one in the `kubernetes/enhancements` repository. So either the credential ends, or something else deletes the binding.

| Way | What ends it | Weak point |
|---|---|---|
| Group membership with a time limit in the identity provider | The next token no longer has the group | Works until the current token expires |
| Short-lived certificate for an RBAC-bound group | The certificate's end date | Somebody must sign it |
| ServiceAccount token: `kubectl create token oncall -n shop-access --duration=1h` | The token's end date | The audit log shows the account, not the person |
| Binding plus a cleanup job | The job | If the job is down, the right stays |
| Impersonation | Nothing ends it, but each use is explicit | A protection against accidents, not against bad intent |

The first way is the best one if your provider supports it, because Kubernetes needs no change. Keep the token lifetime short ([[02 - Authentication]]).

### A binding with an expiry date

Put the date into an annotation, and let a job delete what is over. The annotation name is invented:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: jane-oncall
  namespace: shop
  annotations:
    access.example.com/expires-at: "2027-01-14T16:00:00Z"
    access.example.com/reason: "INC-1234"
subjects:
  - kind: User
    name: jane@example.com
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: shop-oncall
  apiGroup: rbac.authorization.k8s.io
```

The cleanup, run every few minutes with its own narrow ServiceAccount:

```bash
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
kubectl get rolebindings -A -o json |
  jq -r --arg now "$now" '.items[]
    | select(.metadata.annotations["access.example.com/expires-at"] // "9999" | . < $now)
    | [.metadata.namespace, .metadata.name] | @tsv' |
  while read -r ns name; do
    kubectl delete rolebinding -n "$ns" "$name"   # CHANGES STATE
  done
```

The comparison is a text comparison. It is correct only because all dates have the same form in UTC. A binding without a date or with a malformed one would stay forever, so refuse it at the door:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: oncall-binding-needs-expiry.example.com
spec:
  matchConstraints:
    resourceRules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: ["rbac.authorization.k8s.io"]
        apiVersions: ["v1"]
        resources: ["rolebindings"]
  matchConditions:
    - name: only-oncall-role
      expression: object.roleRef.name == 'shop-oncall'
  validations:
    - expression: >-
        object.metadata.?annotations[?'access.example.com/expires-at'].orValue('')
        .matches('^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$')
      message: A binding to shop-oncall needs an expiry date in UTC.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: oncall-binding-needs-expiry.example.com
spec:
  policyName: oncall-binding-needs-expiry.example.com
  validationActions: ["Deny"]
```

The policy checks the form, not how far away the date is. Let a tool set the date, and give people `bind` only on this one role ([[03 - Authorization and RBAC]]). A deleted binding does not end an open `exec` session or watch.

### Impersonation as a kind of sudo

People work with small rights and add a flag when they mean it: `kubectl --as=oncall --as-group=oncall-admins delete pod web-0 -n shop`. The audit log then records both the person and the borrowed identity, and nobody deletes anything by habit.

*Constrained impersonation* limits this to certain actions. Its feature gate `ConstrainedImpersonation` is **beta and on by default since v1.36**, and still beta in v1.38. It needs one permission for the identity and one for the action:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: may-become-oncall
rules:
  - apiGroups: ["authentication.k8s.io"]
    resources: ["users"]
    resourceNames: ["oncall"]
    verbs: ["impersonate:user-info"]
  - apiGroups: ["authentication.k8s.io"]
    resources: ["groups"]
    resourceNames: ["oncall-admins"]
    verbs: ["impersonate:user-info"]
  - nonResourceURLs: ["/api", "/api/*", "/apis", "/apis/*"]
    verbs: ["impersonate-on:user-info:get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: oncall-may-delete-pods
  namespace: shop
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs:
      - impersonate-on:user-info:get
      - impersonate-on:user-info:list
      - impersonate-on:user-info:watch
      - impersonate-on:user-info:delete
```

Bind the first with a ClusterRoleBinding and the second with a RoleBinding in `shop`, both to the people. The group `oncall-admins` needs its own binding, because the impersonated identity must be allowed too.

Two parts of this example are easy to forget. The API server checks *every* request that carries the impersonation headers, so `kubectl` also needs the action permission for the discovery paths `/api` and `/apis`. A filled discovery cache can hide the gap for hours. And `kubectl delete` waits by listing and watching the object, so `delete` alone is not enough (both derived from `mode.go` and `staging/src/k8s.io/kubectl/pkg/cmd/wait/delete.go`).

Two limits matter here. In this mode the group `system:masters` is always refused (`authorizeGroups` in `staging/src/k8s.io/apiserver/pkg/endpoints/filters/impersonation/mode.go`), so it cannot replace a superuser credential. And if a person also has the old, plain verb `impersonate`, nothing is constrained. The mechanism is in [[02 - Authentication]]. Impersonation needs a working login and working RBAC, so it is never a break-glass path.

### Approval and tools, in outline

An approval flow has four parts: a request with a reason and a duration, a decision by somebody else, a grant that ends by itself, and a record. A pull request that adds a dated binding to Git is already such a flow, if the cleanup also removes it from Git.

| Tool | Version | What it does for this problem |
|---|---|---|
| Vault, Kubernetes secrets engine | Plugin v0.14.1 | Issues ServiceAccount tokens with a time limit, and can create the ServiceAccount, role and binding. It deletes them when the lease ends |
| Argo CD Ephemeral Access extension | v1.2.1 | Adds a person to a role of an Argo CD project for a limited time. Covers access through Argo CD, not `kubectl` |
| Kyverno | v1.20.0 | Deletes any object with the label `cleanup.kyverno.io/ttl` after its time. Its cleanup controller needs the right to delete bindings |
| Your identity provider or cloud | - | Often has time-limited group membership. See its documentation |

None of them belongs in the emergency path: each one is a further system that can be down.

## Recovery recipes

None of these recipes was tested on a cluster. They are built from the documentation and the source, so rehearse them in a drill before you depend on them. Each recipe assumes the procedure above: a second person, notes, and saved objects. On a cluster with several API servers, change **one** node, check it, then go on.

### 1. The identity provider is down

*Check first:* `kubectl --context EMERGENCY auth whoami` works with a certificate, and the login of everybody else fails. From a control plane node, the issuer's discovery address does not answer.

1. Do **not** restart API servers. Running ones still accept tokens that were issued before, and lose that at a restart.
2. Repair the provider or the path to it: DNS, proxy, firewall, its certificate.
3. If it takes hours, create a binding with an end date for people who have another working credential. `# CHANGES STATE`
4. When the provider answers, wait. API servers that were started during the outage try again by themselves every 10 seconds.

*Undo:* delete the temporary binding. `# CHANGES STATE`

### 2. A broken AuthenticationConfiguration

*Check first:* does the API server run? If yes, the new file was rejected (2a) or is valid but wrong (2c). If not, it is 2b.

**The server runs:**

1. Search the API server's log for `failed to load authentication config`, `failed to validate authentication config` or `failed to update authentication config`.
2. If a login *succeeds* with the wrong name, compare the output of `kubectl auth whoami` with the claim mapping.
3. Correct the file. Write a new file beside it and rename it. `# CHANGES STATE` The change is read within a minute. A file that also changes the `anonymous` section is rejected as a whole; that section needs a restart.
4. Check `apiserver_authentication_config_controller_automatic_reloads_total` and the login.

**The server does not start.** On that node:

```bash
sudo crictl ps -a --name kube-apiserver
sudo crictl logs <container-id>
```

5. Read the last lines. They name the file and the field.
6. Copy the broken file away, and restore the last good version. `# CHANGES STATE`
7. The kubelet starts the container again after its backoff, which can be up to 5 minutes. To be faster, run `sudo systemctl restart kubelet` on this node. `# CHANGES STATE` The kubelet keeps the backoff only in memory, and a restart does not stop running containers. Do this only on the node you are repairing: until an API server answers, a restarted kubelet knows only its static pods and restarts no other container that fails ([[01 - The Kubelet - Architecture and the Sync Loop]]). Moving the manifest out and back is not a sure way here: an unchanged file keeps its pod UID, and while the exited container still exists the old backoff continues (derived from `doBackOff` and `GetBackoffKey` in `pkg/kubelet/kuberuntime`).

*Undo:* put the copy back. Never keep copies inside `/etc/kubernetes/manifests`: the kubelet would treat them as pods.

### 3. RBAC bindings deleted or wrong

*Check first:* the error is a 403 of the form `User "..." cannot ...`, and `kubectl auth whoami` shows the name and groups you expect. If the groups are wrong, it is a login problem.

1. Use the superuser certificate. If you have none, sign one for an hour on a control plane node:

```bash
umask 077
sudo kubeadm kubeconfig user --config cluster-config.yaml \
  --client-name breakglass-now --org system:masters --validity-period 1h > /dev/shm/bg.conf
```

2. Look at what is left: `kubectl get clusterrolebindings -o wide`, and `kubectl get clusterrole cluster-admin`.
3. Restore the binding. For kubeadm's administrators:

```bash
# CHANGES STATE
kubectl create clusterrolebinding kubeadm:cluster-admins \
  --clusterrole=cluster-admin --group=kubeadm:cluster-admins
```

4. If the binding exists but names the wrong role, delete it and create it again, because `roleRef` cannot be changed. `# CHANGES STATE`
5. If *default* roles or bindings are missing (`cluster-admin`, `system:*`), restart one API server. `# CHANGES STATE` At each start it creates the missing defaults. It does not know kubeadm's binding or yours.
6. Check with the normal login: `kubectl auth can-i '*' '*'`.

*Undo:* `kubectl delete clusterrolebinding <name>`. `# CHANGES STATE` Then ask the audit log who deleted the binding: search for `delete` on `clusterrolebindings`.

### 4. An authorization webhook fails or denies

*Check first:* requests fail with 500 (the webhook fails) or 403 (it denies), while the superuser certificate works. `apiserver_authorization_webhook_evaluations_total` shows timeouts or errors. Be quick: kubelets, scheduler and controllers can be refused as well, and nodes then become `NotReady`.

1. With the superuser certificate, repair the webhook service if this is a matter of minutes. If it runs in the cluster, its new Pods may need controllers that are refused too. Then continue here.
2. On each control plane node, copy the file behind `--authorization-config` to a safe place.
3. In the file, either set `failurePolicy: NoOpinion`, which helps if the webhook *fails*, or remove the webhook's entry, which also helps if it *denies*. `# CHANGES STATE`
4. Wait up to a minute. The file is reloaded without a restart. The log says `reloaded authz config`. (A webhook configured with the older `--authorization-webhook-*` flags always fails with "no opinion". It can only deny by answering so, and a change needs an edit of the API server's manifest.)
5. Check as a normal user. Then the next node.

*Undo:* restore the saved file on every node. `# CHANGES STATE`

> [!warning] You are switching off a protection
> While the webhook is out, its deny rules do not apply, and everything RBAC allows is allowed. Never repair this with `AlwaysAllow`. Review the audit log for this period.

### 5. Admission refuses everything

*Check first:* reads work and writes fail. The message names the webhook (`failed calling webhook "..."`) or the policy. A name that ends in `.static.k8s.io` comes from a file.

**From the API.** Any administrator can do this:

1. Find the object:

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
kubectl get validatingadmissionpolicybindings,mutatingadmissionpolicybindings
```

2. Save it in a form that can be created again:

```bash
kubectl get validatingwebhookconfiguration policy.example.com -o json |
  jq 'del(.metadata.resourceVersion, .metadata.uid, .metadata.creationTimestamp, .metadata.generation, .metadata.managedFields)' > saved-webhook.json
```

3. Weaken or remove it. For a webhook that does not answer, `Ignore` is enough. The path counts webhooks from 0, so repeat it for each entry:

```bash
# CHANGES STATE
kubectl patch validatingwebhookconfiguration policy.example.com --type=json \
  -p='[{"op":"replace","path":"/webhooks/0/failurePolicy","value":"Ignore"}]'
```

   For a webhook that answers "no" to everything, delete the configuration. `# CHANGES STATE` For a policy, delete its *binding*: a policy without a binding does nothing. `# CHANGES STATE`

4. If the object comes back, a policy engine or a GitOps tool restores it. Stop that tool, and repeat step 3. `# CHANGES STATE`
5. Repair the webhook's server. Test with `Ignore` first.

*Undo:* `kubectl create -f saved-webhook.json` if you deleted the object, or `kubectl replace -f saved-webhook.json` if you only changed it, because `create` refuses an object that exists. `# CHANGES STATE` Then look for objects that were created without the check.

**From a file.** On each control plane node, move the faulty manifest out of the directory named by `staticManifestsDir`. `# CHANGES STATE` The API server notices it within about a minute. If the remaining files are invalid, it keeps the old set and logs why.

**Last resort.** Add `--disable-admission-plugins=ValidatingAdmissionWebhook,MutatingAdmissionWebhook` to the API server on the node. `# CHANGES STATE` It turns off all webhooks, the security ones included. If the flag is already there, extend its list. If `--enable-admission-plugins` names one of the two, take it out there: the API server does not start with a plugin in both lists. Remove the flag as soon as the configuration is repaired.

### 6. Expired certificates

*Check first:* read the dates, not the error alone. `sudo kubeadm certs check-expiration` on each control plane node, and for a server `openssl s_client -connect 192.0.2.11:6443 </dev/null | openssl x509 -noout -dates`.

1. If only your own file expired, take another credential, or sign a new one on the node. Nothing in the cluster is broken.
2. If control plane certificates expired, copy `/etc/kubernetes` to a safe place on the node.
3. Renew. This needs only the CA files, not a running API. Without the API, kubeadm cannot read the cluster's configuration and falls back to its defaults for lifetime, key algorithm and certificate directory, so give it your saved file:

```bash
# CHANGES STATE
sudo kubeadm certs renew all --config cluster-config.yaml
```

4. Restart etcd, API server, controller manager and scheduler by moving their manifests out, waiting 20 seconds, and moving them back. `# CHANGES STATE`
5. Repeat on every control plane node. Then check kubelets, which `kubeadm certs renew` does not cover.
6. Copy the new `admin.conf` to where you use it, and look at your emergency credential: was it created at the same time as the ones that expired?

*Undo:* restore the copy. An expired CA is a different case: renewing leaf certificates does not help. [[03 - Cluster PKI and Certificates]] has the table of symptoms and the CA rotation.

### 7. The load balancer is unreachable

*Check first:* the normal address times out or is refused, and a direct address answers:

```bash
kubectl --context EMERGENCY-cp-1 get --raw='/readyz?verbose'
```

1. If it answers, work through that server. Nothing in the cluster has to change.
2. If the certificate is rejected because the address is not in it, use a name that is: `--tls-server-name=kubernetes.default.svc`. The connection stays verified. Do not switch verification off.
3. Repair the load balancer. Workers use it too, so nodes become `Unknown` while their containers run on ([[05 - High Availability Control Planes]]).

*Undo:* nothing to undo.

### 8. No API server answers

*Check first:* on a control plane node, is the kubelet running, does the container exist, and what is in its log? `systemctl status kubelet`, then `crictl ps -a` and `crictl logs` as in recipe 2.

1. If the kubelet is down, start there: `journalctl -u kubelet`. Without it no static pod starts.
2. If the API server exits after about 20 seconds with an etcd message, go to recipe 9 or to the etcd certificates.
3. If it exits at once, a flag or a file is wrong. Compare the manifest with that of another node and with your saved copy.
4. Restore the last good version. `# CHANGES STATE`
5. When one server is ready, stop and check it before you touch the next.

*Undo:* put the saved manifest back. [[06 - Troubleshooting Clusters and Nodes]] has the full decision tree.

### 9. etcd without a quorum

*Check first:* on a control plane node, ask each member with `etcdctl endpoint health` and list the endpoints by hand.

1. No credential helps. Bring the missing members back: power, disk space, network, certificates. With enough members, the cluster heals by itself.
2. Do **not** run `kubeadm reset`, do not change the membership, and do not restore a backup while old members can still return.
3. Only if the majority is lost for good, follow the restore procedure in [[07 - Backup, Restore and Disaster Recovery]]. `# CHANGES STATE`
4. After a restore, check bindings and ServiceAccounts. They are as old as the backup.

*Undo:* a restore cannot be undone. Copy every data directory first.

## What differs on managed platforms and MicroK8s

On a managed cluster you have no control plane shell and no CA key. Rows 2b, 6b, 7 and 8 become a support case, and the emergency path is an identity in the cloud. All facts below are from the vendors' pages, in the versions used by the platform files of this series.

| | EKS | GKE | AKS | MicroK8s |
|---|---|---|---|---|
| Emergency path | An access entry, managed through the EKS API | An IAM role at the project | The local administrator account | The admin certificate, and root on the node |
| Works if RBAC is broken | Yes, with an access *policy* instead of groups | Yes. RBAC or IAM is enough | Yes. The certificate is a cluster administrator | Yes, `system:masters` |
| `system:masters` for you | Not through access entries: names starting with `system:` are refused | - | Not needed | Yes, from the start |
| Its own dependency | IAM (AWS's identity and access system), in the region | Google identity. The DNS endpoint also needs `container.clusters.connect` | Azure Resource Manager | The node |
| Record | Audit log of the control plane, if you switch it on | Audit logs of the project | Microsoft calls `--admin` access "non-auditable" | You must set up auditing |
| Details | [[01 - EKS - What Differs]] | [[03 - GKE and AKS - What Differs]] | [[03 - GKE and AKS - What Differs]] | [[02 - MicroK8s - What Differs]] |

**EKS.** The access lives outside the cluster, so it can be repaired from outside. Prepare an IAM role that nobody may assume without a second person and that raises an alarm. AWS's best practices guide says that the administrator right can be granted "if needed during an incident, emergency or break glass scenario":

```bash
# CHANGES STATE, both commands
aws eks create-access-entry --cluster-name my-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-breakglass
aws eks associate-access-policy --cluster-name my-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-breakglass \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster
```

Close it with `aws eks delete-access-entry` (`# CHANGES STATE`). This needs the authentication mode `API` or `API_AND_CONFIG_MAP`. In the old mode `CONFIG_MAP`, the way back after a broken `aws-auth` is the IAM principal that created the cluster, so never delete that role without a replacement. For the unlikely loss of IAM in a region, the same guide proposes a ServiceAccount token prepared in advance.

**GKE.** Basic authentication and client certificates are off by default on new clusters. The IP and DNS endpoints differ: the DNS endpoint, the default for clusters created with 1.38 or later, accepts neither client certificates nor ServiceAccount tokens unless you enable them. **A token in your safe may therefore not work at all.** Test it against the endpoint you really have. The normal emergency path is an IAM role on the project for a separate Google identity.

**AKS.** Microsoft documents a break-glass procedure for an outage of Entra ID, its identity service. Production clusters should have local accounts disabled. In the emergency:

```bash
# CHANGES STATE
az aks update --resource-group my-group --name my-cluster --enable-local-accounts
# Writes a kubeconfig on your machine
az aks get-credentials --resource-group my-group --name my-cluster --admin
```

You need the role "Azure Kubernetes Service Contributor" *before* the outage. Afterwards run `az aks update ... --disable-local-accounts` (`# CHANGES STATE`), and rotate the cluster certificates (`# CHANGES STATE`), because a copy of the certificate stays valid until then. If only the administrator group is wrong, the page says to correct the group instead.

**MicroK8s.** The administrator kubeconfig already holds a certificate in `system:masters`, valid for 10 years, and every member of the `microk8s` group can read it. So you do not create an emergency credential here. You reduce the use of the existing one:

- Until you run `microk8s enable rbac`, the authorization mode is `AlwaysAllow`. Every authenticated client is an administrator, and there is nothing to break glass for. Rows 3 and 4 of the matrix cannot happen, but row 5 can.
- With RBAC on, give daily users their own limited identities, and keep `microk8s config` output for emergencies.
- Flags are in `/var/snap/microk8s/current/args/kube-apiserver`, not in a static pod. A repair is an edit and `sudo snap restart microk8s.daemon-kubelite`. `# CHANGES STATE` Logs are in the journal.
- To end a leaked administrator certificate you must replace the CA, and then nodes have to leave and join again.

## Small teams and homelabs

You do not need a safe with two locks. This is the minimum that is worth doing (my selection):

1. **An SSH key to a control plane node** that works without the identity provider and without the cluster's DNS or VPN. A console or a keyboard at the machine counts.
2. **One administrator kubeconfig outside the cluster,** encrypted, with a direct node address in it. Put the end date into your calendar.
3. **A copy of `/etc/kubernetes` and an etcd snapshot,** encrypted, on another machine. Both contain keys to everything.
4. **One printed page:** node addresses, where the files are, and recipes 3, 5 and 6.
5. **A normal, smaller identity for daily work,** so that the administrator file is not the one your tools use by accident.
6. **One test a year.** Disconnect the login system, and get in.

Splitting, approval tools and paging are optional at this size. The dates are not: expired certificates are the lockout that needs no mistake at all, only a cluster that nobody upgraded for a year.

## Worked examples

> [!info] How these examples were built
> All three are illustrative. Example 1 follows the source paths named in the matrix, with invented names. Examples 2 and 3 are arithmetic with stated assumptions.

### Example 1: a binding is deleted on a Friday

A cleanup script deletes all ClusterRoleBindings with a certain label. One of them binds the OIDC group `oidc:platform-admins` to `cluster-admin`. Another is `kubeadm:cluster-admins`.

| Step | What happens |
|---|---|
| 1 | Ana logs in. The API server accepts her token: she is `oidc:ana` in `oidc:platform-admins`. Authentication is fine |
| 2 | She lists nodes. The superuser rule has no opinion, the Node authorizer has none, and RBAC finds no binding. Result: 403, `User "oidc:ana" cannot list resource "nodes"` |
| 3 | On a control plane node she tries `admin.conf`. The group is `kubeadm:cluster-admins`, and its binding is gone too. 403 again |
| 4 | Ben opens the envelope. His request carries the group `system:masters`. The first authorizer allows it, and RBAC is never asked |
| 5 | The audit rule records it at level `Request`. The alert pages Carla |
| 6 | Ben creates the first binding again. The escalation check is skipped for his group. The RBAC authorizer learns of the new object through its watch, normally within a moment |
| 7 | Ana repeats her command, and it works. She restores the second binding under her own name |
| 8 | They replace the credential, and find the author of the deletion in the audit log |

Would a restart of the API server have repaired it? No. It restores the *default* binding `cluster-admin` for the group `system:masters`, which nobody needed. Would the GitOps controller have helped? Yes, if its own binding had no such label.

### Example 2: what a split costs

Assume that each holder can be reached within 15 minutes with a probability of 0.9, independently of the others.

| Scheme | Calculation | Chance to get in within 15 minutes |
|---|---|---|
| 1 person | 0.9 | 90.0% |
| 2 of 2 | 0.9 x 0.9 | 81.0% |
| 2 of 3 | 3 x 0.9^2 x 0.1 + 0.9^3 = 0.243 + 0.729 | 97.2% |
| 3 of 5 | 10 x 0.9^3 x 0.1^2 + 5 x 0.9^4 x 0.1 + 0.9^5 = 0.0729 + 0.3281 + 0.5905 | 99.1% |

"2 of 2" is less available than one person, although it is safer against misuse. "2 of 3" is better at both. The assumption of independence is the weak part: on a public holiday all of them may be away.

### Example 3: choosing the lifetime

Rotation every 60 days, lifetime 90 days.

- **Reserve:** 90 - 60 = 30 days. If one rotation is missed, the credential dies 30 days later, and 30 days *before* the next planned date.
- **Longest silent exposure:** a copy stolen on the first day works for 90 days if nobody notices. With kubeadm's default of one year it would be 365.
- **After a use on day 10:** you replace it at once. The old copy stays valid for another 80 days, and nothing in Kubernetes can shorten that. This is why the alert on its fingerprint matters.

## Good practice

**Documented:**

- After bootstrapping, use `system:masters` only as break-glass ("Security Checklist").
- Move `super-admin.conf` to a safe place, and share neither it nor `admin.conf` ("Creating a cluster with kubeadm").
- Give even administrators least-privilege access for daily work ("Certificate Management with kubeadm").
- Limit who can edit webhook configurations ("Admission Webhook Good Practices").
- On AKS, disable local accounts again after an emergency (Microsoft, "Enable Microsoft Entra ID Authentication for the AKS Control Plane").

**Rule of thumb:**

- **Two independent paths: a certificate and a node login.** Why: the node login can repair everything, and the certificate still works if the node login is lost. Test: walk through the rows and name the path and the person for each.
- **Try the revocable credential first.** Why: an RBAC-bound certificate solves most lockouts and can be ended by deleting its binding. Test: drill 1 and drill 3 pass without the superuser certificate.
- **One name per credential and period.** Why: the audit log then shows which copy was used. Test: find the last test in the log by name.
- **Treat every use as an incident, also a harmless one.** Why: a quiet exception becomes a habit. Test: each alert has a written page.
- **Keep the last good version of every control plane file beside the runbook.** Why: most start failures are repaired by copying a file. Test: compare the saved copies with the nodes.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The credential from the safe gives 401 | It expired, or the CA was rotated without reissuing it | Use the node path. Add the reissue to the rotation procedure and the end date to the monitoring |
| `certificate signed by unknown authority` with the emergency file | Its CA data is from before the rotation | Take the present `ca.crt` from a node |
| `admin.conf` gives 403 on every request | The binding `kubeadm:cluster-admins` is gone | Recipe 3 |
| `kubeadm init phase kubeconfig super-admin` says `Using existing kubeconfig file`, and the file still fails | The phase does not check dates | `kubeadm certs renew super-admin.conf`, or move the old file away first |
| A new user made with `kubeadm kubeconfig user --client-name admin` can do nothing | Without `--org` the certificate has no group, and no binding names this user | Add `--org`, or create a binding |
| The superuser certificate gets a refusal from a webhook or a Pod Security level | Admission applies to everybody | Recipe 5, or change the object |
| The deleted webhook configuration is back after a few seconds | The policy engine or a GitOps tool restores it | Stop that tool first |
| The certificate works directly on the node, but not through the load balancer | The load balancer ends TLS and drops the certificate | Direct address, or a token |
| The repair vanished an hour later | Git still holds the old state | Commit the repair before you switch the sync on |
| Nobody noticed that the credential was used | The rule stands after a rule that already matched, or the log never left the node | Put the rules first. Test the alarm at each rotation |
| A temporary binding from last year still exists | The cleanup job was down, or there was no date | Alert if the job has not run. Require the date by policy |

## Debugging

### Which gate refuses me?

```bash
kubectl auth whoami                      # authentication
kubectl auth can-i list nodes            # authorization
kubectl create configmap probe -n shop --dry-run=server   # admission as well
```

| Result | Gate |
|---|---|
| Timeout, connection refused | Network or process: recipes 7 and 8 |
| `x509: certificate has expired or is not yet valid`, reported by your client | The server's certificate: recipe 6. Check your own clock too |
| 401, `You must be logged in to the server` | Authentication: recipes 1, 2 and 6 |
| 403 with `User "..." cannot ...` | Authorization: recipe 3 |
| 500 on requests of everybody except the superuser | An authorization webhook: recipe 4 |
| Only writes fail, and the message names a webhook or policy | Admission: recipe 5 |
| `etcdserver: request timed out` | etcd: recipe 9 |

### Is the emergency credential still good?

You can answer this without using it. `-checkend` takes seconds, here 30 days:

```bash
openssl x509 -in breakglass.crt -noout -subject -enddate -checkend 2592000
openssl verify -CAfile ca.crt -purpose sslclient breakglass.crt
```

Run the second command with the CA file that the API servers use *today*. If it fails, a CA rotation has passed the credential by.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Making an administrator with kubeadm | "Certificate Management with kubeadm": `kubeadm kubeconfig user --config example.yaml --client-name admin --validity-period 168h` generates "administrator credentials" | Without `--org`, the certificate has the common name `admin` and no organization (`cmd/kubeadm/app/cmd/kubeconfig.go`, `WriteKubeConfigWithClientCert`). It has no rights until a binding names the user `admin` | Do not find this out in an emergency. Use `--org` with a group that is bound, and test the file |

## Checklist

- [ ] For every row of the matrix I can name the path, the place of the credential and a person
- [ ] A superuser certificate and an RBAC-bound one exist, each with its own name and end date
- [ ] The node login works without the identity provider, the VPN and the DNS that run in the cluster
- [ ] The emergency kubeconfig contains direct addresses of the API servers
- [ ] The cluster configuration file, the runbook and the last good control plane files are stored outside the cluster
- [ ] The end date is monitored, and reissuing is a step of every CA rotation
- [ ] The audit rules for the emergency groups stand first, and the log leaves the machine
- [ ] A test use raised an alarm at a second person
- [ ] Rejected reloads of the authentication and authorization files raise an alarm
- [ ] No webhook or static policy blocks the repair without a written way out
- [ ] Temporary bindings carry a date, and something deletes them
- [ ] The last drill is less than a year old, and its findings are fixed
- [ ] On a managed platform: the emergency identity exists, has its role already, and was tested against the real endpoint

## Try it yourself

All exercises need a throwaway cluster that you can afford to break.

1. **Prove the matrix.** Goal: confirm three cells with your own eyes. Create an RBAC-bound and a superuser certificate, and remove the binding of the first. Observe the answer to the same request from both, and what the audit log says about the reason.
2. **Find the exempt kinds.** Goal: see that admission cannot lock its own door. Install a webhook without a server that matches all writes with `Fail`. Observe which kinds of objects you can still create, change and delete.
3. **Use a retired credential.** Goal: test your alarm. Replace the emergency certificate and then use the *old* one. Observe whether it works, and whether you learn of it.
4. **Lose the load balancer.** Goal: test your kubeconfig. Block the normal endpoint. Observe how long it takes you to work through a direct address, and what the worker nodes report meanwhile.

## Sources

Kubernetes documentation (kubernetes.io, source of the site as of 2026-12-27):

- Security Checklist: `/docs/concepts/security/security-checklist/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Hardening Guide - Authentication Mechanisms: `/docs/concepts/security/hardening-guide/authentication-mechanisms/`
- Authorization: `/docs/reference/access-authn-authz/authorization/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- User Impersonation: `/docs/reference/access-authn-authz/user-impersonation/`
- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- Manifest-Based Admission Control: `/docs/reference/access-authn-authz/manifest-admission-control/`
- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- Admission Webhook Good Practices: `/docs/concepts/cluster-administration/admission-webhooks-good-practices/`
- PKI certificates and requirements: `/docs/setup/best-practices/certificates/`
- Creating a cluster with kubeadm: `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`
- Certificate Management with kubeadm: `/docs/tasks/administer-cluster/kubeadm/kubeadm-certs/`
- kubeadm init phase, kubeadm certs, kubeadm kubeconfig: `/docs/reference/setup-tools/kubeadm/`
- Auditing: `/docs/tasks/debug/debug-cluster/audit/`

Enhancement proposals: KEP-4214 (separate super-user kubeconfig in kubeadm), KEP-5284 (Constrained Impersonation), KEP-3221 (Structured Authorization Configuration), KEP-3331 (Structured Authentication Configuration).

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubeapiserver/authorizer/reload.go`, `pkg/kubeapiserver/options/authentication.go`
- `staging/src/k8s.io/apiserver/pkg/authorization/authorizerfactory/builtin.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/filters/authorization.go`
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/generic/webhook.go`, `.../webhook/predicates/rules/rules.go`, `.../policy/generic/plugin.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/filters/impersonation/mode.go`, `staging/src/k8s.io/apiserver/pkg/authentication/request/x509/x509.go`, `staging/src/k8s.io/apiserver/pkg/server/config.go`
- `staging/src/k8s.io/apiserver/pkg/apis/audit/v1/types.go`, `staging/src/k8s.io/apiserver/pkg/audit/policy/checker.go`
- `pkg/registry/rbac/escalation_check.go`, `pkg/registry/rbac/rest/storage_rbac.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`, `staging/src/k8s.io/api/rbac/v1/types.go`
- `plugin/pkg/admission/certificates/subjectrestriction/admission.go`, `pkg/apis/certificates/validation/validation.go`, `pkg/apis/authentication/validation/validation.go`
- `pkg/kubelet/kuberuntime/kuberuntime_manager.go`, `pkg/kubelet/kuberuntime/helpers.go`
- `cmd/kubeadm/app/cmd/kubeconfig.go`, `cmd/kubeadm/app/cmd/certs.go`, `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`, `cmd/kubeadm/app/phases/upgrade/staticpods.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects and vendors:

- AWS: the GitHub repositories `awsdocs/amazon-eks-user-guide` at commit 0b0e5ab (access entries, access policies) and `aws/aws-eks-best-practices` at commit edc514f (`latest/bpg/security/iam.adoc`, `latest/bpg/reliability/controlplane.adoc`), read 2026-12-29
- Google: "Authenticate to the Kubernetes API server", "About access control in GKE" and "About network isolation in GKE" (docs.cloud.google.com/kubernetes-engine), read 2026-12-29
- Microsoft: "Enable Microsoft Entra ID Authentication for the AKS Control Plane" (updated 2026-06-11), "Manage local accounts" and "Cluster authentication concepts in AKS" (learn.microsoft.com/azure/aks), read 2026-12-29
- MicroK8s: as cited in [[02 - MicroK8s - What Differs]]
- The GitHub repositories `hashicorp/vault-plugin-secrets-kubernetes` at tag v0.14.1 and `argoproj-labs/argocd-ephemeral-access` at tag v1.2.1; Vault documentation "Kubernetes secrets engine", read 2026-12-29; Kyverno v1.20 documentation "TTL Cleanup"

## Self-check questions

1. The identity provider has been down for ten minutes. Some colleagues can still work, others cannot. Why, and what must you not do now?
2. Somebody deleted the ClusterRoleBinding `kubeadm:cluster-admins`. Why does `admin.conf` fail while `super-admin.conf` works?
3. A webhook with `failurePolicy: Fail` matches every write and its server is gone. Which credential do you need to repair this, and why is the repair possible at all?
4. In which case does even a certificate in `system:masters` fail to remove an admission policy, and what do you do then?
5. The superuser certificate was opened on a laptop that has since been stolen. What are your options?
6. Why does the audit policy above record `system:apiserver` at `Metadata` instead of `None`?
7. A teammate wants a RoleBinding that ends after two hours. What does Kubernetes offer, and what do you build?
8. You put a ServiceAccount token into the safe for a new GKE cluster. Why must you test it?

> [!success]- Answers
> 1. Tokens that were issued before are checked with cached keys until they expire. New logins fail. Do not restart API servers: a restarted one has no keys and rejects all OIDC tokens until the provider answers.
> 2. `admin.conf` belongs to a group that gets its rights from that binding. `super-admin.conf` belongs to `system:masters`, which the API server allows before it asks RBAC.
> 3. Any identity that may change webhook configurations, for example one with `cluster-admin`. Webhooks and policies from the API are never applied to the six admission configuration kinds, so the deletion passes.
> 4. If the policy comes from a file on the API server and protects these objects, or is itself the problem. It is not an API object. Edit the file on every control plane node.
> 5. Only the expiry or a rotation of the CA ends it. Deleting bindings has no effect. Rotate the CA, and alert on the certificate's fingerprint until the rotation is finished.
> 6. A `None` rule would also hide somebody who signed a certificate with that name. At `Metadata` the request is visible, and the credential ID tells it apart from the server's own requests.
> 7. Bindings have no expiry. Use a credential or group membership that ends by itself, or an annotation with a date, a job that deletes the binding, and a policy that demands the date.
> 8. For clusters created with 1.38 or later the DNS endpoint is the default, and it accepts neither ServiceAccount tokens nor client certificates unless you enable them.

**Next:** [[Kubernetes/07 Internals/_landing]]
