#argocd #security #threat-model #multi-tenancy

# Past Argo advisories and what they teach

> [!abstract] What you will learn
> - Every security advisory the Argo projects have published in their GitHub repositories, as read on 2026-11-30: 76 for Argo CD, 24 for Argo Workflows, 3 for Argo Events, and none for Argo Rollouts or Argo CD Image Updater, each with its GHSA and CVE identifiers, severity and patched versions exactly as published.
> - Ten lessons that group those advisories: unauthenticated input, authentication and sessions, authorization missing on one path, user input merged over admin templates, content escaping its directory, tools that run commands, secrets in responses and logs, the UI as an attack surface, shared services trusted by network position, and exhaustion.
> - Which threat model vectors in this module each lesson backs, and which controls would have limited each class before a fix existed.
> - What the history says as a whole: incomplete fixes that needed second and third advisories, old issues published years later, fixes shipped on several release lines at once.
> - How to read an advisory's version fields, why the older ones are not machine-readable, and how to build a small check that tells you which advisories apply to what you run.
> - Where some of the fixes live in the code at the pinned tags, so you can see what "fixed" means.

## The problem

Ravi has read the threat models in this module. They list what could go wrong at each boundary, and they cite advisories as precedent. He still has two questions a threat model does not answer directly. Which of these things actually happened, and how often? And when a new advisory lands on a Friday afternoon, how does he decide whether it matters to his installation, and how fast?

Published advisories answer the first question. They are the record of attacks that worked, at least in a researcher's lab, against real Argo code. Read one at a time they are a patch list; read together they show where the projects' boundaries keep breaking, which tells you where to spend defence in depth now, before the next one. This chapter reads them together. It groups every published advisory of the Argo projects by the lesson it teaches, maps each lesson to the threat model vectors in [[03 - Threat Model - Argo CD Control Plane]], [[04 - Threat Model - Repo Server and Manifest Generation]], [[05 - Threat Model - Multi-Tenant Argo CD]], [[06 - Threat Model - ApplicationSets with SCM Generators]], [[07 - Threat Model - Argo Workflows]] and [[08 - Threat Model - Argo Events Webhooks]], and ends with a way to answer the second question.

## Where the advisories come from

A GitHub security advisory (GHSA) is a vulnerability report published by a repository's maintainers through GitHub. Its identifier looks like `GHSA-xxxx-xxxx-xxxx`. Many also carry a CVE identifier (Common Vulnerabilities and Exposures, the industry-wide numbering scheme), but not all: 18 of the 76 Argo CD advisories and 8 of the 24 Workflows advisories have none. Every advisory in this chapter was fetched from the GitHub REST API (`GET /repos/{owner}/{repo}/security-advisories`, read 2026-11-30) for each repository; nothing is quoted from memory or from secondary sources.

| Project | Repository | Published advisories | Severities |
|---|---|---|---|
| Argo CD | `argoproj/argo-cd` | 76 | 16 critical, 23 high, 34 medium, 3 low |
| Argo Workflows | `argoproj/argo-workflows` | 24 | 1 critical, 14 high, 6 medium, 3 low |
| Argo Events | `argoproj/argo-events` | 3 | 1 critical, 2 high |
| Argo Rollouts | `argoproj/argo-rollouts` | 0 | |
| Argo CD Image Updater | `argoproj-labs/argocd-image-updater` | 0 | |

The repository endpoints for Argo Rollouts and Argo CD Image Updater returned empty lists, and the global GitHub advisory database (`GET /advisories?ecosystem=go&affects=<module>`) returned nothing for either module on the same day. "No published advisories" is a statement about the record, not a security rating: both projects run with real privileges ([[02 - Rollouts Architecture and the Rollout Resource]], [[01 - Image Updater Architecture]]), and the absence of advisories means nobody has published one, not that the code has no weaknesses.

> [!info] How to read the tables
> The tables below copy four fields exactly as the API returned them: the GHSA ID, the CVE ID (`none` where there is none), the severity, and the patched versions. The summary is the advisory's own title, also verbatim, typos included. Patched versions are per package. When an advisory lists several packages (for example the Go modules `github.com/argoproj/argo-cd`, `.../v2` and `.../v3`), each is shown as `module: versions`. `(none listed)` means the advisory gives no patched version for that package, which in practice means "upgrade to a newer major line"; `N/A` is the literal text in the advisory. Some fields contain oddities (a version like `2.7.113`, ranges written in prose); they are reproduced as published, not corrected. Check the advisory page itself before acting on any row.

## A map of the lessons

```mermaid
flowchart LR
    subgraph IN["Who supplies the input"]
        NET["Anyone on the network"]
        USR["Authenticated users"]
        TEN["Tenants: repositories, templates, CRs"]
        PODS["Pods inside the cluster"]
    end
    subgraph LES["Lessons"]
        L1["1 Unauthenticated input"]
        L2["2 Authentication and sessions"]
        L3["3 Authorization missing on one path"]
        L4["4 User input merged over admin templates"]
        L5["5 Content escapes its directory"]
        L6["6 Tools run commands"]
        L7["7 Secrets in responses and logs"]
        L8["8 The UI renders attacker content"]
        L9["9 Services trusted by network position"]
        L10["10 Exhaustion and crashes"]
    end
    NET --> L1
    NET --> L2
    USR --> L3
    USR --> L7
    TEN --> L4
    TEN --> L5
    TEN --> L6
    TEN --> L8
    PODS --> L9
    TEN --> L10
    NET --> L10
```

Read the left column as "whose input broke the boundary". Most of the history is not anonymous attackers on the internet; it is users and tenants who already have some access, using a path that checked less than its neighbours.

## Lesson 1: unauthenticated endpoints parse attacker input

Webhook endpoints exist to accept requests from systems that hold no session. They therefore parse untrusted bodies before any authentication, which makes them the most direct route for someone with no account. Argo CD's `/api/webhook` has crashed the API server repeatedly from a single request: an unbounded body, malformed Bitbucket Server, Azure DevOps and Gogs payloads, an empty repository path, and a generic pre-authentication crash fixed in the v3.6.3, v3.5.9 and v3.4.15 patch releases. One webhook bug went beyond availability: a forged Bitbucket Cloud push made Argo CD send stored repository credentials to a host taken from the payload. The Workflows webhook interceptor and several Argo Events receivers read whole bodies before size limits were added.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-pfgj-mh5m-2p48 | CVE-2021-26923 | medium | 2021-03-02 | Unprotected endpoint leaks deployment details | 1.7.12, 1.8.4 |
| Argo CD | GHSA-87p9-x75h-p4j2 | CVE-2024-37152 | medium | 2024-06-06 | Unauthenticated Access to sensitive settings in Argo CD | 2.11.3, 2.10.12, 2.9.17 |
| Argo CD | GHSA-jmvp-698c-4x3w | CVE-2024-40634 | high | 2024-07-22 | Unauthenticated Denial of Service (DoS) Vulnerability via /api/webhook Endpoint in Argo CD | 2.11.6, 2.10.15, 2.9.20 |
| Argo CD | GHSA-f9gq-prrc-hrhc | CVE-2025-59531 | high | 2025-09-30 | Unauthenticated argocd-server panic via a malicious Bitbucket-Server webhook payload | argo-cd: N/A; v2: 2.14.20; v3: 3.2.0-rc2, 3.1.8, 3.0.19 |
| Argo CD | GHSA-gpx4-37g2-c8pv | CVE-2025-59538 | high | 2025-09-30 | Unauthenticated Remote DoS in Argo CD via malformed Azure DevOps git.push webhook | v2: 2.14.20; v3: 3.2.0-rc2, 3.1.8, 3.0.19 |
| Argo CD | GHSA-wp4p-9pxh-cgx2 | CVE-2025-59537 | high | 2025-09-30 | Unauthenticated DoS via malformed Gogs webhook payload | argo-cd: N/A; v2: 2.14.20; v3: 3.2.0-rc2, 3.1.8, 3.0.19 |
| Argo CD | GHSA-h67h-99w8-xf8r | none | high | 2026-11-20 | Unauthenticated webhook request with an empty repository path crashes the API server | argo-cd: (none listed); v2: (none listed); v3: 3.1.0 |
| Argo CD | GHSA-q4f6-wc8m-r246 | none | medium | 2026-11-24 | Bitbucket Cloud webhook sends stored repository credentials to a host taken from the webhook payload | 3.6.3, 3.5.9, 3.4.15 |
| Argo CD | GHSA-w7rw-fg89-2cjf | none | high | 2026-11-24 | A single unauthenticated request crashes the API server | argo-cd: (none listed); v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |
| Workflows | GHSA-jcc8-g2q4-9fxq | CVE-2026-42294 | high | 2026-04-23 | Unauthenticated Memory Exhaustion (DoS) in Webhook Interceptor | 3.7.14; 4.0.5 |
| Events | GHSA-5q86-62xr-3r57 | CVE-2022-31054 | high | 2022-06-13 | Uses of deprecated API can be used to cause DoS in user-facing endpoints | v1.7.1 |

**What it teaches.** Treat every pre-authentication parser as internet-facing code: cap body sizes, configure the per-provider secrets so unsigned requests stop early, rate-limit at the ingress, and never let a field in an unauthenticated payload choose where Argo sends credentials. **Model vectors:** T9 in [[03 - Threat Model - Argo CD Control Plane]], T9 in [[06 - Threat Model - ApplicationSets with SCM Generators]], T8 in [[07 - Threat Model - Argo Workflows]], T1 and T4 in [[08 - Threat Model - Argo Events Webhooks]].

## Lesson 2: authentication and sessions

Tokens that never expire, logouts that revoke nothing, audiences and certificates not verified, weak randomness in the login flow, brute-force limits that could be raced, crashed or overflowed, and terminal sessions that outlived the token or the permission that opened them. On the Workflows side, the history starts with the server's old default of running every request as itself (GHSA-rc7p-gmvh-xfx2) and continues to 2026, when a fake bearer token was still enough for some endpoints until every client-mode request had to pass a Kubernetes `SelfSubjectReview` (GHSA-hhfc-p593-43hf).

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-9h6w-j7w4-jr52 | CVE-2021-26921 | critical | 2021-03-02 | Unlimited validity of admin JWT | 1.7.12, 1.8.4 |
| Argo CD | GHSA-r642-gv9p-2wjj | CVE-2022-29165 | critical | 2022-05-18 | Argo CD will trust invalid JWT claims if anonymous access is enabled | 2.3.4, 2.2.9, 2.1.15 |
| Argo CD | GHSA-2m7h-86qq-fp4v | CVE-2022-31034 | high | 2022-06-21 | Insecure entropy in PKCE/Oauth2/OIDC params | 2.1.16, 2.2.10, 2.3.5, 2.4.1 |
| Argo CD | GHSA-7943-82jg-wmw5 | CVE-2022-31105 | high | 2022-07-12 | Certificate verification is skipped for connections to OIDC providers | 2.2.11, 2.3.6, 2.4.5 |
| Argo CD | GHSA-q9hr-j4rf-8fjc | CVE-2023-22482 | critical | 2023-01-25 | JWT audience claim is not verified | 2.6.0-rc5, v2.5.8, v2.4.20, v2.3.14 |
| Argo CD | GHSA-c8xw-vjgf-94hr | CVE-2023-40025 | medium | 2023-08-23 | Web terminal session doesn't expire | 2.6.14, 2.7.12, 2.8.1 |
| Argo CD | GHSA-x32m-mvfj-52xv | CVE-2024-21652 | medium | 2024-03-18 | Bypassing Brute Force Protection via Application Crash and In-Memory Data Loss | 2.10.4, 2.9.9, 2.8.13 |
| Argo CD | GHSA-2vgg-9h6w-m454 | CVE-2024-21662 | medium | 2024-03-18 | Bypassing Rate Limit and Brute Force Protection Using Cache Overflow | 2.10.4, 2.9.9, 2.8.13 |
| Argo CD | GHSA-v8wx-v5jq-qhhw | CVE-2024-41666 | medium | 2024-07-24 | The Argo CD web terminal session does not handle the revocation of user permissions properly. | 2.11.7,2.10.16,2.9.21 |
| Argo CD | GHSA-4439-h7jw-5cjj | CVE-2025-61560 | high | 2026-10-07 | Login failure rate limit can be bypassed via concurrent requests | argo-cd: (none listed); v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-86m4-q4hw-93p2 | CVE-2021-26922 | high | 2026-11-20 | Logging out does not revoke local user session tokens, which never expire | (none listed) |
| Workflows | GHSA-rc7p-gmvh-xfx2 | none | medium | 2021-07-22 | Attack on Kubernetes via Misconfigured Argo Workflows | v3.0.0 |
| Workflows | GHSA-prqf-xr2j-xf65 | none | low | 2021-08-18 | Potential privilege escalation on Kubernetes >= v1.19 when the Argo Sever is run with `--auth-mode=client` | v2.12.12, v3.0.9, v3.1.6 |
| Workflows | GHSA-6c73-2v8x-qpvm | none | medium | 2021-08-18 | Argo Server TLS requests could be forged by attacker with network access | v2.12.12, v3.0.9, v3.1.6 |
| Workflows | GHSA-hhfc-p593-43hf | none | medium | 2026-09-18 | Server: Information Disclosure with Fake Token in `client` mode | v4: 4.1.4; v4: 4.0.12; v3: (none listed) |

**What it teaches.** Authentication is a set of separate checks (signature, issuer, audience, expiry, revocation, rate of attempts), and each one has failed on its own. Prefer SSO (single sign-on through the organisation's identity provider) with short token lifetimes, give every automation token an expiry, keep `server` auth mode out of hosted Argo Workflows, and keep long-lived interactive features such as the web terminal behind narrow permissions. **Model vectors:** T1, T2 and T4 in [[03 - Threat Model - Argo CD Control Plane]]; T1, T2 and T3 in [[07 - Threat Model - Argo Workflows]].

## Lesson 3: an authorization check missing on one path

The largest group. In almost every case the check existed and worked on the main path, and a sibling path skipped it. Examples: a sync with a local manifest that did not require `override`, an update to a cluster Secret that did not check which cluster, the API not enforcing a project's `sourceNamespaces`, a sharded controller reconciling outside its namespaces, repository `upsert` that did not require `update`, delete hooks that skipped project checks, proxy-extension RBAC (role-based access control) that ignored the application namespace, the ApplicationSet delete endpoint skipping the namespace check its siblings had, and the SCM allow-list missing from two pull request providers. Workflows shows the same shape on endpoints that answer from caches or the database instead of calling Kubernetes as the caller: archived Workflows, WorkflowTemplates, sync limits in ConfigMaps, cross-namespace archive listing. Enumeration bugs (application, cluster and archived Workflow names discoverable through different error responses) belong here too.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-2f5v-8r3f-8pww | CVE-2022-1025 | critical | 2022-03-23 | Improper access control allows admin privilege escalation | 2.3.2, 2.2.8, 2.1.14 |
| Argo CD | GHSA-6p4m-hw2h-6gmw | CVE-2023-22736 | high | 2023-01-25 | Controller reconciles apps outside configured namespaces when sharding is enabled | 2.5.8, 2.6.0-rc5 |
| Argo CD | GHSA-3jfq-742w-xg8j | CVE-2023-23947 | critical | 2023-02-16 | Users with any cluster secret update access may update out-of-bounds cluster secrets | 2.3.17, 2.4.23, 2.5.11, 2.6.2 |
| Argo CD | GHSA-2q5c-qw9c-fmvq | CVE-2022-41354 | medium | 2023-03-23 | Authenticated but unauthorized users may enumerate Application names via the API | 2.4.28, 2.5.16, 2.6.7 |
| Argo CD | GHSA-g623-jcgg-mhmm | CVE-2023-50726 | medium | 2024-03-13 | Users with `create` but not `override` privileges can perform local sync | 2.10.3, 2.9.8, and 2.8.12 |
| Argo CD | GHSA-2gvw-w6fj-7m3c | CVE-2024-31990 | medium | 2024-04-15 | API server does not enforce project sourceNamespaces | 2.10.7, 2.9.12, 2.8.16 |
| Argo CD | GHSA-3cqf-953p-h5cp | CVE-2024-36106 | medium | 2024-06-06 | Authenticated users can enumerate clusters by name | 2.11.3, 2.10.12, 2.9.17 |
| Argo CD | GHSA-fmxq-cgp8-87wp | CVE-2026-77459 | critical | 2026-10-07 | AppProject restrictions bypassed by PreDelete/PostDelete resource hooks | v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-g3ff-q88g-chrj | none | medium | 2026-10-07 | Extension proxy RBAC ignores application namespace when applications-in-any-namespace is enabled | v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-8f76-vwjj-hxgq | none | high | 2026-11-20 | ApplicationSet SCM provider allowlist not enforced for Bitbucket Cloud and Azure DevOps pull request generators | 2.10.0 |
| Argo CD | GHSA-mfgm-4p7x-3ccr | none | high | 2026-11-24 | Repository create with upsert overwrites existing repositories without the update permission | v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |
| Argo CD | GHSA-rvmf-gjc9-wjgq | none | high | 2026-11-24 | ApplicationSet delete API ignores the allowed ApplicationSet namespaces | v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |
| Workflows | GHSA-h36c-m3rf-34h9 | CVE-2024-53862 | medium | 2024-12-02 | Server: Access to Archived Workflows with incorrect Token in `client` or `sso` mode | v3.6.2, v3.5.13 |
| Workflows | GHSA-56px-hm34-xqj5 | CVE-2026-28229 | critical | 2026-03-11 | Unauthorized access to Argo Workflows Template | 3.7.11; 4.0.2 |
| Workflows | GHSA-xchc-cqwg-g76q | CVE-2026-42297 | high | 2026-04-23 | Missing Authorization in Sync ConfigMap Provider | 4.0.5 |
| Workflows | GHSA-q65w-j2vp-47c4 | none | high | 2026-09-18 | Cross-Namespace IDOR in ListArchivedWorkflows via metadata.namespace!= Field Selector Bypass of NamespaceFilter SAR | 4.1.4 |
| Workflows | GHSA-m3m4-54f5-4wj2 | none | medium | 2026-09-18 | Server: Archived Workflow names are enumerable via `GET`, `DELETE`, resubmit, and retry | v4: 4.1.4; v4: 4.0.12; v3: (none listed) |

**What it teaches.** When you review or configure a feature, enumerate every path that reaches the same object (create and upsert, get and list and delete, live and archived, API and controller, main provider and the less popular ones) and check each. As an operator, add a second, independent check wherever you can: AppProject restrictions enforced by the controller behind API RBAC, `sourceNamespaces` behind ApplicationSet RBAC, Kubernetes RBAC behind the Argo Server. **Model vectors:** T3, T6 and T13 in [[03 - Threat Model - Argo CD Control Plane]]; T1, T6 and T8 in [[05 - Threat Model - Multi-Tenant Argo CD]]; T4 and T10 in [[06 - Threat Model - ApplicationSets with SCM Generators]]; T2 in [[07 - Threat Model - Argo Workflows]].

## Lesson 4: user input merged over an administrator's template

Several features let an administrator define the dangerous parts of a resource and a user fill in the rest. Workflows' `templateReferencing: Strict` and `Secure` restrict submitters to approved WorkflowTemplates; three advisories in a row found fields a submitter could still set that changed the pod (`podSpecPatch`, then `hostNetwork`, `securityContext` and `serviceAccountName`, then the artifact-GC pod's patch). Argo Events' EventSource and Sensor templates accepted any container field until GHSA-hmp7-x699-cvhq, so the "template" was a full pod. An earlier Workflows advisory let input parameters rewrite the workflow through expression templates.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Workflows | GHSA-h563-xh25-x54q | none | low | 2021-08-04 | Workflow re-write vulnerability using input parameter | v3.1.6 |
| Workflows | GHSA-3wf5-g532-rcrr | CVE-2026-31892 | high | 2026-03-11 | WorkflowTemplate Security Bypass via podSpecPatch in Strict/Secure Reference Mode | 4.0.2; 3.7.11 |
| Workflows | GHSA-3775-99mw-8rp4 | CVE-2026-42296 | high | 2026-04-23 | Incomplete fix for CVE-2026-31892: hostNetwork, securityContext, serviceAccountName bypass templateReferencing Strict/Secure | 3.7.14; 4.0.5 |
| Workflows | GHSA-48p8-g2fx-3wwm | CVE-2026-54526 | high | 2026-06-10 | Incomplete fix for CVE-2026-31892 / GHSA-3775-99mw-8rp4: ArtifactGC.PodSpecPatch bypass of Strict/Secure templateReferencing | v4: 4.0.6; v3: 3.7.15 |
| Events | GHSA-hmp7-x699-cvhq | CVE-2025-32445 | critical | 2025-04-13 | Users can gain privileged access to the host system and cluster with EventSource and Sensor CR | v1.9.6 |

**What it teaches.** A merge of user input over a trusted template must deny by default, walk nested fields, and remember that fields the template leaves empty are exactly the ones the user can fill. At v4.1.7 `ValidateUserOverrides` compares every field outside an explicit allow-list with its zero value, and checks the nested artifact-GC fields separately, which is the shape the fix converged on. Back such features with admission policy (Pod Security Admission) so a merge bug cannot produce a privileged pod. **Model vectors:** T6 and T7 in [[07 - Threat Model - Argo Workflows]]; T9 in [[08 - Threat Model - Argo Events Webhooks]].

## Lesson 5: content escapes its directory

The repo server renders many tenants' repositories on one filesystem, and the Workflows executor unpacks archives it did not create. Both have a long record of content that named a file outside its own directory: Helm value files by path or symlink, symlinked manifests and YAML, predictable Helm chart paths, symlinked parameter override files, Jsonnet imports by absolute path, tar archives with symlinks that wrote outside the extraction directory, ZipSlip (archive entries named `../../...`) in Workflows artifacts, its symlink variant, and traversal in object keys from cloud storage. Argo Events' Git trigger source had the same class.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-63qx-x74g-jcr7 | CVE-2022-24348 | high | 2022-02-03 | Path traversal and dereference of symlinks when passing Helm value files | 2.3.0, 2.2.4, 2.1.9 |
| Argo CD | GHSA-r9cr-hvjj-496v | CVE-2022-24730 | high | 2022-03-23 | Path traversal and improper access control allows leaking out-of-bound files from Argo CD repo-server | 2.1.11, 2.2.6, 2.3.0 |
| Argo CD | GHSA-h6h5-6fmq-rh28 | CVE-2022-24731 | medium | 2022-03-23 | Path traversal allows leaking out-of-bound files from Argo CD repo-server | 2.1.11, 2.2.6, 2.3.0 |
| Argo CD | GHSA-6gcg-hp2x-q54h | CVE-2022-24904 | medium | 2022-05-18 | Symlink following allows leaking out-of-bound manifests and JSON files from Argo CD repo-server | 2.3.4, 2.2.9, 2.1.15 |
| Argo CD | GHSA-q4w5-4gq2-98vm | CVE-2022-31036 | medium | 2022-06-21 | Symlink following allows leaking out-of-bounds YAML files from Argo CD repo-server | 2.1.16, 2.2.10, 2.3.5, 2.4.1 |
| Argo CD | GHSA-6jqw-jwf5-rp8h | CVE-2023-40026 | medium | 2023-09-27 | Path traversal allows leaking out-of-bound Helm charts from Argo CD repo-server | 2.3 |
| Argo CD | GHSA-m3vr-7329-44ww | CVE-2026-113672 | critical | 2026-10-07 | A Jsonnet import can read files from the repo-server | argo-cd: (none listed); v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-v9xr-fwqf-mgq4 | none | medium | 2026-11-20 | Parameter override files can follow symlinks out of the repository | argo-cd: (none listed); v2: 2.5.0 |
| Argo CD | GHSA-rq7v-q562-vwcq | none | high | 2026-11-20 | Symlinks in a tar archive allow writing files outside the extraction directory | v2: (none listed); v3: 3.3.16, 3.4.11, 3.5.5, 3.6.0-rc3 |
| Workflows | GHSA-p84v-gxvw-73pf | CVE-2025-62156 | high | 2025-10-14 | ZipSlip in argoproj/argo-workflows | 3.6.12; 3.7.3 |
| Workflows | GHSA-xrqc-7xgx-c9vh | CVE-2025-66626 | high | 2025-12-09 | RCE via ZipSlip and symbolic links in argoproj/argo-workflows | 3.7.5; 3.6.14 |
| Workflows | GHSA-vm9v-p987-xm32 | none | high | 2026-09-18 | Argo Workflows Cloud Artifact Slip (Path Traversal Variant) | v4: 4.1.4; v4: 4.0.12; v3: (none listed) |
| Events | GHSA-qpgx-64h2-gc3c | CVE-2022-25856 | high | 2022-06-13 | Insecure path traversal in Git Trigger Source can lead to arbitrary file read | v1.7.1 |

**What it teaches.** Every path that comes from content (a file name in an archive, a value-file reference, an import, an object key, a symlink target) must be resolved and checked against its root after symlinks are followed, and an archive must never be trusted because it came from "our" bucket. Operators should keep the defaults that re-open this deliberately (`--allow-oob-symlinks`, Kustomize `LoadRestrictionsNone`) off on shared instances, and treat a repo server or executor as able to read whatever is on its filesystem. **Model vectors:** T3 and T6 in [[04 - Threat Model - Repo Server and Manifest Generation]]; T11 in [[07 - Threat Model - Argo Workflows]]; T11 in [[08 - Threat Model - Argo Events Webhooks]].

## Lesson 6: rendering tools run commands or read the environment

The repo server shells out to Git, Helm and Kustomize, and those tools have features that fetch or execute. In 2026 that produced command execution from a Kustomize remote `ref` beginning with `--upload-pack`, from a kustomization's Helm config home loading a downloader plugin, and from shell metacharacters in an SSH repository's proxy URL, plus a Helm release name evaluated as a template that disclosed the repo server's environment variables, which include the Redis password.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-9v9p-x54c-58gc | CVE-2026-113708 | critical | 2026-10-07 | A Kustomize remote ref can run commands in the repo-server | v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-fw5c-w8rc-j7fx | CVE-2026-113709 | critical | 2026-10-07 | A Kustomize Helm config home can run commands in the repo-server | v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-j6cw-g6p4-7hch | CVE-2026-55797 | high | 2026-10-07 | Command injection via a repository proxy URL on SSH Git repositories | v2: (none listed); v3: 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-v2hj-322q-6cg4 | none | medium | 2026-11-24 | Helm release name is evaluated as a template, disclosing repo-server environment variables | argo-cd: (none listed); v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |

**What it teaches.** Arguments built from content must never be parsed as options or shell, and every tool feature that runs code (plugins, hooks, templates) is attack surface even if Argo never meant to use it. Isolation is the last line: the repo server has no Kubernetes credentials, and its NetworkPolicy and the Redis password are what stand between a compromised renderer and the cluster. **Model vectors:** T2, T4 and T5 in [[04 - Threat Model - Repo Server and Manifest Generation]].

## Lesson 7: secrets leak through responses, errors, logs and files

Argo CD shows its users a lot of data about Kubernetes objects, and Workflows logs a lot about artifacts. Secrets have escaped through every channel: Helm OCI credentials and repository credentials in logs and error messages, Secret data in invalid-edit errors and patch errors, cluster credentials on the cluster details page, repository credentials to project tokens, Secret data in server-side diff responses (then again through `last-applied-configuration`, then again when that annotation was not valid JSON), cluster credentials passed to ApplicationSet templates through the same annotation, a generated Dex configuration written world-readable, and artifact repository credentials in controller logs and then in executor logs.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-6w87-g839-9wv7 | none | medium | 2021-03-08 | Helm OCI credentials leaked into Argo CD logs | 1.7.14, 1.8.7 |
| Argo CD | GHSA-fp89-h8pj-8894 | CVE-2021-23135 | medium | 2021-03-15 | Argo CD leaked secret data into error messages and logs on invalid edits via UI | 1.7.14, 1.8.7 |
| Argo CD | GHSA-mv6w-j4xc-qpfw | CVE-2023-25163 | medium | 2023-02-08 | Argo CD leaks repository credentials in user-facing error messages and in logs | 2.6.1 |
| Argo CD | GHSA-fwr2-64vr-xv9m | CVE-2023-40029 | critical | 2023-09-07 | Cluster secret might leak in cluster details page | 2.8.2, 2.7.14, 2.6.15 |
| Argo CD | GHSA-47g2-qmh2-749v | CVE-2025-23216 | medium | 2025-01-30 | Secret values are not scrubbed from patch errors | v2.13.4, v2.12.10, v2.11.13 |
| Argo CD | GHSA-786q-9hcg-v9ff | CVE-2025-55190 | critical | 2025-09-04 | Project API Token Exposes Repository Credentials | v3.1.2, v3.0.14, v2.14.16, v2.13.9 |
| Argo CD | GHSA-3v3m-wc6v-x4x3 | CVE-2026-42880 | critical | 2026-05-01 | Kubernetes Secret Extraction via ArgoCD ServerSideDiff | 3.3.9, 3.2.11 |
| Argo CD | GHSA-rg3g-4rw9-gqrp | CVE-2026-45737 | medium | 2026-05-13 | Kubernetes Secret Extraction via ArgoCD ServerSideDiff via sensitive annotations | 3.2.12, 3.3.10, 3.4.2 |
| Argo CD | GHSA-hr74-g9pw-j38m | none | high | 2026-11-20 | ApplicationSet cluster generator exposes cluster credentials through the last-applied-configuration annotation | v2: (none listed); v3: 3.3.19, 3.4.13, 3.5.7, 3.6.0 |
| Argo CD | GHSA-jj8j-82j2-7ph7 | none | medium | 2026-11-20 | Secret masking is skipped when last-applied-configuration is not valid JSON (incomplete fix for CVE-2026-45737) | 3.3.14, 3.4.7, 3.5.1, 3.6.0 |
| Argo CD | GHSA-8cfq-7w4v-ggm3 | none | medium | 2026-11-24 | Generated Dex configuration containing SSO secrets is written world-readable | argo-cd: (none listed); v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |
| Workflows | GHSA-c2hv-4pfj-mm2r | CVE-2025-62157 | high | 2025-10-14 | Exposure of artifact repository credentials | 3.7.3; 3.6.12 |
| Workflows | GHSA-7vf8-2cr6-54mf | CVE-2026-42295 | high | 2026-04-23 | Exposure of artifact repository credentials | 4.0.5 |

**What it teaches.** Redaction has to be applied on every output path, including errors and logs, and including derived copies of the secret (annotations that duplicate the object, generated configuration files). Two of these chains needed a follow-up advisory because the first fix covered one path. As an operator, assume anything readable by a role may contain secrets on some version: keep secrets out of Application specs, manage Secrets with server-side apply so no `last-applied-configuration` exists, restrict `pods/log`, and patch. **Model vectors:** T11 in [[03 - Threat Model - Argo CD Control Plane]]; T4 in [[04 - Threat Model - Repo Server and Manifest Generation]]; T10 in [[06 - Threat Model - ApplicationSets with SCM Generators]]; T11 in [[07 - Threat Model - Argo Workflows]].

## Lesson 8: the UI renders attacker content

Both web UIs render text and links that tenants control, inside sessions that belong to administrators. The record: a missing protection header, script in links and external URLs, the application summary, the repositories page, link annotations ("developer-to-admin privilege escalation"), a Helm chart's home link, a cross-site request forgery that worked from a sibling domain, login message spoofing, a leaked encryption key enabling script injection for SSO users, and in Workflows, HTML artifacts and the artifact directory listing.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-pg99-h5gc-446r | CVE-2021-26924 | low | 2021-03-02 | Missing XSS Protection Header | 1.7.12, 1.8.4 |
| Argo CD | GHSA-qq5v-f4c3-395c | CVE-2021-23347 | medium | 2021-03-08 | Possible XSS when using SSO with the CLI | 1.7.13, 1.8.6 |
| Argo CD | GHSA-xmg8-99r8-jc2j | CVE-2022-24905 | low | 2022-05-18 | Login screen allows message spoofing if SSO is enabled | 2.3.4, 2.2.9, 2.1.15 |
| Argo CD | GHSA-h4w9-6x78-8vrj | CVE-2022-31035 | critical | 2022-06-21 | External URLs for Deployments can include javascript | 2.1.16, 2.2.10, 2.3.5, 2.4.1 |
| Argo CD | GHSA-pmjg-52h9-72qv | CVE-2022-31102 | low | 2022-07-12 | A leaked API server encryption key can allow XSS for SSO users | 2.3.6, 2.4.5 |
| Argo CD | GHSA-92mw-q256-5vwg | CVE-2024-22424 | high | 2024-01-18 | Cross-Site Request Forgery (CSRF) in github.com/argoproj/argo-cd | 2.10-rc2, 2.9.4, 2.8.8, 2.7.16 |
| Argo CD | GHSA-jwv5-8mqv-g387 | CVE-2024-28175 | critical | 2024-03-13 | Cross-site scripting on application summary component | 2.10.3, 2.9.8, 2.8.12 |
| Argo CD | GHSA-2hj5-g64g-fp6p | CVE-2025-47933 | critical | 2025-05-28 | Cross-site scripting on repositories page | 3.0.4, 2.14.13, 2.13.8 |
| Argo CD | GHSA-h98r-wv3h-fr38 | CVE-2026-45738 | high | 2026-05-13 | Stored XSS in application link annotations enables developer-to-admin privilege escalation | 3.2.12, 3.3.10, 3.4.2 |
| Argo CD | GHSA-rxm8-qc6h-3c8h | none | high | 2026-11-24 | Helm chart home link allows stored XSS in the application details view | v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15 |
| Workflows | GHSA-cmv8-6362-r5w9 | CVE-2022-29164 | high | 2022-05-04 | Malicious HTML+XHR Artifact Privilege Escalation | v3.2.11, v3.3.5 |
| Workflows | GHSA-cv78-6m8q-ph82 | CVE-2026-23960 | high | 2026-01-21 | Stored XSS in the artifact directory listing | 3.6.17; 3.7.8 |

**What it teaches.** In a GitOps UI the attacker is usually a tenant, not a stranger, and the victim is an administrator who clicks. Only `http` and `https` links should ever render, every tenant-controlled string should be escaped, and the origin should not be shared with content others can write. Argo Workflows' session cookie is readable by script by design, which makes every script injection a session theft there ([[10 - The Argo Server]]). **Model vectors:** T10 in [[03 - Threat Model - Argo CD Control Plane]]; T11 in [[07 - Threat Model - Argo Workflows]].

## Lesson 9: shared services trusted by network position

Two Argo CD advisories rest on the same assumption: that only Argo CD's own pods can reach an internal port. Redis had no password by default and the manifest cache was protected only by an unkeyed hash, so a pod that could reach Redis could make the controller apply anything (the reporters reached it because their network plugin did not enforce the shipped NetworkPolicy). The pprof endpoints (Go's built-in runtime profiling handlers) on the metrics ports answered anyone until v2.13.0.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-9766-5277-j5hr | CVE-2024-31989 | critical | 2024-05-21 | Use of Risky or Missing Cryptographic Algorithms in Redis Cache | 2.11.1, 2.10.10, 2.9.15, 2.8.19 |
| Argo CD | GHSA-9mrf-wvv5-62p9 | none | medium | 2026-11-20 | Unauthenticated pprof endpoints on the controller and API server metrics ports | 2.13.0 |

**What it teaches.** A NetworkPolicy is a control only where the network plugin enforces it, and an internal service needs its own authentication anyway. At v3.6.3 the Redis cache entries are still not signed (the hash comment says it is "only for detecting data corruption"), so the password and the network policy remain the controls. **Model vectors:** T7 and T8 in [[03 - Threat Model - Argo CD Control Plane]]; T1 and T5 in [[04 - Threat Model - Repo Server and Manifest Generation]].

## Lesson 10: exhaustion and crashes from tenant input

The last group is availability. Large directory manifests, unbounded Helm indexes, oversized OCI manifests, a malicious `jqPathExpressions`, one broken Helm repository entry stopping dependency builds for every project, an unsafe array modification across threads and a credential-update race crashing the API server; in Workflows, a race triggered by daemon Workflows and a malformed pod annotation that crashed the controller in a loop, and a nil-pointer crash in SSO delegation.

| Project | Advisory | CVE | Severity | Published | Summary as published | Patched versions as published |
|---|---|---|---|---|---|---|
| Argo CD | GHSA-jhqp-vf4w-rpwq | CVE-2022-31016 | medium | 2022-06-21 | DoS through large directory app manifest files | 2.1.16, 2.2.10, 2.3.5, 2.4.1 |
| Argo CD | GHSA-g687-f2gx-6wm8 | CVE-2023-40584 | medium | 2023-09-07 | Denial of Service to Argo CD repo-server | v2.6.15, 2.7.14, 2.8.3 |
| Argo CD | GHSA-6v85-wr92-q4p7 | CVE-2024-21661 | high | 2024-03-18 | Denial of Service (DoS) Vulnerability Due to Unsafe Array Modification in Multi-threaded Environment | 2.10.4, 2.9.9, 2.8.13 |
| Argo CD | GHSA-jhwx-mhww-rgc3 | CVE-2024-29893 | medium | 2024-03-28 | Uncontrolled Resource Consumption vulnerability in ArgoCD's repo server | v2.10.5, v2.9.10, v2.8.14 |
| Argo CD | GHSA-9m6p-x4h2-6frq | CVE-2024-32476 | medium | 2024-04-26 | Denial of Service via malicious jqPathExpressions in ignoreDifferences | v2.10.8, v2.9.13, v2.8.17 |
| Argo CD | GHSA-g88p-r42r-ppp9 | CVE-2025-55191 | medium | 2025-09-30 | DoS via credentials updates triggering a race condition  that crashes the Argo CD server | v2: 2.14.20; v3: 3.2.0-rc2, 3.1.8, 3.0.19 |
| Argo CD | GHSA-w996-f2wq-x9c6 | none | medium | 2026-10-07 | An oversized OCI manifest can exhaust repo-server memory | 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| Argo CD | GHSA-94mc-2ch7-r5r5 | none | medium | 2026-11-20 | A broken Helm repository entry stops Helm dependency builds for all projects | argo-cd: (none listed); v2: 2.6.13, 2.7.8 |
| Workflows | GHSA-ghjw-32xw-ffwr | CVE-2024-47827 | medium | 2024-10-28 | Controller: Denial of Service via malicious daemon Workflows | v3.6.0-rc2 |
| Workflows | GHSA-5jv8-h7qh-rf5p | CVE-2026-40886 | high | 2026-04-23 | Unchecked annotation parsing in pod informer crashes Argo Workflows controller | 4.0.5; 3.7.14; (none listed) |
| Workflows | GHSA-p4gq-3vxj-f4jq | CVE-2026-42183 | low | 2026-04-23 | SSO RBAC Delegation Nil Pointer Dereference DoS (gatekeeper.go) | 4.0.5 |

**What it teaches.** In a shared control plane, one tenant's input can stop everyone's reconciliation. Bound what a single render, request or object can cost, and design for one bad object not taking the controller down (the Workflows pod-gc crash persisted across restarts until the pod was deleted). Operators should alert on restarts and queue depth, and keep tenant inputs (repository sizes, chart sources, annotations on pods) as constrained as the workflow allows. **Model vectors:** T15 in [[03 - Threat Model - Argo CD Control Plane]]; T9 in [[04 - Threat Model - Repo Server and Manifest Generation]]; T13 in [[07 - Threat Model - Argo Workflows]].

## What the history says as a whole

**Incomplete fixes are normal.** Four chains in the record needed more than one advisory: server-side diff Secret extraction (CVE-2026-42880, then CVE-2026-45737, then GHSA-jj8j-82j2-7ph7, "incomplete fix for CVE-2026-45737"); Workflows restriction bypasses (CVE-2026-31892, then CVE-2026-42296, "Incomplete fix for CVE-2026-31892", then CVE-2026-54526); Workflows ZipSlip (CVE-2025-62156, then CVE-2025-66626, whose advisory says the first patch "is ineffective against malicious archives containing symbolic links"); and Workflows artifact credential logging (CVE-2025-62157, then CVE-2026-42295, which "is an incomplete fix of" the first). After an advisory in a class, expect a follow-up and keep the compensating control in place.

**Old bugs get published late.** Several advisories published in November 2026 describe versions before 2.0.0 or fixes from years earlier, for example GHSA-86m4-q4hw-93p2 (CVE-2021-26922, local session tokens that never expire, affecting versions before 2.0.0) and GHSA-9mrf-wvv5-62p9 (pprof endpoints, fixed in 2.13.0). A newly published advisory is not always a new bug; read its affected range before reacting.

**Fixes ship on several lines at once.** Most recent Argo CD advisories list one patched version per supported minor line (for example `3.6.3, 3.5.9, 3.4.15`), and some list no fix at all for older Go module majors. Staying on a supported line ([[09 - Release Cadence, Support and Feature Maturity]]) is what makes "upgrade to the patch release" possible without a migration.

**The tenant is the usual attacker.** Of the ten lessons, only the first needs no account at all. Most advisories need an authenticated user, a repository writer or a resource author, which is why the multi-tenant and repo-server models carry so much of this module.

**2026 was the busiest year.** 27 of the 76 Argo CD advisories and 14 of the 24 Workflows advisories were published in 2026. Whatever the reason (more research, audits, tooling), the practical consequence is the same: plan for regular patch releases.

## Example

A small Python program that answers "which advisories apply to what I run?" for the repositories in this chapter. It fetches each repository's advisories, follows the API's cursor pagination, and, for advisories whose `vulnerable_version_range` uses the comparator syntax of recent advisories (`>= 3.0.0, < 3.3.15 || >= 3.4.0, < 3.4.10`), decides whether your version is in range. Older advisories write ranges in prose ("All versions prior to 1.7.12 and 1.8.4", "1.2.0 through 2.14.19"), and those are listed for a human to read instead of guessed at.

```python
#!/usr/bin/env python3
"""List published Argo advisories that may affect the versions you run."""
import json
import re
import sys
import urllib.request

RUNNING = {  # repository -> version you run
    "argoproj/argo-cd": "3.6.3",
    "argoproj/argo-workflows": "4.1.7",
    "argoproj/argo-events": "1.9.11",
    "argoproj/argo-rollouts": "1.10.2",
    "argoproj-labs/argocd-image-updater": "1.5.1",
}
COMPARATOR = re.compile(r"^\s*(>=|<=|>|<|=)\s*v?([0-9][0-9A-Za-z.\-]*)\s*$")
MODULE_MAJOR = re.compile(r"/v(\d+)$")


def fetch_all(repo):
    url = f"https://api.github.com/repos/{repo}/security-advisories?per_page=100"
    items = []
    while url:
        req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            items.extend(json.load(resp))
            links = resp.headers.get("Link", "")
        nxt = [p for p in links.split(",") if 'rel="next"' in p]
        url = nxt[0].split(";")[0].strip()[1:-1] if nxt else None
    return items


def key(version):
    core, _, pre = version.lstrip("v").partition("-")
    nums = [int(x) for x in core.split(".")[:3]]
    # A pre-release such as 3.6.0-rc2 sorts before 3.6.0.
    return nums + [0] * (3 - len(nums)), (pre == "", pre)


def satisfies(version, clause):
    for part in clause.split(","):
        m = COMPARATOR.match(part)
        if not m:
            return None  # prose range: let a human decide
        op, bound = m.groups()
        a, b = key(version), key(bound)
        ok = {">=": a >= b, "<=": a <= b, ">": a > b, "<": a < b, "=": a == b}[op]
        if not ok:
            return False
    return True


def in_range(version, rng):
    if not rng.strip():
        return None
    results = [satisfies(version, c) for c in rng.split("||") if c.strip()]
    if any(r is None for r in results):
        return None
    return any(results)


def main():
    for repo, version in RUNNING.items():
        major = int(version.split(".")[0])
        advisories = fetch_all(repo)
        print(f"{repo} {version}: {len(advisories)} published advisories")
        for adv in advisories:
            for vuln in adv.get("vulnerabilities") or []:
                pkg = ((vuln.get("package") or {}).get("name") or "").strip()
                m = MODULE_MAJOR.search(pkg)
                if m and int(m.group(1)) != major:
                    continue  # an entry for another Go module major line
                rng = vuln.get("vulnerable_version_range") or ""
                verdict = in_range(version, rng)
                if verdict is False:
                    continue
                label = "AFFECTED" if verdict else "CHECK BY HAND"
                print(f"  {label}: {adv['ghsa_id']} {adv.get('cve_id') or ''} "
                      f"[{adv['severity']}] {adv['summary'].strip()}")
                print(f"    range: {rng!r}  patched: {vuln.get('patched_versions')!r}")


if __name__ == "__main__":
    sys.exit(main())
```

Against a release that contains every fix, it should print only "CHECK BY HAND" lines for older advisories whose ranges are prose, which a person reads once and records. The value is in running it against the versions you actually deploy, and in the list of prose ranges it forces you to look at.

> [!info] Built from
> The GitHub REST API documentation for repository security advisories and its `Link`-header pagination, and the field shapes observed in the advisories fetched for this chapter (`vulnerabilities[].package.name`, `vulnerable_version_range`, `patched_versions`). The program is illustrative and was not run for this book: it does not authenticate (the unauthenticated rate limit is low), it only understands the comparator syntax, and it skips entries filed under a Go module path for another major line (`/v2` when you run 3.x). Versions are this book's pins.

## Under the hood

What some of the fixes look like at the pinned tags, roughly in lesson order. Reading them shows what "fixed" means and what it does not cover.

1. **Body limits before parsing.** Argo CD's `ArgoCDWebhookHandler.Handler` in `util/webhook/webhook.go` wraps the body in `http.MaxBytesReader` with `webhook.maxPayloadSizeMB` (default 50 MB, `defaultMaxWebhookPayloadSize` in `util/settings/settings.go`), the fix for GHSA-jmvp-698c-4x3w. Argo Workflows' webhook interceptor (`server/auth/webhook/interceptor.go`) reads at most `maxWebhookSize`, 2 MB, plus one byte, and refuses anything larger, the fix for GHSA-jcc8-g2q4-9fxq. Argo Events receivers read through `http.MaxBytesReader` with `maxPayloadSize`, default 1 MiB (`pkg/apis/events/v1alpha1/webhook_context.go`).
2. **Token review before anything else.** Argo Workflows' `gatekeeper.reviewToken` (`server/auth/gatekeeper.go`) sends a `SelfSubjectReview` with the caller's credentials and caches only successes, keyed by the SHA-256 of the header. This closed the fake-token family (GHSA-hhfc-p593-43hf) for every endpoint at once, instead of one endpoint per advisory.
3. **Allow-lists on every provider.** `PullRequestGenerator.selectServiceProvider` in `applicationset/generators/pull_request.go` calls `ScmProviderAllowed` before choosing any provider, which is the shape of the GHSA-8f76-vwjj-hxgq fix: the check moved in front of the provider switch so no provider can skip it.
4. **Deny-by-default overrides.** `ValidateUserOverrides` in `workflow/util/merge.go` walks every `WorkflowSpec` field, skips only those in `allowedUserOverrideFields`, and rejects any other non-zero field; `artifactGCOverrideViolations` then checks the nested artifact-GC service account, pod patch and metadata. This replaced field-by-field deny lists after GHSA-3wf5-g532-rcrr, GHSA-3775-99mw-8rp4 and GHSA-48p8-g2fx-3wwm.
5. **A narrower template type.** Argo Events' `Container` type in `pkg/apis/events/v1alpha1/template.go` now has only resources, image pull policy, security context, volume mounts, env and envFrom, and `ApplyToContainer` copies those onto the generated container. Image, command and args are gone, which is the GHSA-hmp7-x699-cvhq fix; security context and volumes remain, which is why Pod Security Admission is still needed.
6. **Paths checked after symlinks.** The Workflows executor's `untar` (`workflow/executor/executor.go`) checks, before writing each file, whether its parent resolves outside the destination after symlink resolution and fails with "illegal file path after symlink resolution". Argo Events' Git artifact reader refuses a final file that is a symlink (`isSymbolLink` in `pkg/sensors/artifacts/git.go`).
7. **Annotations excluded from parameters.** `excludedClusterAnnotations` in Argo CD's `applicationset/generators/cluster.go` drops `kubectl.kubernetes.io/last-applied-configuration` and Argo CD's own state annotations before cluster Secret annotations become template parameters, the GHSA-hr74-g9pw-j38m fix.
8. **Profiling behind a switch.** `wrapHandler` in Argo CD's `util/profile/profile.go` serves `/debug/pprof/` only when the profiler flag file contains `true`, and otherwise answers 401 "Profiler endpoint is not enabled in 'argocd-cmd-params-cm' ConfigMap" (GHSA-9mrf-wvv5-62p9).
9. **What was not changed.** `generateCacheEntryHash` in Argo CD's `reposerver/cache/cache.go` still uses FNV, "since this is only for detecting data corruption". The GHSA-9766-5277-j5hr fix added the Redis password, not cache signing, so network policy and the password remain the controls.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| An advisory "fixed in 3.4.15" still applies after upgrading | The fix is on 3.4.15, but you run 3.4.14, or a fork or vendor build that has not picked it up | Compare against the exact patched version on your line; ask your vendor which advisories their build contains |
| Your scanner flags an advisory that does not apply | The advisory's range is prose or covers another Go module major; scanners map ranges heuristically | Read the advisory's affected range and package; record the decision |
| Your scanner misses an advisory | The advisory has no CVE ID, and the scanner keys on CVEs | Track GHSA IDs from the repository's advisory feed as well as CVEs |
| A follow-up advisory hits right after you patched | The first fix was incomplete (four such chains so far) | Keep the compensating control from the first advisory in place after patching |
| An advisory published this week describes a two-year-old version | Late publication of an old issue | Check the affected range; it may not apply to you at all |
| An "unaffected" component is compromised | No published advisories is not proof of no weaknesses (Rollouts, Image Updater) | Threat-model them like any privileged controller |

## Debugging

Answering "does this advisory affect us?" in order:

1. **Read the advisory itself.** `gh api repos/argoproj/argo-cd/security-advisories/GHSA-rvmf-gjc9-wjgq --jq '.summary, .vulnerabilities[] | {package: .package.name, vulnerable_version_range, patched_versions}'` prints the fields this chapter's tables come from. For the whole list: `gh api --paginate 'repos/argoproj/argo-workflows/security-advisories?per_page=100' --jq '.[] | [.ghsa_id, .cve_id, .severity, .summary] | @tsv'`.
2. **Find what you run.** The image tags of `argocd-server`, `argocd-repo-server`, `argocd-application-controller`, `workflow-controller`, `argo-server` and the Argo Events controller, read from your Git repository of record rather than memory. The Argo CD version is also on `GET /api/version` and in `argocd version`.
3. **Check the preconditions.** Most advisories need a feature or a position: ApplicationSets in any namespace, `server` auth mode, a specific webhook provider, a user with `create` but not `override`. Write down which apply.
4. **Map it to a vector.** Find the lesson and the model vector it belongs to, and check that the vector's controls and detection signal are in place; that is what protects you until you patch.
5. **Look for evidence.** Use the detection signals of that vector over the period you were exposed: for a webhook crash, restart counts and `Recovered from panic`; for a secret leak, who read the relevant endpoint or logs.

## When to use which response

| Situation | Response | Why |
|---|---|---|
| Critical or high, preconditions met, unauthenticated (Lesson 1) | Patch now; until then block or rate-limit the endpoint at the ingress | Anyone who can reach it can use it |
| Critical or high, needs an authenticated user or tenant you have (Lessons 3 to 8) | Patch within days; tighten the RBAC or project setting the advisory names | Your own users are the attackers in these classes |
| Preconditions not met (feature off, other auth mode) | Patch on the normal cadence; record why it does not apply | Configuration can change later |
| A follow-up to an advisory you already patched | Treat as new; keep the earlier compensating control | Incomplete fixes are a pattern |
| No fix on your line (`(none listed)`, old Go module major) | Plan the major upgrade; apply the compensating control indefinitely | Old lines get no patches |
| A project with no advisories | Threat-model it from its privileges, not its record | Absence of reports is not assurance |

## Sources

- GitHub REST API, repository security advisories: https://api.github.com/repos/argoproj/argo-cd/security-advisories, https://api.github.com/repos/argoproj/argo-workflows/security-advisories, https://api.github.com/repos/argoproj/argo-events/security-advisories, https://api.github.com/repos/argoproj/argo-rollouts/security-advisories, https://api.github.com/repos/argoproj-labs/argocd-image-updater/security-advisories (all read 2026-11-30)
- GitHub REST API, global advisories filtered by Go module, for `github.com/argoproj/argo-rollouts`, `github.com/argoproj-labs/argocd-image-updater` and `github.com/argoproj/argo-events`: https://api.github.com/advisories (read 2026-11-30)
- Individual advisory pages at https://github.com/argoproj/argo-cd/security/advisories, https://github.com/argoproj/argo-workflows/security/advisories and https://github.com/argoproj/argo-events/security/advisories, one per GHSA ID in the tables (read 2026-11-30)
- `argo-cd` `util/webhook/webhook.go` (`Handler`), `util/settings/settings.go` (`defaultMaxWebhookPayloadSize`), `applicationset/generators/pull_request.go` (`selectServiceProvider`), `applicationset/generators/cluster.go` (`excludedClusterAnnotations`), `util/profile/profile.go` (`wrapHandler`), `reposerver/cache/cache.go` (`generateCacheEntryHash`) at v3.6.3
- `argo-workflows` `server/auth/webhook/interceptor.go` (`maxWebhookSize`), `server/auth/gatekeeper.go` (`reviewToken`), `workflow/util/merge.go` (`ValidateUserOverrides`), `workflow/executor/executor.go` (`untar`) at v4.1.7
- `argo-events` `pkg/apis/events/v1alpha1/template.go` (`Container`, `ApplyToContainer`), `pkg/apis/events/v1alpha1/webhook_context.go`, `pkg/sensors/artifacts/git.go` (`isSymbolLink`) at v1.9.11

## Key takeaways

- The Argo projects have published 103 advisories in their repositories as of 2026-11-30: 76 Argo CD, 24 Workflows, 3 Events, none for Rollouts or Image Updater.
- Most need some access already. Authorization missing on one path, secrets in outputs and the UI rendering tenant content are larger groups than anonymous attacks.
- The recurring shape is a check that exists on the main path and is missing on a sibling path: another endpoint, another provider, another output, a nested field.
- Fixes that converge on deny-by-default (an allow-list of override fields, a narrower template type, token review before every request) close whole classes; field-by-field fixes needed follow-ups.
- Four chains needed a second or third advisory. Keep compensating controls after patching.
- Read the version fields carefully: ranges are often prose, some advisories list no fix for older module majors, and some describe old bugs published late.
- No advisories is a fact about the record, not about the code.

## Common misconceptions

- **"If we are on the latest patch release, advisories are not our problem."** They tell you which boundaries break, which is where your compensating controls and detection belong.
- **"Only critical advisories matter."** Several medium advisories leak secrets to readers or let a user escalate within a project; the severity is the reporter's estimate for a generic install, not yours.
- **"A CVE scanner covers it."** A quarter of the Argo advisories have no CVE ID.
- **"Argo Rollouts and Image Updater are secure because they have no advisories."** They have privileged credentials and have simply had none published.
- **"A new advisory means a new bug."** Some describe issues fixed years ago and published late.

## Self-check questions

1. Which lesson contains the most advisories, and what is the common shape of its bugs?
2. Name the four chains of incomplete fixes and the class each belongs to.
3. Why does the Argo Workflows `SelfSubjectReview` fix close more than the advisory that prompted it?
4. An advisory lists `argo-cd: (none listed); v2: (none listed); v3: 3.6.3, 3.5.9, 3.4.15`. You run v2.14.20. What do you do?
5. Which advisory shows that a NetworkPolicy is only a control if it is enforced, and what is still true about the same component at v3.6.3?
6. Why is it wrong to conclude that Argo Rollouts is more secure than Argo CD from the table of advisory counts?

> [!success]- Answers
> 1. Lesson 3, authorization missing on one path. A check exists and works on the main path, and a sibling path (another endpoint, provider, namespace check or object type) skips it.
> 2. Server-side diff Secret extraction (CVE-2026-42880, CVE-2026-45737, GHSA-jj8j-82j2-7ph7), Lesson 7; Workflows restriction bypasses (CVE-2026-31892, CVE-2026-42296, CVE-2026-54526), Lesson 4; Workflows ZipSlip (CVE-2025-62156, CVE-2025-66626), Lesson 5; Workflows artifact credential logging (CVE-2025-62157, CVE-2026-42295), Lesson 7.
> 3. It runs before any endpoint, for every client-mode request, so every endpoint that answers from caches or the database now requires a credential Kubernetes accepts. The earlier fixes were per endpoint; this one removes the class.
> 4. There is no patched version on the v2 module line, so upgrade to a supported v3 release that contains the fix (3.4.15 or later on that line, 3.5.9 or 3.6.3), and apply the advisory's compensating control until you do.
> 5. GHSA-9766-5277-j5hr (CVE-2024-31989): the reporters reached Redis because their network plugin did not enforce the shipped NetworkPolicy. At v3.6.3 the manifest cache is still protected only by an unkeyed FNV hash "only for detecting data corruption", so the password and the enforced policy remain the controls.
> 6. A count of published advisories reflects how much research and reporting a project has received, not how many weaknesses it has. Rollouts runs with broad permissions on the workloads it manages and needs its own threat model.

## Exercises

1. Pick five advisories from different lessons. For each, write the vector row (boundaries, STRIDE letters, steps) in the threat model it belongs to, and the detection signal that would have shown the attack.
2. Run the example program (or its `gh api` equivalent) against the versions you run in production. For each "CHECK BY HAND" line, read the advisory and record whether it applies.
3. Read `ValidateUserOverrides` in `workflow/util/merge.go` at v4.1.7 and compare it with the descriptions of the three restriction-bypass advisories. Explain why the allow-list closes the class and the earlier deny-list approach did not.
4. Choose one feature you rely on (ApplicationSets in any namespace, SSO RBAC in Workflows, a webhook provider) and list every path that reaches the same objects. For each path, find whether an advisory in this chapter already broke it.
5. Write a one-page patch policy for your team based on the "When to use which response" table: response times by lesson and precondition, who decides, and what compensating controls are pre-approved.

## What changed in your mental model?

Before: advisories are a stream of patch notifications, each handled on its own. After: they are evidence about where the Argo projects' boundaries break, grouped into a handful of recurring lessons. The usual attacker already has some access; the usual bug is a check missing on one path; the usual fix needs a follow-up; and the usual defence is a second, independent control that does not depend on the code being right. A patch policy reads advisories by lesson and precondition, not only by severity.

## Can you explain this to a teammate?

In two minutes, explain to a teammate why "we are on the latest version" does not end the conversation about Argo security, using one chain of incomplete fixes and one lesson where the attacker is an ordinary developer.

## Red-team this design

> The platform team's vulnerability process for Argo: a CVE scanner runs weekly against cluster images; findings with severity critical are patched within 30 days, everything else at the next quarterly upgrade. Argo CD runs v2.14 on the old Go module "because the v3 migration is big". Argo Rollouts is excluded from review because it "has never had a CVE". After each patch, the team removes any temporary mitigations to keep configuration simple.

What can go wrong?

> [!success]- Discussion
> - **CVE-only scanning:** 26 of the 103 advisories have no CVE ID, including recent high-severity ones such as GHSA-rvmf-gjc9-wjgq and GHSA-w7rw-fg89-2cjf. Track GHSA IDs from the repository feeds.
> - **Severity-only urgency:** an unauthenticated high-severity webhook crash or a medium-severity credential leak to readers can matter more than a critical one whose preconditions you do not meet. Triage by lesson and precondition.
> - **Staying on v2:** many recent Argo CD advisories list no patched version for the v2 module. The team cannot patch at all, only mitigate.
> - **Excluding Rollouts:** no advisories is not assurance; it holds broad permissions over workloads and deserves a threat model.
> - **Removing mitigations after patching:** four chains needed follow-up advisories. The compensating control is what protects you when the fix turns out incomplete.

## Common interview and system-design question

*"How do you manage security vulnerabilities in the open-source platform components you run, such as Argo CD?"* A strong answer covers sources (the projects' GitHub advisory feeds by GHSA ID, not only CVE scanners), triage (affected range and package, preconditions, the boundary the advisory crosses, whether it needs an account), response times by exposure rather than severity alone, compensating controls mapped to the threat model and kept after patching because fixes are sometimes incomplete, staying on supported release lines so patches are always available, and evidence search with the vector's detection signals for the exposure window. Strong candidates illustrate with a concrete class from the history, such as authorization missing on a sibling endpoint, and note that components without advisories still need threat models.

## What to build next

Turn the example program into a scheduled job that runs against the versions recorded in your GitOps repository, opens an issue for every advisory whose range includes a running version or cannot be parsed, and links each issue to the threat model vector it belongs to. Then use [[09 Reference and Cheatsheets/_landing]] as the lookup companion to everything in this book.

**Next:** [[09 Reference and Cheatsheets/_landing]]
