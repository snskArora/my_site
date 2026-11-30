#argocd #applicationset #multi-tenancy #secrets #rbac

# ApplicationSet security

> [!abstract] What you will learn
> - Why the Argo CD docs say "**only admins** may be given permission ... to create, update, or delete ApplicationSets", and the five powers an ApplicationSet author gets: Applications in any project, Secrets sent to URLs, Argo CD's repository credentials, the cluster list, and mass creation and deletion.
> - How each source of truth behind a generator (Git, SCM providers, pull requests, cluster Secrets) becomes attacker input, and why a templated `project` field turns push access into control of Argo CD.
> - The three ways to author an ApplicationSet (Kubernetes API, Argo CD API, ApplicationSets in any namespace) and which checks each one gets.
> - The controls at v3.6.3 and where they live in code: the API's templated-project rejection, namespace allow-lists, the SCM provider allow-list, `tokenRef` strict mode, the sync policy lock, the `templatePatch` project guard, removed Sprig functions.
> - The three published ApplicationSet advisories (GHSA-8f76-vwjj-hxgq, GHSA-hr74-g9pw-j38m, GHSA-rvmf-gjc9-wjgq) and what each teaches.
> - How to set up tenant ApplicationSets safely, and how to spot misuse in logs, conditions and events.

## The problem

Ravi wants Asha's team to manage their own preview environments: one Application per open merge request in `git.example.com/shop/checkout`. An ApplicationSet with a Pull Request generator does that in twenty lines ([[03 - SCM Provider, Pull Request and Other Generators]]). The question is who writes those twenty lines, and what else they could write instead.

An ApplicationSet is not "a template for Applications". It is an instruction to a privileged controller: read Secrets, call external APIs with them, clone repositories with Argo CD's credentials, list every registered cluster, and create, update and delete Applications, which the application controller then deploys with its own cluster credentials. The ApplicationSet controller does this on behalf of whoever wrote the ApplicationSet, and on behalf of whoever controls the data its generators read. Both are trust boundaries, and both have produced real vulnerabilities.

This chapter covers who may write ApplicationSets, what the people who feed their generators can do, and what Argo CD v3.6.3 does to limit both. The platform-wide view is in [[01 - Argo CD Security Model and Hardening]], and a full threat model of SCM-driven ApplicationSets is in [[06 - Threat Model - ApplicationSets with SCM Generators]].

## What an ApplicationSet author can do

`docs/operator-manual/applicationset/Security.md` at v3.6.3 lists the reasons for its rule. Each maps to code:

| Power | Why it matters | Where it comes from |
|---|---|---|
| Create Applications in any project | "Argo CD setups often include Projects (such as the `default`) with high levels of permissions, often including the ability to manage the resources of Argo CD itself (like the RBAC ConfigMap)" | The controller only checks that the generated Application's project exists and its destination resolves (`validateGeneratedApplications`); project rules are enforced later, by the application controller, against whatever project the Application names |
| Read Secrets and send them to URLs | SCM and Pull Request generators read a token from a Secret named in the ApplicationSet (`tokenRef`) and send it as an auth header to the `api` URL in the ApplicationSet. The docs: this "could be abused by a malicious user" | `utils.GetSecretRef` in `applicationset/utils/kubernetes.go`; the controller's Role allows `get`, `list`, `watch` on Secrets |
| Use Argo CD's repository credentials | The Git generator reads repositories through the repo server with the credentials Argo CD holds for the repository URL, and turns file contents and directory names into parameters | `argoCDService.GetFiles` and `GetDirectories` in `applicationset/services/repo_service.go`, which look up credentials with `db.GetRepository` |
| Discover clusters | `clusters: {}` matches every registered cluster; its name, server URL, labels and most annotations become parameters | `applicationset/generators/cluster.go`. The any-namespace docs: "By allowing ApplicationSet in any namespace you must be aware that clusters can be discovered and used" |
| Create and delete at scale | "ApplicationSets can also quickly create an arbitrary number of Applications and just as quickly delete them" | `createOrUpdateInCluster`, `deleteInCluster`; deleting the ApplicationSet deletes its Applications through owner references ([[06 - Controlling Resource Modification and Deletion]]) |

With progressive syncs enabled, add a sixth: the controller writes sync operations into the Applications it owns ([[07 - Progressive Syncs]]).

> [!danger] `applicationsets, create` is effectively `applications, create`
> `docs/operator-manual/rbac.md` says it directly: "Allowing the `create` action on the resource effectively grants the ability to create Applications. While it doesn't allow the user to create Applications directly, they can create Applications via an ApplicationSet." Grant it as carefully as you would grant Application creation, and more carefully, because of the Secrets and credentials above.

## The second boundary: whoever feeds the generators

Even when only admins write ApplicationSets, the generators read data that other people control. Security.md: "Even if non-admins can't create ApplicationSet resources, they may be able to affect the behavior of ApplicationSets."

```mermaid
flowchart LR
    subgraph Authors["ApplicationSet authors"]
        K["kubectl with Kubernetes RBAC"]
        API["Argo CD API with applicationsets RBAC"]
        NS["Tenants in allowed namespaces"]
    end
    subgraph Inputs["Generator inputs"]
        G["Git repos: files and directories"]
        S["SCM orgs: repos and branches"]
        PR["Pull requests: branch, title, author, labels"]
        C["Cluster Secrets: name, labels, annotations"]
        P["Plugin service responses"]
    end
    Authors --> AS["ApplicationSet"]
    Inputs --> Ctl["ApplicationSet controller"]
    AS --> Ctl
    Ctl -->|"creates, updates, deletes"| Apps["Applications"]
    Ctl -.->|"tokenRef Secret as auth header"| SCM["SCM API URL"]
    Apps --> AC["Application controller deploys with cluster credentials"]
```

| Input | Who controls it | What they can do |
|---|---|---|
| Git generator repository | Anyone with push access (or merge rights through review) | Add files or directories to create Applications; "generate an excessively high number of Applications, putting strain on the ApplicationSet and Application controllers"; trigger SCM rate limits (Security.md) |
| SCM provider generator | Anyone who can create repositories or branches in the scanned organisation | Create Applications by creating repositories; the generator docs say "only admins may create repos/branches" if the `project` field is templated |
| Pull Request generator | Anyone who can open a pull request. The GitHub service lists the repository's pull requests (`applicationset/services/pull_request/github.go`) with no filter on where the head branch comes from | Choose `branch`, `title` and other parameters, and create an Application per pull request; the docs say "only admins may create PRs" if the `project` field is templated |
| Cluster generator | Whoever can label or annotate cluster Secrets | Steer which clusters receive Applications |
| Plugin generator | Whoever runs the plugin service | Return any parameters at all |

### The templated `project` field

This is the most important rule in the chapter. If the template says `project: '{{.project}}'` (or anything else built from parameters), then whoever controls the generator's input chooses the project. Security.md: "A malicious user with write access to the generator's source of truth ... could create Applications under Projects with insufficient restrictions. A malicious user with the ability to create an Application under an unrestricted Project (like the `default` Project) could take control of Argo CD itself by, for example, modifying its RBAC ConfigMap." And the rule: "If the `project` field is not hard-coded in an ApplicationSet's template, then admins _must_ control all sources of truth for the ApplicationSet's generators."

Hard-code `project`. If you need one ApplicationSet to serve several teams, use one ApplicationSet per team with a hard-coded project, or use ApplicationSets in any namespace, where the project's `sourceNamespaces` acts as a second check (below).

> [!info] `templatePatch` cannot change the project
> `templatePatch` ([[05 - ApplicationSet Templates and Go Templates]]) applies a strategic merge patch rendered from parameters, so it could be used to inject fields. `applyTemplatePatch` in `applicationset/controllers/template/patch.go` resets the project afterwards, with the comment "Prevent changes to the `project` field. This helps prevent malicious template patches". Every other field of the patch is still attacker-reachable if parameters are; the Template docs recommend piping untrusted input through `toJson`.

### Parameter injection

Parameters are strings chosen by whoever controls the input. A branch name lands in `targetRevision`, a directory name in `path`, a PR title in an annotation. With Go templates the Sprig function library is available, except three functions that `applicationset/utils/utils.go` deletes with the comment "Avoid allowing the user to learn things about the environment": `env`, `expandenv` and `getHostByName`. That stops a template from reading the controller's environment variables, but it does not make untrusted strings safe in YAML positions such as `templatePatch`. Use parameters only in fields where any value is harmless, and filter inputs (PR `labels`, Git `exclude` paths, `postSelector`, [[04 - Matrix, Merge and Post Selectors]]) so that only reviewed data reaches the template.

## Three ways to author an ApplicationSet

| Path | Who is authorised by | Checks Argo CD adds |
|---|---|---|
| Kubernetes API (`kubectl apply`, GitOps of the ApplicationSet itself) | Kubernetes RBAC on `applicationsets.argoproj.io` | None at write time. Only the controller's generation-time checks apply |
| Argo CD API (UI, `argocd appset create`, REST) | Argo CD RBAC, resource `applicationsets`, object `<project>/<name>` or `<project>/<namespace>/<name>` | Templated project rejected, namespace allow-list, project must exist, `create` permission on the template's project, and `update` on both projects when the project changes |
| ApplicationSets in any namespace | Kubernetes RBAC in the tenant namespace, plus Argo CD RBAC if they use the API | Namespace allow-list in the controller, Applications forced into the ApplicationSet's namespace, project `sourceNamespaces` checked by the application controller, required SCM restrictions |

### The Argo CD API path

`Create` in `server/applicationset/applicationset.go` runs, in order:

1. `validateAppSet`: refuses a template project containing `{{` with "the Argo CD API does not currently support creating ApplicationSets with templated `project` fields", and refuses unknown generators.
2. `isNamespaceEnabled`: the namespace must be Argo CD's own namespace or match the API server's application namespaces, otherwise "namespace '...' is not permitted".
3. `checkCreatePermissions`: RBAC `applicationsets`, `create` on the ApplicationSet's RBAC name, then the project must exist ("ApplicationSet references project ... which does not exist").
4. For an existing ApplicationSet with a different spec, `upsert` additionally needs `update`; `updateAppSet` needs `create` in the new project and `update` in the old one when the project changes.

The RBAC object is built from the template's project. `rbac.md` explains: "since an ApplicationSet does belong to any project, the `<app-project>` value represents the projects in which the ApplicationSet will be able to create Applications". A code comment on `getAppSetEnforceRBAC` adds a caveat worth reading: "Unlike Applications, ApplicationSets are not currently scoped to Projects for RBAC purposes. The RBAC name is derived from the template's project field, but there is no project-level isolation or validation (e.g., verifying the AppSet belongs to the claimed project)". Treat project-scoped `applicationsets` RBAC as a convenience, not as a tenant boundary on its own, and keep Security.md's rule: only admins write ApplicationSets unless every other control in this chapter is in place.

`Generate` (the preview behind `argocd appset generate`) and `Create` with `dryRun` run the generators inside the API server. They need the same `create` permission, and `generateApplicationSetApps` always builds the SCM configuration with `tokenRef` strict mode on (the last argument of `generators.NewSCMConfig` is `true`), whatever the controller's setting.

`Delete` checks the namespace allow-list, then RBAC `delete`. The namespace check is new in v3.6.3: before it, the delete endpoint skipped it (GHSA-rvmf-gjc9-wjgq, below).

### ApplicationSets in any namespace

The feature lets tenants keep ApplicationSets in their own namespaces ([[05 - Applications in Any Namespace]] covers the Application side). `docs/operator-manual/applicationset/Appset-Any-Namespace.md` opens with a warning: "Misconfiguration could lead to potential security issues." Requirements and what each enforces:

| Requirement | Setting | Enforced in |
|---|---|---|
| Namespaces where ApplicationSets are reconciled | `applicationsetcontroller.namespaces` (flag `--applicationset-namespaces`, glob or `/regex/`) | `ignoreNotAllowedNamespaces` event filter in `applicationset_controller.go`; Argo CD's own namespace is always added at startup |
| The same namespaces allowed for Applications | `application.namespaces` | The API server uses this list for ApplicationSet requests too (`a.ApplicationNamespaces` passed to `applicationset.NewServer`); the application controller ignores Applications elsewhere |
| Applications stay in the ApplicationSet's namespace | none, always on | `GenerateApplications` overwrites `app.Namespace` with the ApplicationSet's namespace, with the comment "to preserve the appsets-in-any-namespace security boundary" |
| Project allows Applications from that namespace | `AppProject.spec.sourceNamespaces` | `AppProject.IsAppNamespacePermitted`, checked by the application controller; Applications in Argo CD's own namespace always pass |
| SCM generators restricted | `applicationsetcontroller.allowed.scm.providers` or `applicationsetcontroller.enable.scm.providers: "false"` | Startup: with more than one namespace and SCM providers enabled but no allow-list, the controller exits with "When enabling applicationset in any namespace using applicationset-namespaces, you must either set --enable-scm-providers=false or specify --allowed-scm-providers" |
| Cluster-scoped installation | ClusterRole for the controller | The docs: it "will *not* work with an Argo CD installed in namespace-scoped mode" |

The `sourceNamespaces` check is what makes a templated project survivable here. The docs' example: an ApplicationSet in `team-one-cd` that generates Applications for `infra-project` and `team-two-project` produces Applications that "will be rejected as they are outside `argocd` namespace, therefore `sourceNamespaces` will be checked". The same docs warn that "an AppProject should never grant access to the control plane namespace through the `.spec.sourceNamespaces` field".

What any-namespace does **not** restrict: the cluster generator still sees every registered cluster, and the docs suggest a namespace-scoped install or policy tooling such as OPA if that matters. Secrets named by `tokenRef` are read from the ApplicationSet's own namespace (`GetSecretRef` uses `applicationSetInfo.Namespace`), so a tenant who can create ApplicationSets but not read Secrets in their namespace can still make the controller send any Secret there to an SCM URL. That is what the allow-list and strict mode are for.

## SCM and Pull Request generator controls

These settings apply to the controller and, through the same `argocd-cmd-params-cm` keys, to the API server's preview path (`argocd-server` reads them as `--appset-allowed-scm-providers` and `--appset-enable-scm-providers`).

| Setting (`argocd-cmd-params-cm`) | Flag and default | Effect |
|---|---|---|
| `applicationsetcontroller.enable.scm.providers` | `--enable-scm-providers`, default `true` | `false` makes every SCM provider and Pull Request generator fail with "scm providers are disabled" |
| `applicationsetcontroller.allowed.scm.providers` | `--allowed-scm-providers`, default empty, meaning all | A comma-separated list of allowed custom `api` URLs |
| `applicationsetcontroller.enable.tokenref.strict.mode` | `--token-ref-strict-mode`, default `false` | Referenced Secrets must carry `argocd.argoproj.io/secret-type: scm-creds` |
| `applicationsetcontroller.scm.root.ca.path` | `--scm-root-ca-path` | CA bundle for self-hosted SCM servers, so nobody needs `insecure: true` |
| none (flags only) | `--scm-proxy-url`, `--scm-no-proxy` | Route SCM API calls through a proxy, a natural egress control point |

How the allow-list works, from `ScmProviderAllowed` in `applicationset/generators/scm_provider.go`:

- It compares the generator's custom API URL (`CustomApiUrl`) with the list using exact string equality (`slices.Contains`). `https://git.example.com` and `https://git.example.com/` are different entries; the docs say the URL "must match the url declared by the Administrator including the protocol".
- If the generator has no custom URL, or the list is empty, it allows the request. The docs: "Where an SCM or PR generator does not accept a custom API URL, the provider is implicitly allowed."
- A refusal returns "scm provider not allowed: scm provider \"...\" not allowed, must use one of the following: ..." and logs a debug message with `security: 2` (medium).

How strict mode works, from `GetSecretRef`: it reads the Secret named in the reference from the ApplicationSet's namespace, and with strict mode on, refuses any Secret without the label: "secret .../... is not a valid SCM creds secret: secret must have label \"argocd.argoproj.io/secret-type\"=\"scm-creds\"". It applies to every reference read through `GetSecretRef`: `tokenRef`, `passwordRef`, `bearerToken.tokenRef`, Azure DevOps `accessTokenRef` and Bitbucket Cloud `appPasswordRef`. The any-namespace docs call it "**highly recommended** ... even when AppSets-in-any-namespace is disabled".

> [!warning] Docs slip: strict mode is a controller setting
> `Appset-Any-Namespace.md` says to set `ARGOCD_APPLICATIONSET_CONTROLLER_TOKENREF_STRICT_MODE` "in the `argocd-application-controller` deployment". The variable is read by the ApplicationSet controller (`cmd/argocd-applicationset-controller/commands/applicationset_controller.go`), and the `argocd-applicationset-controller` Deployment maps it from `applicationsetcontroller.enable.tokenref.strict.mode`. Security.md also says "the git generator can read Secrets ... and send them to arbitrary URLs (e.g. URL provided for the `api` field)"; the `api` field and `tokenRef` belong to the SCM provider and Pull Request generators, not the Git generator.

Other generator credentials are chosen by the administrator rather than the author: the Plugin generator reads its `baseUrl` and token from a ConfigMap and Secret in Argo CD's namespace (`getConfigMap` and `getToken` in `plugin.go` use the controller's namespace), and the AWS CodeCommit generator assumes the IAM `role` named in the ApplicationSet with the controller's own AWS identity, so scope that identity's `sts:AssumeRole` permission to the roles you intend (`Generators-SCM-Provider.md`).

## Limiting what the controller may change

The policy settings from [[06 - Controlling Resource Modification and Deletion]] are also security controls, because they bound the damage of a bad generator input:

| Setting | Effect |
|---|---|
| `applicationsetcontroller.policy` (flag `--policy`) | Controller-wide policy: `sync` (default), `create-only`, `create-update`, `create-delete` |
| `applicationsetcontroller.enable.policy.override` (flag `--enable-policy-override`) | Defaults to `true` only when `--policy` is empty. Once an administrator sets a policy, ApplicationSets cannot override it unless this is set (`utils.DefaultPolicy`) |

`create-update` stops a deleted file or closed pull request from deleting Applications; `create-only` also stops a malicious change from rewriting existing ones. Neither stops new Applications from being created, so they do not replace input controls.

## Published advisories

All three ApplicationSet advisories in the argo-cd repository's security advisories (fetched 2026-11-30) are about the boundaries above. None has a CVE ID.

| Advisory | Severity | Affected and fixed | What happened |
|---|---|---|---|
| GHSA-8f76-vwjj-hxgq, "ApplicationSet SCM provider allowlist not enforced for Bitbucket Cloud and Azure DevOps pull request generators" | High (CVSS 8.5) | `argo-cd/v2` >= 2.8.0, < 2.10.0; fixed in v2.10.0 | "The Pull Request generator didn't apply that allowlist to Bitbucket Cloud or Azure DevOps." A tenant could point one at their own host with a `tokenRef` to a Secret in the Argo CD namespace; "The leaked Secret could be `argocd-secret`, whose token signing key lets the attacker mint an admin token." The fix applies the allow-list to every SCM and PR generator; strict mode followed in v2.14.0 |
| GHSA-hr74-g9pw-j38m, "ApplicationSet cluster generator exposes cluster credentials through the last-applied-configuration annotation" | High (CVSS 7.7) | v2.4.0 onward; fixed in v3.6.0, v3.5.7, v3.4.13, v3.3.19 | The cluster generator passed every annotation of the cluster Secret as a parameter, including `kubectl.kubernetes.io/last-applied-configuration`, which holds the Secret's `config`. A user who could create an ApplicationSet could copy it into a generated Application "and read the credentials of every cluster registered in Argo CD". Only Secrets written with client-side `kubectl apply` carried it. At v3.6.3 `excludedClusterAnnotations` in `cluster.go` drops it and Argo CD's own state annotations |
| GHSA-rvmf-gjc9-wjgq, "ApplicationSet delete API ignores the allowed ApplicationSet namespaces" | High (CVSS 7.1) | v2.8.0 onward; fixed in v3.6.3, v3.5.9, v3.4.15 | "The API refuses to read, create, update or generate from an ApplicationSet in any other namespace, but the delete endpoint skips that check." A user with `applicationsets, delete` on a project could delete an ApplicationSet with that project in a namespace Argo CD is not meant to manage, and with it the generated Applications and their resources. The any-namespace feature did not have to be enabled |

The lessons generalise. Every place where the controller turns stored data into parameters is a disclosure channel (GHSA-hr74). Every allow-list must be applied on every code path, including the less popular providers (GHSA-8f76). Every API endpoint needs the same namespace check as its siblings (GHSA-rvmf). [[09 - Past Argo Advisories and What They Teach]] puts these next to the rest of Argo CD's history.

## Example

Ravi sets up tenant-owned preview environments for Asha's team in namespace `team-a-cd`. The design: ApplicationSets in any namespace, a hard-coded project whose `sourceNamespaces` is only `team-a-cd`, a self-hosted GitLab as the only SCM host, strict mode on, and a controller-wide `create-update` policy that tenants cannot override.

```yaml
# argocd-cmd-params-cm (restart argocd-server, argocd-application-controller and argocd-applicationset-controller after changing it)
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  application.namespaces: team-a-cd
  applicationsetcontroller.namespaces: team-a-cd
  applicationsetcontroller.allowed.scm.providers: https://git.example.com/
  applicationsetcontroller.enable.tokenref.strict.mode: "true"
  applicationsetcontroller.policy: create-update
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-a
  namespace: argocd
spec:
  description: Team A preview environments
  sourceNamespaces:
    - team-a-cd
  sourceRepos:
    - https://git.example.com/shop/checkout.git
  destinations:
    - server: https://staging.example.com:6443
      namespace: 'preview-*'
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: ''
      kind: ResourceQuota
```

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: gitlab-preview-token
  namespace: team-a-cd
  labels:
    argocd.argoproj.io/secret-type: scm-creds
type: Opaque
stringData:
  token: glpat-REPLACE-ME
---
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: checkout-previews
  namespace: team-a-cd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - pullRequest:
        gitlab:
          project: shop/checkout
          api: https://git.example.com/
          tokenRef:
            secretName: gitlab-preview-token
            key: token
          labels:
            - preview
          pullRequestState: opened
        requeueAfterSeconds: 300
  template:
    metadata:
      name: 'checkout-mr-{{.number}}'
    spec:
      project: team-a
      source:
        repoURL: https://git.example.com/shop/checkout.git
        targetRevision: '{{.head_sha}}'
        path: deploy/preview
      destination:
        server: https://staging.example.com:6443
        namespace: 'preview-{{.number}}'
      syncPolicy:
        automated:
          prune: true
        syncOptions:
          - CreateNamespace=true
```

Why each piece is there:

- **`project: team-a` is a literal.** No parameter can move the Applications into another project, and the API path would refuse a templated one anyway.
- **`sourceNamespaces: [team-a-cd]`.** Even an ApplicationSet in `team-a-cd` that names another project produces Applications the application controller refuses, because the other projects do not list `team-a-cd`.
- **Parameters only in harmless places.** `number` is a numeric string, `head_sha` a commit SHA. The template does not put `branch` or `title`, which merge request authors choose freely, into any field. The destination namespace pattern `preview-*` in the project bounds where `preview-{{.number}}` can land.
- **`labels: [preview]`.** Only merge requests that someone has labelled become environments. This helps only if authors cannot label their own merge requests in GitLab's permission model; check that for your instance.
- **The token Secret is labelled `scm-creds`** and lives in the tenant namespace, so strict mode accepts it. A `tokenRef` to any unlabelled Secret in `team-a-cd` fails.
- **`api` matches the allow-list exactly,** trailing slash included.
- **`create-update` with no override.** A closed merge request leaves its Application behind for cleanup by other means, but a tampered generator cannot mass-delete Applications.

> [!info] Built from
> `docs/operator-manual/applicationset/Appset-Any-Namespace.md`, `Security.md`, `Generators-Pull-Request.md` and `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3; parameter names from `applicationset/generators/pull_request.go`. Names, URLs and the token are illustrative. The Kubernetes RBAC that lets team A create ApplicationSets in `team-a-cd` is not shown.

## Under the hood

The checks in the order a tenant's ApplicationSet meets them, at v3.6.3:

1. **Controller startup** (`cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `NewCommand`): appends the controller's own namespace to `applicationSetNamespaces`. With exactly one namespace it restricts its cache to it; with more, it refuses to start if SCM providers are enabled without an allow-list. It resolves `--policy` against `utils.Policies` and exits on an unknown value. It builds `generators.NewSCMConfig` with the allow-list, the enable flag, the GitHub App credential lookup and strict mode.
2. **Event filter** (`SetupWithManager`, `ignoreNotAllowedNamespaces`): ApplicationSets outside the allowed namespaces never reach `Reconcile`.
3. **Parameter generation** (`template.GenerateApplications`, then each generator's `GenerateParams`). For SCM and PR generators: `ErrSCMProvidersDisabled` if disabled, `ScmProviderAllowed`, then `GetSecretRef` for each credential reference. For the cluster generator: annotations in `excludedClusterAnnotations` are skipped. Go templates render with Sprig minus `env`, `expandenv` and `getHostByName` (`utils.go`).
4. **Template patch** (`renderTemplatePatch`, `applyTemplatePatch`): the patch is rendered, applied as a strategic merge patch, and `Spec.Project` is reset to its pre-patch value.
5. **Namespace pinning**: `GenerateApplications` sets every generated Application's namespace to the ApplicationSet's namespace.
6. **Validation** (`validateGeneratedApplications`): non-empty unique names, project exists in Argo CD's namespace, destination resolves. Invalid Applications are skipped and reported in the `ErrorOccurred` condition.
7. **Policy** (`utils.DefaultPolicy`): the controller-wide policy wins unless overrides are enabled; `AllowUpdate` and `AllowDelete` gate `createOrUpdateInCluster` and `deleteInCluster`.
8. **Application controller**: for each Application, `IsAppNamespacePermitted` (project `sourceNamespaces`), then the usual project checks on sources, destinations and resource kinds at sync time ([[01 - AppProjects]]).

The Argo CD API path adds its own checks before step 3 (`Create`, `Generate`, `Delete` in `server/applicationset/applicationset.go`) as described above, and records `ResourceCreated` and `ResourceDeleted` events with the user's name through `logAppSetEvent`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| ApplicationSet controller exits at startup with "When enabling applicationset in any namespace ..." | More than one ApplicationSet namespace, SCM providers enabled, no allow-list | Set `applicationsetcontroller.allowed.scm.providers` or disable SCM providers |
| `ErrorOccurred`: "scm provider not allowed: ..." | The generator's `api` is not in the allow-list, often a trailing-slash or scheme mismatch | Make the URL match an entry exactly |
| `ErrorOccurred`: "... is not a valid SCM creds secret ..." | Strict mode on, Secret lacks `argocd.argoproj.io/secret-type: scm-creds` | Label the Secret; never label Secrets that are not SCM tokens |
| `ErrorOccurred`: "scm providers are disabled" | `applicationsetcontroller.enable.scm.providers: "false"` | Intended, or enable with an allow-list |
| `argocd appset create` fails: "the Argo CD API does not currently support creating ApplicationSets with templated `project` fields" | Template project contains `{{` | Hard-code the project, or have an admin apply it through Kubernetes |
| API returns "namespace '...' is not permitted" | Namespace not in `application.namespaces` on the API server | Add it on both the API server and the controller lists |
| Generated Applications exist but never reconcile, error "application '...' in namespace '...' is not permitted to use project '...'" | Project's `sourceNamespaces` does not include the ApplicationSet's namespace (`ErrProjectNotPermitted`) | Add the namespace to the intended project only |
| ApplicationSet in a tenant namespace is ignored | Namespace not in `applicationsetcontroller.namespaces` | Add it and restart the controller |
| Tenants can see every cluster's name and URL through generated Applications | Cluster generator is not namespace-restricted | Namespace-scoped install, or admission policy on ApplicationSets |
| Cluster credentials visible in an Application field (before the fixed versions) | GHSA-hr74-g9pw-j38m | Upgrade; remove `last-applied-configuration` from cluster Secrets and manage them with server-side apply |

## Debugging

**Conditions.** `argocd appset get team-a-cd/checkout-previews` (or `kubectl get applicationset checkout-previews -n team-a-cd -o yaml`) shows `ErrorOccurred` and `ParametersGenerated`. Security refusals from generators show up there as the error text quoted in the table above.

**Controller logs.** Disallowed SCM URLs are logged at debug level with the fields `security: 2`, `applicationset` and `appSetNamespace` and the message "attempted to use disallowed SCM ..., must use one of the following: ...". Turn on debug logging (`applicationsetcontroller.log.level: debug`) while investigating, and alert on the `security` field in your log pipeline.

**API audit events.** ApplicationSet create and delete through the API emit Kubernetes events with reasons `ResourceCreated` and `ResourceDeleted` and messages such as "asha created ApplicationSet" (`logAppSetEvent`). `kubectl get events -n team-a-cd --field-selector involvedObject.kind=ApplicationSet` lists them.

**Review checklist for an existing ApplicationSet:**

```bash
kubectl get applicationsets -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{"\t"}{.spec.template.spec.project}{"\n"}{end}' | grep '{{'
kubectl get applicationsets -A -o yaml | grep -n -E 'api:|tokenRef|passwordRef|appPasswordRef|accessTokenRef|clusters: \{\}'
kubectl get secrets -A -l argocd.argoproj.io/secret-type=scm-creds
```

The first command lists ApplicationSets with a templated project; each one needs every generator input under admin control. The second finds custom SCM URLs, Secret references and match-all cluster generators. The third lists the Secrets strict mode will accept.

**RBAC check.** `argocd admin settings rbac can role:team-a create applicationsets 'team-a/team-a-cd/*' --namespace argocd` tests the policy in the live `argocd-rbac-cm`; with `--policy-file` instead of `--namespace` it tests a local file ([[02 - The RBAC Model and Policy Language]]).

## When to use each authoring model

| Situation | Model | Why |
|---|---|---|
| Platform team only, ApplicationSets in Git, applied by an admin-owned Argo CD Application | ApplicationSets in Argo CD's namespace, Kubernetes RBAC limited to admins | Security.md's default; simplest boundary |
| Tenants need self-service generation | ApplicationSets in any namespace with per-tenant projects, `sourceNamespaces`, SCM allow-list and strict mode | The only model with a second check (`sourceNamespaces`) behind the author |
| One ApplicationSet must serve many projects | Templated project, but only if admins control every generator input | Security.md: admins "_must_ control all sources of truth" |
| Pull request previews from a repository anyone can send PRs to | PR generator with label filtering, hard-coded project, parameters only in harmless fields, `create-update` policy | PR authors control branch names and titles |
| No need for SCM or PR generators | `applicationsetcontroller.enable.scm.providers: "false"` | Removes the Secret-to-URL channel entirely |
| Tenants must not learn the cluster list | Namespace-scoped Argo CD per tenant, or admission policy | Any-namespace does not restrict the cluster generator |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Appset-Any-Namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Template.md` at v3.6.3 (`templatePatch` notes)
- `argo-cd` `docs/operator-manual/applicationset/GoTemplate.md` at v3.6.3 (Sprig exceptions)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Pull-Request.md` and `Generators-SCM-Provider.md` at v3.6.3
- `argo-cd` `docs/operator-manual/rbac.md` at v3.6.3 (the `applicationsets` resource)
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3: `NewCommand` flags and startup checks
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go` at v3.6.3: `--appset-allowed-scm-providers`, `--appset-enable-scm-providers`
- `argo-cd` `server/applicationset/applicationset.go` at v3.6.3: `Create`, `Delete`, `Generate`, `validateAppSet`, `checkCreatePermissions`, `updateAppSet`, `generateApplicationSetApps`, `getAppSetEnforceRBAC`, `logAppSetEvent`
- `argo-cd` `applicationset/generators/scm_provider.go` at v3.6.3: `SCMConfig`, `NewSCMConfig`, `ScmProviderAllowed`, `githubProvider`
- `argo-cd` `applicationset/generators/pull_request.go`, `plugin.go`, `cluster.go` (`excludedClusterAnnotations`) at v3.6.3
- `argo-cd` `applicationset/utils/kubernetes.go` at v3.6.3: `GetSecretRef`
- `argo-cd` `applicationset/utils/utils.go` and `policy.go` at v3.6.3: Sprig deletions, `DefaultPolicy`, `Policies`
- `argo-cd` `applicationset/controllers/template/template.go` and `patch.go` at v3.6.3: `GenerateApplications`, `applyTemplatePatch`
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `validateGeneratedApplications`, `ignoreNotAllowedNamespaces`
- `argo-cd` `applicationset/services/repo_service.go` and `applicationset/services/pull_request/github.go` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go` at v3.6.3: `IsAppNamespacePermitted`
- `argo-cd` `util/security/application_namespaces.go` at v3.6.3: `IsNamespaceEnabled`, `NamespaceNotPermittedError`
- `argo-cd` `manifests/base/applicationset-controller/argocd-applicationset-controller-role.yaml` and `manifests/cluster-rbac/applicationset-controller/argocd-applicationset-controller-clusterrole.yaml` at v3.6.3
- GitHub security advisory GHSA-8f76-vwjj-hxgq: https://github.com/argoproj/argo-cd/security/advisories/GHSA-8f76-vwjj-hxgq (read 2026-11-30)
- GitHub security advisory GHSA-hr74-g9pw-j38m: https://github.com/argoproj/argo-cd/security/advisories/GHSA-hr74-g9pw-j38m (read 2026-11-30)
- GitHub security advisory GHSA-rvmf-gjc9-wjgq: https://github.com/argoproj/argo-cd/security/advisories/GHSA-rvmf-gjc9-wjgq (read 2026-11-30)
- argo-cd security advisories list: https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30)

## Key takeaways

- An ApplicationSet author can create Applications in any project, make the controller send Secrets to URLs, use Argo CD's repository credentials, list clusters, and create or delete at scale. Security.md's rule is "only admins".
- Whoever controls a generator's input is a second set of authors. With a templated `project`, push access to the input becomes control of Argo CD.
- Hard-code `project`. `templatePatch` cannot change it, the API refuses a templated one, and in any-namespace mode `sourceNamespaces` adds a second check.
- Project-scoped `applicationsets` RBAC in the API is keyed on the template's project; the code itself notes there is no project-level isolation for ApplicationSets.
- For tenant ApplicationSets: any-namespace with matching namespace lists, per-tenant projects with `sourceNamespaces`, an exact-match SCM allow-list, `tokenRef` strict mode, and a controller-wide policy without override.
- The three ApplicationSet advisories each broke one of these boundaries: an allow-list missing on two providers, credentials leaking through cluster annotations, and a delete endpoint missing a namespace check.

## Common misconceptions

- **"ApplicationSets are just templates; creating one is like creating Applications."** It is more: the author also directs the controller's Secret reads, outbound calls and repository access.
- **"Only admins write our ApplicationSets, so we are safe."** Whoever can push to the Git generator repo, create repositories in the scanned organisation, or open pull requests feeds them.
- **"Project-scoped RBAC on `applicationsets` confines a user to that project."** Treat it as a convenience; the Argo CD code says ApplicationSets are not project-scoped for RBAC purposes.
- **"The SCM allow-list blocks every unapproved host."** It applies only to generators with a custom API URL, and it matches exact strings.
- **"`tokenRef` can only read SCM tokens."** Without strict mode it reads any Secret in the ApplicationSet's namespace.
- **"Any-namespace isolates tenants completely."** The cluster generator still lists every cluster, and Secrets in the tenant namespace are reachable through `tokenRef`.

## Self-check questions

1. Name the five powers Security.md and the code give an ApplicationSet author.
2. Why does a templated `project` field make Git push access as dangerous as Argo CD admin access?
3. A tenant ApplicationSet in `team-a-cd` sets `project: platform`, a project without `sourceNamespaces`. What happens to the generated Applications, and which function decides?
4. With `allowed.scm.providers: https://git.example.com/`, a tenant sets `api: https://git.example.com`. What happens, and why?
5. What does `tokenRef` strict mode check, and which namespace is the Secret read from?
6. Why did GHSA-hr74-g9pw-j38m affect only some clusters, and what changed in the fix?
7. Why does the API server's ApplicationSet preview always use strict mode, and why does that matter?

> [!success]- Answers
> 1. Create Applications in any project; read Secrets (`tokenRef`) and send them to the `api` URL; use Argo CD's repository credentials through the Git generator; discover all registered clusters through the cluster generator; create and delete Applications at scale (plus sync operations with progressive syncs).
> 2. The generator input decides the project. Someone who can add a file or directory can generate an Application in `default` or another permissive project, whose destinations may include Argo CD's own namespace, and then change `argocd-rbac-cm` or anything else there. Security.md calls this taking "control of Argo CD itself".
> 3. They are created (the ApplicationSet controller only checks the project exists), but the application controller refuses them: `AppProject.IsAppNamespacePermitted` returns false because `team-a-cd` is not in the project's `sourceNamespaces`.
> 4. The generator fails with "scm provider not allowed". `ScmProviderAllowed` compares strings exactly with `slices.Contains`, so a missing trailing slash is a different URL.
> 5. That the Secret has the label `argocd.argoproj.io/secret-type: scm-creds`. `GetSecretRef` reads it from the ApplicationSet's own namespace.
> 6. Only cluster Secrets created or updated with client-side `kubectl apply` carry `kubectl.kubernetes.io/last-applied-configuration`; clusters added with `argocd cluster add` or the API do not. The fix excludes that annotation and Argo CD's own state annotations from cluster generator parameters (`excludedClusterAnnotations`).
> 7. `generateApplicationSetApps` passes `true` for strict mode to `NewSCMConfig`. The preview runs generators inside the API server for any user with `applicationsets, create`, so without strict mode the preview would be a way to make the API server send arbitrary Secrets to an SCM URL.

## Exercises

1. Read `GetSecretRef` in `applicationset/utils/kubernetes.go` and `ScmProviderAllowed` in `applicationset/generators/scm_provider.go`. Write down every condition under which a Secret value leaves the cluster, and which setting closes each.
2. Audit one of your ApplicationSets: list every parameter, who controls its value, and which field it lands in. Mark any field where a hostile value could change the destination, project, source or a patch.
3. Design RBAC and Kubernetes RBAC for two tenants with ApplicationSets in any namespace. Write the `argocd-cmd-params-cm` keys, both AppProjects, and the Argo CD RBAC lines using the `<project>/<namespace>/<name>` form. Then attack your own design as tenant A trying to reach tenant B's project.
4. Read the three advisories in "Published advisories" and, for each, name the boundary in this chapter it crossed and the control you would add as defence in depth if you were still on an affected version.
5. Compare the Argo CD API path and the Kubernetes path for creating an ApplicationSet with a templated project. Which checks does each one get, and how would you close the gap with an admission policy?

## What changed in your mental model?

Before: ApplicationSets are a templating convenience, and securing them means restricting who can create them. After: an ApplicationSet is a delegation to a privileged controller that reads Secrets, calls out to URLs, clones with shared credentials and creates Applications in any project, and its generator inputs are a second, often much wider, set of authors. Security comes from hard-coded projects, `sourceNamespaces`, exact allow-lists, strict Secret labelling and a locked policy, layered so that each one catches what the others miss.

## Can you explain this to a teammate?

A teammate wants to give every developer `applicationsets, create` on their team's project "so they can make their own preview environments". In two minutes, explain what that grants beyond Application creation, why the project in the RBAC rule is not a hard boundary, and what the safer any-namespace setup looks like.

## Red-team this design

> The platform team enables ApplicationSets in any namespace with `applicationsetcontroller.namespaces: "*"` and `application.namespaces: "*"`, and sets `applicationsetcontroller.enable.scm.providers: "false"` so the controller starts without an allow-list. Each team's project has `sourceNamespaces: ["*"]` "to keep things simple". A shared ApplicationSet in the `argocd` namespace uses a Git files generator over `git.example.com/platform/tenants.git` with `project: '{{.project}}'`; any developer can open a merge request there, and two approvals are required. Cluster Secrets are managed with `kubectl apply` from a CI job. Developers have `applicationsets, *, */*` in Argo CD RBAC so the UI works for them.

What can go wrong?

> [!success]- Discussion
> - **`sourceNamespaces: ["*"]` on every project:** the second check disappears. A tenant ApplicationSet can name any project, including permissive ones, and its Applications are accepted. `*` also covers Argo CD's own namespace, which the docs say a project should never grant through `sourceNamespaces`.
> - **`namespaces: "*"`:** every namespace on the cluster becomes an ApplicationSet namespace, including ones the platform team does not watch. Combined with SCM providers disabled this starts, but the Git and cluster generators remain.
> - **Templated project in the shared ApplicationSet:** anyone who gets a merge request approved chooses the project. Two approvals help, but reviewers must understand that a one-line YAML change can grant cluster-admin through `default`. Hard-code the project per tenant file group, or split into one ApplicationSet per tenant.
> - **`kubectl apply` for cluster Secrets:** on versions before the GHSA-hr74-g9pw-j38m fixes, the `last-applied-configuration` annotation exposed every cluster's credentials to any ApplicationSet author. Even after upgrading, switch to server-side apply and strip the annotation.
> - **`applicationsets, *, */*`:** every developer can create, update and delete every ApplicationSet in every project through the API; on versions before v3.6.3 delete also ignored the namespace allow-list (GHSA-rvmf-gjc9-wjgq). Scope to `<project>/<namespace>/*` per team and drop `delete` where not needed.
> - **Cluster discovery:** with any-namespace, tenants can use `clusters: {}` to learn every cluster. Decide whether that matters before choosing this model.

## Common interview and system-design question

*"How would you let application teams create their own ApplicationSets in a shared Argo CD without letting them escalate privileges?"* A strong answer starts from the docs' default (only admins), explains why (Applications in any project, Secrets to URLs, shared repository credentials, cluster discovery), and then designs the exception: ApplicationSets in any namespace with explicit namespace lists on both controller and API server, one AppProject per team with `sourceNamespaces` naming only that team's namespace and narrow destinations, hard-coded projects, an exact SCM allow-list or SCM generators disabled, `tokenRef` strict mode with labelled Secrets in the team namespace, and a controller-wide `create-update` policy without override. Strong candidates also treat generator inputs as untrusted (PR authors, repo creators), keep parameters out of sensitive fields, mention the cluster generator's visibility, and cite the past advisories as evidence that each control needs defence in depth.

## What to build next

Work through [[06 - Threat Model - ApplicationSets with SCM Generators]] to see these controls arranged as a full threat model, and [[03 - Platform-Team Multi-Tenancy]] for how ApplicationSets fit a multi-tenant platform. Then move on to multi-cluster operation, where the cluster generator and cluster credentials come back in [[01 - Cluster Management and Credentials]].

**Next:** [[02 Argo CD/06 Multi-Cluster and Scale/_landing]]
