#kubernetes #security #ecosystem

# Image and Supply Chain Security

> [!abstract] What you will learn
> - Which question each supply chain control answers, and which questions it leaves open.
> - Why a tag is a promise and a digest is a fact, and how pull policy turns that difference into incidents.
> - Where the kubelet finds registry credentials, in which order it tries them, and what it does when they fail.
> - What happens when a pod asks for a private image that is already on the node, for every pull policy and every verification policy.
> - What a Sigstore signature consists of and what a verifier checks, traced on the real provenance of Kubernetes v1.38.0.
> - What SBOMs, scanners and SLSA provenance add, and why none of them replaces the others.
> - Where to enforce: pipeline, admission or node, and the gap between checking a tag and pulling it.
> - How Kubernetes signs its own releases.

## Summary

Kubernetes runs the image that a Pod names. By itself it does not ask who built that image, what is inside it, or whether the name still points to what you tested. Everything in this file adds one of those answers.

There are two separate concerns, and they are often mixed up:

- **Confidentiality of images: who may use this image?** Registries require credentials. The kubelet collects them from the Pod's pull Secrets, from the node, and from credential provider plugins. A private image that is already on a node used to be usable by every pod there. Since v1.35 the kubelet by default checks that a pod could have pulled it.
- **Integrity and origin of images: should anybody run this image?** A digest fixes the content. A signature ties the digest to an identity. Provenance says how the image was built. An SBOM (software bill of materials) lists what is in it. A scanner compares the list with known vulnerabilities. An admission policy or the container runtime refuses what does not pass.

Three sentences carry most of the weight:

1. **Verify a digest, and run that same digest.** A check on a tag is a check on whatever the tag meant at that moment.
2. **"Signed" means nothing without "by whom".** A verifier has to be told which identity it expects.
3. **A signature proves origin, not quality.** An old, vulnerable release is still correctly signed.

Images, digests and registries are explained in [[02 - Containers from First Principles]], and the basics of pull policy in [[01 - Pods]]. This file builds on both.

> [!info] Versions
> Kubernetes v1.38.0, containerd v2.4.4, CRI-O v1.37.5, cosign v3.1.7, sigstore-go v1.4.2, policy-controller v0.15.1, Kyverno v1.20.0, SLSA specification v1.2, SPDX 3.0, CycloneDX 1.7, Trivy v0.77.0, Grype v0.124.0, OpenVEX v0.2.0. Web pages were read on 2026-12-28.

## What each control proves

A **software supply chain** is everything that turns source code into a running container: repositories, dependencies, build systems, registries and deployment tools. An attacker who changes any link gets their code run by your own automation ([[01 - The Kubernetes Threat Model and Attack Paths]]).

This table is my summary of the file.

| Question | Control | What it does not tell you |
|---|---|---|
| May this pod use this image? | Registry credentials, kubelet credential verification | Whether the image is good |
| Is this the same content everywhere? | Digest | Who made it |
| Who vouched for this content? | Signature, checked against an expected identity | Whether they should have, or whether it is safe |
| How was it built, and from which source? | Provenance (SLSA) | Whether the source is good |
| What is inside? | SBOM | Whether the list is complete, or whether the parts are vulnerable |
| Does it contain known vulnerabilities? | Scanner | Unknown vulnerabilities, or whether a known one can be reached |
| Is it allowed in this cluster? | Admission policy, runtime verifier | What it does after it starts |
| What does it do now? | Runtime detection ([[07 - Sandboxing and Runtime Security]]) | Nothing in advance |

Read the table from top to bottom and a pattern appears. Every row rests on the digest. If the thing you run is not named by its digest, the other answers may be about a different image.

## Tags, digests and pull policy

### The three pitfalls

The API server fills in `imagePullPolicy` when an object is created: `Always` for the tag `latest` or no tag, `IfNotPresent` otherwise. Three problems follow.

| Pitfall | Mechanism | Result |
|---|---|---|
| A tag is overwritten, policy `IfNotPresent` | The kubelet asks the runtime whether the *name* is present. It is, so nobody asks the registry | Nodes that pulled before and after the change run different code under one name |
| A tag is overwritten, policy `Always` | Each container start resolves the tag again | A crash or a reschedule becomes an unplanned deployment |
| The policy was defaulted once | The field is stored in the object and does not change when you later edit the tag | A Deployment moved from `1.4.2` to `latest` keeps `IfNotPresent` |

The second row deserves attention. `Always` is often recommended as the fix for the first row. It replaces "old code may stay" with "new code may arrive at any time". Only a reference that cannot move removes both problems.

### Pin by digest

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.4.2@sha256:45b23dee08af5e43a7fea6c4cf9c25ccf269ee113168c19722f87876677c5cb2
```

If a reference has both a tag and a digest, only the digest is used for pulling. The tag is there for people. With a digest, `IfNotPresent` is correct: if the content is on the node, it is the right content.

The digest should be that of the **index** if the image supports several CPU architectures. The index lists one manifest per platform, by digest, so pinning the index also pins every platform. If you pin the digest of one platform's manifest, the pod cannot run on nodes of another architecture.

The price of digests is that somebody has to update them. **Rule of thumb:** let the pipeline write the digest into the manifest in Git, together with the tag. A person then reviews one change that contains both. To test it, push a new image to an existing tag in a test registry and confirm that nothing in the cluster changes.

Some admission controllers replace a tag with its current digest when a Pod is created. That guarantees that the checked content and the running content are the same. It does not give you the same content over time if only the Pods are changed and the Deployment keeps the tag: a Pod created next week is resolved next week. Pinning in the workload's template does not have this gap.

`status.containerStatuses[*].imageID` shows what really runs. Compare it across the pods of one workload to find nodes with different content.

## How the kubelet finds registry credentials

### Sources and order

When the kubelet needs to pull, it builds a *keyring*: a list of credentials for this image, with their origin (derived from `pkg/kubelet/images/image_manager.go` and `pkg/credentialprovider`).

```mermaid
flowchart TB
  A["Container needs image registry.example.com/web"] --> S["1. Pull Secrets named in spec.imagePullSecrets"]
  S --> N["2. Node files: config.json or .dockercfg"]
  N --> P["3. Credential provider plugins, in configured order"]
  P --> Q{"Any credential matches the image name?"}
  Q -- "no" --> U["One pull without credentials"]
  Q -- "yes" --> T["Try each in order until one pull succeeds"]
  T -- "all fail" --> E["ErrImagePull, then back-off"]
```

| Source | Who can use it | Lifetime of the credential | Typical use |
|---|---|---|---|
| Pull Secret (`imagePullSecrets`) | Pods in the Secret's namespace that name it, directly or through their ServiceAccount | Usually long. Anyone who can read Secrets in the namespace can copy it | Any registry |
| Node configuration file | Every pod on the node | Long, stored on disk. The kubelet caches the file for 5 minutes | Small clusters |
| Credential provider plugin with the node's identity | Every pod on the node | Short, fetched on demand | Cloud registries |
| Credential provider plugin with a ServiceAccount token | Pods of that ServiceAccount | Short, fetched on demand | Separation between tenants without stored secrets |

The *Images* page calls pull Secrets the recommended approach for private images, and the kubelet credential provider "the most robust and versatile" way.

### Matching and trying

A credential entry has a key such as `registry.example.com/shop`. It matches if the host has the same number of parts and each part matches (`*` works inside one part), the port is equal, and the path of the key is a prefix of the image path. More specific keys are tried first. The kubelet then asks the runtime to pull once per matching credential and stops at the first success.

Four consequences are easy to miss. The first, third and fourth are derived from the code (`pkg/kubelet/kuberuntime/kuberuntime_image.go`, `pkg/credentialprovider/keyring.go`).

- **A bad credential can break a public image.** The attempt without credentials happens only if *no* credential matches. If an expired pull Secret matches `registry.example.com`, a public image on that registry is requested only with the expired login. If the registry rejects bad logins, the pull fails.
- **Pull Secrets are attached to the Pod, not to the container.** Every matching credential is tried for every container and image volume of the Pod.
- **The path prefix is compared as text.** A key ending in `/shop` also matches `/shop-public`.
- **Credentials configured in the runtime itself are invisible to the kubelet.** It sees a pull "without credentials" that succeeded. This matters in the next section.

A missing pull Secret does not stop the pod. The kubelet tries with what is left. Only if the pull also fails does it record the event `FailedToRetrieveImagePullSecret`.

A Pod that lists no `imagePullSecrets` gets those of its ServiceAccount, copied by admission. The lists are not merged ([[04 - Service Accounts and Workload Identity]]). Static pods cannot refer to Secrets or ServiceAccounts at all, so they need node credentials, a plugin or an image that is already present.

### The credential provider protocol

A credential provider is a program on the node. Two kubelet flags enable it: `--image-credential-provider-config` (a file, or a directory of files read in alphabetical order) and `--image-credential-provider-bin-dir`. The mechanism is stable since v1.26. It replaced the cloud integrations that were once compiled into the kubelet, so that registry logins no longer depend on Kubernetes releases.

The kubelet starts the program and writes one JSON document to its standard input:

```json
{
  "apiVersion": "credentialprovider.kubelet.k8s.io/v1",
  "kind": "CredentialProviderRequest",
  "image": "registry.example.com/web"
}
```

The program answers on standard output:

```json
{
  "apiVersion": "credentialprovider.kubelet.k8s.io/v1",
  "kind": "CredentialProviderResponse",
  "cacheKeyType": "Registry",
  "cacheDuration": "10m",
  "auth": {
    "registry.example.com": { "username": "pull", "password": "<short-lived token>" }
  }
}
```

| Detail | Behaviour |
|---|---|
| `image` | Name without tag or digest |
| `cacheKeyType` | `Image`, `Registry` or `Global`: how widely the answer may be reused. Any other value makes the kubelet ignore the answer |
| `cacheDuration` | Missing: `defaultCacheDuration` from the configuration. `0`: not cached |
| Time limit | One minute per call |
| Failure | Logged by the kubelet. The provider contributes no credential, and the pull continues with the others |
| Configuration error | The kubelet does not start, for example if the program is missing |

The failure row explains a confusing symptom. A broken plugin shows up on the Pod as an authorization error from the registry. The real error is in the kubelet's log.

**With a ServiceAccount token.** If the provider's configuration has `tokenAttributes`, the kubelet requests a token for the pod's ServiceAccount, bound to the pod and meant for the registry's audience, and passes it as `serviceAccountToken`. The program exchanges it for registry credentials. This is `KubeletServiceAccountTokenForCredentialProviders` (beta, on since v1.34). The configuration, the cache types and the required RBAC rule for nodes are in [[04 - Service Accounts and Workload Identity]].

What matters here is the *origin* the kubelet attaches to the credential. A credential obtained with a token belongs to that ServiceAccount. A credential obtained without one belongs to the node, and therefore to every pod on it.

## Private images that are already on the node

### The problem

Pod A in the namespace `payments` pulls a private image with its Secret. Pod B in another namespace, with no credentials, lands on the same node and names the same image with `IfNotPresent`. The image is present, so for the first ten years of Kubernetes pod B simply ran it. The registry was never asked. The known remedy was to force `Always`, which makes every container start depend on the registry.

KEP-2535 changes the question from "is the image present?" to "is it present, *and could this pod have pulled it*?". The feature gate is `KubeletEnsureSecretPulledImages`: alpha in v1.33, beta and on by default since v1.35.

### What the kubelet remembers

The kubelet keeps small files below its root directory, normally `/var/lib/kubelet/image_manager`:

| Directory | Record | Written | Content |
|---|---|---|---|
| `pulling` | `ImagePullIntent` | Before each pull | The image name as in the Pod |
| `pulled` | `ImagePulledRecord` | After a successful pull | The runtime's image ID, and for each image name the credentials that worked |

A pulled record looks like this. The values are made up. The fields are those of `ImagePulledRecord` in `kubelet.config.k8s.io/v1beta1`:

```json
{
  "kind": "ImagePulledRecord",
  "apiVersion": "kubelet.config.k8s.io/v1beta1",
  "lastUpdatedTime": "2026-12-28T10:00:00Z",
  "imageRef": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "credentialMapping": {
    "registry.example.com/payments/api": {
      "kubernetesSecrets": [
        {
          "uid": "7a0c0c5e-3f0e-4b1c-9d55-0d1a4b7d1c11",
          "namespace": "payments",
          "name": "registry-login",
          "credentialHash": "<SHA-256 of the login>"
        }
      ]
    }
  }
}
```

The password is not stored, only a hash. An entry can hold one of three things: a list of Secrets, a list of ServiceAccounts, or `nodePodsAccessible: true`. The last one means that any pod on this node may use the image. The kubelet writes it when the pull needed no credential, or used one that belongs to the node.

**Why an intent is written first.** Suppose the kubelet crashes during a pull, and the runtime finishes the download alone. After the restart, an image is present without a record, which would look exactly like an image that an administrator had preloaded. The intent file prevents this. At start-up the kubelet turns an intent whose image exists into a pulled record *without* credentials, so the next user must prove access.

**Why files and not memory.** The answer has to survive a kubelet restart and a reboot, because the images do. A memory cache sits in front of the files for speed. When image garbage collection frees space, records of images that no longer exist are deleted too.

### The decision

```mermaid
flowchart TB
  A["Container start"] --> P{"imagePullPolicy"}
  P -- "Always" --> PULL["Pull with the pod's credentials"]
  P -- "IfNotPresent or Never" --> L{"Image on the node?"}
  L -- "no, IfNotPresent" --> PULL
  L -- "no, Never" --> NO["ErrImageNeverPull"]
  L -- "yes" --> V{"Does the verification policy require a check?"}
  V -- "no" --> USE["Use the local image"]
  V -- "yes" --> R{"Does a record for this image name allow this pod?"}
  R -- "yes" --> USE
  R -- "no, IfNotPresent" --> PULL
  R -- "no, Never" --> NO
```

A record allows the pod in any of these cases (derived from `MustAttemptImagePull` in `pkg/kubelet/images/pullmanager/image_pull_manager.go`):

- The entry says `nodePodsAccessible`.
- One of the pod's pull Secrets contains a login with the same hash. It may be a different Secret in a different namespace, because the same login has the same rights at the registry.
- One of the pod's pull Secrets is the same object (same UID, namespace and name) as a recorded one, even if its content has changed.
- The credential comes from the same ServiceAccount (same UID, namespace and name).

> [!warning] Rotation: the documentation and the design disagree
> The *Images* page says that new or rotated credentials require the image to be pulled again. KEP-2535, the release article and the v1.38.0 code accept changed content if it comes from the same Secret object, to avoid needless registry traffic. Do not count on changing a Secret to take access to images away from a pod. The record also never expires: the KEP states that a credential that worked once stays valid for that image on that node. If access has to be checked again each time, use `Always`.

### The verification policies

The kubelet configuration field is `imagePullCredentialsVerificationPolicy`.

```yaml
# not-validated: kubelet configuration file, not an API object (fields checked against staging/src/k8s.io/kubelet/config/v1beta1/types.go)
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
imagePullCredentialsVerificationPolicy: NeverVerifyAllowlistedImages
preloadedImagesVerificationAllowlist:
  - registry.example.com/platform/*
```

| Policy | Idea |
|---|---|
| `NeverVerify` | The old behaviour. Presence is enough |
| `NeverVerifyPreloadedImages` (default) | Images that the kubelet did not pull are free for all. Everything else is checked |
| `NeverVerifyAllowlistedImages` | Only images on the list are free for all |
| `AlwaysVerify` | Every image is checked |

List entries have no tag or digest. A wildcard is allowed only as a last `/*`. The kubelet refuses to start if the list is set together with another policy.

### The full decision table

This is the result for an image that **is on the node**. "Pull" means a pull with the pod's own credentials, so it succeeds only if the registry accepts them. With `imagePullPolicy: Never`, read every "Pull" as "fails with `ErrImageNeverPull`". With `Always`, this table is not used: the kubelet always pulls. I derived the table from `image_manager.go`, `image_pull_manager.go` and `image_pull_policies.go`.

| What the kubelet knows about the image | `NeverVerify` | `NeverVerifyPreloadedImages` | `NeverVerifyAllowlistedImages`, not on the list | `AlwaysVerify` |
|---|---|---|---|---|
| Nothing: no record, no intent (preloaded) | Use | Use | Pull | Pull |
| Record says `nodePodsAccessible` | Use | Use | Use | Use |
| Record matches the pod's Secret or ServiceAccount | Use | Use | Use | Use |
| Record exists, pod has no match | Use | Pull | Pull | Pull |
| Record exists, but not for this image *name* | Use | Pull | Pull | Pull |
| Only an intent exists | Use | Pull | Pull | Pull |
| Record cannot be read | Pull | Pull | Pull | Pull |

An image on the list is used in every row except the last one. The field's reference describes the list as images "exempted from credential reverification". Treat each entry as readable by every pod on the node.

> [!question] Verify against your version
> The *Images* page describes the list more narrowly, as images "pulled outside the kubelet" *and* listed. If you plan to list a path that also holds images which tenants pull with their own credentials, test on your version that you get the separation you expect, or keep such images off the list.

The refusal for `Never` is deliberately uninformative. The event says that the image "is not present with pull policy of Never", whether it is missing or only not allowed. Otherwise a pod could find out which private images a node holds.

### Consequences an operator should know

All of these follow from the table and the code above.

- **Deleting a pull Secret can stop a restart.** The kubelet runs this check at *every* container start. If the image was pulled with a Secret that is now gone, a crashed container cannot prove access, the kubelet tries a pull without the credential, and the pod ends in `ImagePullBackOff`. Containers that are running are not affected, which hides the problem until the next crash.
- **The registry is back in the critical path, but only for new credentials.** A pod with a known credential starts during a registry outage. A pod with a new one does not, although the image is on the node. The KEP accepts this.
- **Node-wide credentials give no separation.** Images pulled with a node file, with a plugin that uses the node's identity, or with credentials in the runtime's own configuration are recorded as accessible to all pods. For separation between tenants, use pull Secrets or ServiceAccount tokens.
- **A preloaded image can lose its exemption.** If any pod makes the kubelet pull the same image, for example with `Always`, a record exists from then on. Under the default policy the image now counts as pulled by the kubelet.
- **The name counts, not only the content.** `busybox` and `docker.io/library/busybox` are two names in the record, even if the image is identical.
- **Upgrades start with a clean slate.** Images that were on a node before the feature was enabled have no record and count as preloaded. The same happens if somebody deletes the record directory and restarts the kubelet. The documentation advises removing private images from nodes first. Replacing nodes does it too.
- **With ServiceAccount tokens, a restart may need the API server.** To compare identities, the kubelet runs the credential lookup, which reads the ServiceAccount and needs a token. Caches usually hide this.

### AlwaysPullImages compared

The admission plugin `AlwaysPullImages` (off by default) sets `imagePullPolicy: Always` on new Pods and also on image volumes.

| | `AlwaysPullImages` | Kubelet verification |
|---|---|---|
| Where | API server, one switch for the cluster | Each kubelet's configuration |
| Registry asked | At every container start | Only for a credential not seen before |
| Registry outage | No container can start or restart | Known credentials continue |
| Revoked registry access | Noticed at the next start | Not noticed on nodes with a record |
| Preloaded images | Useless without registry access | Free for all by default |
| Static pods | Not covered, they do not pass admission | Covered |

The *Images* page still recommends `AlwaysPullImages` for clusters with several tenants. **Rule of thumb:** keep the kubelet's verification on everywhere, and add `AlwaysPullImages` only if fast revocation is worth a hard dependency on the registry. To test the cost, block the registry in a test cluster and restart a container.

> [!question] Verify against your version
> The documentation describes the plugin for new Pods. If it is a tenant boundary for you, test on your version how it treats containers that are added to a running pod, such as ephemeral containers, and restrict who may add them ([[03 - Authorization and RBAC]]).

## Signatures with Sigstore

### What is signed

An image signature is a signed statement about a digest. It does not change the image. It is stored in the registry next to the image and found through the digest.

**Sigstore** is an open source project for signing software. **cosign** is its command line tool for container images. There are two ways to sign.

| | With a key | Keyless (identity-based) |
|---|---|---|
| Signer proves | Possession of a private key | A login at an OpenID Connect (OIDC) issuer, for a person or a pipeline |
| Private key | Long-lived. Kept in a file, a key management service or a hardware token | Created for one signature, then thrown away |
| Verifier needs | The public key | Expected identity, expected issuer, and Sigstore's root of trust |
| If the secret leaks | Everything signed with it is in doubt. Verifiers need a new key | Whoever controls the *account* can sign as it, while they control it |
| Works offline | Easily | Yes, with the bundle and a trusted root file |
| Depends on | Your key management | Certificate authority, logs and the identity provider |

Keyless signing exists because key management is the hard part. A verifier usually does not want to know "was this key used?" but "did our release pipeline make this?". Keyless signing answers the second question directly.

### How a keyless signature is made

```mermaid
sequenceDiagram
  participant C as cosign in the pipeline
  participant I as OIDC issuer
  participant F as "Fulcio (certificate authority)"
  participant T as "Certificate transparency log"
  participant R as "Rekor (transparency log)"
  participant G as Registry
  C->>C: create a temporary key pair
  C->>I: ask for an identity token
  I-->>C: token for this pipeline
  C->>F: token, public key, proof of possession
  F->>T: log the certificate
  T-->>F: signed certificate timestamp (SCT)
  F-->>C: certificate for this identity, valid 10 minutes
  C->>C: sign the statement about the digest
  C->>R: signature, certificate, hash
  R-->>C: log entry with proof of inclusion
  C->>G: store the bundle beside the image
  C->>C: discard the private key
```

A **transparency log** is a public list to which entries can only be added. Fulcio's log makes it visible that a certificate was issued. Rekor makes it visible that a signature was made. Neither prevents misuse. They make it *detectable*, if the owner of the identity watches the log. The Sigstore threat model says this openly.

The log also solves the time problem. The certificate expires after ten minutes, but the image is verified for years. So the verifier does not ask "is the certificate valid now?". It asks "was it valid when the signature was made?", and needs a trusted time for that. With Rekor v1 the time comes from the log entry. Rekor v2 gives no time, so cosign requires a separately signed timestamp.

cosign v3 stores a signature as a **Sigstore bundle**: one document with the certificate, the log entry and the signed content. It is attached through the registry's referrers interface. Older versions used a tag of the form `sha256-<digest>.sig`. Both forms are in use, and not every verifier reads both.

### What a verification checks

For a bundle signed keyless, cosign v3.1.7 does the following (derived from `pkg/cosign/verify.go` and, in sigstore-go, `pkg/verify/signed_entity.go`):

1. **Resolve** the reference to a digest and fetch the bundles attached to that digest.
2. **Log entry:** check that the entry is in the log (inclusion proof, or the log's signed promise), and that it is about this signature and this certificate.
3. **Time:** establish when the signature was made, from the log entry or from a signed timestamp.
4. **Certificate:** check the chain up to the trusted certificate authority *at that time*.
5. **SCT:** check the proof that the certificate was logged.
6. **Signature and digest:** check the signature with the public key from the certificate, and that the signed statement names the digest from step 1.
7. **Identity:** compare the certificate's subject and issuer with the values that you supplied.

Steps 1 to 6 succeed for *anybody* who signed this digest with Sigstore. Anyone may log in and sign any public image. Only step 7 connects the result to somebody you trust. This is why cosign has required an expected identity and an expected issuer for keyless verification since version 2.0.

Two rules follow:

- **Always fix both values.** The same subject text can exist at another issuer.
- **Be careful with regular expressions.** An expression without `^` and `$` can match a longer name that somebody else controls. For a pipeline identity, include the repository, the workflow file and, for releases, the branch or tag.

### What a valid signature does not say

- **Not that the image is good.** A signer can sign malware. A stolen pipeline signs whatever it builds.
- **Not that it is current.** An old release with known holes still verifies. Someone who can write to the registry could move a tag back to it. Signatures alone do not stop such a rollback. Digest pins in reviewed manifests do.
- **Not that the tag is right.** The digest is signed. In cosign's checks the image name in the payload is not compared with the name you asked for. A signed `1.4.1` pushed under the tag `1.4.2` still verifies.
- **Not that the signer was allowed to.** That decision is your policy.

The **Notary Project** is the main alternative. Its tool `notation` signs OCI artifacts with certificates and key management plugins. It suits organisations that already run their own certificate authority. Kyverno can verify both kinds.

## Attestations: SBOM, scan results and provenance

An **attestation** is a signed statement *about* an artifact, not only "I signed this". The common format is an in-toto statement with three parts: the **subject** (names and digests), the **predicate type** (what kind of claim) and the **predicate** (the claim). It is signed and stored like a signature.

### SBOMs

A software bill of materials lists the components of an artifact, with versions and relations. There are two common formats.

| | SPDX | CycloneDX |
|---|---|---|
| Home | Linux Foundation | OWASP Foundation |
| Standard | ISO/IEC 5962:2021. The newest version listed on the project's page is 3.0 | ECMA-424 (current version: 1.7) |
| Also describes | Licences, builds, data sets, AI | Services, cryptography, hardware, vulnerabilities |

The value of an SBOM shows on the day a new vulnerability is published. You can then ask "which of our images contain this library?" without opening every image.

Its limits are practical. An SBOM made from a finished image contains what the tool could recognise. A binary that was copied in without package information may be missing. **Rule of thumb:** create the SBOM during the build, where the dependency list is known, and attest it for the image's digest. To test the quality, add a known library in an unusual way and see whether it appears.

### Scanners

A scanner such as Trivy or Grype identifies the packages in an image, or reads an SBOM, and compares the versions with vulnerability databases. How to read the results:

- **A clean report is not proof.** Trivy's documentation says that it prefers precision and accepts some missed findings. It skips packages from third-party repositories, and it sees software without a package manager only in some cases, such as Go binaries with embedded module data.
- **A finding is not an incident.** The vulnerable function may never be called. **VEX** (Vulnerability Exploitability eXchange) documents let a producer say so: *not affected*, *affected*, *fixed* or *under investigation*. Trivy (experimental) and Grype can use them to filter.
- **Severity depends on the source.** Linux distributions backport fixes and rate them for their own builds. Trivy uses the distribution's data for its packages, so its rating can differ from the public database.
- **Results get old without the image changing.** The database moves. Scan at build time to stop bad images, and scan again what is *running* to learn about new problems.

This is why a scan gate at admission is awkward. The same Pod can be allowed today and refused tomorrow during a node failure, exactly when it must be rescheduled. **Rule of thumb:** block in the pipeline, report in the cluster. To test it, simulate a new critical finding for a running image and watch what a node drain would do.

### Provenance and SLSA

**Provenance** describes how an artifact was made: which builder, which source commit, which parameters. **SLSA** (Supply-chain Levels for Software Artifacts, spoken "salsa") is a specification for it. Version 1.2 has two tracks: Build and Source. The Build track:

| Level | Requirement in one line | Protects against |
|---|---|---|
| L0 | Nothing | Nothing |
| L1 | Provenance exists. It may be incomplete and unsigned | Mistakes. It is trivial to forge |
| L2 | A hosted build platform generates and signs the provenance | Tampering after the build |
| L3 | The platform isolates builds from each other and keeps the signing secret away from the build steps | Tampering during the build |

The Source track has levels 1 to 4, from version control (L1) to two-party review (L4).

The jump from L2 to L3 is about one question: **can the build steps reach the key that signs the provenance?** If they can, a malicious dependency that runs during the build can sign a false statement about it.

A consumer has to do more than check that provenance exists. The specification asks for three steps: check the signature and that the builder is one you trust for that level, compare the source repository, the build type and the external parameters with what you *expect*, and optionally look at the dependencies. Without expectations, provenance for "built correctly from an attacker's fork" passes.

SLSA itself lists what it does not cover: code quality, producers who are malicious, and the dependencies' own levels.

A **verification summary attestation** (VSA) is the short form. A trusted party checks everything once and signs the result. Consumers verify only that summary. Kubernetes uses this for its own images, as shown below.

## Enforcing it

### Three places

| Place | Sees | Strength | Weakness |
|---|---|---|---|
| Pipeline | Build context, source, scan results | Early, cheap, good error messages | Protects only what goes through the pipeline |
| Admission | Every Pod sent to the API server | One central rule for all users | Adds a network dependency to Pod creation. Blind to static pods |
| Node (container runtime) | Every actual pull, with its resolved digest | Closest to the truth. Covers static pods | Configured per node. Errors appear late, on the node. containerd checks only when it pulls |

They complement each other. If you can do only one inside the cluster, do admission, because it can use the namespace and the workload in its decision.

### The gap between check and pull

Admission happens in the API server. The pull happens later, on a node, and may happen again a week later. If the policy checks `web:1.4.2` and the Pod keeps that tag, the kubelet resolves the tag again.

```mermaid
sequenceDiagram
  participant U as User
  participant A as "Admission webhook"
  participant G as Registry
  participant K as Kubelet
  U->>A: Pod with web:1.4.2
  A->>G: resolve tag
  G-->>A: digest D1, signature valid
  A-->>U: allowed
  Note over G: tag 1.4.2 is moved to D2
  K->>G: pull web:1.4.2
  G-->>K: digest D2, never checked
```

The remedy is to make the checked digest the one that runs. Either the policy refuses references without a digest, or it writes the resolved digest into the Pod. Both the Sigstore policy-controller and Kyverno (`mutateDigest`) can do the second.

### In-tree means

**ValidatingAdmissionPolicy** can check the *form* of an image reference: the registry and the presence of a digest. Its expression language has no network access, so it cannot verify a signature. It runs inside the API server and depends on no other service, which makes it a good first layer.

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: pinned-images.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers"]
  variables:
    - name: images
      expression: >-
        object.spec.containers.map(c, c.?image.orValue(''))
        + object.spec.?initContainers.orValue([]).map(c, c.?image.orValue(''))
        + object.spec.?ephemeralContainers.orValue([]).map(c, c.?image.orValue(''))
        + object.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.?reference.orValue(''))
    - name: oldImages
      expression: >-
        request.operation == 'CREATE' ? [] :
        oldObject.spec.containers.map(c, c.?image.orValue(''))
        + oldObject.spec.?initContainers.orValue([]).map(c, c.?image.orValue(''))
        + oldObject.spec.?ephemeralContainers.orValue([]).map(c, c.?image.orValue(''))
        + oldObject.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.?reference.orValue(''))
    - name: badImages
      expression: >-
        variables.images.filter(i, !(i in variables.oldImages)
        && !i.matches('^registry[.]example[.]com/[^@]+@sha256:[a-f0-9]{64}$'))
  validations:
    - expression: "size(variables.badImages) == 0"
      messageExpression: "'images must come from registry.example.com and have a digest: ' + variables.badImages.join(', ')"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: pinned-images-shop.example.com
spec:
  policyName: pinned-images.example.com
  validationActions: ["Deny"]
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: shop
```

The expressions are checked by reading only and were not run. Test them with `validationActions: ["Audit"]` first. Three design points: it covers all four places where a Pod names an image, it ignores images the Pod already had (otherwise old Pods could no longer be updated, not even to remove a finalizer), and the pattern is anchored at both ends. If you enable the alpha feature `DynamicContainers`, add its subresource too. How policies and bindings work is in [[05 - Admission Control, Webhooks and CEL Policies]].

**ImagePolicyWebhook** is an older admission plugin, off by default. It sends an `ImageReview` object (`imagepolicy.k8s.io/v1alpha1`) with the images, the namespace and the annotations matching `*.image-policy.k8s.io/*` to one external service, which answers yes or no.

| Aspect | Behaviour |
|---|---|
| Configuration | A file on the control plane. A change needs access to the API server's host |
| `defaultAllow` | What happens if the service fails. The example in the documentation shows `true`, which means that everything is allowed during an outage. Unset means refuse |
| Cache | Answers are cached: `allowTTL` 5 minutes and `denyTTL` 30 seconds by default (`plugin/pkg/admission/imagepolicy/config.go`) |
| Can change the Pod | No, so it cannot insert a digest |
| Image volumes | Not covered (documented) |
| Annotations | Written by the user and not verified. Do not let one of them bypass the check without another control |

A general admission webhook can do all of this and more. **Rule of thumb:** choose ImagePolicyWebhook only if the rule must not be changeable through the API. Even then compare it with manifest-based admission configuration.

### Policy engines that verify signatures

Two examples in outline. [[10 - Policy Engines - Kyverno and Gatekeeper]] covers engines in general.

**Sigstore policy-controller** (v0.15.1) is an admission controller from the Sigstore project. Rules are `ClusterImagePolicy` objects.

```yaml
apiVersion: policy.sigstore.dev/v1beta1
kind: ClusterImagePolicy
metadata:
  name: web-provenance
spec:
  images:
    - glob: "registry.example.com/web**"
  authorities:
    - name: release-pipeline
      signatureFormat: bundle
      keyless:
        url: https://fulcio.sigstore.dev
        identities:
          - issuer: https://token.actions.githubusercontent.com
            subjectRegExp: ^https://github\.com/example-org/web/\.github/workflows/release\.yml@refs/tags/v[0-9.]+$
      attestations:
        - name: must-have-provenance
          predicateType: https://slsa.dev/provenance/v1
```

- It works only in namespaces labelled `policy.sigstore.dev/include: "true"`. **Whoever may change labels on a namespace can switch it off.**
- Every matching policy must pass. Within one policy, one authority is enough.
- An image that matches no policy is refused by default (`no-match-policy`).
- It first replaces tags by digests, then verifies, also for Deployments and other workloads.
- It uses the Pod's own pull Secrets to read signatures.
- For the bundle format it supports attestations but not plain signatures, according to its documentation. cosign v3 writes bundles by default. Test the pair of versions that you plan to use.

**Kyverno** (v1.20.0) has the kind `ImageValidatingPolicy` (`policies.kyverno.io/v1`, stable). It verifies cosign and Notary signatures and attestations, can replace tags with digests, and can read fields inside an attestation. Unlike policy-controller, it does not use the Pod's pull Secrets. Credentials must be configured in the policy and live in Kyverno's namespace. The older image rules in `ClusterPolicy` are deprecated since v1.19 and no longer executed in v1.20.

Both add a call to the registry, and possibly to Sigstore services, to the creation of a Pod. Plan for these failures:

- **The registry or the webhook is down.** With `failurePolicy: Fail`, no matching Pod can be created, including replacements after a node failure. With `Ignore`, nothing is checked. Choose per namespace and exempt what the webhook itself needs.
- **The API server's time limit.** A webhook has at most 30 seconds. Pods with many images need several lookups.
- **System images.** The images of your network plugin and other add-ons need a rule too, or the cluster cannot repair itself.

### Verification on the node

**containerd** can call programs that decide about a pull. They are placed in `/opt/containerd/image-verifier/bin` by default and get the image name and the resolved digest. Exit code 0 allows the pull. All of them must agree. A timeout blocks the pull. If the directory is missing or empty, nothing is blocked, so a node that was set up incompletely is open. If there are more programs than `max_verifiers` (10 in the documented example), the rest are skipped.

> [!question] Verify on your nodes
> containerd's documentation presents verifiers as a feature of its *transfer service*. The runtime can also pull in a "local" mode, and it changes to that mode by itself if certain older options are configured (such as registry mirrors in the main configuration file). Confirm with a test image that must be refused that the verifiers run in your configuration.

containerd runs the verifiers when an image is *pulled*. An image that is already on the node was checked, if at all, under the rules of that day.

**CRI-O** uses a signature policy file (`/etc/containers/policy.json` by default) and can have one file per namespace in `/etc/crio/policies`. It applies the policy at the pull. If a file for the namespace exists, it checks again when it creates a container (`server/container_create.go`), so a stricter namespace policy also reaches images that are already on the node.

If a runtime reports a failed signature in the agreed form, the kubelet shows the waiting reason `SignatureValidationFailed` instead of the general `ErrImagePull`.

### What admission cannot see

- **Static pods.** The kubelet reads them from files and runs them without asking the API server. Protect the nodes, or verify in the runtime.
- **Images that were loaded on a node by hand.**
- **What a container downloads after it starts.** A perfectly signed image can fetch and run a script. Limit outgoing traffic ([[10 - Network Policies]]), use a read-only root filesystem ([[06 - Pod Security - Security Contexts and Pod Security Standards]]), and watch at run time.

## Base images

The base image decides how much software you ship that your program does not need. Each extra package is one more thing to patch and one more tool for an intruder.

| Base | Contains | Good for | Cost |
|---|---|---|---|
| `scratch` | Nothing | One statically linked binary | No certificates, time zones or user file unless you add them. No tools |
| Distroless (Google) | The application's runtime dependencies. No shell, no package manager | Compiled programs, Java, Python, Node.js | Debugging needs another method. `:latest` tags move |
| Minimal distribution (for example Alpine) | A small system with a shell and a package manager | Programs that need a few system packages | More to patch. Alpine uses the C library musl, which behaves differently in places ([[07 - Cluster DNS and Service Discovery]]) |
| Full distribution | Everything | Build stages | Most findings, largest image |

The distroless project gives sizes of about 2 MiB for its smallest image, 5 MiB for Alpine and 124 MiB for Debian. Size is not the point. The number of components is.

- **Debugging without a shell** works with an ephemeral container ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). The Kubernetes security checklist recommends exactly this combination: no shell or debug tools in the production image.
- **Small does not mean patched.** A `scratch` image with a two-year-old binary has old code in it, and a scanner may see little. Rebuild regularly even without code changes. **Rule of thumb:** at least as often as your base image is published. To test it, compare the base digest in the newest build with the base image's current digest.
- **Pin the base by digest too, and verify it before the build.** Distroless images are signed keyless, and their documentation names the expected identity.
- **Use a numeric, non-root `USER`,** so that `runAsNonRoot` works.

## How Kubernetes signs its own releases

Your cluster's own images and binaries are part of the supply chain. The documentation page *Verify Signed Kubernetes Artifacts* (beta since v1.26, KEP-3031) names four things to verify, with **three different identities**. The issuer is `https://accounts.google.com` for all of them.

| Artifact | Certificate identity | Command |
|---|---|---|
| Binaries and tarballs on dl.k8s.io | `krel-staging@k8s-releng-prod.iam.gserviceaccount.com` | `cosign verify-blob` |
| Images on registry.k8s.io (signature) | `krel-trust@k8s-releng-prod.iam.gserviceaccount.com` | `cosign verify` |
| Provenance of the release and its images | `krel-staging@k8s-releng-prod.iam.gserviceaccount.com` | `cosign verify-blob-attestation`, `cosign verify-attestation` |
| Verification summary of an image | `promoter-summaries@k8s-releng-prod.iam.gserviceaccount.com` | `cosign verify-attestation` |

The identities follow the process. The release tool `krel` builds into a staging area and signs as `krel-staging`. An image *promoter* then copies approved images to registry.k8s.io, keeps their digests, and signs them as a second identity. Because the digest stays the same, provenance written for the staging image is still about the image you pull.

Provenance and summaries exist for releases published since v1.38.0-beta.0, including later patch releases of older minor versions. According to the documentation the summary claims **SLSA Build level 1 or higher**. Do not read more into it.

To check a `kubectl` download, with the values from the documentation:

```bash
URL=https://dl.k8s.io/release/v1.38.0
curl -sSfL "$URL/provenance.json" -o provenance.json
curl -sSfL "$URL/bin/linux/amd64/kubectl" -o kubectl

cosign verify-blob-attestation kubectl \
  --bundle provenance.json \
  --type slsaprovenance1 \
  --certificate-identity krel-staging@k8s-releng-prod.iam.gserviceaccount.com \
  --certificate-oidc-issuer https://accounts.google.com
```

Compare this with downloading `kubectl.sha256` from the same server. The checksum protects against a damaged download. Whoever can replace the binary there can replace the checksum as well. The signature does not depend on the server.

After verifying the images, the documentation suggests using them by digest. For a cluster installed with kubeadm, also think about where the images come from: a private mirror should copy the signatures and attestations along with the images, or nothing can be verified behind it.

## Worked examples

### Example 1: four pods, one node, one private image

> [!info] Illustrative
> Derived from the v1.38.0 kubelet code. Nothing was run. The node uses the default policy `NeverVerifyPreloadedImages`. The image `registry.example.com/payments/api:2.1.0` is private.

| Time | Event | What the kubelet does | Result |
|---|---|---|---|
| 10:00 | Pod A in `payments` with Secret `registry-login`, `IfNotPresent` | Not on the node. Writes an intent, pulls with the Secret, writes a record with the Secret's identity and hash, deletes the intent | Runs |
| 10:05 | Pod B in `payments`, same Secret | On the node. A record exists, so a check is needed. Same hash | Runs. Registry not asked. Event: "already present on machine and can be accessed by the pod" |
| 10:10 | Pod C in `shop`, no Secret, `IfNotPresent` | A check is needed. No match. Pulls without credentials. The registry refuses | `ErrImagePull`, then `ImagePullBackOff` |
| 10:12 | A second pod like C, but with `Never` | A check is needed. No match | `ErrImageNeverPull`, as if the image were missing |
| 10:20 | Pod D in `shop` with its own Secret, a copy of the same login | Different Secret, same hash | Runs. The Secret of `shop` is added to the record |
| 10:30 | The registry goes down. Pod A's container crashes | Same Secret, record matches | Restarts |
| 10:40 | Somebody deletes `registry-login` in `payments`. Pod B's container crashes | The Secret cannot be read, so no match. Pulls without credentials | `ImagePullBackOff` |

The last two rows show the character of this design. It tolerates a missing registry. It does not tolerate a missing credential.

Had the node pulled the image with a node-wide credential at 10:00, the record would say `nodePodsAccessible`, and pod C would have run at 10:10.

### Example 2: verifying the provenance of Kubernetes v1.38.0

> [!info] How this was built
> I downloaded the real `provenance.json` of v1.38.0 and the published checksum of `kubectl` for linux/amd64 on 2026-12-28 and examined the file offline. Steps marked "checked" were recomputed with OpenSSL and a short script. Steps marked "not checked" need Sigstore's trusted root, which I did not use. cosign itself was not run, so this is a demonstration of the mechanism and not a verification of the release.

**The bundle.** It contains one certificate, one Rekor entry, and a signed envelope with an in-toto statement.

| Step | Value in the file | Status |
|---|---|---|
| 1. Artifact digest | `kubectl` has SHA-256 `1926169e...9c6cdd` according to the published checksum file | Read, the binary itself was not hashed |
| 2. Log entry | The entry has index 91675861 in a tree of 91675914 entries. Hashing the entry with the 21 hashes of the inclusion proof gives the stated root hash. The entry holds the same signature, the same certificate and the hash of the same statement | Checked |
| 2b. Log's own signature | Rekor's signature on that root hash, and on the entry's time | Not checked |
| 3. Time | The entry was logged at 2026-12-16 16:25:17 UTC | Read |
| 4. Certificate validity | 16:25:17 to 16:35:17 UTC, exactly ten minutes. The time from step 3 is inside | Checked |
| 4b. Certificate chain | Issued by `sigstore-intermediate` | Not checked |
| 5. SCT | Present, 16:25:17.433 UTC | Not checked |
| 6. Signature | The envelope's signature is valid for the certificate's public key | Checked |
| 6b. Subject | The statement lists 100 subjects. The entry for `bin/linux/amd64/kubectl` has the digest from step 1 | Checked |
| 7. Identity | Subject `krel-staging@k8s-releng-prod.iam.gserviceaccount.com`, issuer `https://accounts.google.com`. Both are the values that the documentation tells you to expect | Compared |

**The claim.** Only now is it worth reading the content:

| Field | Value |
|---|---|
| `predicateType` | `https://slsa.dev/provenance/v1` |
| `builder.id` | `https://git.k8s.io/release/docs/krel` |
| `externalParameters.releaseBranch` | `release-1.38` |
| `resolvedDependencies[0].uri` | `git+https://github.com/kubernetes/kubernetes@refs/tags/v1.38.0` |
| `resolvedDependencies[0].digest.gitCommit` | `bc998a1c03da86cbfa27d4904077a94ac827033f` |

That commit is indeed what the tag `v1.38.0` points to in the source repository. The chain is complete: file, digest, statement, signature, identity, source commit.

Three lessons:

- The build ran from 13:19 to 13:45 UTC, and the signature was made at 16:25 UTC. The certificate covers the *signing*, not the build.
- Leave out step 7 and everything else still passes for a file that a stranger signed.
- The unchecked steps are not optional in real life. Without 2b, 4b and 5, somebody could create a private certificate authority and a private log and produce a file in which all the other steps succeed. A verifier has to bring its own root of trust.

### Example 3: a moved tag, with and without a digest

> [!info] Illustrative
> Constructed. Tag `1.4.2` points to digest D1, which is signed. After the deployment, an attacker with push rights moves the tag to D2, which is unsigned. Nodes 1 to 3 already have D1. Node 4 is new. Where the table does not say otherwise, the pull policy is `IfNotPresent`.

| Setup | Existing pods crash and restart | A new pod on node 4 |
|---|---|---|
| Tag, `IfNotPresent`, no policy | D1 | **D2 runs** |
| Tag, `Always`, no policy | **D2 runs** | **D2 runs** |
| Tag, signature policy that only checks | D1. The kubelet starts it, admission is not involved | Refused at creation, because the tag now means D2 |
| As above, but the tag is moved between admission and pull | D1 | **D2 runs** |
| Tag, signature policy that writes the digest into the Pod | D1 | Refused at creation |
| Digest in the Deployment | D1 | D1 |

The second-last row is safe but fails: no new pods until the tag is repaired. The last row is safe *and* keeps working. That is the argument for pinning in the manifest even if you verify signatures.

## Good practice

- **Reference images by digest in workload templates.** *Documented* (Images, Security Checklist). Keep the tag for people.
- **Never move a published tag.** *Rule of thumb*, because every cache and every reader assumes that it does not move. If your registry can refuse to overwrite tags, switch that on. Test by pushing twice.
- **Leave `KubeletEnsureSecretPulledImages` on, and replace nodes after enabling it.** *Documented*: images from before count as preloaded.
- **Prefer short-lived credentials from a credential provider over pull Secrets, with ServiceAccount tokens where tenants must be separated.** *Rule of thumb*: nothing to copy from a Secret, and the kubelet records the ServiceAccount. Test with two ServiceAccounts, one of them without access.
- **Create a new pull Secret and switch workloads before you delete the old one.** *Rule of thumb*, from the restart behaviour above. Test by deleting a Secret in a test namespace and killing a container.
- **Verify identity and issuer, exactly.** *Documented* by cosign as required for keyless verification.
- **Introduce enforcement in steps: audit, warn, then deny, one namespace after the other.** *Rule of thumb*. Test by listing what would have been refused in the last month.
- **Give each signature policy an owner and a tested emergency procedure.** *Rule of thumb*: signing services and registries fail too.
- **Watch the transparency log for your own identities.** *Documented* in the Sigstore threat model. A signature you did not make is the sign of a stolen identity.
- **Restrict who can push.** *Rule of thumb*: push rights to a repository are deployment rights for everything that uses its tags.
- **Keep secrets out of images.** *Documented* (Images): put sensitive data into a Secret instead.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `ImagePullBackOff` although the image is on the node | The pod's credentials are not in the kubelet's record, and the pull that followed failed | Give the pod a valid pull Secret or ServiceAccount. Check the registry |
| `ErrImageNeverPull`, but the runtime lists the image | The verification policy requires a check, and `Never` forbids the pull | Preload it with the default policy, put it on the allow list, or use `IfNotPresent` |
| Running pods are fine, restarted ones fail to pull | The pull Secret was deleted, or the registry is down with `Always` | Restore the Secret. Reconsider `Always` |
| A public image fails with an authorization error | An expired credential matches the same registry | Remove or renew it |
| The registry refuses, and the plugin looks healthy | The credential provider failed and the kubelet only logged it | Read the kubelet log and the plugin metrics |
| The kubelet does not start after a configuration change | Misspelled policy, allow list with another policy, or a missing plugin binary | Read the validation error in the kubelet log |
| The same tag behaves differently on different nodes | The tag was moved | Compare `imageID`, then pin the digest |
| A signature "verifies", but the image is not yours | No expected identity, or a loose regular expression | Fix the subject and issuer, anchor the expression |
| Verification fails after a signing tool upgrade | New bundle format on one side, old format on the other | Check what both versions read and write. Sign in both forms for a while |
| Verification fails only for a private mirror | Signatures and attestations were not copied | Copy referrers and `.sig` tags too |
| No Pods can be created anywhere | The signature webhook or its registry is down, with `failurePolicy: Fail` | Follow the emergency procedure. Exempt system namespaces |
| The workload starts on some nodes and never on those with another CPU architecture | The digest of one platform's manifest was pinned | Pin the index digest |

## Debugging

### From the outside in

1. **What runs?** Compare what was asked for with what was started:

```bash
kubectl -n shop get pods -l app=web -o custom-columns='POD:.metadata.name,NODE:.spec.nodeName,ASKED:.spec.containers[0].image,RUNS:.status.containerStatuses[0].imageID'
```

2. **Why does it wait?** Read `state.waiting.reason` and `message`, then the events:

| Event reason | Message (from the source) | Meaning |
|---|---|---|
| `Pulled` | `Container image "..." already present on machine and can be accessed by the pod` | The local image was used after the credential check allowed it |
| `Pulled` | `Container image "..." already present on machine` | The same with the feature gate off |
| `Pulling` | `Pulling image "..."` | A pull started. If you know that the image is on the node, the check failed or the policy is `Always` |
| `Failed` | `Failed to pull image "...": ...` | The registry's or runtime's error follows |
| `BackOff` | `Back-off pulling image "..."` | Waiting for the next attempt |
| `ErrImageNeverPull` | `Container image "..." is not present with pull policy of Never` | Missing, *or* not allowed for this pod |
| `FailedToRetrieveImagePullSecret` | `Unable to retrieve some image pull secrets (...)` | The Secret is missing in the Pod's namespace |

3. **Which credentials does the Pod have?** Look at `spec.imagePullSecrets` of the *Pod*, not of the Deployment, because admission may have added those of the ServiceAccount.
4. **What does the node know?** An administrator on the node can read the records in `/var/lib/kubelet/image_manager/pulled`. File names are hashes, so search the content for the image name. Do not edit the files.

### Metrics

All of these are alpha and come from the kubelet.

| Metric | Use |
|---|---|
| `kubelet_imagemanager_image_mustpull_checks_total` with `result` | `credentialPolicyAllowed`, `credentialRecordFound`, `mustAuthenticate`, `error`. Many `mustAuthenticate` results mean that the registry is needed often |
| `kubelet_image_manager_ensure_image_requests_total` with `pull_policy`, `present_locally`, `pull_required` | `present_locally="true"` with `pull_required="true"`: images present but not accepted |
| `kubelet_credential_provider_plugin_errors_total`, `kubelet_credential_provider_plugin_duration` | Broken or slow plugins |
| `kubelet_credential_provider_config_info` | Hash of the provider configuration, to find nodes that differ |

### Signatures

Ask in this order: does the reference resolve to the digest you expect? Is anything attached to that digest? In which format? Which identity does the certificate contain? `cosign verify` prints the subject and issuer that it found if none matches. For a refusal by ImagePolicyWebhook that did *not* happen, look in the audit log for the annotation `imagepolicywebhook.image-policy.k8s.io/failed-open`.

### Where the docs and the code differ

| Topic | Documentation | v1.38.0 | What it means for you |
|---|---|---|---|
| Name of the allow-list policy | `NeverVerifyAllowListedImages` (Images) | `NeverVerifyAllowlistedImages`, with a small l (`staging/src/k8s.io/kubelet/config/v1beta1/types.go`). The kubelet configuration reference has it right | The spelling from the Images page stops the kubelet with a validation error |
| Rotated pull credentials | Need a new pull from the registry (Images) | Accepted without a pull if they come from the same Secret object (`pullmanager/image_pull_manager.go`, KEP-2535) | Rotation does not force a new check |
| Record directory | "`image_registry` directory" and, in the next sentence, `/var/lib/kubelet/image_manager` (Local Files And Paths Used By The Kubelet) | `image_manager` (`pullmanager/fs_pullrecords.go`) | Look in `image_manager` |
| Two providers return the same key | The value of the earlier provider is used (kubelet credential provider) | Both are kept and tried in order (`pkg/credentialprovider/keyring.go`) | If the first login fails, the second is still tried |
| Verifying release images with cosign 3 | `cosign verify registry.k8s.io/...` without a format option (Verify Signed Kubernetes Artifacts) | Not Kubernetes code: cosign v3.1.7 looks only at bundles if any are attached (`cmd/cosign/cli/verify/verify.go`). The v1.38.0 `kube-apiserver-amd64` image has bundles for attestations and an old-style `.sig` signature | By reading the code, I expect "no matching signatures exist". Try `--new-bundle-format=false`. Not run |

The case of a reference with both `latest` and a digest is described in [[01 - Pods]].

## Checklist

- [ ] Every production workload names images by digest, and the digest is that of the index
- [ ] Published tags cannot be overwritten in the registry
- [ ] I know which credential source each registry uses, and which of them are node-wide
- [ ] Kubelet credential verification is on, with a policy I chose, and nodes were replaced after it was enabled
- [ ] The allow list contains only images that every pod may use
- [ ] Pull Secrets are replaced in an order that keeps restarts working
- [ ] Signature checks fix both identity and issuer
- [ ] Policies cover init containers, ephemeral containers and image volumes
- [ ] The digest that is verified is the digest that runs
- [ ] I know what happens to Pod creation if the registry, the webhook or the signing service is down
- [ ] SBOMs are produced at build time, and running images are scanned again regularly
- [ ] Base images are small, pinned, verified and rebuilt on a schedule
- [ ] Kubernetes binaries and images are verified before they enter my mirror
- [ ] Someone monitors the transparency log for our signing identities

## Try it yourself

All of these need a throwaway cluster that you can afford to break.

1. **See the check at work.** Goal: tell the rows of the decision table apart. Use a private repository and one node. Start a pod with a pull Secret, then one without, then one with the same login in another namespace. Observe the events and the record file after each step. Then delete the Secret and make the first container crash.
2. **Watch a tag move.** Goal: see that a restart can change code. Push two different images to one tag, one after the other, with a workload running in between. Compare `imageID` for `IfNotPresent`, for `Always` and for a digest.
3. **Verify a release by hand.** Goal: understand each step of a signature check. Download the provenance of a Kubernetes release, decode the certificate and the statement with ordinary tools, and find the identity, the validity time and the digest of one binary. Then let cosign verify it, once with the right identity and once with a wrong one.
4. **Break your own policy.** Goal: learn the failure behaviour before an incident does. Install a signature policy for one namespace, block its access to the registry, and delete a pod of a Deployment there. Observe where the error appears and how long the workload stays below its replica count.

## Sources

Kubernetes documentation (kubernetes.io):

- Images, `/docs/concepts/containers/images/`
- Pull an Image from a Private Registry, `/docs/tasks/configure-pod-container/pull-image-private-registry/`
- Configure a kubelet image credential provider, `/docs/tasks/administer-cluster/kubelet-credential-provider/`
- Verify Signed Kubernetes Artifacts, `/docs/tasks/administer-cluster/verify-signed-artifacts/`
- Admission Control in Kubernetes (AlwaysPullImages, ImagePolicyWebhook), `/docs/reference/access-authn-authz/admission-controllers/`
- Kubelet Configuration (v1beta1), `/docs/reference/config-api/kubelet-config.v1beta1/`
- Local Files And Paths Used By The Kubelet, `/docs/reference/node/kubelet-files/`
- Security Checklist, `/docs/concepts/security/security-checklist/`
- Blog, for history: "Kubernetes v1.33: Image Pull Policy the way you always thought it worked!" (2025-05-12), "The Invisible Rewrite: Modernizing the Kubernetes Image Promoter" (2026-03-17)

KEPs (the GitHub repository `kubernetes/enhancements`): 2535 Ensure Secret Pulled Images; 4412 Projected Service Account Tokens for Kubelet Image Credential Providers; 3031 Signing release artifacts; 3027 SLSA Compliance in the Kubernetes Release Process (still provisional).

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/kubelet/images/image_manager.go`; `pkg/kubelet/images/pullmanager/`; `pkg/kubelet/kuberuntime/kuberuntime_image.go`; `pkg/kubelet/kubelet.go`; `pkg/credentialprovider/`; `plugin/pkg/admission/alwayspullimages/admission.go`; `plugin/pkg/admission/imagepolicy/`; `pkg/apis/core/v1/defaults.go`; `staging/src/k8s.io/kubelet/config/v1beta1/types.go`; `staging/src/k8s.io/kubelet/pkg/apis/credentialprovider/v1/types.go`; `staging/src/k8s.io/cri-api/pkg/errors/errors.go`; `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- Sigstore documentation, docs.sigstore.dev, from the GitHub repository `sigstore/docs` (2026-12-10): Overview, Signing Overview, Verifying Signatures, Timestamps, Threat Model, Certificate Issuing Overview, Bundle Format, Policy Controller
- The GitHub repositories `sigstore/cosign` at tag v3.1.7 (`pkg/cosign/verify.go`, `pkg/cosign/verify_bundle.go`, `cmd/cosign/cli/verify/verify.go`, `specs/BUNDLE_SPEC.md`), `sigstore/sigstore-go` at tag v1.4.2 (`pkg/verify/signed_entity.go`, `pkg/verify/tlog.go`), `sigstore/policy-controller` at tag v0.15.1 (`pkg/webhook/validator.go`, `config/500-webhook-configuration.yaml`)
- Kyverno documentation, ImageValidatingPolicy and Migration to CEL, from the GitHub repository `kyverno/website` (2026-12-22)
- SLSA specification v1.2, slsa.dev: Build track, Source requirements, Verifying artifacts, Build provenance, Verification summary
- The GitHub repository `containerd/containerd` at tag v2.4.4: `docs/image-verification.md`, `docs/containerd-2.0.md`, `docs/cri/config.md`; the GitHub repository `cri-o/cri-o` at tag v1.37.5: `docs/crio.conf.5.md`, `server/container_create.go`
- The GitHub repositories `aquasecurity/trivy` at tag v0.77.0 (`docs/guide/scanner/vulnerability.md`, `docs/guide/supply-chain/`), `anchore/grype` at tag v0.124.0 (`README.md`), `openvex/spec` at tag v0.2.0, `GoogleContainerTools/distroless` (`README.md`, 2026-12-18)
- SPDX Specifications, spdx.dev; CycloneDX Specification Overview, cyclonedx.org; Notary Project Overview, notaryproject.dev; Docker Docs, Base images (all read 2026-12-28)
- Release files `https://dl.k8s.io/release/v1.38.0/provenance.json` and `bin/linux/amd64/kubectl.sha256`, and the attachments of `registry.k8s.io/kube-apiserver-amd64:v1.38.0` (read 2026-12-28)

## Self-check questions

1. A pod without credentials names a private image that another pod pulled to the same node with a Secret. The policy is `IfNotPresent` and the kubelet has default settings. What happens, and what would have happened in v1.34 with default settings?
2. Why does the kubelet write a record *before* it pulls an image?
3. Your cluster pulls from a cloud registry with a plugin that uses the node's identity. Does the kubelet's credential verification separate your tenants?
4. A colleague shows you a successful keyless verification of an image without an expected identity. What has been proven?
5. A certificate was valid for ten minutes in December. Why can the signature still be verified in June?
6. A signature policy checks tags at admission but leaves the Pod unchanged. Describe how an unsigned image can still run.
7. What does SLSA Build L3 add to L2, and why does it matter if a dependency is malicious?
8. An image is signed, has provenance and passed a scan last month. Name two reasons why it might still be a bad idea to run it.

> [!success]- Answers
> 1. The kubelet finds a record that does not match the pod, so it pulls with the pod's (missing) credentials. The registry refuses, and the pod goes to `ImagePullBackOff`. In v1.34 the feature was alpha and off, so the pod would have run the image.
> 2. If the kubelet crashes during the pull and the runtime finishes it, the image would later look preloaded and be free for all pods. The intent marks it as pulled by the kubelet, so credentials are checked.
> 3. No. A credential without a ServiceAccount is recorded as accessible to all pods on the node. Use ServiceAccount tokens with the plugin, or pull Secrets.
> 4. Only that somebody with some identity signed this digest and that it was logged. Anyone can do that for a public image. The identity has to be compared with an expected value.
> 5. The verifier checks that the certificate was valid at the time of signing. That time comes from the transparency log entry or from a signed timestamp.
> 6. The policy resolves the tag to a signed digest and allows the Pod. Before the kubelet pulls, or before a later pull, the tag is moved to an unsigned image. The kubelet resolves the tag itself. Requiring or inserting a digest closes the gap.
> 7. L3 requires that builds are isolated from each other and that build steps cannot reach the secret that signs the provenance. At L2 a malicious dependency that runs in the build might reach that secret and sign false provenance.
> 8. For example: a vulnerability was published after the scan. The source itself is malicious or flawed. It is an old release that somebody rolled back to. The signing identity was stolen. The scanner did not recognise a component.

**Next:** [[10 - Policy Engines - Kyverno and Gatekeeper]]
