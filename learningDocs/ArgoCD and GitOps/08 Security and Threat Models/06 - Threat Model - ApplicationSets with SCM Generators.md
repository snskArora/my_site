#argocd #security #threat-model #multi-tenancy #secrets

# Threat model: ApplicationSets with SCM generators

> [!abstract] What you will learn
> - Why an ApplicationSet with an SCM provider or pull request generator has two sets of authors: the people who write the ApplicationSet, and everyone who can create a repository or open a pull request in the place it scans.
> - What is at stake: the SCM tokens the controller reads, the ApplicationSet controller's cluster-wide Secret access in the stock install, the projects generated Applications land in, and the preview clusters that run pull request code.
> - Twelve attack vectors, from a templated `project` field and secret exfiltration through the `api` URL to parameter injection, spoofed SCM responses, mass creation, mass deletion and forged webhooks.
> - The three published ApplicationSet advisories and where each sits in the model, with the exact fixed versions.
> - The controls at v3.6.3, on which side of which boundary each one runs, and how to check it on a running installation.
> - The log lines, conditions, events and metrics that show each vector, verified in the source, and the risks that remain when everything is configured.

An ApplicationSet with an SCM provider generator creates one Application per repository the SCM (source code management system: GitHub, GitLab, Bitbucket, Gitea, Azure DevOps) lists in an organisation. One with a pull request generator creates one Application per open pull request, usually a preview environment. Both read a token from a Secret, call the SCM's API with it, and turn what comes back (repository names, branch names, pull request titles, authors, commit SHAs) into Application fields. This model looks at that loop. How the generators work is in [[03 - SCM Provider, Pull Request and Other Generators]]; who may write ApplicationSets, and every control with its code path, is in [[08 - ApplicationSet Security]]. This chapter arranges those facts as a threat model in the format of [[00 - How These Argo Threat Models Work]] and does not repeat the explanations.

## The system under review

Ravi runs Argo CD v3.6.3 from the stock `install.yaml` in the `argocd` namespace. Asha's team keeps its service in `git.example.com/shop/checkout`, a self-hosted GitLab-style SCM, and wants a preview environment on the `staging` cluster for every merge request. A second ApplicationSet scans the `shop` group and creates one Application per repository that has a `deploy/` directory. Webhooks from the SCM reach the ApplicationSet controller through an Ingress so previews appear within seconds.

- **ApplicationSet controller**: runs the generators, reads the token Secret, calls the SCM API, renders the template, and creates, updates and deletes Applications ([[01 - ApplicationSet Controller Architecture]]). In the stock cluster-scoped install it is bound to a ClusterRole that allows `get`, `list` and `watch` on every Secret and ConfigMap in the cluster, and `create`, `update` and `delete` on Applications and ApplicationSets everywhere (`manifests/cluster-rbac/applicationset-controller/argocd-applicationset-controller-clusterrole.yaml`, included in `install.yaml`).
- **ApplicationSet webhook**: a plain HTTP server inside the controller on `:7000` at `/api/webhook` (`startWebhookServer` in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`), separate from the API server's webhook. It only sets a refresh annotation on matching ApplicationSets.
- **Application controller and repo server**: render and deploy the generated Applications under whichever project the Application names. They appear here as the place where project rules are finally enforced.
- **The SCM**: the source of truth for which repositories and pull requests exist, who authored them and which labels they carry.

**In scope:** who writes ApplicationSets that use SCM provider and pull request generators, what the SCM's contributors control through them, the token Secret, the outbound SCM API call, the ApplicationSet webhook, the generated Applications and the preview environments they deploy. **Out of scope, with the model that covers it:** the Argo CD API server, Redis and the controller's cluster credentials ([[03 - Threat Model - Argo CD Control Plane]]); what happens inside the repo server when it renders a pull request's content ([[04 - Threat Model - Repo Server and Manifest Generation]]); one tenant attacking another through projects and RBAC (role-based access control) in general ([[05 - Threat Model - Multi-Tenant Argo CD]]); signed commits and image provenance ([[02 - Supply Chain and Source Integrity]]). The Git, cluster, plugin and matrix generators appear only where they change an SCM-driven ApplicationSet; [[08 - ApplicationSet Security]] covers them.

**Assumptions.** Argo CD v3.6.3, stock `install.yaml`, the ApplicationSet controller at its defaults: SCM providers enabled (`--enable-scm-providers` defaults to `true`), no SCM allow-list (`--allowed-scm-providers` empty, meaning all), `tokenRef` strict mode off (`--token-ref-strict-mode` defaults to `false`), policy `sync` (create, update and delete), no webhook secrets in `argocd-secret`, the shipped NetworkPolicy that admits ports 7000 and 8080 from any namespace. ApplicationSets live in the `argocd` namespace unless a vector says otherwise. Progressive syncs (Beta) are off.

The data flow diagram. Flows F1 to F11; boundaries B1 to B7 are listed under "Trust boundaries".

```mermaid
flowchart LR
    subgraph SCMZ["Zone: the SCM (git.example.com)"]
        CON(["Contributors: open merge requests, create repositories, push branches"])
        SCMAPI["SCM API"]
        HOOK(["SCM webhook sender"])
    end
    subgraph AUTH["Zone: ApplicationSet authors"]
        RAVI(["Ravi: kubectl or GitOps"])
        TEN(["Tenants: ApplicationSets in their namespaces or via the Argo CD API"])
    end
    subgraph ARGO["Zone: argocd namespace"]
        ASC["ApplicationSet controller"]
        WH["Webhook server :7000"]
        SEC[("tokenRef Secret")]
        APPS[("Generated Applications")]
        AC["Application controller and repo server"]
        PROJ[("AppProjects")]
    end
    subgraph DEST["Zone: staging cluster"]
        PREV["preview-NNN namespaces"]
    end
    CON -->|"F1 create MR, repo, branch, label"| SCMAPI
    RAVI -->|"F2 write ApplicationSet"| ASC
    TEN -->|"F2 write ApplicationSet"| ASC
    ASC -->|"F3 read token"| SEC
    ASC -->|"F4 HTTPS list repos, branches, MRs with token"| SCMAPI
    SCMAPI -->|"F5 names, branches, titles, authors, SHAs, labels"| ASC
    HOOK -->|"F6 POST /api/webhook"| WH
    WH -->|"F7 refresh annotation"| ASC
    ASC -->|"F8 create, update, delete"| APPS
    APPS -->|"F9 reconcile under named project"| AC
    PROJ -.->|"F9 project rules"| AC
    AC -->|"F10 clone MR head"| SCMAPI
    AC -->|"F11 apply manifests"| PREV
```

Two facts shape the model. First, the ApplicationSet controller does not check project rules. `validateGeneratedApplications` in `applicationset/controllers/applicationset_controller.go` checks only that each generated Application has a unique name, that its project exists and that its destination resolves; sources, destinations and resource kinds are enforced later by the application controller against whatever project the Application names. Second, every string in F5 is chosen by someone in the SCM zone. A merge request title, a branch name or a repository name is attacker input as soon as anyone outside the platform team can open a merge request or create a repository.

## Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | SCM tokens referenced by `tokenRef`, `passwordRef`, `bearerToken.tokenRef`, `accessTokenRef` and `appPasswordRef`, and GitHub App credentials named by `appSecretName` | API access to the SCM; often broader than listing (write scopes, organisation admin) |
| A2 | Every other Secret the controller can read: in the stock install, every Secret in every namespace through its ClusterRole, including `argocd-secret` and the cluster and repository credential Secrets in `argocd` | `server.secretkey` in `argocd-secret` signs Argo CD tokens; cluster Secrets hold credentials for every managed cluster |
| A3 | The project each generated Application lands in | Projects decide which sources, destinations and kinds a sync may use; a permissive project (such as `default`) can manage Argo CD itself |
| A4 | The preview destinations: the `staging` cluster and its `preview-*` namespaces | They run code from merge requests, and they share a cluster and network with other workloads |
| A5 | The set of existing Applications owned by an ApplicationSet, and the resources behind them | Deleting an Application with the resources finalizer prunes its resources |
| A6 | Availability of the ApplicationSet controller, the SCM API rate limit, and the capacity of the staging cluster | Many Applications or many API calls slow every ApplicationSet and every team |
| A7 | Argo CD's repository credentials used to clone the merge request head (F10) | Read access to the source; the repo server renders whatever the head contains |
| A8 | Audit trail: who caused an Application to exist | Without it, a malicious preview cannot be traced to a merge request author |

## Actors

| ID | Actor | Position and capability |
|---|---|---|
| P1 | Ravi, platform administrator | Writes the platform's ApplicationSets in `argocd`; Argo CD admin and cluster-admin |
| P2 | Asha, maintainer of `shop/checkout` | Reviews merge requests and applies the `preview` label |
| P3 | ApplicationSet controller | ServiceAccount `argocd-applicationset-controller`; reads Secrets and ConfigMaps cluster-wide, writes Applications, calls SCM APIs from its pod |
| P4 | Application controller | Deploys generated Applications with the cluster credentials, enforcing the named project's rules |
| M1 | Mallory as a merge request author | Can open merge requests against `shop/checkout`, from a branch or a fork, and choose the branch name, title and content |
| M2 | Mallory with repository-create rights in the scanned group | Can create repositories and branches in `shop`, name them, and add a `deploy/` directory |
| M3 | Mallory as a tenant ApplicationSet author | Can create or update ApplicationSets in a tenant namespace (ApplicationSets in any namespace), or holds `applicationsets, create` in Argo CD RBAC |
| M4 | Mallory on the network path to the SCM, or in control of the SCM host | A proxy, a hostile DNS answer, a compromised self-hosted SCM, or a host she runs that an ApplicationSet points at |
| M5 | Mallory who can reach the webhook | Anyone on the internet if the Ingress is public; any pod in the cluster through the shipped NetworkPolicy |
| M6 | Mallory with SCM triage rights | Can add or remove labels, close merge requests, archive repositories or change topics, without push access to the code |

## Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | ApplicationSet authors to the Kubernetes and Argo CD APIs | F2 | That an ApplicationSet author is only creating Applications; the author also directs Secret reads, outbound calls and project choice |
| B2 | ApplicationSet spec to the controller's Secret access | F3 | That a `tokenRef` names an SCM token; without strict mode it names any Secret in the ApplicationSet's namespace |
| B3 | Controller to the SCM API (egress and response) | F4, F5 | That the `api` URL belongs to the SCM, that the answer comes from the SCM, or that the strings in it are safe |
| B4 | SCM contributors to SCM data | F1 | That a repository, branch, merge request, title or label was created or reviewed by someone the platform trusts |
| B5 | Webhook senders to the ApplicationSet webhook | F6, F7 | That a request comes from the SCM, is well formed, or arrives at a sustainable rate |
| B6 | Generated Applications to project enforcement | F8, F9 | That the ApplicationSet controller has checked project rules; it has not |
| B7 | Argo CD to the preview destination | F10, F11 | That the manifests in a merge request head were reviewed, or that a preview namespace is isolated from the rest of the cluster |

B4 has no network line on Argo CD's side. It lives in the SCM's permission model, which is why the docs make rules about it: "only admins may create repos/branches" (`Generators-SCM-Provider.md`) and "only admins may create PRs" (`Generators-Pull-Request.md`) when the `project` field is templated.

## Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B4, B6; T, then E | **Generator input chooses the project.** The template says `project: '{{.project}}'`, or builds the project from a repository name, branch or label. Mallory (M1 or M2) creates a repository or merge request whose parameters name `default` or another permissive project. The controller creates the Application because the project exists; the application controller deploys it under that project's rules. `Security.md`: such a user "could take control of Argo CD itself by, for example, modifying its RBAC ConfigMap" | A3, then A2 |
| T2 | B4, B7; T, then E | **The preview runs the author's manifests.** Even with a hard-coded project, the generated Application deploys whatever the merge request head contains (`targetRevision: '{{.head_sha}}'` or `'{{.branch}}'`). Mallory (M1) adds a Deployment that mounts every Secret in the preview namespace, a ServiceAccount bound to a Role the project allows, a Pod that probes the staging network, or, if the project permits cluster-scoped kinds, a ClusterRoleBinding. Her content also reaches the repo server, so every repo-server vector in [[04 - Threat Model - Repo Server and Manifest Generation]] is open to anyone who can open a merge request | A4, A7 |
| T3 | B4, B3; T | **Parameter injection.** `title`, `branch`, `author` and repository names are free text chosen by M1 or M2. Parameters replace text inside string fields (`deeplyReplace` in `applicationset/utils/utils.go`), so a value cannot add fields to the Application itself; but fields that are parsed again later can be steered: `templatePatch` (rendered, then parsed as YAML), `helm.values` and `valuesObject` strings, Kustomize patches, plugin environment values, and names that become namespaces. Go templates have the Sprig function library without `env`, `expandenv` and `getHostByName` | A3, A4 |
| T4 | B1, B2, B3; I, then E | **Secret exfiltration through the `api` URL.** Mallory (M3) writes a generator with `api: https://collector.mallory.example` and a `tokenRef` naming any Secret in the ApplicationSet's namespace. The controller reads it with `GetSecretRef` and sends it as an auth header. In the `argocd` namespace that includes `argocd-secret`, whose signing key mints admin tokens. The same field makes the controller issue requests from its pod to any internal URL. Precedent: GHSA-8f76-vwjj-hxgq, a GitHub Security Advisory identifier ("ApplicationSet SCM provider allowlist not enforced for Bitbucket Cloud and Azure DevOps pull request generators") | A1, A2 |
| T5 | B2, B3; I, E | **Over-privileged SCM token.** The token in the Secret has write or admin scope because "it was easier". Anyone who reads that Secret (an author through T4, a person with `get` on Secrets in the namespace, a compromised controller) can push to the repositories Argo CD deploys from, approve merge requests or change webhooks. The controller's stock ClusterRole makes it a reader of every Secret in the cluster, so its own compromise exposes every token at once | A1, A2, then A4 |
| T6 | B3; S, T | **Spoofed or tampered SCM answers.** With `insecure: true` on the generator, a proxy in the path, or a compromised self-hosted SCM (M4), the list of repositories and merge requests is whatever the answering host says. Invented merge requests become Applications pointing at commits Mallory chose; dropped entries delete Applications (T8) | A4, A5 |
| T7 | B4; D | **Mass creation.** M1 opens fifty merge requests, or M2 creates fifty repositories with a `deploy/` directory. Each becomes an Application, a namespace (`CreateNamespace=true`) and workloads on `staging`. Each poll lists every merge request or repository, and SCM provider filters add per-repository API calls, so the token's rate limit runs out and every ApplicationSet using it stalls. There is no built-in cap on the number of generated Applications | A6, A4 |
| T8 | B4, B3, B6; T, D | **Mass deletion.** A generator that returns fewer results deletes the missing Applications under the default `sync` policy, and the resources finalizer prunes their resources. M6 removes the `preview` label from every merge request, archives repositories, or changes topics; M4 returns an empty list. A generator *error* does not delete: `Reconcile` returns early after `GenerateApplications` fails. An empty *successful* answer does | A5 |
| T9 | B5; S, D | **Forged or flooded webhooks.** Without `webhook.github.secret`, `webhook.gitlab.secret` or the Azure DevOps credentials, any request with the right headers is accepted. A forged event only sets the refresh annotation, but each refresh runs the generators, which call the SCM API, so a flood spends the rate limit (T7). Payloads queue in an in-memory channel of 50,000; when it is full the handler answers 503 "Queue is full, discarding webhook payload", and real events are lost until it drains. The shipped NetworkPolicy admits port 7000 from any namespace | A6 |
| T10 | B1, B6; E, I | **A tenant author reaches beyond their project.** With ApplicationSets in any namespace, a tenant ApplicationSet that names another project is stopped only by that project's `sourceNamespaces`. Argo CD RBAC on `applicationsets` is keyed on the template's project, and the code notes "there is no project-level isolation or validation" (`getAppSetEnforceRBAC`). Precedents: GHSA-rvmf-gjc9-wjgq (delete endpoint ignored the allowed namespaces) and GHSA-hr74-g9pw-j38m (cluster generator passed `last-applied-configuration` from cluster Secrets as a parameter). The cross-tenant view is in [[05 - Threat Model - Multi-Tenant Argo CD]] | A2, A3, A5 |
| T11 | B4, B6; R | **No record of who caused a preview.** Applications are created by the controller's ServiceAccount. The Kubernetes event on the ApplicationSet says `created Application "checkout-mr-42"`; the merge request author is known only to the SCM, unless the template records it | A8 |
| T12 | B3; T, then E | **Stale or moved references.** A template that deploys `targetRevision: '{{.branch}}'` instead of the SHA follows the branch: after Asha labels a reviewed merge request, Mallory pushes new commits and they deploy without a new review. On GitHub, a pull request from a fork also lists in the base repository (the GitHub service lists all pull requests of the repository with no filter on the head's origin, `applicationset/services/pull_request/github.go`) | A4 |

> [!question] Verify against current documentation
> Whether the repo server can fetch a fork's head commit through the base repository URL depends on the SCM: GitHub exposes pull request heads as `refs/pull/<n>/head` in the base repository, other providers differ. Treat fork merge requests as able to reach the preview unless you have checked your SCM and your template.

## Impact

Ratings follow [[00 - How These Argo Threat Models Work]]: the stock `install.yaml` at v3.6.3 with the controller defaults listed under the assumptions, the webhook published through an Ingress, and no extra controls.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | A merge request author or repository creator deploys into a permissive project, up to control of Argo CD | High wherever the project is templated and contributors are not all admins | Critical |
| T2 | Merge request code runs on `staging` with the preview project's permissions; repo-server vectors open to every contributor | High: it is the feature | High, Critical if the project allows RBAC or cluster-scoped kinds |
| T3 | Changed values, patches or names in generated Applications | Medium: needs a parameter in a parsed field | Medium to High |
| T4 | Any Secret in the ApplicationSet's namespace leaves the cluster; from `argocd`, Argo CD admin | High for anyone who can write an ApplicationSet without the allow-list and strict mode | Critical |
| T5 | SCM write access for whoever reads the token | Medium | High: leads to supply-chain compromise |
| T6 | Invented or missing Applications | Low: needs `insecure: true` or a compromised path or SCM | High |
| T7 | Staging cluster and controller overloaded, SCM rate limit exhausted | Medium | Medium |
| T8 | Every Application of an ApplicationSet deleted and its resources pruned | Medium: needs triage rights or a bad SCM answer | High for production ApplicationSets, Medium for previews |
| T9 | Refresh storms, lost real events, spent rate limit | High when public and unsigned | Low to Medium |
| T10 | A tenant uses other projects, deletes others' ApplicationSets on unpatched versions, or reads cluster credentials on unpatched versions | Medium | Critical |
| T11 | An incident cannot be traced to a person | High by default | Medium |
| T12 | Unreviewed commits deploy after review | High when templates use `branch` | High |

## Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T4, T10 | **Only admins write ApplicationSets.** Kubernetes RBAC on `applicationsets.argoproj.io` and Argo CD RBAC on `applicationsets` only for platform administrators, as `Security.md` requires. Treat `applicationsets, create` as `applications, create` plus Secret access ([[08 - ApplicationSet Security]]) | Kubernetes API and Argo CD RBAC (B1) | `kubectl auth can-i create applicationsets.argoproj.io -n argocd --as=<developer>` answers `no` |
| C2 | T1 | **Hard-code `project`.** One ApplicationSet per tenant with a literal project; the Argo CD API refuses a templated one ("the Argo CD API does not currently support creating ApplicationSets with templated `project` fields"), and `applyTemplatePatch` resets any project a patch sets. If a template must choose the project, admins must control every input, as the docs require | ApplicationSet template (B6) | The audit command under Detection lists no ApplicationSet whose template project contains `{{` |
| C3 | T2, T7 | **A dedicated preview project.** `sourceRepos` only the scanned repository, `destinations` only `staging` with `preview-*`, `clusterResourceWhitelist: []`, and a `namespaceResourceWhitelist` limited to the workload kinds previews need, so no Roles, RoleBindings or Secrets from merge requests. Add sync impersonation (Beta) with a ServiceAccount that can write only `preview-*` ([[01 - AppProjects]], [[06 - Sync Impersonation and Multi-Tenant Designs]]). Put ResourceQuota and default-deny NetworkPolicy in preview namespaces from outside the merge request | Application controller and staging cluster (B6, B7) | A merge request that adds a RoleBinding fails to sync with `resource rbac.authorization.k8s.io:RoleBinding is not permitted in project ...` |
| C4 | T2, T7, T12 | **Only maintainer-controlled input reaches the template.** Filter pull requests with `labels` that only maintainers can apply, GitLab `pullRequestState: opened`, and SCM provider `filters` on topics or labels; deploy `head_sha`, never `branch`. Check in your SCM who can set labels and whether a new push keeps the label | SCM permissions and generator filters (B4) | A merge request from a non-member without the label produces no Application |
| C5 | T3 | **Parameters only in harmless fields.** Use `number` and `head_sha` for names, namespaces and revisions; keep `title`, `branch` and `author` out of `templatePatch`, Helm values, patches and plugin environments; pipe any untrusted value through `toJson` in `templatePatch`; set `goTemplateOptions: ["missingkey=error"]` ([[05 - ApplicationSet Templates and Go Templates]]) | Template authors (B3) | A review lists every parameter, its source and its field |
| C6 | T4 | **SCM allow-list, or SCM generators off.** `applicationsetcontroller.allowed.scm.providers` with the exact URLs (scheme and trailing slash included), or `applicationsetcontroller.enable.scm.providers: "false"` where not used. The list applies only to generators with a custom `api` URL. Required by the controller at startup when ApplicationSets in more than one namespace are enabled | ApplicationSet controller (B3) | An ApplicationSet with `api: https://example.org/` gets `ErrorOccurred` "scm provider not allowed" |
| C7 | T4, T5 | **`tokenRef` strict mode, labelled tokens, no tenant ApplicationSets in `argocd`.** `applicationsetcontroller.enable.tokenref.strict.mode: "true"`; label only real SCM tokens `argocd.argoproj.io/secret-type: scm-creds`; tenants' ApplicationSets and tokens live in their own namespaces | ApplicationSet controller (B2) | A `tokenRef` to an unlabelled Secret fails with "is not a valid SCM creds secret" |
| C8 | T5 | **Least-privilege SCM credentials.** Read-only, repository- or group-scoped tokens with an expiry, or a GitHub App (`appSecretName`) with read permissions only; one token per ApplicationSet owner; rotate. Consider a namespace-scoped install so the controller holds a Role, not the stock ClusterRole, where it does not need other namespaces ([[10 - Installation Flavours]]) | SCM and Kubernetes RBAC (B2, B3) | The token's scopes, listed in the SCM, include no write permission |
| C9 | T6, T4 | **Authenticated, narrow egress.** Never `insecure: true`; trust private certificate authorities (CAs) with `caRef` or `applicationsetcontroller.scm.root.ca.path`; route SCM calls through `--scm-proxy-url` and an egress NetworkPolicy for the controller pod that allows only the SCM hosts | Controller pod network (B3) | From the controller pod, connections to any host other than the SCM and the Kubernetes API fail |
| C10 | T8, T6 | **Bound deletion.** `applicationsetcontroller.policy: create-update` without `applicationsetcontroller.enable.policy.override`, or `syncPolicy.preserveResourcesOnDeletion: true` on production ApplicationSets ([[06 - Controlling Resource Modification and Deletion]]). For previews, where deletion is the cleanup, accept it and keep previews in their own namespaces | ApplicationSet controller (B6) | Removing an entry from the generator's input leaves the Application in place |
| C11 | T9 | **Webhook hardening.** Configure the secret for every provider you accept (`webhook.github.secret`, `webhook.gitlab.secret`, `webhook.azuredevops.username` and `password` in `argocd-secret`; read once at startup, so restart the controller); publish only `/api/webhook` on port 7000; limit request size and rate at the Ingress; replace the shipped NetworkPolicy so port 7000 admits only the ingress controller and port 8080 only monitoring | Ingress and controller (B5) | An unsigned GitHub event gets 400 `Webhook processing failed: ...` |
| C12 | T7 | **Capacity limits.** Reasonable `requeueAfterSeconds` (defaults: 30 minutes for both generators), ResourceQuota per preview namespace, a dedicated token per ApplicationSet so one cannot spend another's rate limit, and an alert on the number of owned Applications | Platform (B4, B7) | `argocd_appset_owned_applications` stays under the threshold you set |
| C13 | T4, T10 | **Run a release with the ApplicationSet fixes.** GHSA-8f76-vwjj-hxgq is fixed in v2.10.0; GHSA-hr74-g9pw-j38m in 3.6.0, 3.5.7, 3.4.13 and 3.3.19; GHSA-rvmf-gjc9-wjgq in 3.6.3, 3.5.9 and 3.4.15 ([[09 - Past Argo Advisories and What They Teach]]) | Operations | The running image tag is at or above the fixed version on its release line |
| C14 | T10 | **ApplicationSets in any namespace done properly.** Explicit namespace lists in `applicationsetcontroller.namespaces` and `application.namespaces`, every project's `sourceNamespaces` naming only its tenant's namespace and never `argocd`, C6 and C7 on. Remember the cluster generator still lists every cluster ([[05 - Applications in Any Namespace]]) | Controller and application controller (B1, B6) | A tenant ApplicationSet that names another team's project produces Applications that fail with "is not permitted to use project" |
| C15 | T11 | **Attribution.** Put `number` and `author` into annotations of the generated Application (annotations, not labels: label values have a restricted character set); ship Kubernetes events and the SCM's audit log to the same place | Template and log pipeline | Given a preview namespace, you can name the merge request and its author in one query |

> [!danger] Production-critical
> Two settings carry most of this model, and both are off by default: the SCM allow-list and `tokenRef` strict mode. Without them, anyone who can write an ApplicationSet can make the controller send any Secret in that namespace to any URL. The docs call strict mode "**highly recommended** ... even when AppSets-in-any-namespace is disabled" (`Appset-Any-Namespace.md`). Turn both on before the first SCM generator goes live.

## Detection signals

| ID | Vectors | Signal | Where it comes from |
|---|---|---|---|
| D1 | T1 | ApplicationSets whose template project contains `{{`; generated Applications whose project differs from what the ApplicationSet's owner expects | Audit: `kubectl get applicationsets -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{"\t"}{.spec.template.spec.project}{"\n"}{end}' \| grep '{{'` |
| D2 | T2, T3 | Sync failures on preview Applications with `resource <group>:<kind> is not permitted in project <name>` or `namespace <ns> is not permitted in project '<name>'`: someone tried a kind or namespace the project forbids | Application conditions and operation messages (`controller/sync.go`) |
| D3 | T4, T6 | `ErrorOccurred` with "scm provider not allowed" or "is not a valid SCM creds secret"; debug log `attempted to use disallowed SCM "<url>", must use one of the following: ...` with `security: 2`; controller egress to hosts that are not the SCM | ApplicationSet status (`applicationset/generators/scm_provider.go`, `applicationset/utils/kubernetes.go`); controller logs at debug level; network flow logs |
| D4 | T4, T10 | Creation or change of ApplicationSets with `api`, `tokenRef`, `passwordRef`, `appPasswordRef` or `accessTokenRef`, by anyone outside the platform team; API events `ResourceCreated` with "<user> created ApplicationSet" | Kubernetes audit log; Kubernetes events from `logAppSetEvent` in `server/applicationset/applicationset.go` |
| D5 | T5 | Use of the SCM token from an address other than the controller's egress, or calls the token's purpose does not need | SCM audit log |
| D6 | T7 | `argocd_appset_owned_applications` rising fast; bursts of events with reason `created` and message `created Application "<name>"`; `argocd_github_api_rate_limit_remaining` falling (with `--enable-github-api-metrics`) | Controller metrics on 8080; Kubernetes events on the ApplicationSet (`createOrUpdateInCluster`) |
| D7 | T8 | Bursts of events with reason `Deleted` and message `Deleted Application "<name>"`, and the log line `Deleted application`; `argocd_appset_owned_applications` dropping | Kubernetes events (`deleteInCluster`); controller logs; metrics |
| D8 | T9 | `Webhook processing failed: ...` (signature or parse failures), `Queue is full, discarding webhook payload`, and a rate of `refresh ApplicationSet <ns>/<name> from webhook` far above the SCM's real event rate | Controller logs (`applicationset/webhook/webhook.go`); Ingress access logs |
| D9 | T11, T12 | A preview Application whose `targetRevision` is a branch name; previews whose deployed revision changed after the label was applied | Review of templates; Application `status.sync.revision` history |
| D10 | T6 | `unable to generate applications: ...` errors with TLS or certificate messages, or a sudden change in the number of listed repositories | Controller logs; `argocd_appset_owned_applications` |

## Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Merge request authors run code on the preview cluster (T2) | That is what a preview environment is; projects, impersonation, quotas and NetworkPolicy bound it but do not remove it | The owner of the staging cluster |
| R2 | The SCM decides who authored what and who can label (C4, T12) | Argo CD trusts the SCM's API answers and permission model | The SCM owner |
| R3 | The stock ApplicationSet controller can read every Secret in the cluster (T5) | The cluster-scoped install grants it so ApplicationSets in any namespace can work; a namespace-scoped install narrows it at the cost of that feature | The platform owner |
| R4 | The allow-list does not apply to generators without a custom `api` URL, and matches exact strings only | Documented behaviour of `ScmProviderAllowed`: a generator with no custom URL is "implicitly allowed" | The platform owner |
| R5 | The webhook is unauthenticated for providers without a secret, and the handler itself has no rate limit (T9) | Designed so that forged events can only cause refreshes; rate and size limits belong to the Ingress | The platform owner |
| R6 | Deleting what the generator no longer lists is also the cleanup mechanism (T8) | Locking deletion leaves stale previews; allowing it leaves mass deletion possible | Each ApplicationSet owner |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Pull-Request.md` and `Generators-SCM-Provider.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Appset-Any-Namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git.md` (webhook section) at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Service Account Impersonation and Progressive Syncs: Beta)
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `NewCommand` flags and `startWebhookServer`, at v3.6.3
- `argo-cd` `applicationset/generators/scm_provider.go`, `ScmProviderAllowed`, `DefaultSCMProviderRequeueAfter`, at v3.6.3
- `argo-cd` `applicationset/generators/pull_request.go`, `GenerateParams`, `DefaultPullRequestRequeueAfter`, at v3.6.3
- `argo-cd` `applicationset/services/pull_request/github.go`, `GithubService.List`, at v3.6.3
- `argo-cd` `applicationset/utils/kubernetes.go`, `GetSecretRef`, at v3.6.3
- `argo-cd` `applicationset/utils/utils.go`, Sprig deletions and `RenderTemplateParams`, at v3.6.3
- `argo-cd` `applicationset/controllers/template/patch.go`, `applyTemplatePatch`, at v3.6.3
- `argo-cd` `applicationset/controllers/applicationset_controller.go`, `Reconcile`, `validateGeneratedApplications`, `createOrUpdateInCluster`, `deleteInCluster`, at v3.6.3
- `argo-cd` `applicationset/webhook/webhook.go`, `NewWebhookHandler`, `Handler`, `payloadQueueSize`, at v3.6.3
- `argo-cd` `applicationset/metrics/metrics.go` and `applicationset/services/github_metrics.go` at v3.6.3
- `argo-cd` `server/applicationset/applicationset.go`, `validateAppSet`, `getAppSetEnforceRBAC`, `logAppSetEvent`, at v3.6.3
- `argo-cd` `controller/sync.go` (project permission messages) at v3.6.3
- `argo-cd` `manifests/cluster-rbac/applicationset-controller/argocd-applicationset-controller-clusterrole.yaml`, `manifests/base/applicationset-controller/argocd-applicationset-controller-network-policy.yaml` and `manifests/install.yaml` at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-8f76-vwjj-hxgq, GHSA-hr74-g9pw-j38m, GHSA-rvmf-gjc9-wjgq

## Key takeaways

- An SCM-driven ApplicationSet has two sets of authors: whoever writes it, and whoever can create repositories, branches, merge requests or labels in what it scans.
- The ApplicationSet controller checks only that a project exists. Project rules are enforced later, against whatever project the generated Application names, so a templated `project` hands the choice to the SCM's contributors.
- A preview environment runs merge request code by design. The preview project, impersonation, quotas and NetworkPolicy decide how far that code reaches.
- `tokenRef` plus a free `api` URL is a Secret-to-URL channel. The allow-list and strict mode close it, and both are off by default.
- The stock controller reads every Secret in the cluster, so its SCM tokens should be read-only and its egress narrow.
- An empty answer from the SCM deletes Applications; an error does not. Bound deletion for anything that is not a preview.
- Each published ApplicationSet advisory broke one boundary of this model: an allow-list missing on two providers, credentials leaking through cluster annotations, a delete endpoint without the namespace check.

## Common misconceptions

- **"Only admins write our ApplicationSets, so the generators are safe."** The generators' inputs are written by everyone with access to the SCM.
- **"A preview environment is just a copy of the app."** It is whatever manifests the merge request contains, rendered by the shared repo server and applied with the project's permissions.
- **"The SCM allow-list blocks every unknown host."** It compares exact strings and applies only to generators with a custom `api` URL.
- **"`tokenRef` can only read SCM tokens."** Without strict mode it reads any key of any Secret in the ApplicationSet's namespace.
- **"Webhook secrets are optional because events only refresh."** They are, for integrity; without them anyone can spend your SCM rate limit and crowd out real events.
- **"If the SCM is down, previews disappear."** A failing generator stops reconciliation without deleting; a successful empty answer deletes.

## Self-check questions

1. Which function decides whether a generated Application's project is acceptable to the ApplicationSet controller, and what does it check?
2. Why does a templated `project` make merge request authors as powerful as Argo CD administrators?
3. Mallory can write ApplicationSets in `team-a-cd` but cannot read Secrets there. Which Secret values can she still exfiltrate on a default install, and which two settings stop it?
4. Why should a preview template use `head_sha` and not `branch` for `targetRevision`?
5. The SCM returns an HTTP 500 for one poll, and on the next poll returns an empty list because a bot removed every label. What happens to the previews in each case?
6. Which signal tells you that someone tried to deploy a RoleBinding through a preview, and where does it come from?

> [!success]- Answers
> 1. `validateGeneratedApplications` in `applicationset/controllers/applicationset_controller.go`. It checks that the name is set and unique, that the project exists in Argo CD's namespace, and that the destination resolves. It does not check the project's rules; the application controller does that later.
> 2. Whoever controls the generator's input chooses the project. A merge request or repository whose parameters name `default`, or any project that may deploy into `argocd`, lets its author change Argo CD's own configuration, which `Security.md` calls taking "control of Argo CD itself".
> 3. Any key of any Secret in `team-a-cd`, by naming it in `tokenRef` and pointing `api` at her host. The SCM allow-list (`applicationsetcontroller.allowed.scm.providers`) stops the custom URL, and strict mode (`applicationsetcontroller.enable.tokenref.strict.mode`) stops reading unlabelled Secrets.
> 4. A branch moves. A maintainer reviews and labels the merge request, then the author pushes new commits, which deploy without review. A SHA pins the reviewed commit; a new push changes `head_sha` and the Application, which you can tie to a re-review.
> 5. The 500 makes `GenerateApplications` fail; `Reconcile` sets `ErrorOccurred` and returns without creating or deleting anything. The empty list is a successful answer, so under the default `sync` policy every preview Application is deleted and, with the resources finalizer, its resources pruned.
> 6. A failed sync on the preview Application with `resource rbac.authorization.k8s.io:RoleBinding is not permitted in project <name>`, produced by the application controller's project check in `controller/sync.go`, provided the preview project does not whitelist RoleBindings.

## Exercises

1. Take one of your ApplicationSets with an SCM or pull request generator. For every parameter it uses, write down who in your SCM can set its value and which Application field it lands in. Mark each field where a hostile value matters.
2. Read `ScmProviderAllowed` in `applicationset/generators/scm_provider.go` and `GetSecretRef` in `applicationset/utils/kubernetes.go` at v3.6.3. List every combination of settings under which a Secret value can reach a host that is not your SCM.
3. Design the AppProject, namespace defaults (ResourceQuota, NetworkPolicy) and impersonation ServiceAccount for merge request previews on `staging`. Then attack it as a merge request author: list the three most damaging manifests you could add and check each against your design.
4. Read your SCM's documentation for who can add and remove labels on a merge request, and whether a new push keeps them. Decide whether label filtering is a real gate for your organisation.
5. Write the NetworkPolicy that replaces `argocd-applicationset-controller-network-policy` so that port 7000 admits only your ingress controller and port 8080 only your monitoring namespace, and add an egress policy that admits only the SCM and the Kubernetes API.

## What changed in your mental model?

Before: a pull request generator is a convenient way to get preview environments, and the security question is who may create ApplicationSets. After: the ApplicationSet is a standing delegation to a controller that reads Secrets, calls out to URLs and creates Applications in whatever project its input names, and the SCM's contributors are part of that delegation. The design questions are which strings from the SCM may reach which fields, which project bounds the result, how far preview code reaches on its cluster, and what an empty answer deletes.

## Can you explain this to a teammate?

A teammate wants preview environments for every pull request on a public repository and plans to copy the docs' example with `project: '{{.branch}}'` "so each feature branch gets its own project". In two minutes, explain why that hands the project choice to anyone who can open a pull request, what to do instead (hard-coded preview project, labels, `head_sha`, allow-list, strict mode), and what risk remains even when it is done right.

## Red-team this design

> The platform team offers "self-service previews". Each team gets an ApplicationSet in the `argocd` namespace with a GitHub pull request generator over their repository, `targetRevision: '{{.branch}}'`, `namespace: 'preview-{{.branch_slug}}'`, and `project: previews`. The `previews` project allows `staging` with namespace `*`, all namespaced kinds and no cluster-scoped kinds. The generator uses a classic personal access token with `repo` and `admin:org` scope, owned by Ravi, stored in the `argocd` namespace without a label. There is no allow-list, strict mode is off, and the webhook Ingress is public without a secret "because GitHub's IP ranges change". Some repositories accept pull requests from forks. Policy is the default `sync`.

What can go wrong?

> [!success]- Discussion
> - **`branch` as the revision (T12):** a reviewed pull request keeps deploying whatever the author pushes later. Use `head_sha`.
> - **Namespace `*` in the project (T2):** `preview-{{.branch_slug}}` is a convention, not a bound; a pull request can contain manifests with any `metadata.namespace`, and the project allows every namespace on `staging`, including other teams'. Restrict destinations to `preview-*`.
> - **All namespaced kinds (T2):** Roles, RoleBindings, Secrets and ServiceAccounts from any pull request. Whitelist workload kinds and use impersonation.
> - **Fork pull requests without a label filter (T2, T7):** anyone on the internet who opens a pull request gets a preview, and can open fifty.
> - **Token with `repo` and `admin:org` (T5):** the controller reads every Secret in the cluster in the stock install; any path to that token is write access to every repository and admin over the organisation. Use a read-only GitHub App.
> - **ApplicationSets in `argocd` with no allow-list or strict mode (T4):** if any team member ever gets write access to their ApplicationSet, they can send `argocd-secret` to a host of their choice.
> - **Public, unsigned webhook (T9):** anyone can trigger refresh storms that spend the token's rate limit. Configure `webhook.github.secret`; a secret works regardless of GitHub's IP ranges.
> - **Default `sync` policy:** acceptable for previews, but a mistaken label rule or a bad API answer deletes every preview at once; make sure that is the only thing this ApplicationSet owns.

## Common interview and system-design question

*"Design preview environments per pull request with Argo CD, safely."* A strong answer starts with who controls what: maintainers control labels, authors control branch names, titles and content, the ApplicationSet controller holds a token and creates Applications, and the application controller enforces the project. It then hard-codes a dedicated preview project with one destination cluster, a `preview-*` namespace pattern and a workload-only kind list, adds impersonation (Beta) and per-namespace quotas and NetworkPolicy, gates previews on a maintainer-only label, deploys `head_sha`, uses only `number` and `head_sha` in names, turns on the SCM allow-list and `tokenRef` strict mode with a read-only token, signs webhooks, and alerts on owned-Application counts and project-permission sync failures. Strong candidates add that the repo server renders every pull request's content, so repo-server hardening is part of the design, and that an empty generator answer deletes previews.

## What to build next

Write a CI check for your ApplicationSet repository that fails when a template's `project` contains `{{`, when `targetRevision` uses `branch`, when `title`, `branch` or `author` appears in `templatePatch` or Helm values, or when a generator sets `api` to a URL outside your allow-list. Then read [[07 - Threat Model - Argo Workflows]], which models the other common place where untrusted pull request content gets executed: CI pipelines.

**Next:** [[07 - Threat Model - Argo Workflows]]
