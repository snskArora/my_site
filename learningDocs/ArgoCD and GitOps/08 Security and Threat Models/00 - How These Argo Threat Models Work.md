#argocd #security #threat-model

# How these Argo threat models work

> [!abstract] What you will learn
> - The layout every threat model in this module follows: a short intro with a data flow diagram, then eight parts (assets, actors, trust boundaries, attack vectors, impact, controls, detection signals, residual risks), sources and the standard ending.
> - The ID conventions (A, M, B, F, T, C, D, R) that let you follow one attack from the diagram to the risk that remains.
> - How STRIDE is used to find threats at each trust boundary, and how likelihood and impact are rated against a default Argo CD v3.6.3 install.
> - What "verified" means in a book without labs: source code and documentation at the pinned tag, and published GitHub security advisories.
> - The baseline of documented v3.6.3 defaults that recur across the models, each with the chapter that explains it.
> - Which model to read for the platform you run, and how to write one for your own.

## The problem

The Argo CD part of this book explains each component and its configuration. Each chapter mentions security where it matters: the repo server trusts its network ([[04 - The Repo Server]]), the `default` project allows everything ([[01 - AppProjects]]), the API server logs request bodies ([[03 - The API Server]]). Those remarks are scattered, and scattered remarks do not answer the questions a reviewer asks. What can an attacker who controls one tenant's repository reach? Which component's compromise is game over? Which controls exist for a given attack, and how would anyone notice it happening?

A threat model answers those questions in a fixed structure. You draw the system, mark where trust changes (the trust boundaries), ask at every boundary what could go wrong, and write down a response to each threat. This module does that six times, once for each part of the Argo family that attracts attackers: the Argo CD control plane, the repo server, a multi-tenant Argo CD, ApplicationSets with SCM generators, Argo Workflows, and Argo Events webhooks. [[09 - Past Argo Advisories and What They Teach]] then checks the models against what really went wrong in published advisories.

Six models are only useful if they are written the same way. If one model calls a threat "risk 3" and another "the symlink issue", you cannot compare them, reuse their controls, or check that every threat has a control and a detection signal. This chapter defines the format. It is the reader's guide to the models and the writer's guide if you want to model your own platform.

## The layout of every model

Each model is one file with these sections in this order.

| Section | What it contains | What good looks like |
|---|---|---|
| Intro (before `## Assets`) | The system in one or two paragraphs, what is in and out of scope with links to neighbouring models, the assumptions (version, install flavour, which features are on), and a data flow diagram with trust boundaries drawn as subgraphs and flows numbered F1, F2, … | The diagram matches the system as configured; out-of-scope items point to the model that covers them |
| `## Assets` | Table: ID (A1, …), asset, why it matters | Specific items: "the cluster credential Secrets in the `argocd` namespace", not "credentials" |
| `## Actors` | Table: legitimate actors (Asha, Ravi, the controllers) and threat actors (M1, M2, …) with position and capability | "Mallory with write access to one tenant repository", not "a hacker" |
| `## Trust boundaries` | Table: ID (B1, …), boundary, the flows that cross it, and what the receiving side must not assume | Every flow that crosses a boundary appears in exactly one row |
| `## Attack vectors` | Table: ID (T1, …), boundaries crossed and STRIDE letters (written `B2; T, then E`), the attack as steps, and the assets hit | An attack someone could actually perform, in order, against this system |
| `## Impact` | Table: per vector, what happens if it succeeds, with likelihood and impact ratings | Stated in assets and people: "Mallory can create any resource in every managed cluster" |
| `## Controls` | Table: each control (C1, …), the vectors it addresses, where it is enforced (which component, which side of which boundary), and how to check it | Testable statements tied to a configuration key, a manifest or a code path, with a link to the chapter that explains it |
| `## Detection signals` | Table: what you would see (D1, …), where it comes from (log line, metric, Kubernetes event, audit log), and a starting threshold | Signals Argo CD or Kubernetes already emit, quoted exactly as the source emits them |
| `## Residual risks` | What remains after the controls (R1, …), why, and who has to accept it | Honest and specific; never empty |
| `## Sources` | Every source cited, one per line | Repository path and function at the tag, docs page at the tag, advisory ID and URL |
| The standard ending | Key takeaways through "What to build next", then the link to the next file | As in every chapter of the book |

Some models fold a control or a detection signal into one row per vector instead of numbering it. Both forms work, as long as every vector appears in the impact, controls and detection tables. A vector with a control but no detection signal is the most common gap in a threat model: the control can fail silently and nobody notices.

## Conventions

### IDs

A for assets, M for threat actors, B for trust boundaries, F for flows, T for attack vectors, C for controls, D for detection signals, R for residual risks. IDs are local to one model: T3 in the repo-server model has nothing to do with T3 in the multi-tenant model. When a model refers to another model's threat, it links the model by name. Legitimate actors keep their book names (Asha the application developer, Ravi the platform admin) and Argo components are named as components.

### STRIDE

STRIDE is a mnemonic for six kinds of threat, used as a checklist at each boundary crossing:

| Letter | Threat | The question at a boundary | Argo example |
|---|---|---|---|
| S | Spoofing | Can the sender pretend to be someone else? | A forged webhook pretending to come from the Git provider |
| T | Tampering | Can data be changed on the way or at rest? | A modified manifest cache entry in Redis |
| R | Repudiation | Can someone act and later deny it? | A sync done with a shared local `admin` account |
| I | Information disclosure | Can data leak to someone who should not see it? | Repository credentials returned by an API call |
| D | Denial of service | Can the receiver be made unavailable? | A crafted payload that crashes the API server |
| E | Elevation of privilege | Can the sender gain rights it should not have? | A tenant deploying a ClusterRoleBinding through a permissive project |

A vector often has two letters: the first effect and what it leads to. "T, then E" means tampering that leads to elevation of privilege, for example a commit to a tracked repository that deploys a privileged workload. STRIDE is a prompt, not a score: a boundary with no repudiation vector is a place to look, not proof that none exists.

### The cast and the system

The cast and names are the book's: Asha, Ravi and Mallory; `argocd.example.com`, `git.example.com`, `registry.example.com`; clusters `in-cluster`, `staging` and `prod`. Each model splits Mallory into the positions it needs, because "Mallory with write access to one tenant repository" and "Mallory with a pod in a tenant namespace" need different controls. Unless a model says otherwise, the system is Argo CD v3.6.3 installed from the stock cluster-scoped manifests (`manifests/install.yaml`) in the `argocd` namespace, with SSO configured and several teams as tenants. [[10 - Installation Flavours]] describes the other flavours; a model notes where one would change its answers.

### Ratings

Likelihood and impact use three levels, rated for a **default install**: v3.6.3 from the stock manifests, with the defaults listed in the baseline below and nothing extra in front. That is deliberately pessimistic. It shows what you get from the quickstart, and each control then shows what it buys.

| Level | Likelihood | Impact |
|---|---|---|
| High | Works with an account or position the attacker normally has (any SSO user, any tenant repository writer, any pod in the cluster), or happens by default | Control of a managed cluster, of Argo CD itself, or of other tenants' workloads or credentials |
| Medium | Needs a specific position (a sibling namespace, a repository another team owns, a user's click) or a second mistake | Harm limited to one tenant or one application, or noticed and reversible |
| Low | Needs privileged access or several independent failures | Degraded service, or information of limited use |

"Critical" is used only for impacts that hand over every managed cluster at once, such as control of the application controller's credentials or of the `argocd` namespace.

### What "verified" means here

This book has no labs and runs nothing against Argo. A claim in a model is verified when it is one of:

- **Behaviour in the source** at the pinned tag, cited as repository, path and function, for example `argo-cd` `reposerver/server.go`, `NewServer`.
- **Behaviour or advice in the documentation** at the pinned tag, cited as the docs path, for example `docs/operator-manual/security.md`.
- **A published GitHub security advisory**, cited by its GHSA ID (GitHub Security Advisory identifier) and CVE ID (Common Vulnerabilities and Exposures identifier) exactly as published, with its affected and patched versions. Advisories are fetched from the GitHub API (`https://api.github.com/repos/argoproj/<repo>/security-advisories`), not quoted from memory or blog posts.

Anything else is labelled as a recommendation or marked `> [!question] Verify against current documentation`. The models describe documented, intended behaviour and published advisories only. A weakness that is not published is not described in this book; it goes to the project's security process.

## The Argo CD v3.6.3 baseline

The same documented defaults turn up in model after model. Rather than re-derive them each time, the models refer to this list. Each row is intended, documented behaviour; whether it is a risk depends on your tenants and your network.

| Component | Default at v3.6.3 | Explained in |
|---|---|---|
| Application controller | The in-cluster ClusterRole grants every verb on every resource (`manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`), and `argocd cluster add` installs an equally broad `argocd-manager-role` on each managed cluster (`util/clusterauth/clusterauth.go`). The security docs say write access can be narrowed | [[01 - Cluster Management and Credentials]], [[01 - Argo CD Security Model and Hardening]] |
| `argocd cluster add` | Creates a non-expiring ServiceAccount token Secret on clusters running Kubernetes 1.24 or later (`docs/operator-manual/security.md`) | [[01 - Cluster Management and Credentials]] |
| `default` AppProject | Created automatically with any source repository, any destination and every cluster-scoped kind (`docs/user-guide/projects.md`) | [[01 - AppProjects]] |
| Local `admin` | Enabled, with a generated password stored in clear text in `argocd-initial-admin-secret` until you delete it (`docs/getting_started.md`) | [[03 - Local Users, Accounts and API Tokens]] |
| RBAC | `argocd-rbac-cm` ships empty, so `policy.default` is unset; the built-in policy defines `role:readonly` and `role:admin` and binds `admin` to `role:admin` (`assets/builtin-policy.csv`) | [[02 - The RBAC Model and Policy Language]] |
| Repo server | Its gRPC port has no caller authentication. It serves TLS, with a self-signed certificate if none is mounted; client certificates are required only when `client-ca.crt` exists ("mTLS is silently skipped if the file is absent", `docs/operator-manual/mtls.md`) | [[04 - The Repo Server]], [[01 - Argo CD Architecture Overview]] |
| Repo server | Runs Helm, Kustomize, Jsonnet and plugins on repository content; has no Kubernetes privileges (`automountServiceAccountToken: false` in its Deployment) | [[04 - The Repo Server]], [[01 - Application Sources and Tool Detection]] |
| Redis | Password generated into Secret `argocd-redis` on first start; TLS off ("Communication with Redis is performed over plain HTTP by default", `docs/operator-manual/security.md`) | [[07 - Redis and the Caching Layers]] |
| NetworkPolicies | Shipped for every component. `argocd-server` admits all ingress; the repo server admits port 8081 only from the server, controller, notifications and ApplicationSet controller pods; Redis admits 6379 only from server, repo server and controller; metrics ports admit any namespace (`manifests/base/*/*-network-policy.yaml`) | [[01 - Argo CD Architecture Overview]] |
| API server | `/api/webhook`, `/swagger-ui`, `/healthz` and the UI's static files need no session; webhook secrets are optional (`docs/operator-manual/webhook.md`) | [[03 - The API Server]], [[12 - Reconciliation Timing and Webhooks]] |
| API server | Logs most request bodies at info level, except a fixed list of sensitive methods (`docs/operator-manual/security.md`, "API Logs") | [[03 - The API Server]] |
| Manifest sources | The project's repository allow-list restricts only the first repository cloned; Kustomize remote bases and Helm dependencies can pull from elsewhere (`docs/operator-manual/security.md`) | [[02 - Supply Chain and Source Integrity]] |
| Source integrity | Off unless an AppProject declares `sourceIntegrity`; Git sources only (`util/sourceintegrity/source_integrity.go`, `HasCriteria`) | [[02 - Supply Chain and Source Integrity]], [[04 - Git as the Source of Truth]] |
| Optional surfaces | Anonymous access, the web terminal (`exec.enabled`), proxy extensions (Beta) and status badges are all off by default | [[03 - The API Server]], [[05 - The Web-Based Terminal]], [[03 - UI Extensions and Proxy Extensions]] |

> [!question] Verify against current documentation
> These rows describe v3.6.3. A later release may change any of them, as the opt-in repo-server mTLS added in the 3.5 release did (`docs/operator-manual/upgrading/3.4-3.5.md`). When you upgrade, re-read the rows you rely on against the upgrade notes ([[02 - Upgrades and Breaking Changes]]).

## The boundaries every Argo CD model shares

Every Argo CD model draws some subset of the same picture. The trust boundaries are where an attacker's position changes: from the internet to the API server, from a tenant's repository to the repo server, from Argo CD to a managed cluster.

```mermaid
flowchart LR
    subgraph EXT["Outside the cluster"]
        U["Asha and Ravi, browsers and CLI"]
        G["Git, Helm and OCI repositories"]
        IDP["Identity provider"]
    end
    subgraph NS["argocd namespace"]
        S["argocd-server"]
        RS["argocd-repo-server"]
        C["application controller"]
        AS["ApplicationSet controller"]
        R[("Redis")]
        K[("Secrets: clusters, repos, argocd-secret")]
    end
    subgraph MC["Managed clusters"]
        T["Tenant namespaces"]
        CW["Cluster-wide resources"]
    end
    U -->|"F1 UI, API, webhooks"| S
    IDP -->|"F2 OIDC tokens"| S
    S -->|"F3 gRPC"| RS
    C -->|"F4 gRPC"| RS
    AS -->|"F5 gRPC"| RS
    G -->|"F6 clone, pull"| RS
    S --- R
    C --- R
    RS --- R
    C -->|"F7 apply, watch"| T
    C -->|"F8 apply, watch"| CW
    K -.->|"read by"| S
    K -.->|"read by"| C
```

Read the flows as questions. F1: what does the API server assume about a request that reached it? F6: what does the repo server assume about the bytes it renders? F3 to F5: what does the repo server assume about its caller (by default, nothing is checked)? F7 and F8: what stops a manifest from one tenant's repository from landing in another tenant's namespace or creating cluster-wide objects? The models turn each such question into rows of the boundary table.

## Using published advisories

Advisories are the best evidence of where real attacks land. The models use them in three ways:

- **As vectors.** A published advisory is a vector that worked. A model includes it when the same class of attack is plausible against the current version, and cites the advisory as precedent, not as an open hole. For example, GHSA-m3vr-7329-44ww (CVE-2026-113672, critical, published 2026-10-07, "A Jsonnet import can read files from the repo-server", patched in 3.3.15, 3.4.10, 3.5.4 and 3.6.0-rc2) is precedent for "tenant content read files on the repo server", a vector every repo-server model must have.
- **As version gates.** A control can be "run a version that contains the fix". The model then states the patched versions exactly as the advisory lists them.
- **As detection design.** An advisory tells you what an attack looked like, so a model can ask whether any log line or metric would have shown it.

[[09 - Past Argo Advisories and What They Teach]] groups the published advisories by class and maps each class back to the vectors in these models.

## Which model to read

| If you run or review… | Read |
|---|---|
| Any Argo CD installation | [[01 - Argo CD Security Model and Hardening]], then [[03 - Threat Model - Argo CD Control Plane]] |
| An installation where tenants control repositories or plugins | [[04 - Threat Model - Repo Server and Manifest Generation]], with [[02 - Supply Chain and Source Integrity]] |
| One Argo CD shared by several teams | [[05 - Threat Model - Multi-Tenant Argo CD]] |
| ApplicationSets that create Applications from SCM providers or pull requests | [[06 - Threat Model - ApplicationSets with SCM Generators]] |
| Argo Workflows for CI, data or ML jobs | [[07 - Threat Model - Argo Workflows]] |
| Argo Events receiving webhooks from outside | [[08 - Threat Model - Argo Events Webhooks]] |

Most real platforms need two or three. A platform team that runs one Argo CD for many teams, with ApplicationSets generating preview environments from pull requests, needs 04, 05, 06 and 07.

## How to read a model, and how to write one

**Reading.** Open the diagram next to the attack-vector table. For each vector, find the boundary it crosses on the diagram. Read its controls and ask two questions: on which side of the boundary does this control run, and what happens when it fails? Check that a detection signal exists for it. Then read the residual risks and decide whether each one is acceptable for your platform, which may differ from the model's assumptions. Finally, check the model's version assumptions against what you run: a control that is "fixed in 3.6.3" does nothing on 3.5.8.

**Writing your own.** The steps follow the file's layout:

1. Write down the scope and assumptions: version, install flavour, which optional features are on, who the tenants are.
2. Draw the data flow diagram with boundaries, and number every flow that crosses one.
3. List assets and actors specifically, including the Argo components as actors with their own credentials.
4. Walk every crossing flow with STRIDE and write each real threat as a vector with steps.
5. Rate it, then give it controls with an enforcement point and a check, a detection signal, and a residual risk.
6. Cite every product claim to source, docs or an advisory at the version you run. Where you cannot, say so.
7. Check the bookkeeping by hand: every vector names a boundary that exists, and appears in impact, controls and detection; every asset is attacked by at least one vector, or you explain why not; the residual risks are not empty.

## When to write a full model

| Situation | What to produce |
|---|---|
| A new Argo CD platform, or a major redesign (multi-tenancy, a new cluster topology, the Agent) | A full model in this layout |
| A platform that matches one of the six | Copy the model, change the diagram, assets and assumptions to match, delete what does not apply |
| A change that adds one flow across a boundary (a new plugin, a public webhook, a new SCM generator) | New rows in the existing model, from the boundary table down |
| An Argo CD upgrade | Re-check the baseline rows and every control that names a version |
| A new published advisory | Map it to an existing vector; if none exists, add the vector and the detection signal that would have caught it |
| An incident | The same: find the vector, or add it, and ask why detection did not fire |

## Sources

- `argo-cd` `docs/operator-manual/security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/mtls.md` at v3.6.3
- `argo-cd` `docs/operator-manual/webhook.md` at v3.6.3
- `argo-cd` `docs/user-guide/projects.md` ("The Default Project") at v3.6.3
- `argo-cd` `docs/getting_started.md` ("Log in Using The CLI") at v3.6.3
- `argo-cd` `assets/builtin-policy.csv` at v3.6.3
- `argo-cd` `manifests/base/config/argocd-rbac-cm.yaml` at v3.6.3
- `argo-cd` `manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml` at v3.6.3
- `argo-cd` `manifests/base/*/*-network-policy.yaml` at v3.6.3
- `argo-cd` `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3
- `argo-cd` `util/clusterauth/clusterauth.go`, `ArgoCDManagerClusterPolicyRules`, at v3.6.3
- `argo-cd` `util/sourceintegrity/source_integrity.go`, `HasCriteria`, at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30)
- GitHub security advisory GHSA-m3vr-7329-44ww (CVE-2026-113672), https://github.com/argoproj/argo-cd/security/advisories/GHSA-m3vr-7329-44ww (read 2026-11-30)
- `argo-cd` `docs/operator-manual/upgrading/3.4-3.5.md` ("mTLS support for repo-server") at v3.6.3

## Key takeaways

- Every model in this module has the same shape: an intro with scope, assumptions and a data flow diagram, then assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks, then sources and the standard ending.
- IDs (A, M, B, F, T, C, D, R) let you follow one attack from the diagram through impact, controls and detection to the risk that remains.
- STRIDE is the checklist asked at every boundary crossing; empty letters are prompts to look again.
- Ratings are for a default v3.6.3 install, which makes the value of each control visible.
- "Verified" means source or docs at the pinned tag, or a published advisory quoted exactly. Unpublished weaknesses are never described.
- A short baseline of documented defaults (a cluster-admin controller, a permissive `default` project, an unauthenticated repo-server port, optional webhook secrets, Git-only source integrity) shapes most models.

## Common misconceptions

- **"A threat model is a list of vulnerabilities."** It is a list of ways assets can be harmed at specific boundaries, each with a response. Vulnerabilities are what you look for in the places it points to.
- **"Argo CD's defaults are insecure."** They are documented starting points, and the docs themselves recommend changing several of them (deleting the initial admin Secret, replacing the `default` project with dedicated projects, narrowing the controller's write access). They become risks when tenants, untrusted repositories or a public endpoint enter the picture, which is what the models make explicit.
- **"If every vector has a control, the model is done."** A control that fails silently needs a detection signal, and the residual risks need an owner.
- **"Advisories are old news once patched."** They show which boundaries attackers actually cross. A class of bug that appeared three times will probably appear again.
- **"One model covers Argo CD."** A shared instance with ApplicationSets and plugins needs the control-plane, repo-server, multi-tenant and ApplicationSet models together.

## Self-check questions

1. Which section of a model tells you who has to accept a risk, and what is a red flag there?
2. What does `B2, B3; I, then E` mean in a vector's row?
3. Why are likelihoods rated against a default install rather than a hardened one?
4. What three kinds of evidence count as "verified" in this module, and what happens to a claim that has none?
5. A model's vector T4 names boundary B9, but the boundary table defines only B1 to B6. What probably happened, and why does it matter?
6. Name three baseline defaults that make the repo server a central concern in most models.

> [!success]- Answers
> 1. Residual risks. An empty section, or "None", is the red flag: every real design leaves something, and an empty section means nobody wrote it down.
> 2. The vector crosses boundaries B2 and B3; its first effect is information disclosure, which then enables elevation of privilege (for example, a leaked repository credential that lets Mallory push to a tracked repository).
> 3. Because that is what a team gets from the stock manifests, and it shows what each control buys. A model rated against an imagined hardened install hides the defaults the controls exist to change.
> 4. Behaviour in the source at the pinned tag, behaviour or advice in the docs at the tag, and published GitHub security advisories quoted exactly. A claim with none is left out, labelled as a recommendation, or marked with a `[!question]` callout.
> 5. The boundary was probably renamed or removed after the vector was written. The vector's controls are supposed to sit on that boundary; if the boundary is gone or different, the control may be in the wrong place or missing.
> 6. Its gRPC port has no caller authentication and mTLS is skipped unless a client CA is mounted; it runs third-party tools on tenant-controlled content; and the project allow-list does not cover remote bases and Helm dependencies that those tools fetch.

## Exercises

1. Take the shared boundary diagram above and add the commit server and the source hydrator ([[08 - The Commit Server]]). Which new flows cross a boundary, and what must the commit server not assume about its caller?
2. Pick three rows of the baseline table and, for each, find the exact file and line at v3.6.3 that sets the default. Note which ones are in manifests and which in code.
3. For your own Argo CD installation, write the intro of a model: scope, assumptions (version, flavour, optional features on), and the data flow diagram. Do not write vectors yet.
4. Choose one published advisory from [[09 - Past Argo Advisories and What They Teach]] and write it as a vector row (boundaries, STRIDE letters, steps), then the detection signal that would have shown it.

## What changed in your mental model?

Before: security for Argo CD is a list of settings scattered across chapters, and a threat model is a document someone writes once. After: it is a structured, cross-referenced artefact where every attack can be traced from a boundary on the diagram to a control, a detection signal and a residual risk with an owner. Claims rest on the source, the docs and published advisories at the version you run, and the documented defaults are the starting point that each control moves away from.

## Can you explain this to a teammate?

In two minutes, explain to a teammate how to read one of this module's models: where to start, how to follow a vector to its controls and detection, what the ratings assume, and why an unpatched version can make a control in the table worthless.

## Red-team this design

> A platform team keeps its Argo CD "threat model" as a wiki page with two lists. Threats: "supply chain attack, insider threat, RCE, DDoS". Mitigations: "SSO, NetworkPolicies, image scanning, monitoring". There is no diagram "because Argo CD's architecture is documented upstream". Residual risks: "None identified". The page predates the team's adoption of ApplicationSets with a pull request generator and of Config Management Plugins, and is signed off once a year.

What can go wrong?

> [!success]- Discussion
> - **No diagram, no boundaries:** nobody can say where a control must run. "NetworkPolicies" does not say which flow they protect; the stock repo-server policy protects F3 to F5, but nothing in the page shows whether it is still applied.
> - **Generic threats:** "supply chain attack" is a category, not a vector. The concrete ones (a tenant commit that deploys into another namespace through a permissive project, a kustomization that pulls a remote base, a plugin that runs repository scripts) are missing.
> - **Mitigations not tied to threats:** "image scanning" does nothing against a malicious manifest, and "monitoring" names no signal.
> - **No detection signals:** nobody knows which log line or Kubernetes event an attack would produce.
> - **"None identified":** a red flag; it means nobody looked.
> - **Stale:** pull request generators and plugins each add flows across boundaries (an SCM provider deciding what Applications exist, tenant code running in a sidecar). Each such change should add rows to the model, not wait a year.

## Common interview and system-design question

*"How would you threat-model a GitOps control plane like Argo CD?"* A strong answer starts with the diagram: the API server facing users and webhooks, the repo server rendering untrusted repository content, the controller holding credentials to every managed cluster, Redis and the Secrets in the control-plane namespace. It names the assets (cluster credentials, repository credentials, the signing key for sessions, the manifests in the cache) and the attacker positions (an SSO user, a tenant repository writer, a pod in the cluster, a compromised SCM provider). It walks each boundary with STRIDE, gives each vector a control with an enforcement point, a detection signal and a residual risk, rates against the default install, and cites product behaviour from the source and published advisories. Strong candidates add that the model is updated with every change that adds a flow, and that advisories are mapped back to vectors.

## What to build next

Read [[01 - Argo CD Security Model and Hardening]] next: it is the documented security model and the hardening checklist that the control-plane, repo-server and multi-tenant models refer to for their controls. Then do exercise 3 for your own installation, and keep it open while you read the models.

**Next:** [[01 - Argo CD Security Model and Hardening]]
