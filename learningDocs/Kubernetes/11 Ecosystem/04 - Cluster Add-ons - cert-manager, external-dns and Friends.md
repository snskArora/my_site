#kubernetes #ecosystem #operations

# Cluster Add-ons - cert-manager, external-dns and Friends

> [!abstract] What you will learn
> - How cert-manager turns one Certificate into a chain of objects, and which controller writes each of them for HTTP-01 and DNS-01.
> - When a certificate is renewed, with the arithmetic for 90, 64, 45 and 6-day certificates, and how many retries fit before it expires.
> - How to distribute private CA certificates without breaking clients on rotation.
> - How external-dns decides that a DNS record is its own, and why an emptied Ingress status can delete a record.
> - What the descheduler, Reloader, the node problem detector and the cluster-proportional autoscaler do, and what each cannot see.
> - What stops working when each add-on is down, and what it blocks for others.
> - How to run add-ons as a set: version tables, upgrade order, webhooks, priority, disruption budgets, API server fairness and ownership.
> - An inventory of what each add-on puts into the cluster.

## Summary

An **add-on** extends a cluster with a function that Kubernetes does not have built in. Most add-ons are ordinary controllers ([[01 - Controllers, Informers and the Reconciliation Loop]]). They read objects, compare, and write to the API or to an outside system. What makes them special is reach: one installation serves every namespace, and many teams notice when it fails.

This chapter covers eight projects, each described at its latest release on 2026-12-28.

| Project | Version | Job in one line | Kubernetes versions it states |
|---|---|---|---|
| cert-manager | v1.22.0 (2026-12-17) | Obtains and renews X.509 certificates | Supported 1.34 to **1.38**, tested 1.34 to 1.37 |
| trust-manager | v0.26.0 (2026-10-27) | Copies CA bundles into namespaces | No table. The chart requires 1.25 or newer |
| cert-manager csi-driver | v0.16.1 (2026-10-23) | Gives each pod its own certificate as a volume | "at least" 1.19 |
| external-dns | v0.24.0 (2026-10-23) | Publishes DNS records for Services, Ingresses and routes | v0.18 and later: 1.21 and newer, no upper limit |
| descheduler | v0.37.0 (2026-10-04) | Evicts pods that would be placed differently today | **1.37 only** in the table |
| Reloader | v1.4.25 (2026-11-20) | Starts a rollout when a ConfigMap or Secret changes | 1.19 or newer |
| node-problem-detector | v1.37.0 (2026-10-14) | Reports node faults as conditions and Events | "any supported kubernetes versions" |
| cluster-proportional-autoscaler | v1.11.0 (2026-08-27) | Sets replicas from the number of nodes and cores | Not stated |

Only cert-manager names Kubernetes 1.38, and it separates *supported* (bugs are fixed) from *tested* (end-to-end tests run). An open-ended statement such as "1.19 or newer" is not a test result.

Three ideas carry the chapter:

1. **A down add-on rarely stops running workloads. It stops change.** Certificates stay valid until they expire. DNS records stay. The damage comes later, or when somebody deploys.
2. **The exception is the admission webhook.** With `failurePolicy: Fail`, a webhook that does not answer blocks writes at once.
3. **An add-on is part of the platform.** It holds wide permissions, needs a named owner, and belongs in every cluster upgrade plan.

metrics-server is an add-on too. It is covered in [[02 - Metrics and Monitoring]].

## cert-manager: the objects and the controllers

TLS (Transport Layer Security) needs a certificate: a signed statement that a public key belongs to a name. A **certificate authority (CA)** signs it. cert-manager automates the request, the proof of ownership, the storage and the renewal. It does not manage the cluster's own certificates, which are the subject of [[03 - Cluster PKI and Certificates]].

### Six kinds

All six are served and stored as `v1`. No other version exists, so there is no conversion webhook.

| Kind | Group | Scope | Written by | Meaning |
|---|---|---|---|---|
| Issuer | `cert-manager.io` | Namespaced | You | A CA, or an account at one, for this namespace |
| ClusterIssuer | `cert-manager.io` | Cluster | You | The same for all namespaces |
| Certificate | `cert-manager.io` | Namespaced | You, or the Ingress and Gateway integration | "This Secret should always hold a valid certificate for these names" |
| CertificateRequest | `cert-manager.io` | Namespaced | cert-manager | One request for one signature. Never reused |
| Order | `acme.cert-manager.io` | Namespaced | cert-manager | One order at an ACME server |
| Challenge | `acme.cert-manager.io` | Namespaced | cert-manager | One proof of control for one name |

A Certificate is the desired state. The last three kinds are records of work in progress. You read them when something is stuck, and you never create them.

### Issuer types

| Type | Who signs | Note |
|---|---|---|
| `acme` | A server that speaks ACME (Automatic Certificate Management Environment, RFC 8555), such as Let's Encrypt | The CA is public, so clients already trust it |
| `ca` | A CA certificate and key in a Secret | Private CA. You must plan rotation and trust |
| `selfSigned` | The certificate's own key | Mainly to create the first CA certificate |
| `vault` | HashiCorp Vault | Moving into a separate project. The built-in one is still the default in v1.22 |
| `venafi` | CyberArk Certificate Manager, formerly Venafi | |
| External | A controller of another project, with its own API group | Reads CertificateRequests that name its kind |

An Issuer can only serve its own namespace. A ClusterIssuer has no namespace, so the Secrets it needs are read from one fixed place, the *cluster resource namespace*. With the Helm chart this is the namespace cert-manager runs in.

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging
spec:
  acme:
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    privateKeySecretRef:
      name: letsencrypt-staging-account
    solvers:
      - http01:
          ingress:
            ingressClassName: public
      - selector:
          dnsZones:
            - internal.example.com
        dns01:
          route53:
            region: eu-central-1
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: web
  namespace: shop
spec:
  secretName: web-tls
  dnsNames:
    - shop.example.com
  issuerRef:
    kind: ClusterIssuer
    name: letsencrypt-staging
```

For each name, cert-manager picks one solver. An exact match in `dnsNames` beats `dnsZones`, and a longer zone beats a shorter one. A solver without a selector is the fallback.

### Three programs

| Deployment | What it does | Replicas |
|---|---|---|
| `cert-manager` (the controller) | All reconcile loops. One leader works, the others wait | 1 by default, 2 recommended |
| `cert-manager-webhook` | Validates cert-manager objects, and records the requester on new CertificateRequests | 1 by default, 3 or more recommended |
| `cert-manager-cainjector` | Copies CA data into the `caBundle` field of webhook configurations, CustomResourceDefinitions (CRDs) and APIServices | 1 by default, 2 recommended |

The controller is not one loop but almost twenty by default. The ones that matter for a Certificate each do one step, and communicate only through objects:

| Loop | Reads | Writes |
|---|---|---|
| `certificates-trigger` | Certificate, its Secret, its last CertificateRequest | Condition `Issuing: True` |
| `certificates-key-manager` | Condition `Issuing` | A temporary Secret with the next private key, `status.nextPrivateKeySecretName` |
| `certificates-request-manager` | The temporary key | A CertificateRequest named `<certificate>-<revision>` |
| `certificaterequests-approver` | New CertificateRequests | Condition `Approved: True` |
| `certificaterequests-issuer-*` | Approved requests, one loop for each issuer type | The signed certificate in `status.certificate`, or an Order |
| `orders` | Orders | Challenges, and the ACME calls for the order |
| `challenges` | Challenges | Solver pods, Services, Ingresses, routes or DNS records |
| `certificates-issuing` | A finished CertificateRequest | The target Secret. Removes `Issuing` |
| `certificates-readiness` | The Secret | Condition `Ready`, `status.notAfter`, `status.renewalTime` |

**Why so many small loops?** Each step can fail and be retried alone, and a restart loses nothing, because the state is in the API. It is the same reasoning as for the built-in controllers.

### Approval

No issuer signs a CertificateRequest before it has the condition `Approved`. In a default installation, cert-manager approves every request for its built-in issuers. The documentation says that this is meant for first use and **not recommended for production**. You can switch the automatic approval off (`disableAutoApproval` in the chart) and run an approver that checks names, durations and key types against rules. approver-policy, of the same project, is one.

Without such rules, everyone who may create a Certificate in any namespace can use every ClusterIssuer. The default `edit` and `admin` roles get this permission, because the chart aggregates its rules into them ([[03 - Authorization and RBAC]]).

## cert-manager: what the Secret contains

The issuing loop applies the Secret named in `spec.secretName` with server-side apply:

| Key | Content |
|---|---|
| `tls.crt` | Your certificate, followed by the intermediate certificates. Never the root on purpose |
| `tls.key` | The private key |
| `ca.crt` | The issuing CA, *only if the issuer reports one*. ACME issuers never do |

The type is `kubernetes.io/tls`, unless the Secret existed before with another type. Annotations such as `cert-manager.io/certificate-name` and `cert-manager.io/issuer-name` record where the content came from. The trigger loop compares them with the Certificate: if they do not match, it issues again.

> [!warning] One Secret, one Certificate
> If two Certificates name the same Secret, each would overwrite the other for ever. cert-manager detects this and lets only one of them issue. The other is checked again every 3 minutes and stays without its own certificate.

Deleting a Certificate does **not** delete its Secret by default. This protects running services, and it leaves private keys behind. The controller flag `--enable-certificate-owner-ref` changes it.

### Private key rotation

`spec.privateKey.rotationPolicy` decides whether a new issuance also gets a new key.

| Value | Behaviour |
|---|---|
| `Always` | A new key for every issuance. **The default since v1.18** |
| `Never` | The key in the Secret is used again. The default before v1.18 |

With `Always`, the new key waits in the temporary Secret until the certificate is signed. Then `tls.crt` and `tls.key` change in one write, so a reader of the Secret never sees a pair that does not match.

The default matters for incident response. With `Never`, renewing after a leak gives you a new certificate for the leaked key.

> [!warning] v1.22 changed the default ECDSA curve
> `algorithm: ECDSA` without `size` now creates P-384 keys instead of P-256. Existing certificates stay as they are until their next issuance. If your CA or an approval policy accepts only P-256, that renewal fails, weeks after the upgrade. Set `size: 256` to stay. The upgrade notes also explain why a rollback should go to v1.21.4 or later.

## cert-manager: when a certificate is renewed

cert-manager computes the renewal time from the certificate it *received*, not from what you asked for. `L` is its lifetime, `notAfter - notBefore`.

| You set | Renewal time |
|---|---|
| Nothing | `notAfter - L/3`, so after two thirds of the lifetime |
| `spec.renewBefore: d` | `notAfter - d`, if `d` is shorter than `L`. Otherwise the default |
| `spec.renewBeforePercentage: p` | `notAfter - L × p/100` |

Limits: `duration` is at least 1 hour (default 2160h, which is 90 days), and the effective `renewBefore` at least 5 minutes. The two fields use Go durations, so write `720h`. `30d` is not valid.

**Prefer the default or the percentage.** A fixed `renewBefore` was chosen for a certain lifetime, and public lifetimes are shrinking. Let's Encrypt announced on 2025-12-02:

| From | Default profile `classic` | Validity |
|---|---|---|
| Now (read 2026-12-28) | 90 days | |
| 2027-02-10 | 64 days | Validated names can be reused for 10 days instead of 30 |
| 2028-02-16 | 45 days | Reuse for 7 hours |

The opt-in profile `tlsserver` already issues 45-day certificates, and `shortlived` issues 160-hour ones. Profiles are chosen with `spec.acme.profile` in the Issuer.

### Renewal windows and ARI

`spec.renewal` restricts *when* renewal may happen. `policy: RenewBefore` with `windows` (a cron expression, a time zone and a `windowDuration`) moves the renewal to the next window after the computed time. If no window opens before expiry, cert-manager reports `WindowError`, sets `Ready: False`, and renews at the computed time anyway. `policy: Disabled` turns automatic renewal off, for example for an offline root.

ARI (ACME Renewal Information, RFC 9773) lets the CA say when to renew, for example early because of a mass revocation. In v1.22 it is alpha and off (feature gate `ACMEUseARI`).

### When issuance fails

A failed issuance sets `Issuing: False`, raises `status.failedIssuanceAttempts` and records `status.lastFailureTime`. The next try waits:

```text
wait = min(1h × 2^(attempts - 1), 32h)     1, 2, 4, 8, 16, 32, 32, ... hours
```

The certificate in the Secret stays in use all that time. A change to the Certificate that makes the failed request obsolete skips the wait. So does `cmctl renew`, which sets the `Issuing` condition by hand (cmctl is the project's command-line tool).

What else triggers a new issuance: the Secret is missing or incomplete, key and certificate do not match, the issuer changed, or the names, usages, duration or key settings no longer match the last request.

## ACME step by step

ACME separates the *order* (I want a certificate for these names) from the *authorization* of each name (prove that you control it). A **challenge** is one way to prove it.

| | HTTP-01 | DNS-01 |
|---|---|---|
| Proof | A file at `http://<name>/.well-known/acme-challenge/<token>` | A TXT record at `_acme-challenge.<name>` |
| Needs | The name resolves to your cluster, and port 80 is reachable from the internet | An API for the DNS zone, and credentials for it |
| Wildcards such as `*.example.com` | No | Yes |
| Works for internal services | No | Yes, only the DNS zone must be public |
| Main risk | A redirect, firewall or policy in the way of port 80 | The credentials can change your DNS |

### The common part

```mermaid
sequenceDiagram
  participant T as "trigger loop"
  participant K as "key manager"
  participant R as "request manager"
  participant A as "approver"
  participant I as "ACME issuer loop"
  participant O as "orders loop"
  participant L as "ACME server"
  participant C as "challenges loop"
  participant S as "issuing loop"
  T->>T: "Certificate web: Issuing=True"
  K->>K: "create temporary Secret web-xxxxx with a new key"
  R->>R: "create CertificateRequest web-1"
  A->>A: "web-1: Approved=True"
  I->>I: "create Order, web-1 is Pending"
  O->>L: "new order for shop.example.com"
  L-->>O: "authorization, with http-01 and dns-01 offered"
  O->>O: "pick a solver, create one Challenge for each name"
  C->>L: "after presenting: please validate"
  L-->>C: "valid"
  O->>L: "finalize with the signing request"
  L-->>O: "certificate chain"
  O->>O: "store it in Order status, delete the Challenges"
  I->>I: "copy it to web-1: Ready=True, Issued"
  S->>S: "apply Secret web-tls, remove Issuing, revision 1"
  K->>K: "delete the temporary Secret"
```

A scheduler inside cert-manager decides which Challenges run. At most 60 run at once (`--max-concurrent-challenges`), and never two of the same type for the same name.

### HTTP-01: what is created

For a scheduled Challenge the `challenges` loop adds a finalizer and then creates, **in the namespace of the Certificate**:

1. a pod `cm-acme-http-solver-...` that answers with the expected key,
2. a Service in front of it, of type `NodePort` unless you set `serviceType: ClusterIP`,
3. an Ingress for the host with that exact path, or an HTTPRoute.

Then it tests itself. It requests the public URL and needs five good answers, two seconds apart. Only then does it ask the ACME server to validate. If the self-check fails, it tries again after 10 seconds, without a limit.

**Why a self-check?** A failed validation costs something at the CA: Let's Encrypt allows 5 failures for each name, account and hour. A failed self-check costs nothing.

When the Challenge is finished, the loop removes what it created and then the finalizer. An HTTPRoute belongs to the Challenge and is garbage collected with it.

> [!warning] A self-check that never passes is not a failure
> The Challenge stays pending, so no failure is recorded and no backoff starts (derived from `pkg/controller/acmechallenges/sync.go`). The Certificate shows `Issuing: True` and nothing else happens. The usual causes are a split-horizon DNS, a load balancer that cannot be reached from inside, or a network policy. Since v1.21 the solver field `waitInsteadOfSelfCheck` replaces the check with a fixed delay for such networks.

### DNS-01: what is created

No Kubernetes objects are created besides the Challenge. The loop calls the API of the DNS provider and adds a TXT record at `_acme-challenge.shop.example.com`. To find the zone, it queries DNS.

The self-check asks the *authoritative* name servers of the zone for the record. After it finds the record, it waits another 60 seconds and then asks the ACME server to validate (derived from `pkg/issuer/acme/dns/dns.go`). So DNS-01 never takes less than a minute.

Built-in providers are Akamai, Azure DNS, Cloudflare, DigitalOcean, Google Cloud DNS, Route 53, ACME-DNS and RFC 2136 servers. Others come as external webhooks, which are community projects that see your DNS credentials.

**Limit the credentials.** With a CNAME record you can move only the challenge name to a separate zone: `_acme-challenge.shop.example.com` points to a name in `acme.example.net`, and the solver has `cnameStrategy: Follow`. cert-manager then needs write access to that zone only. In v1.22 the CNAME must exist explicitly. One that comes from a wildcard record is no longer followed.

### Rate limits of a public CA

> [!warning] Limits that a cluster can reach by accident
> From the Let's Encrypt documentation, last updated 2026-08-05, read 2026-12-28. Check the page before you rely on the numbers.
>
> | Limit | Value | Refill |
> |---|---|---|
> | Certificates for the **exact same set** of names | 5 in 7 days | 1 every 34 hours |
> | Certificates for one registered domain | 50 in 7 days | 1 every 202 minutes |
> | New orders for one account | 300 in 3 hours | 1 every 36 seconds |
> | Failed validations for one name and account | 5 in 1 hour | 1 every 12 minutes |
>
> A hit limit cannot be reset, and revoking does not help. Renewals of the same set of names are exempt from the second and third limit, but **not** from the first one.

Three ways to use up the first limit: deleting the Secret again and again to "fix" a problem, recreating a cluster several times a week without restoring its Secrets, and two clusters that both request the same names. Use the staging server for tests. It has its own, much higher limits, and clients do not trust its certificates.

## Ingress and Gateway integration

Most Certificates are not written by hand.

**Ingress.** This works by default. The annotation `cert-manager.io/cluster-issuer` or `cert-manager.io/issuer` on an Ingress makes cert-manager create one Certificate for each entry in `spec.tls`. It is named after `secretName`, and its names come from `hosts`. The Certificate belongs to the Ingress and is deleted with it. More on the resource itself in [[08 - Ingress]].

**Gateway.** The same annotations work on a Gateway, but the support **must be switched on**, and the Gateway API CRDs must exist before the controller starts:

```yaml
config:
  gatewayAPI:
    enabled: true
```

A listener gets a Certificate only if it has a `hostname`, `tls.mode: Terminate` and a Secret reference in the Gateway's own namespace. All other listeners are skipped.

**ListenerSet** support is alpha in v1.22 and off. It needs the feature gate `ListenerSets` *and* `gatewayAPI.enableListenerSet: true`. A ListenerSet lets a team add listeners to a shared Gateway ([[09 - The Gateway API]]). Without this support, the team that owns the Gateway must also manage its certificates.

Do not edit a Certificate that an annotation created. The integration writes it again. Change the annotation.

## The webhook and cainjector

The webhook validates more than a schema can: for example, that an Issuer has exactly one type. Both of its configurations use `failurePolicy: Fail` and a timeout of 30 seconds.

What it matches decides what an outage blocks:

| Request | Webhook called? | During an outage |
|---|---|---|
| Create or update of any `cert-manager.io` or `acme.cert-manager.io` object | Yes | Fails |
| Status updates of these objects, by cert-manager itself | Yes, the rule is `*/*` with all subresources | Fails. **So renewals stop too** |
| Removing a finalizer from a Challenge | Yes, it is an update | Fails, so a deletion hangs |
| Reading | No. Admission never sees reads | Works |
| Pods, Secrets, Ingresses, Deployments | No | Works |

The API server needs to trust the webhook's own certificate, and here cert-manager cannot use itself. The webhook creates a CA in the Secret `cert-manager-webhook-ca` (valid 365 days, renewed after two thirds) and signs its serving certificate with it (7 days). cainjector copies the CA into `caBundle`.

This explains two symptoms. Shortly after an installation, requests fail for some seconds, because cainjector has not filled `caBundle` yet. And if cainjector is broken for months, everything works until the webhook's CA is renewed.

You can use cainjector for your own webhooks. Annotate the configuration with `cert-manager.io/inject-ca-from: <namespace>/<certificate>`. trust-manager and many operators depend on this, so a missing cainjector can break webhooks of *other* projects.

## Trust: distributing CA certificates

A public certificate works because clients already have the root. With a private CA, every client needs yours. The obvious idea, mounting `ca.crt` from the server's Secret, is wrong for two reasons that the documentation gives. The Secret also contains the server's private key. And when the CA changes, `ca.crt` changes with it, while other servers still use certificates from the old CA.

**trust-manager** solves the distribution. Its one kind, the cluster-scoped **Bundle** (`trust.cert-manager.io/v1alpha1`), lists sources and one target. The controller joins the sources and writes the result into a ConfigMap with the Bundle's name in every matching namespace.

```yaml
apiVersion: trust.cert-manager.io/v1alpha1
kind: Bundle
metadata:
  name: example-roots
spec:
  sources:
    - useDefaultCAs: true
    - configMap:
        name: private-roots
        key: roots.pem
  target:
    configMap:
      key: ca-bundle.pem
    namespaceSelector:
      matchLabels:
        trust: example
```

Facts to know:

- Sources are read only from the *trust namespace*, by default `cert-manager`. Whoever can write there decides what the whole cluster trusts.
- An empty `namespaceSelector` means all namespaces. The documentation announces that this will change.
- If a source is missing, the Bundle gets `Synced: False` with reason `SourceNotFound`, and the existing targets are left alone.
- Secrets as targets are off by default, because they need far wider permissions.
- `useDefaultCAs` uses a package image of public roots. **It must be updated like any `ca-certificates` package.** Chart v0.26.0 removed roots that were distrusted after a compromise. The v0.25.0 chart and older ones still install them.

> [!warning] Do not point a Bundle at a Secret that cert-manager renews
> When the root is replaced, the bundle would drop the old root at once, and all certificates that it signed fail. Copy the root into its own ConfigMap instead. To rotate: add the new root next to the old one, wait until all clients have it, issue new certificates, and only then remove the old root.

A running program must also *read* the changed file. A mounted ConfigMap is updated in the pod after some delay, but not with `subPath`, and not in environment variables ([[09 - ConfigMaps, Secrets and the Downward API]]).

### The CSI driver in outline

CSI is the Container Storage Interface ([[03 - CSI and How Storage Drivers Work]]). The cert-manager **csi-driver** is a privileged DaemonSet. A pod declares an inline volume with the driver `csi.cert-manager.io` and attributes such as `csi.cert-manager.io/issuer-name`. The driver on the node creates the key, sends a CertificateRequest, and mounts the result. No Secret exists, and each replica has its own certificate, which disappears with the pod.

The price: the pod cannot start until the certificate is issued. So cert-manager, its webhook and the issuer become part of every pod start. Use it with a private CA only. The documentation advises against public CAs because of their rate limits.

## external-dns

external-dns reads objects in the cluster and makes a DNS provider agree with them. It is not a DNS server. Names inside the cluster are the job of CoreDNS ([[07 - Cluster DNS and Service Discovery]]).

### One synchronization

It is a single process with one loop. Every `--interval` (1 minute by default) it does this:

1. Read all records of the zones from the provider, together with the ownership data (the *registry*).
2. Read the wanted records from the cluster (the *sources*).
3. Compare both and make a plan: create, update, delete.
4. Drop from the plan what the *policy* forbids.
5. Drop updates and deletions of records that this instance does not own.
6. Send the rest to the provider.

With `--events`, a change in a source starts the loop earlier, at most every 5 seconds. A temporary provider error is counted, and the loop goes on. Another error ends the process, and the kubelet restarts it.

### Sources and targets

A source gives a *name* and a *target*.

| Source | Name from | Target from |
|---|---|---|
| `service` | Annotation `external-dns.kubernetes.io/hostname` | `status.loadBalancer.ingress` for type `LoadBalancer`. Pod or node addresses for other types |
| `ingress` | `spec.rules[].host`, `spec.tls[].hosts` and the annotation | `status.loadBalancer.ingress` |
| `gateway-httproute` and other route kinds | `hostnames` of the route, or the listener | The address of the Gateway |
| `crd` | The kind DNSEndpoint (`externaldns.k8s.io/v1alpha1`) | The object itself |

The annotation `external-dns.kubernetes.io/target` replaces the target. For routes it belongs on the Gateway, all other annotations on the route.

> [!warning] The annotation prefix changed in v0.22
> The prefix is now `external-dns.kubernetes.io/`. The old `external-dns.alpha.kubernetes.io/` is ignored by default. An upgrade with `--policy=sync` and old annotations would delete the records. The flag `--enable-legacy-annotation-prefix` (since v0.23) reads both during a migration.

Providers are the other side: Route 53, Google Cloud DNS, Azure DNS, Cloudflare and others are built in. Unmaintained ones were removed in recent releases, and webhook providers replace them.

### Ownership: the registry

A DNS zone usually also contains records that people or other clusters made. A record in DNS has no field for an owner, so external-dns stores this information somewhere else. The default registry `txt` writes a second record:

```text
shop.example.com.     A     203.0.113.50
a-shop.example.com.   TXT   "heritage=external-dns,external-dns/owner=prod-eu,external-dns/resource=ingress/shop/web"
```

The name starts with the record type. The owner is the value of `--txt-owner-id`.

What follows from this:

- A record without a TXT partner belongs to nobody. external-dns will not change it, and **it will not take it over** either.
- A second instance with another owner ID skips the record. By default it does so silently. The message is only visible with `--log-level=debug`.
- Two clusters with the *same* owner ID on one zone delete each other's records, because each sees records that it "owns" and that no object in its cluster wants. The default ID is `default`, so this happens to people who never set it.
- If you change the prefix or the owner ID, the instance loses its old records. It neither updates nor deletes them.
- For a record at the top of a zone, such as `example.com`, the TXT name would be `a-example.com`, which is outside the zone. The documentation recommends a prefix like `reg-%{record_type}.` for this case, chosen before the first run.

Other registries: `dynamodb`, `aws-sd`, `crd` (alpha, ownership in DNSRecord objects in the cluster), and `noop`, which has no ownership at all.

### Policies

| `--policy` | Creates | Updates | Deletes | Use |
|---|---|---|---|---|
| `sync` | Yes | Yes | Yes | DNS follows the cluster exactly |
| `upsert-only` | Yes | Yes | No | Safer start. Old records stay until someone removes them |
| `create-only` | Yes | No | No | Rare |

Since v0.22 the flag is **required** and has no default. This was decided together with the new annotation prefix, to avoid unwanted deletions.

### When a status is emptied

The target of an Ingress is its status, which the Ingress controller writes. Some controllers empty this field when they shut down, among them the retired ingress-nginx ([[08 - Ingress]]). Then this happens:

1. `status.loadBalancer.ingress` becomes empty. The Ingress still exists.
2. At the next synchronization the source has a host name but no target. It produces no record.
3. The plan contains the old record and nothing that wants it: a deletion.
4. With `sync`, the record is deleted. With `upsert-only`, it stays and points to the old address.

external-dns works as designed. An empty status and a deleted Ingress look the same to it. For a migration between Ingress controllers, switch to `upsert-only` first or set the `target` annotation, and watch one full synchronization with `--dry-run`. The same applies to a Service of type `LoadBalancer` whose status is lost.

### When it is down

Existing records stay. New names do not appear, and changed addresses are not published. The dangerous case is a replaced load balancer: DNS points to an address that may soon belong to somebody else.

Run exactly **one** replica of each instance. v0.24.0 has no leader election, and its chart uses the `Recreate` strategy. For more capacity, run several instances with separate zones and owner IDs.

The filter flags `--domain-filter` and `--zone-id-filter` express intent. **The credentials are the boundary**, as the documentation says: limit the cloud role to the zones it should manage. And everyone who may create an Ingress can ask for any name in these zones, so use an admission policy to restrict host names ([[05 - Admission Control, Webhooks and CEL Policies]]).

## The descheduler

[[04 - Priority and Preemption]] introduces the descheduler: the scheduler never moves a pod, so another program must evict it. Here is how to configure it.

### Plugins at v0.37.0

| Plugin | Type | Evicts |
|---|---|---|
| `RemoveDuplicates` | Balance | Extra pods of the same owner on one node |
| `LowNodeUtilization` | Balance | Pods from over-used nodes, if under-used ones exist |
| `HighNodeUtilization` | Balance | Pods from nearly empty nodes, to free them. Needs the scheduler's `MostAllocated` scoring |
| `RemovePodsViolatingTopologySpreadConstraint` | Balance | The fewest pods that restore `maxSkew`. By default only for hard constraints |
| `RemovePodsViolatingInterPodAntiAffinity` | Deschedule | Pods that break an anti-affinity rule |
| `RemovePodsViolatingNodeAffinity` | Deschedule | Pods whose node no longer matches |
| `RemovePodsViolatingNodeTaints` | Deschedule | Pods that do not tolerate a `NoSchedule` taint added later |
| `RemovePodsHavingTooManyRestarts` | Deschedule | Pods above a number of restarts |
| `PodLifeTime` | Deschedule | Pods by age, state or condition |
| `RemoveFailedPods` | Deschedule | Failed pods |

"Utilization" means **requests** divided by allocatable capacity, like in the scheduler. Measured usage is used only if you configure a metrics provider.

The plugin `DefaultEvictor` protects pods. By default these are never evicted: critical pods (priority of `system-cluster-critical` or higher), DaemonSet pods, static and bare pods, and pods with local storage. `nodeFit: true` additionally requires that another node could take the pod. It is off by default. *Rule of thumb*: turn it on, because an eviction without a destination only creates a pending pod.

### Eviction and budgets

The descheduler creates `pods/eviction` objects. The API server checks the PodDisruptionBudgets (PDBs) and refuses with 429 if one would be violated ([[10 - Disruptions, Eviction and Graceful Shutdown]]). Its role has no permission to delete pods: v0.37.0 removed it as unnecessary.

A budget only helps the workloads that have one. Without it, all replicas of a Deployment can be evicted in one run. So set limits:

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
maxNoOfPodsToEvictPerNode: 2
maxNoOfPodsToEvictPerNamespace: 5
maxNoOfPodsToEvictTotal: 20
profiles:
  - name: default
    pluginConfig:
      - name: DefaultEvictor
        args:
          nodeFit: true
          minReplicas: 2
          podProtections:
            extraEnabled:
              - PodsWithPVC
      - name: RemovePodsViolatingTopologySpreadConstraint
        args:
          constraints:
            - DoNotSchedule
    plugins:
      balance:
        enabled:
          - RemovePodsViolatingTopologySpreadConstraint
```

This is a configuration file in a ConfigMap, not an API object. The Helm chart's defaults are more active than many people expect: a CronJob **every 2 minutes** with seven plugins and no eviction limits. Pods with local storage are no longer protected, while pods with volume claims are.

Do not combine `LowNodeUtilization` with a node autoscaler that consolidates. One spreads the pods, the other packs them ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

**When it is down**, nothing breaks. The placement slowly becomes worse.

## Reloader

A container reads environment variables once, at its start. Many programs also read their configuration files only once. So a changed ConfigMap or Secret has no effect until someone restarts the pods. Reloader does that. The name-hash method of [[01 - Kustomize]] solves the same problem without a controller, because every change gives a new name and therefore a new Pod template.

### How it triggers a rollout

1. Reloader watches all ConfigMaps and Secrets. On an update it compares a hash of the **data** before and after. A change of labels or annotations does nothing.
2. It lists the workloads of the namespace and looks for its annotations. `reloader.stakater.com/auto: "true"` on the workload means "any ConfigMap or Secret that my Pod template uses". `secret.reloader.stakater.com/reload: "web-tls"` names one.
3. It patches the Pod template. The default strategy `env-vars` adds an environment variable such as `STAKATER_WEB_TLS_SECRET` with the hash. The strategy `annotations` adds `reloader.stakater.com/last-reloaded-from` instead, and is the recommended one with GitOps tools.
4. A changed template is a normal rollout. The Deployment controller does the rest ([[04 - ReplicaSets and Deployments]]).

For a CronJob it creates a Job **immediately**, and it deletes and recreates an annotated Job. If that is not safe to run at any time, exclude them with `--ignored-workload-types=jobs,cronjobs`.

### What it cannot see

- **Changes while it is not running.** After a restart it starts from the state it finds. A Secret that changed in between causes no rollout (derived from `internal/pkg/controller/controller.go`).
- **Content outside of Secrets and ConfigMaps**: files from an image, a remote configuration service, or a secret store. Support for the Secrets Store CSI Driver exists but is off by default.
- **Use through a custom resource.** If an operator reads the Secret and the Pod template does not mention it, `auto` finds nothing.
- **Whether the new content is good.** It restarts everything that uses a shared ConfigMap. A bad value is stopped only by readiness probes and `maxUnavailable`.
- **Creation and deletion** of a ConfigMap or Secret, by default.

Reloader can read **every Secret** in the cluster and change every Deployment. The chart value `watchGlobally: false` limits its permissions to its own namespace and those listed in `namespaces`. A namespace selector limits only what it reacts to, not what it may read. The `master` branch is in feature freeze, and new features go to a version 2.

## Node problem detector

[[05 - Node Lifecycle, Heartbeats and Failure Handling]] describes the detector's place in failure handling. This section adds the details that you need to operate it.

It runs as a privileged DaemonSet, reads the kernel log and runs checks. It has two ways to report:

| Rule type | Result | Meant for | Example from `kernel-monitor.json` |
|---|---|---|---|
| `temporary` | An Event on the Node | Something happened | `OOMKilling`, `TaskHung`, `Ext4Error` |
| `permanent` | A condition in `status.conditions` | The node *is* in this state | `KernelDeadlock`, `XfsShutdown` |

The difference matters for automation. An Event is gone after about an hour, and nobody can ask "which nodes have this problem now?". A condition stays until the detector changes it. For a log rule that usually means until the detector restarts, because the log contains no line that says "the deadlock is over". Custom checks run again and again (every 10 seconds in the health-checker example) and can also report recovery.

Changes reach the API within about a second. The permissions are small and come from the built-in ClusterRole `system:node-problem-detector`: read Nodes, patch `nodes/status`, write Events.

**Conditions create no taints by themselves.** The node lifecycle controller translates only five built-in condition types: `Ready`, `MemoryPressure`, `DiskPressure`, `PIDPressure` and `NetworkUnavailable`. With `KernelDeadlock: True` the scheduler still uses the node. Something else must act: an alert with a person, a remedy controller, or node repair of a cloud provider.

> [!warning] The example health checker repairs
> `health-checker-kubelet.json` contains `--enable-repair=true`, which restarts an unhealthy kubelet. Decide on this consciously before you copy the file.

The manifests in the repository still name the image v0.8.19 at tag v1.37.0, so set the image version yourself. **When it is down** on a node, its last conditions stay as they are. A dead detector looks like a healthy node.

## Cluster-proportional autoscaler

It sets the replicas of a Deployment from the *size of the cluster*, not from load. CoreDNS is the classic target, and [[07 - Cluster DNS and Service Discovery]] explains why size is a good signal there. Here are both modes in full.

A ConfigMap holds the parameters. Every 10 seconds the autoscaler reads it, counts nodes and cores, and updates the target's `scale` subresource if the number differs.

### Linear mode

```text
fromCores = ceil(cores / coresPerReplica)
fromNodes = ceil(nodes / nodesPerReplica)
replicas  = max(fromCores, fromNodes), then limited to max and min
```

The documentation of Kubernetes uses these parameters for DNS:

```yaml
linear: |-
  {
    "coresPerReplica": 256,
    "nodesPerReplica": 16,
    "preventSinglePointFailure": true,
    "includeUnschedulableNodes": true
  }
```

`preventSinglePointFailure` gives at least 2 replicas once there is more than one node. `cores` is the sum of the *allocatable* CPU, rounded up.

### Ladder mode

Two step functions, one for cores and one for nodes. The larger result wins:

```yaml
ladder: |-
  {
    "coresToReplicas": [[1, 1], [64, 3], [512, 5], [1024, 7]],
    "nodesToReplicas": [[1, 1], [2, 2]]
  }
```

A step is valid *from* its first number on: 511 cores give 3 replicas, 512 give 5. Below the first step, the first step is used. Only ladder mode can return 0, for a feature that a small cluster does not need.

### What to watch

**`includeUnschedulableNodes` is `false` by default.** Then cordoned nodes do not count. In v1.11.0, nodes that are not `Ready` do not count either. So during a node upgrade or the loss of a zone, the autoscaler *removes* replicas at the worst time. Set it to `true` for DNS.

Never let a HorizontalPodAutoscaler work on the same Deployment. And do not set `replicas` for the target in Git: both would write it for ever.

**When it is down**, the number of replicas stays. The cluster grows, and DNS becomes slowly overloaded.

## Operating add-ons as a set

One add-on is a program. Eight are a platform layer with its own dependencies.

### What a down add-on blocks

| Add-on down | At once | After hours or days |
|---|---|---|
| cert-manager controller | No new certificates | The first certificates expire. For 90-day ones with default settings that starts about 30 days after the outage |
| cert-manager webhook | All writes to its objects fail, renewals included. Pods and Ingresses are unaffected | As above |
| cainjector | New webhooks have no CA | Webhooks fail when their CA rotates |
| trust-manager | Writes to Bundles fail (its webhook also uses `Fail`). New namespaces get no bundle | Old roots stay |
| csi-driver, on one node | Pods with its volumes cannot start there | Certificates of running pods are not renewed |
| external-dns | New names are missing | Changed addresses are wrong |
| descheduler | Nothing | Uneven placement |
| Reloader | Changes have no effect, **also later**, because missed changes are not repeated | A renewed certificate is not loaded and expires inside the running process |
| node-problem-detector | No new reports | Faults stay invisible |
| cluster-proportional-autoscaler | Nothing | Too few replicas after growth |

The Reloader row hides a chain worth noticing: cert-manager renews, the kubelet updates the file, and the program still serves the old certificate from memory. **Monitor the certificate that clients see**, not only the Secret.

### Webhooks

For every webhook in the cluster, know three things: what it matches, its `failurePolicy`, and where it runs. The documentation of Kubernetes has a page of good practices for this. The essential ones for add-ons:

- A webhook that matches only its own API group (cert-manager, trust-manager) blocks only its own users. One that matches Pods with `Fail`, such as some policy engines, can block the recovery of the whole cluster, including its own pods.
- Exclude `kube-system` and the add-on's own namespace from broad webhooks.
- Run at least two replicas on different nodes for each `Fail` webhook.
- The API server must reach the pods. Private control planes, custom network plugins and default-deny policies are the usual obstacles.

[[05 - Admission Control, Webhooks and CEL Policies]] has the mechanics, including the 34-second limit of a request. cert-manager's 30-second timeout uses up nearly all of it.

### Version compatibility

Before every cluster upgrade, write a table like the one in the Summary for *your* add-ons. For each, answer four questions:

1. Does the project **test** the new Kubernetes version, only support it, or say nothing?
2. Which API versions does the add-on use, and are any removed in the target version? ([[06 - Upgrades, Version Skew and API Deprecations]])
3. Is there one add-on version that supports both the old and the new cluster version? Move to it *first*.
4. Which other add-ons does it need? A Gateway source needs CRDs of a certain version. trust-manager's chart needs cert-manager.

A real example of the last question: external-dns v0.24.0 reads UDPRoute as `v1alpha2`. The Standard channel of Gateway API v1.7.1 no longer serves that version, only the Experimental channel does. Each project alone is up to date. The combination does not work.

If a project does not list your version, that is a reason to test, not proof of a problem. The descheduler explains it well: it has no hard dependency, but each release is tested only against the three latest minor versions of its time.

### Upgrade order

For one add-on:

1. Read the notes of every minor version in between. cert-manager recommends one minor version at a time.
2. Back up its custom resources, and the Secrets they need.
3. **CRDs first.** An old controller normally ignores a new field. A new controller with an old CRD loses the fields that the API server drops.
4. Then the controller and webhook. During the rollout old and new replicas run together.
5. Check a real function: issue a test certificate, publish a test name.

Know how your tool treats CRDs. Helm applies the contents of a chart's `crds/` directory at `helm install`, and `helm upgrade` never changes them ([[02 - Helm]]). external-dns uses that directory. cert-manager puts its CRDs into the templates instead, behind `crds.enabled` (off by default). They are upgraded with the release, and `crds.keep: true` protects them when you uninstall.

> [!warning] Deleting a CRD deletes all its objects
> Removing the cert-manager CRDs removes every Certificate and Issuer in the cluster. The Secrets survive, unless owner references are enabled. When you remove an add-on, delete its custom resources first, then the controller, then the CRDs. If the controller goes first, nobody removes its finalizers, and the deletion hangs ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).

Across add-ons, follow the dependencies: network plugin and DNS, then CRDs that others share (Gateway API), then cert-manager, then everything that needs certificates, then the rest.

### Priority and disruption budgets

**Priority.** The documentation reserves `system-cluster-critical` and `system-node-critical` for components without which the cluster does not work, and allows critical add-ons to use them. *Rule of thumb*, with the reason in the right column:

| Class | Add-ons | Why |
|---|---|---|
| `system-node-critical` | Network plugin, storage drivers and the csi-driver of cert-manager | Pods on the node cannot start without them |
| `system-cluster-critical` | cert-manager, above all its webhook. DNS | Others cannot work or recover without them |
| Your own class, above applications | external-dns, Reloader, autoscaler | Important, but a pause of minutes is acceptable |
| Default | Descheduler | Nothing breaks. (Its chart sets `system-cluster-critical`) |

Some clusters limit the critical classes to `kube-system` with a ResourceQuota. According to the cert-manager documentation, Google Kubernetes Engine does this. Then the namespace needs its own quota, or the pods are not created.

**Budgets.** With 2 or more replicas, set a PDB with `minAvailable: 1`. With one replica the same PDB blocks every drain. For single-replica add-ons, use no PDB and accept a short pause. The cert-manager chart creates none by default. Remember that a budget does not stop preemption, taint-based eviction or a node failure ([[04 - Priority and Preemption]]).

### API Priority and Fairness

The API server puts each request into a priority level by its user. The built-in rules look at the *namespace of the ServiceAccount*, not at the importance of the add-on:

| ServiceAccount in | Priority level | Shares (default) | Neighbours |
|---|---|---|---|
| `kube-system` | `workload-high` | 40 | kube-controller-manager and kube-scheduler |
| Any other namespace | `workload-low` | 100 | All other pods that use the API |

Requests for Leases from `kube-system` accounts even go to a separate level `leader-election`. Elsewhere they compete in `workload-low`. The namespace of the *Lease* does not matter: cert-manager keeps its Lease in `kube-system`, but its ServiceAccount lives in `cert-manager`.

This gives two opposite risks. An add-on in `kube-system` that lists too much slows the built-in controllers. An add-on elsewhere can lose its leadership when some script floods `workload-low`. cert-manager reduces the second risk with slow timers (60 s lease, 40 s renew deadline). *Rule of thumb*: install add-ons in their own namespaces, and give a critical one its own FlowSchema. [[04 - API Priority and Fairness]] shows how.

### Ownership

Decide for each add-on, in writing:

| Question | Typical answer |
|---|---|
| Who may change the installation? | The platform team, through Git |
| Who may create the cluster-wide objects (ClusterIssuer, Bundle)? | The platform team |
| Who may use them? | Everyone, within a policy: approval rules for certificates, host name rules for DNS |
| Who gets the alert? | The platform team for the controller, the application team for its own Certificate |
| Who else writes the same fields? | Nobody. Two writers are a fault ([[03 - GitOps and Progressive Delivery]]) |

Review the permissions as well. In the published advisory GHSA-8rvj-mm4h-c258 (2026-06-25), the role that cert-manager adds to `edit` allowed users to create Challenges directly, and so to use the DNS credentials of a ClusterIssuer against its policy. The versions v1.19.6, v1.20.3 and v1.21 removed the permission. The lesson is general: **permissions that a chart aggregates into `edit` and `admin` reach every namespace owner.**

### Inventory

What each project's default installation adds. "Cluster-wide" means a ClusterRole that is bound for all namespaces.

| Add-on | CRDs | Webhooks | Notable cluster-wide permissions | Workloads |
|---|---|---|---|---|
| cert-manager | 6, all `v1` | 1 validating, 1 mutating, both `Fail`, 30 s | Read and write **all Secrets**. Create Pods, Services, Ingresses, HTTPRoutes. cainjector: change CRDs, APIServices and webhook configurations | 3 Deployments with 1 replica, 1 check Job |
| trust-manager | 1, `v1alpha1` | 1 validating, `Fail`, 5 s | Write all ConfigMaps. Secrets only in the trust namespace | 1 Deployment |
| csi-driver | None, but a CSIDriver object | None | Create and delete CertificateRequests, read Pods | 1 privileged **DaemonSet** |
| external-dns | 2, `v1alpha1` | None | Read its sources. The real power is the DNS credential | 1 Deployment, 1 replica |
| descheduler | None | None | Create evictions, read Pods and Nodes | 1 CronJob (default) or Deployment |
| Reloader | None | None | Read **all Secrets** and ConfigMaps. Change Deployments, StatefulSets, DaemonSets. Create and delete Jobs | 1 Deployment |
| node-problem-detector | None | None | Patch the status of all Nodes | 1 privileged **DaemonSet** |
| cluster-proportional-autoscaler | None | None | Read Nodes. Scaling only in one namespace | 1 Deployment |

Read the third and fifth column as an attacker would. Whoever controls the ServiceAccount of cert-manager or Reloader can read every Secret in the cluster ([[01 - The Kubernetes Threat Model and Attack Paths]]).

## Worked examples

> [!info] These examples are illustrative
> I calculated them from the formulas in each project's source at the versions above, and checked the arithmetic with a small script. Nothing was run on a cluster.

### Example 1: renewal time and retries

The default renews at `L/3` before expiry. The number of tries is how many attempts start before the certificate expires if *every* one fails at once (waits of 1, 2, 4, 8, 16, 32, 32... hours).

| Lifetime `L` | Renewed after | Time left | Attempts in that time |
|---|---|---|---|
| 90 days | 60 days | 30 days | 27 |
| 64 days | 42 days 16 h | 21 days 8 h | 21 |
| 45 days | 30 days | 15 days | 16 |
| 160 hours | 106 h 40 min | 53 h 20 min | 6 (at 0, 1, 3, 7, 15 and 31 h) |

Two conclusions. An alert "expires in less than 21 days" is useful for 90-day certificates, but it is red for 6 of every 30 days for healthy 45-day ones: compare with the renewal time instead. And with 160-hour certificates, a renewal that begins to fail on Friday at 18:00 ends in an outage on Sunday at 23:20. The seventh attempt would come at 63 hours, which is too late.

Now a fixed `renewBefore: 720h` (30 days), written for 90-day certificates:

| `L` | Renewed after | Comment |
|---|---|---|
| 90 days | 60 days | As intended |
| 45 days | 15 days | Three times as many renewals as before, still correct |
| 160 hours | 106 h 40 min | 720 h is longer than the lifetime, so it is ignored and the default applies |

And the trap: `renewBefore: 1056h` (44 days) with a 45-day certificate renews about every day. The limit for the same set of names is a bucket of 5 that gets one back every 34 hours. One a day against 24/34 a day empties it after 5 / (1 - 24/34) = 17 days. After that, the CA refuses about three attempts in ten, and each refusal starts the backoff.

### Example 2: one certificate, all objects

`web` in `shop` is created with the ClusterIssuer from above. The columns are what `kubectl get` would find in the namespace.

| Moment | Certificate | CertificateRequest | Order | Challenge | Other objects |
|---|---|---|---|---|---|
| Created | `Issuing: True`, `Ready: False` (`DoesNotExist`) | | | | |
| Key ready | | | | | Secret `web-<random>` with label `cert-manager.io/next-private-key` |
| Requested | | `web-1`, `Approved`, `Pending` | Created | | |
| Proving | | | `pending` | `processing: true`, `presented: true` | Pod, Service and Ingress `cm-acme-http-solver-...` |
| Proved | | | `ready`, then `valid` | Deleted | Solver objects deleted |
| Issued | `Ready: True`, revision 1 | `web-1`, `Issued` | `valid` | | Secret `web-tls`. The temporary Secret is deleted |

After the next renewal there is `web-2`, and `web-1` is deleted, because `revisionHistoryLimit` is 1 by default. Its Order goes with it.

To find a problem, start on the left and go right until an object is missing or not ready. The reason is in the last object that exists.

### Example 3: external-dns plans

The instance has `--txt-owner-id=prod-eu`. The zone and the cluster contain:

| Name | In DNS | Owner in TXT | Wanted by the cluster | Plan with `sync` | With `upsert-only` |
|---|---|---|---|---|---|
| `shop.example.com` | 203.0.113.50 | `prod-eu` | 203.0.113.60 | Update | Update |
| `new.example.com` | Nothing | | 203.0.113.60 | Create, with TXT | Create, with TXT |
| `old.example.com` | 203.0.113.50 | `prod-eu` | Nothing | **Delete** | Keep |
| `api.example.com` | 203.0.113.50 | `prod-us` | 203.0.113.60 | Nothing, wrong owner | Nothing |
| `mail.example.com` | 192.0.2.25 | None | Nothing | Nothing, no owner | Nothing |
| `www.example.com` | 192.0.2.80 | None | 203.0.113.60 | Nothing. **Not taken over** | Nothing |

Row 3 is also what an emptied Ingress status looks like. In row 6 someone made the record by hand years ago, and the team wonders why its Ingress has no effect. The log says "All records are already up to date".

### Example 4: replicas of DNS during a node upgrade

40 nodes with 4 allocatable cores each, 256 cores and 16 nodes per replica, `preventSinglePointFailure: true`.

| Situation | Nodes, cores counted | From cores | From nodes | Replicas |
|---|---|---|---|---|
| Normal | 40, 160 | 1 | 3 | 3 |
| 14 nodes cordoned or not ready, `includeUnschedulableNodes: false` | 26, 104 | 1 | 2 | **2** |
| The same with `true` | 40, 160 | 1 | 3 | 3 |

Large nodes change the leading term. 20 nodes with 96 cores are 1,920 cores: 8 replicas from cores, 2 from nodes, so 8.

One more case from the source: `max: 1` together with `preventSinglePointFailure: true` and two nodes gives 2. The protection is applied after the limit.

### Example 5: a single webhook replica and a drain

`cert-manager-webhook` has one replica and no PDB. Its node is drained at 10:00:00.

1. The pod is evicted. Its endpoint is no longer ready, and the Service has no other.
2. A new pod is created and scheduled, pulls its image, loads the CA from the Secret, signs a serving certificate and becomes ready. Assume that this takes 40 seconds.
3. In between, every create and update of a cert-manager object fails with `failed calling webhook "webhook.cert-manager.io"`. The controllers retry, starting with 1 second for Certificates, and lose nothing.
4. A person or a pipeline that applies a Certificate in these 40 seconds sees an error and has to repeat it.

So an outage of seconds is harmless for the controllers and visible for people. If the pod stays pending, because the cluster is full and it has no priority, the same mechanism stops all renewals. That is the argument for three replicas and a priority class.

## Good practice

- **Documented**: run 2 replicas of the cert-manager controller and cainjector, 3 or more of the webhook, with PDBs and a priority class (cert-manager Best Practice page).
- **Documented**: replace the automatic approval in production.
- **Documented**: test against the staging server of the CA.
- **Documented**: give each external-dns instance a unique owner ID, and limit its credentials to its zones.
- **Documented**: use the `annotations` strategy of Reloader with GitOps.
- **Rule of thumb**: leave `renewBefore` unset, so that the renewal follows the lifetime. Test it by issuing one short certificate and reading `status.renewalTime`.
- **Rule of thumb**: start external-dns with `upsert-only` and `--dry-run`, read the plan, then decide on `sync`.
- **Rule of thumb**: include the TLS Secrets in your backup, and restore them before the Certificates and Ingresses. Otherwise every certificate is requested again, and the CA's limits decide how long the recovery takes. Exclude Orders and Challenges, as the documentation recommends.
- **Rule of thumb**: install few add-ons. Each one needs an owner, an upgrade path and a place in the disaster recovery plan. If nobody can name the owner, remove it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Certificate stays `Issuing`, the Challenge says `Waiting for HTTP-01 challenge propagation` | The self-check cannot reach the public name from inside | Fix DNS or routing, or use `waitInsteadOfSelfCheck`, or DNS-01 |
| Order fails with a rate limit error | Same names requested too often | Wait for the refill. Stop deleting the Secret. Use staging |
| `failed calling webhook "webhook.cert-manager.io"` ... `connection refused` or timeout | Webhook pod down, or not reachable from the API server | Check the pod and its endpoints, then policies and firewalls |
| The same with `x509: certificate signed by unknown authority` | `caBundle` is empty or old | Check cainjector |
| Secret is new, clients still see the old certificate | The program read the file only at its start | Reload in the program, or Reloader |
| Clients reject new certificates after a CA rotation | The old root was replaced instead of joined by the new one | Put both roots into the Bundle |
| Event `CannotRegenerateKey` on a Certificate | `rotationPolicy: Never`, and the key does not match the new settings | Set `Always` |
| DNS record disappears although the Ingress exists | Status emptied, policy `sync` | Restore the status, `target` annotation, `upsert-only` for migrations |
| external-dns reports success, the record does not change | Record has no owner or another one | Debug log. Delete the old record, or fix the owner ID |
| Records appear and disappear every minute | Two clusters with the same owner ID | Unique IDs |
| All records deleted after an upgrade | Old annotation prefix and `sync` | `--enable-legacy-annotation-prefix`, then migrate |
| external-dns restarts with `context deadline exceeded` | A source needs a CRD or version that does not exist | Install the CRD, or remove the source |
| Pods are evicted every few minutes | The descheduler and the scheduler, or an autoscaler, disagree | Limits, `nodeFit`, fewer plugins |
| Every rollout of Reloader is reverted | A GitOps tool removes the added variable | `annotations` strategy, or ignore the field |
| Fewer DNS replicas during maintenance | Cordoned nodes are not counted | `includeUnschedulableNodes: true` |
| A drain never ends | PDB with `minAvailable: 1` and one replica | 2 replicas, or no PDB |

## Debugging

**Is the add-on the problem?** Check its pods and its last log lines first, then its webhooks, then its objects.

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
kubectl get crd | grep -E 'cert-manager|externaldns'
kubectl get apiservices | grep -v True
```

**A certificate**, from left to right:

```bash
kubectl -n shop describe certificate web
kubectl -n shop get certificaterequest,order,challenge
kubectl -n shop describe challenge
kubectl get clusterissuer letsencrypt-staging -o yaml
```

The project's tool `cmctl status certificate web -n shop` prints the same chain in one step. To see what clients get, ask the endpoint: `openssl s_client -connect shop.example.com:443 -servername shop.example.com`.

**Metrics for alerts.** cert-manager serves them on port 9402:

- `certmanager_certificate_ready_status{condition="False"}`: a certificate that is not ready.
- `certmanager_certificate_renewal_timestamp_seconds`: alert when it lies more than some hours in the past. This works for every lifetime.
- `certmanager_certificate_expiration_timestamp_seconds`: the last line of defence.
- `external_dns_controller_consecutive_soft_errors` and `external_dns_registry_errors_total`: the provider refuses changes. A hard error ends the process, so also alert on restarts.

**DNS.** Ask the authoritative server, not a cache, for both the record and its TXT partner. Then compare the owner with `--txt-owner-id`. Run a second copy with `--dry-run --once --log-level=debug` to see the plan.

**Who evicted this pod?** An eviction leaves a `create` on `pods/eviction` in the audit log, with the ServiceAccount ([[03 - Events, Audit Logs and Tracing]]).

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Default `rotationPolicy` | The cert-manager Certificate page says `Always` since v1.18 in a note, but its table still marks `Never` as default | v1.22.0 sets `Always` (`internal/apis/certmanager/v1/defaults.go`) | The note is right. Keys rotate unless you set `Never` |
| Webhook outage | The Best Practice page says that creates, updates *and deletes* fail | The rules contain only `CREATE` and `UPDATE` (chart, `webhook-validating-webhook.yaml`) | A delete is accepted. It can still hang on a finalizer |
| Cluster resource namespace | The CA issuer page calls `cert-manager` the default | The flag's default is `kube-system` (`internal/apis/config/controller/v1alpha1/defaults.go`). The Helm chart sets it to its own namespace | Set the flag if you write your own manifests |
| TLSRoute in external-dns | The Gateway API page says in one place that `v1alpha2` is used, in its table `v1` | v0.24.0 uses `v1` (`source/gateway_tlsroute.go`) | You need Gateway API v1.5 or later |
| Nodes that count in the proportional autoscaler | The README excludes cordoned and draining nodes | v1.11.0 also excludes nodes that are not `Ready` (`pkg/autoscaler/k8sclient/k8sclient.go`) | A zone outage reduces the replicas. Include unschedulable nodes |
| `max` in linear mode | The README applies `max` to the result | `preventSinglePointFailure` is applied after `max` | `max: 1` can give 2 |
| Descheduler and taints from node conditions | The node problem detector README says that `RemovePodsViolatingNodeTaints` remedies its problems if the scheduler feature `TaintNodesByCondition` is on | v1.38.0 has no such feature gate, and translates only built-in conditions (`pkg/controller/nodelifecycle/node_lifecycle_controller.go`) | Something else must add the taint first |

## Checklist

- [ ] Every add-on has an owner, a version and a line in the compatibility table for the next Kubernetes version.
- [ ] CRDs are upgraded before controllers, and somebody knows how the tool treats them.
- [ ] Every webhook with `Fail` has 2 or more replicas, a budget and a priority class.
- [ ] No PDB blocks a drain of a single-replica add-on.
- [ ] Certificates renew relative to their lifetime, and an alert uses the renewal time.
- [ ] The programs that use certificates load new ones, and somebody has tested it.
- [ ] Private roots are distributed separately from server Secrets, and the rotation plan has an overlap.
- [ ] Certificate approval and host names are limited by policy.
- [ ] external-dns has a unique owner ID, a conscious policy, and credentials for its zones only.
- [ ] The descheduler has eviction limits.
- [ ] The default public roots of trust-manager are updated regularly.
- [ ] TLS Secrets are part of the backup.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Follow a certificate.** Goal: see the chain of objects without any outside service. Create a `selfSigned` issuer, a CA certificate from it, a `ca` issuer, and then one Certificate with a duration of 1 hour. Watch all kinds at the same time. Observe which object appears when, and compare `status.renewalTime` with your own calculation.
2. **Stop the webhook.** Goal: learn what `failurePolicy: Fail` covers. Scale the cert-manager webhook to zero. Try to read, create, change and delete a Certificate, and create a Pod and an Ingress. Observe which requests fail, and what the controller logs.
3. **Miss a change.** Goal: find the gap in Reloader. Annotate a Deployment, change its ConfigMap, and observe the rollout. Then stop Reloader, change the ConfigMap again and start Reloader. Observe what does not happen, and decide how you would notice it.
4. **Fake a node problem.** Goal: see that conditions are only information. Patch a made-up condition into the status of a node. Observe whether taints appear and whether new pods still go there.

## Sources

Official Kubernetes documentation (kubernetes.io, repository state of 2026-12-27) and source:

- Installing Addons: `/docs/concepts/cluster-administration/addons/`
- Guaranteed Scheduling For Critical Add-On Pods: `/docs/tasks/administer-cluster/guaranteed-scheduling-critical-addon-pods/`
- Admission Webhook Good Practices: `/docs/concepts/cluster-administration/admission-webhooks-good-practices/`
- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- API Priority and Fairness: `/docs/concepts/cluster-administration/flow-control/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Autoscale the DNS Service in a Cluster: `/docs/tasks/administer-cluster/dns-horizontal-autoscaling/`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`

cert-manager and its sub-projects:

- cert-manager documentation: the GitHub repository `cert-manager/website`, main branch of 2026-12-28, `content/docs/` (Supported Releases, Release 1.22, Upgrading from v1.21 to v1.22, Certificate resource, ACME Orders and Challenges, ACME, HTTP01, DNS01, CA Injector, webhook, Annotated Ingress and Gateway resource, Best Practice, Approval Policy, Trusting certificates, trust-manager, csi-driver, Backup and Restore)
- cert-manager v1.22.0: the GitHub repository `cert-manager/cert-manager` at tag v1.22.0, `pkg/controller/certificates/`, `pkg/controller/acmeorders/sync.go`, `pkg/controller/acmechallenges/`, `pkg/issuer/acme/`, `pkg/util/pki/renewaltime.go`, `internal/controller/feature/features.go`, `internal/apis/config/controller/v1alpha1/defaults.go`, `pkg/server/tls/authority/authority.go`, `deploy/crds/`, `deploy/charts/cert-manager/`
- trust-manager: the GitHub repository `cert-manager/trust-manager` at tag v0.26.0, `pkg/bundle/bundle.go`, `deploy/charts/trust-manager/`, and its release notes
- csi-driver: the GitHub repository `cert-manager/csi-driver` at tag v0.16.1, `deploy/charts/csi-driver/`
- Security advisory GHSA-8rvj-mm4h-c258 of cert-manager, published 2026-06-25
- Let's Encrypt, read 2026-12-28: "Rate Limits" (last updated 2026-08-05), "Profiles" (2026-12-15), "Challenge Types" (2026-02-12), and the announcement "Decreasing Certificate Lifetimes to 45 Days" (2025-12-02)

Other projects:

- external-dns: the GitHub repository `kubernetes-sigs/external-dns` at tag v0.24.0, `README.md`, `docs/` (registry, sources, flags, Operational Best Practices, Multi-Cluster Shared DNS Records), `plan/`, `controller/controller.go`, `source/`, `charts/external-dns/`, and the release notes of v0.22.0 to v0.24.0
- descheduler: the GitHub repository `kubernetes-sigs/descheduler` at tag v0.37.0, `README.md`, `pkg/descheduler/evictions/evictions.go`, `kubernetes/base/rbac.yaml`, `charts/descheduler/values.yaml`
- Reloader: the GitHub repository `stakater/Reloader` at tag v1.4.25, `README.md`, `internal/pkg/controller/controller.go`, `internal/pkg/handler/`, `internal/pkg/callbacks/rolling_upgrade.go`, `deployments/kubernetes/chart/reloader/`
- node-problem-detector: the GitHub repository `kubernetes/node-problem-detector` at tag v1.37.0, `README.md`, `config/`, `deployment/`, `pkg/exporters/k8sexporter/condition/manager.go`
- cluster-proportional-autoscaler: the GitHub repository `kubernetes-sigs/cluster-proportional-autoscaler` at tag v1.11.0, `README.md`, `pkg/autoscaler/`
- Gateway API: the GitHub repository `kubernetes-sigs/gateway-api` at tag v1.7.1, `config/crd/`

## Self-check questions

1. A Certificate has no `renewBefore`, and the CA returns a certificate that is valid for 64 days. When is it renewed, and why does the answer not depend on `spec.duration`?
2. A Certificate has been `Issuing: True` for two days, and `failedIssuanceAttempts` is empty. What does this tell you?
3. The cert-manager webhook is down. Can you create a Pod? A Certificate? Will a certificate that is due today be renewed?
4. Why is it dangerous to use the Secret of a cert-manager CA certificate directly as the source of a Bundle?
5. An Ingress controller is uninstalled, and the DNS records of all its Ingresses vanish within a minute. Which two settings of external-dns would each have prevented it?
6. Two clusters publish different names in the same zone with default settings and `--policy=sync`. What happens?
7. The node problem detector sets `KernelDeadlock: True` on a node. Does the scheduler avoid the node?
8. An add-on runs in its own namespace and keeps its Lease in `kube-system`. Which priority level do its lease renewals use, and why?

> [!success]- Answers
> 1. After 42 days and 16 hours, with 21 days and 8 hours left. cert-manager calculates with the `notBefore` and `notAfter` of the certificate that it received.
> 2. No attempt has failed, so the process waits. Most likely the self-check of a Challenge never passes. It is repeated every 10 seconds and does not count as a failure.
> 3. The Pod yes, because the webhook matches only cert-manager's groups. The Certificate no, because the policy is `Fail`. The renewal no, because the controller's own status updates pass through the same webhook.
> 4. When the CA certificate is replaced, the Bundle drops the old root immediately. Servers whose certificates were signed by the old CA are no longer trusted. Both roots must be trusted for a while.
> 5. `--policy=upsert-only`, which never deletes, and the annotation `external-dns.kubernetes.io/target`, which replaces the status as the target.
> 6. Both have the owner ID `default`. Each cluster sees the other's records as its own and unwanted, and deletes them. The records come and go with every synchronization.
> 7. No. The node lifecycle controller translates only the built-in conditions into taints. Something else has to taint or cordon the node.
> 8. `workload-low`. The rule for the `leader-election` level matches ServiceAccounts in `kube-system`. The namespace of the requester counts, not the one of the Lease.

**Next:** [[05 - Multi-Cluster Kubernetes]]
