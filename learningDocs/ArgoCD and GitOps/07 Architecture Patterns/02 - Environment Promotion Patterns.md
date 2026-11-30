#argocd #patterns #promotion #repo-layout #progressive-delivery

# Environment promotion patterns

> [!abstract] What you will learn
> - How to turn the promotion models from Module 01 into a working system: who writes each environment's desired state, what evidence moves a change forward, and which gate stops it.
> - A reference architecture that combines CI, a registry, Argo CD, Argo CD Notifications, a promotion job, branch protection and Argo Rollouts, with every trust boundary marked.
> - Five reference designs (pull-request promotion, registry-driven promotion with Image Updater, rendered-manifest promotion with the source hydrator, fleet waves with RollingSync, and release trains), compared on unit, writer, gate, credentials and maturity.
> - Where each decision lives: what to promote, when it is ready, who approves, when it deploys, how it rolls out in production and how it is undone.
> - Why the promotion trigger is a hint and never a control, and why the promotion job must not be able to merge into production.
> - Where Kargo, a dedicated promotion platform outside the Argo project, fits.
> - Implementation and security review checklists for a promotion pipeline.

## The problem

Asha's team runs `cart` in `staging` and `prod`. [[06 - Environments and Promotion Models]] gave them the vocabulary: promotion is a change to the next environment's desired state, defined by a *unit* (what moves), a *mechanism* (what writes the change) and a *gate* (what must be true first). It compared seven models and recommended immutable units such as image digests. What it could not settle is the system around a model:

- Something has to notice that `staging` is ready. Who, and on what evidence?
- Something has to write the change into `prod`'s desired state. With which credential, and can that credential also deploy to `prod` on its own?
- Someone has to approve. Where is that enforced: in Git, in Argo CD, or in both?
- Argo CD then deploys. Is the deployment itself staged, inside `prod` or across many `prod` clusters?
- And when it goes wrong, which of these steps runs backwards?

Each answer places a credential or a decision somewhere, and each placement is a trust boundary. A promotion pipeline is the most privileged automation most platforms have: whatever can write `prod`'s desired state can deploy to `prod`. This chapter designs that pipeline. The mechanics of each piece are in their own chapters and are linked rather than repeated.

## Architecture

```mermaid
flowchart LR
    subgraph Build["Build zone"]
        CI["CI: build once, sign, push"]
        REG[("registry.example.com: images by digest")]
    end
    subgraph GitZ["Git zone: git.example.com"]
        STG["shop-deploy: apps/cart/envs/staging (CI may push)"]
        PRD["shop-deploy: apps/cart/envs/prod (PR only, prod owners approve)"]
    end
    subgraph Argo["Argo CD on in-cluster"]
        AC["application controller"]
        NC["notifications controller: on-deployed"]
    end
    subgraph Auto["Promotion automation"]
        PJ["promotion job: opens PRs, cannot merge"]
    end
    subgraph Clusters["Workload clusters"]
        SC["staging: Rollout cart"]
        PC["prod: Rollout cart, canary with analysis"]
    end
    CI -->|"1 push image"| REG
    CI -->|"2 commit digest"| STG
    STG -->|"3 poll or webhook"| AC
    AC -->|"4 sync project shop-staging"| SC
    AC -.->|"5 health Healthy"| NC
    NC -->|"6 webhook: app, revision (a hint)"| PJ
    PJ -->|"7 re-read staging digest at that revision"| STG
    PJ -->|"8 open PR changing prod digest"| PRD
    PRD -->|"9 approved merge, then poll or webhook"| AC
    AC -->|"10 sync project shop-prod, inside sync windows"| PC
    SC -.->|"pull by digest"| REG
    PC -.->|"pull by digest"| REG
```

The design has one rule that everything else follows: **every environment's desired state changes only through Git, and only one kind of actor may change each environment.** CI writes `staging`. The promotion job proposes `prod`. Prod owners approve `prod`. Argo CD reads both and writes neither (the source hydrator is the one exception, covered below).

The steps:

1. CI builds the image once and pushes it. The digest is the unit from here on ([[06 - Environments and Promotion Models]], "Promote immutable things").
2. CI commits the digest into the `staging` overlay. Branch or path protection lets CI's identity write only there ([[05 - Repository Layouts]]).
3. Argo CD sees the commit by polling or through its webhook ([[12 - Reconciliation Timing and Webhooks]]).
4. Argo CD syncs `cart-staging`, which belongs to the AppProject `shop-staging`. That project cannot target `prod`.
5. The Rollout in `staging` runs its steps. The built-in check in `resource_customizations/argoproj.io/Rollout/health.lua` surfaces the Rollout's own `status.phase`, mapping `Paused` to `Suspended`, so the Application stays `Progressing` or `Suspended` while the canary runs and becomes `Healthy` only when the Rollout reports `Healthy` ([[08 - Rollouts with Argo CD]]).
6. The notifications controller evaluates the `on-deployed` trigger. In the stock catalog it means "Application is synced and healthy. Triggered once per commit", with `oncePer: app.status.operationState?.syncResult?.revision` (`notifications_catalog/triggers/on-deployed.yaml`). A webhook carries the Application name and revision to the promotion job ([[01 - Notifications]]).
7. The promotion job treats that message as a hint. It reads the staging overlay **from Git at that revision** to learn what to promote.
8. It opens a pull request that changes the digest in the prod overlay. It cannot merge.
9. A prod owner reviews and merges. Required checks can show what will change with `argocd app diff cart-prod --revision <sha>` ("Compare live app to a particular revision", `cmd/argocd/commands/app_diff.go`).
10. Argo CD syncs `cart-prod`, which belongs to the AppProject `shop-prod` with its sync windows. In `prod` the Rollout runs a canary with analysis and aborts on failure ([[06 - Analysis and Metric Providers]]).

## Five reference designs

The architecture above is design A. The other designs replace one or more steps.

| Design | Builds on (Module 01 model) | Unit | Writes `prod` | Gate into `prod` | Extra credentials | Maturity at the pinned tags |
|---|---|---|---|---|---|---|
| A. Pull-request promotion | 1 and 2 (directories, version pins) | Image digest, or any reviewed change | Promotion job opens a PR; a person merges | PR review, required checks, staging health | Promotion job: open PRs on `prod` paths; CI: push to `staging` paths | Stable; only Git, Argo CD and Notifications |
| B. Registry-driven with Image Updater | 2 | Image version chosen by a strategy | Image Updater, `git` write-back; for `prod`, pull request mode | PR review for `prod`; version constraint for `staging` | Image Updater: registry read, Git write or SCM token for PRs | Image Updater v1.5.1, an `argoproj-labs` project |
| C. Rendered-manifest promotion | 5 (source hydrator) | Rendered manifests of one dry commit | Argo CD writes `environments/prod-next`; a merge moves it to `environments/prod` | PR from the `hydrateTo` branch, showing rendered YAML | Argo CD: a `repository-write` credential | Source hydrator Beta at v3.6.3 |
| D. Fleet waves | 6 (RollingSync) | One commit for all environments | Whoever merges the commit; the ApplicationSet controller syncs in steps | Health of the previous step only | None extra; the ApplicationSet controller writes sync operations | Progressive syncs Beta at v3.6.3 |
| E. Release train | 3 (`targetRevision` per environment) | Whole repository snapshot at a tag or SHA | An edit to the prod Application, or a protected tag | Review of the Application repository, tag protection | Whoever may edit prod Applications or create tags | Stable |

### A. Pull-request promotion

The default for application teams. Everything happens in Git and every promotion is a reviewed commit, so rollback is a revert and audit is `git log apps/cart/envs/prod`. The promotion job can be anything that can receive a webhook and call the Git server's API: a CI pipeline, an Argo Workflows `WorkflowTemplate` started by an Argo Events Sensor ([[01 - Event-Driven Architecture with Argo Events]], [[05 - Triggers and Trigger Conditions]]), or a small service. [[04 - Promotion Pipelines]] compares those options in Module 06.

### B. Registry-driven promotion with Image Updater

Image Updater watches the registry and writes new versions into Git ([[01 - Image Updater Architecture]]). Its `git` write-back method "will create a Git commit in your Application's Git repository", while the `argocd` method "directly modifies the Argo CD *Application* resource" and is "pseudo-persistent" (argocd-image-updater `docs/basics/update-methods.md` at v1.5.1). For promotion only `git` write-back is acceptable. At v1.5.1 it also has a pull request mode that pushes to a generated head branch and opens a pull request or merge request instead of pushing to the tracking branch, intended "when the target branch is protected and direct pushes are forbidden, or when you want every image update to go through a review workflow" (same page, "Git Pull Request").

The design point to understand is what Image Updater chooses. It picks the newest image that its update strategy and tag filters allow (`semver`, `newest-build`, `digest`, `alphabetical`, `calver`; `docs/basics/update-strategies.md`), not "what staging validated". Used directly on `prod`, it promotes whatever reached the registry. Two sound shapes:

- Image Updater on `staging` only, with direct `git` write-back; promotion to `prod` by design A.
- Image Updater on `prod` too, in pull request mode, with a tag filter that only matches tags your pipeline adds after staging passes. The gate then has two parts: the pipeline that adds the tag (the registry becomes part of the promotion boundary) and the prod pull request.

### C. Rendered-manifest promotion with the source hydrator (Beta)

Each environment's Application names a dry source and writes rendered manifests to its own branch. With `hydrateTo`, Argo CD pushes to a staging branch such as `environments/prod-next` and "will not sync the changes until something moves them to the `environments/prod` branch"; Argo CD "will not create a PR or otherwise facilitate moving those changes" (`docs/user-guide/source-hydrator.md`). The reviewer sees the exact YAML that will be applied. Two design consequences ([[09 - The Source Hydrator]]):

- Argo CD now holds a credential that can write to Git (a Secret labelled `argocd.argoproj.io/secret-type: repository-write`), so the "Argo CD only reads" rule has an exception that must be contained by branch protection: the docs say "Argo CD should be the only thing pushing hydrated manifests to the hydrated branches".
- Applications that share a dry repository, dry revision and destination branch are hydrated together into one commit ([[06 - Environments and Promotion Models]], "Under the hood"). Give each environment its own destination branch, or `staging` and `prod` move together.

### D. Fleet waves with RollingSync (Beta)

For one change that should reach many clusters in order, typically a platform add-on, RollingSync stages the *sync* of the Applications one ApplicationSet generated: "All Applications in each group must become Healthy before the ApplicationSet controller will proceed to update the next group" (`docs/operator-manual/applicationset/Progressive-Syncs.md`). Git shows every environment's new desired state at once, RollingSync "will force all generated Applications to have autosync disabled", and the gate is health only ([[07 - Progressive Syncs]]). It is a deployment-ordering tool, not an approval tool; combine it with a reviewed merge, and use `maxUpdate: 0` on a step if a human must start it.

### E. Release train

Prod Applications point at a tag or SHA; promotion edits that pin ([[06 - Environments and Promotion Models]], model 3). The design trap is where the pin lives. If prod Applications are generated by an ApplicationSet whose list generator carries a per-environment revision, every promotion is an edit to an ApplicationSet, and an ApplicationSet author is effectively an Argo CD admin ([[08 - ApplicationSet Security]]). Keep the pins in a file a narrower group can change, for example values read by a Git files generator in a repository only release managers can merge to, with `project` hard-coded in the template ([[01 - App of Apps vs ApplicationSets]]).

### Where Kargo fits

Kargo, from Akuity, is not an Argo project. At v1.11.12 it describes itself as "a Kubernetes-native continuous promotion platform that orchestrates the movement of artifacts through environments in GitOps workflows" (`docs/docs/10-home.mdx`). Its *warehouses* watch repositories and package new revisions into *freight*, a "meta-artifact" that references specific revisions of images, charts and Git commits so that they move together through linked *stages*, while "The job of _deploying_ ... is left to a GitOps agent like Argo CD" (`docs/docs/50-user-guide/10-core-concepts/index.md`). In this chapter's terms it replaces the promotion job and parts of the gate with a dedicated controller and its own data model. It earns its place when many services and multi-artifact bundles make hand-built design A pipelines hard to keep consistent. It is another privileged writer of desired state, and the trust-boundary analysis below applies to it unchanged.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha | Writes code and configuration | Changes to `cart`'s base and overlays, through review | Merging into `envs/prod` alone |
| Ravi | Platform admin | AppProjects, RBAC, Argo CD configuration | Bypassing prod review in day-to-day work |
| CI | Builds and pushes images, writes `staging` | The digest it built | Writing `prod`; reading prod secrets |
| Registry | Stores images | Serving the bytes a digest names | Meaning of tags (mutable unless enforced) |
| Promotion job | Proposes promotions | Opening pull requests on `prod` paths | Merging; deciding what to promote from an unauthenticated message |
| Image Updater (design B) | Writes new versions | Following its strategy and filters | Knowing what was validated |
| Prod owners | Approve prod changes | Judgement | |
| Argo CD | Reads Git, deploys, reports health | Enforcing each Application's AppProject | Deciding whether a change is correct |
| Notifications controller | Emits deployment events | Reporting what Argo CD observed | Authenticating to the receiver, unless configured |
| Mallory | Anyone who can reach the promotion job's endpoint, or push to a branch, or push to the registry | Nothing | Everything she can write |

The boundaries:

1. **CI to the registry and to `staging`.** CI's Git identity may push only to `staging` paths. If it could push to `prod` paths, every compromised build is a production deployment.
2. **Tag to digest.** Tags are mutable unless the registry enforces otherwise. Everything after the build refers to the digest; a tag is at most a label for humans or a filter for Image Updater.
3. **Argo CD health to the promotion job.** Health is evidence that `staging` runs the change and its health checks pass, not evidence that the change is correct. The gate needs more: soak time, test results, a person.
4. **Notification to the promotion job.** The webhook is unauthenticated unless you configure headers or basic auth on the webhook service (`docs/operator-manual/notifications/services/webhook.md`), and its body says only what the template put there. The job must treat it as "something happened to `cart-staging` at revision X" and look up the facts in Git and Argo CD itself.
5. **Promotion job to `prod` paths.** The job opens pull requests and must not be able to merge them or push directly. Otherwise the gate is the job's own logic, and whoever can trigger the job can deploy to `prod`.
6. **Pull request to `prod` desired state.** Branch protection, required reviewers on `envs/prod/` (for example CODEOWNERS) and required checks are the human gate. With automated sync, merging is deploying ([[07 - Automated Sync, Self-Heal and Prune]]).
7. **Application to cluster.** Separate AppProjects per environment (`shop-staging`, `shop-prod`) mean a mistake in a staging Application cannot target `prod`, and prod-only controls (sync windows, narrower roles) attach to one project ([[01 - AppProjects]]).
8. **Argo CD's write credential (design C only).** The hydrator's `repository-write` Secret can push to the destination repository. Scope it to that repository and protect `environments/*` so only it can push.

## Request and data flow

```mermaid
sequenceDiagram
    participant CI as "CI"
    participant G as "Git (shop-deploy)"
    participant A as "Argo CD"
    participant N as "notifications controller"
    participant J as "promotion job"
    participant O as "prod owner"
    CI->>G: "commit digest to envs/staging (CI identity, staging path only)"
    G-->>A: "webhook or poll"
    A->>A: "sync cart-staging, Rollout steps finish, health Healthy"
    A-->>N: "status change"
    N->>J: "POST {app: cart-staging, revision: abc123} with bearer token"
    J->>J: "verify token, look up app in an allow-list"
    J->>A: "argocd app get cart-staging: synced to abc123, Healthy?"
    J->>G: "read envs/staging at abc123: digest sha256:..."
    J->>J: "soak timer, test results"
    J->>G: "branch promote/cart-prod, commit digest to envs/prod, open PR"
    G-->>O: "review request (CODEOWNERS for envs/prod)"
    O->>G: "approve and merge"
    G-->>A: "webhook or poll"
    A->>A: "sync cart-prod (project shop-prod, sync window permitting)"
```

Three details carry the security of this flow. The job re-reads everything from the systems of record instead of trusting the webhook body. The digest it writes comes from Git at the revision that `staging` actually synced, not from the registry's idea of "latest". And the merge is done by a person whose approval the Git server enforces, not by the job.

## Where decisions live

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| What the unit is | The overlay format | Kustomize `images` digest or Helm values key | Decide once per service; promotion tooling depends on it |
| What `staging` runs | Git, `envs/staging` | CI commit, or Image Updater `git` write-back | Never the registry's newest tag alone |
| Whether `staging` is healthy | Argo CD | Resource health, including Rollout health ([[09 - Health Assessment and Lua Health Checks]]) | Health is necessary, not sufficient |
| Whether the change is ready for `prod` | Promotion job | Health plus soak time plus test results | Keep the policy in code under review, not in a person's head |
| What `prod` should run | Git, `envs/prod` | Pull request opened by the job | Hotfixes go here directly, in a reviewed PR |
| Who approves | Git server | Branch protection, CODEOWNERS on `envs/prod/` | The only human gate when `prod` auto-syncs |
| When `prod` deploys | Argo CD | Automated sync, sync windows on `shop-prod` ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) | A deny window delays the sync, not the merge |
| How `prod` rolls out | Argo Rollouts | Canary steps and analysis | Aborts by itself on failed analysis |
| Order across many `prod` clusters | ApplicationSet RollingSync (Beta), or one pull request per wave | Health-gated steps, or reviewed per-wave commits | RollingSync turns automated sync off |
| How to undo | Git | Revert the promotion commit; Rollouts abort for an in-flight canary | `argocd app rollback` is refused while automated sync is on |

## Example

Ravi sets up design A for the `shop` team. The Applications come from the per-team ApplicationSet in [[01 - App of Apps vs ApplicationSets]], changed so that each environment uses its own project.

Two AppProjects separate the environments. Developers may sync `staging` by hand; only the release role may sync `prod`, and only it can override the weekend window:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop-staging
  namespace: argocd
spec:
  description: shop team, staging only
  sourceRepos:
    - https://git.example.com/shop/shop-deploy.git
  destinations:
    - name: staging
      namespace: shop
  clusterResourceWhitelist: []
  roles:
    - name: developers
      groups:
        - example.com:shop-developers
      policies:
        - p, proj:shop-staging:developers, applications, get, shop-staging/*, allow
        - p, proj:shop-staging:developers, applications, sync, shop-staging/*, allow
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop-prod
  namespace: argocd
spec:
  description: shop team, production only
  sourceRepos:
    - https://git.example.com/shop/shop-deploy.git
  destinations:
    - name: prod
      namespace: shop
  clusterResourceWhitelist: []
  roles:
    - name: developers
      groups:
        - example.com:shop-developers
      policies:
        - p, proj:shop-prod:developers, applications, get, shop-prod/*, allow
    - name: release
      groups:
        - example.com:shop-release
      policies:
        - p, proj:shop-prod:release, applications, get, shop-prod/*, allow
        - p, proj:shop-prod:release, applications, sync, shop-prod/*, allow
  syncWindows:
    - kind: deny
      schedule: "0 18 * * 5"
      duration: 63h
      clusters:
        - prod
      manualSync: true
      timeZone: Europe/Berlin
```

The window starts Friday 18:00 and lasts 63 hours, until Monday 09:00. `manualSync: true` lets a manual sync override it; only the `release` role has `sync`, so only release managers can use that override ([[02 - The RBAC Model and Policy Language]]).

The staging Application subscribes to the promotion webhook. In the ApplicationSet template this annotation is added only for the `staging` element:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: shop-cart-staging
  namespace: argocd
  annotations:
    notifications.argoproj.io/subscribe.on-deployed.promotion: ""
spec:
  project: shop-staging
  source:
    repoURL: https://git.example.com/shop/shop-deploy.git
    targetRevision: main
    path: apps/cart/envs/staging
  destination:
    name: staging
    namespace: shop
  syncPolicy:
    automated:
      enabled: true
      prune: true
      selfHeal: true
```

The notifications configuration defines the `promotion` webhook service with a bearer token from `argocd-notifications-secret`, a template whose body names only the Application and the synced revision, and the `on-deployed` trigger as in the stock catalog:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-notifications-cm
  namespace: argocd
data:
  service.webhook.promotion: |
    url: https://promote.example.com/hooks/argocd
    headers:
      - name: Authorization
        value: Bearer $promotion-token
      - name: Content-Type
        value: application/json
  template.promotion-request: |
    webhook:
      promotion:
        method: POST
        body: |
          {"app": "{{.app.metadata.name}}", "revision": "{{.app.status.operationState.syncResult.revision}}"}
  trigger.on-deployed: |
    - when: app.status.operationState != nil and app.status.operationState.phase in ['Succeeded'] and app.status.health.status == 'Healthy'
      oncePer: app.status.operationState?.syncResult?.revision
      send: [promotion-request]
```

The promotion job, whatever runs it, follows the sequence diagram: verify the token, accept only Application names on its allow-list (`shop-*-staging`), confirm with the Argo CD API that the Application is synced to that revision and `Healthy`, wait out the soak time, read the digest from `apps/<service>/envs/staging` at that revision, and open a pull request against `apps/<service>/envs/prod`. Its Git identity can create branches and pull requests but is not a code owner of `envs/prod/` and cannot bypass branch protection.

Branch protection on `main` of `shop-deploy`, as the Git server's ownership file (the syntax shown is the common CODEOWNERS form; check your Git server's documentation):

```text
/apps/*/envs/staging/   @shop-developers @shop-ci
/apps/*/envs/prod/      @shop-release
```

> [!info] Built from
> `argo-cd` `docs/operator-manual/project.yaml` (roles and sync windows), `docs/user-guide/sync_windows.md`, `docs/operator-manual/notifications/services/webhook.md`, `docs/operator-manual/notifications/triggers.md` (`oncePer`), `notifications_catalog/triggers/on-deployed.yaml`, and the Application and AppProject CRD schemas at v3.6.3 (validated by this book's checker). Group names, URLs and the ownership file are illustrative; the CODEOWNERS form varies by Git server.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A broken change reached `prod` an hour after `staging` | `Healthy` was treated as "correct"; no soak time or tests in the gate | Add soak time and test results to the job's policy; keep a human approval for `prod` |
| `prod` changed without anyone approving | The promotion job or CI can merge into or push to `envs/prod` | Remove merge and bypass rights from automation; enforce CODEOWNERS on `envs/prod/` |
| Promotions started for an Application nobody deployed | The promotion endpoint accepts unauthenticated or unchecked requests and trusts the body | Bearer token or basic auth on the webhook service, allow-list of Application names, re-read state from Argo CD and Git |
| `prod` runs a different image than `staging` tested | Promotion copied a tag, or read "latest" from the registry | Promote the digest read from the staging overlay at the synced revision |
| A promotion never happened after a healthy deploy | The webhook failed after its retries (`retryMax`, default 3, in the webhook service), or the trigger fired once per revision and was missed | Periodic reconciliation in the job: compare staging and prod digests and open missing PRs |
| One webhook per commit in a monorepo floods the job | `oncePer: app.status.sync.revision` fires for every commit to the repository | `oncePer: app.status?.operationState.syncResult.revision`, as the triggers docs recommend for monorepos |
| A staging Application deployed to `prod` | Both environments shared one AppProject that allows both clusters | One AppProject per environment |
| Image Updater pushed an untested version to `prod` | Image Updater selects the newest allowed tag, not what `staging` validated | Use Image Updater on `staging` only, or on `prod` in pull request mode with a tag filter set by the pipeline |
| `staging` and `prod` hydrated in one commit | Both Applications share dry source, revision and destination branch | One destination branch per environment |
| `prod` sits `OutOfSync` for hours during a fleet change | RollingSync waits for an earlier step to become `Healthy`, and it disabled automated sync | Fix the earlier step; read `status.applicationStatus` on the ApplicationSet ([[07 - Progressive Syncs]]) |
| A prod hotfix was reverted by the next promotion | The promotion job copies whole directories | Promote only the version pin; make hotfixes in a reviewed PR to `envs/prod` and port them back |
| Promotions need an Argo CD admin | Prod revisions live in an ApplicationSet's list generator | Move the pins into data that a release group can change, with `project` hard-coded |

## Implementation checklist

- [ ] The unit is chosen per service (image digest, chart version, commit) and is immutable.
- [ ] Each environment is a directory or a hydrated branch with exactly one kind of writer: CI or Image Updater for the first environment, a reviewed pull request for every later one.
- [ ] One AppProject per environment, with that environment's destinations only; sync windows and narrower roles on the production project.
- [ ] CI's Git identity can push only to the first environment's paths; the promotion job can open pull requests but not merge or bypass protection.
- [ ] Branch protection and CODEOWNERS (or the Git server's equivalent) on every production path, with required checks that run `argocd app diff <app> --revision <sha>`.
- [ ] Notifications webhook to the promotion job is authenticated (headers or basic auth from `argocd-notifications-secret`), and the body contains only identifiers.
- [ ] The promotion job allow-lists Application names, re-reads health and revision from Argo CD and the digest from Git, enforces soak time and test results, and is idempotent (one open PR per service and target).
- [ ] A periodic reconciliation compares environments and opens missing promotions, because webhooks are best-effort.
- [ ] Production rollouts use Argo Rollouts with analysis, so a bad change that passed review is caught with production traffic ([[03 Argo Rollouts/_landing|Argo Rollouts]]).
- [ ] Rollback is documented as "revert the promotion commit"; break-glass `argocd app rollback` is documented with "turn automated sync off, roll back, fix Git, turn it back on".
- [ ] For design B: `git` write-back only; pull request mode for any environment after the first. For design C: one destination branch per environment and `environments/*` protected. For designs C and D: the Beta status is recorded and upgrades are reviewed against the release notes.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Automation cannot change `prod` alone | Git server: list who can push to, merge into or bypass protection on production paths; include CI, the promotion job, Image Updater and any hydrator credential | Boundary 5: a credential that can write `prod` is a deploy credential |
| Environments are separated in Argo CD | Each AppProject's `destinations`; no project lists both `staging` and `prod` | Boundary 7 |
| Production sync rights are narrow | `argocd proj role list shop-prod` and the global RBAC policy for `applications, sync` on `shop-prod/*` | Manual syncs override `manualSync: true` windows |
| The promotion endpoint authenticates callers | Send an unauthenticated request; send a valid token with an Application name not on the allow-list | Boundary 4 |
| Promoted digests come from Git, not from requests | Read the job's code path from webhook to commit | Boundary 4 |
| No mutable tags in any environment | Search overlays and values for image references without `@sha256:` or an enforced-immutable tag | Boundary 2 |
| Image Updater uses `git` write-back | Every `ImageUpdater` resource's `writeBackConfig.method` | The `argocd` method is "pseudo-persistent" and leaves Git untrue |
| The hydrator's write credential is scoped | `repository-write` Secrets: which repositories, which projects; branch protection on `environments/*` | Boundary 8 |
| Promotions are auditable | For a recent `prod` change: the PR, its approver, the staging revision it came from, the digest | Incident response needs the chain |

## When to use each design

| Situation | Design | Why |
|---|---|---|
| Application teams, a few environments, reviews already part of the culture | A, pull-request promotion | Stable features only; every promotion is a reviewed commit |
| Frequent image releases into a first environment | B on the first environment, A after it | Image Updater removes CI's Git write; promotion stays reviewed |
| Reviewers must see rendered YAML, or charts are complex | C, source hydrator with `hydrateTo` (Beta) | The pull request shows exactly what will be applied |
| One platform change across dozens of clusters | D, RollingSync (Beta) behind a reviewed merge | Health-gated waves without one pull request per cluster |
| A tested snapshot of everything must move together | E, release train with pins outside ApplicationSets | Exact snapshots; pins changeable without admin rights |
| Many services, bundles of image plus chart plus config, approval workflows | A dedicated promotion platform such as Kargo, or Module 06's pipelines ([[04 - Promotion Pipelines]]) | Hand-built pipelines get hard to keep consistent |
| Ordering resources inside one environment | Not a promotion problem: sync waves or Rollouts ([[06 - Sync Phases, Waves and Hooks]]) | Promotion moves desired state between environments |

## Sources

- `argo-cd` `docs/user-guide/source-hydrator.md` ("Pushing to a "Staging" Branch", "Enable Branch Protection", project-scoped repositories note) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Progressive-Syncs.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` (Source Hydrator: Beta, AppSet Progressive Syncs: Beta) at v3.6.3
- `argo-cd` `docs/user-guide/sync_windows.md` and `docs/operator-manual/project.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/notifications/services/webhook.md`, `docs/operator-manual/notifications/triggers.md`, `docs/operator-manual/notifications/catalog.md` at v3.6.3
- `argo-cd` `notifications_catalog/triggers/on-deployed.yaml` at v3.6.3
- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua` at v3.6.3
- `argo-cd` `cmd/argocd/commands/app_diff.go` (`NewApplicationDiffCommand`, `--revision`) at v3.6.3
- argocd-image-updater `docs/basics/update-methods.md` ("`argocd` write-back method", "`git` write-back method", "Git Pull Request") at v1.5.1
- argocd-image-updater `docs/basics/update-strategies.md` at v1.5.1
- Kargo v1.11.12 `docs/docs/10-home.mdx` and `docs/docs/50-user-guide/10-core-concepts/index.md`: https://github.com/akuity/kargo/tree/v1.11.12/docs/docs (read 2026-11-30)

## Key takeaways

- A promotion pipeline is the most privileged automation on the platform: whatever can write `prod`'s desired state can deploy to `prod`. Design it around who may write each environment.
- One kind of writer per environment: CI or Image Updater for the first, reviewed pull requests for every later one. Automation proposes; people approve production.
- A notification is a hint. The promotion job authenticates it, allow-lists it, and re-reads health from Argo CD and the digest from Git at the revision that was actually synced.
- `Healthy` means "running and passing health checks", including Rollout steps. Readiness for `prod` also needs soak time, tests and an approval.
- One AppProject per environment puts prod-only controls in one place and stops staging mistakes from reaching `prod`.
- Image Updater picks the newest allowed version, not the validated one. Use it on the first environment, or in pull request mode with a pipeline-controlled tag filter.
- The source hydrator and RollingSync are Beta. The hydrator gives Argo CD a Git write credential; RollingSync gates on health only and turns automated sync off.
- Kargo is a dedicated promotion platform outside the Argo project. It replaces the promotion job, not Argo CD, and it is one more privileged writer to secure.

## Common misconceptions

- **"Argo CD promotes between environments."** Argo CD deploys desired state. Promotion is a change to Git made by something else (or by the hydrator into its own branches).
- **"The promotion webhook proves staging passed."** It reports that Argo CD saw the Application synced and healthy. Anyone who can reach the endpoint can send the same body unless it is authenticated.
- **"Giving the promotion bot merge rights is fine because it checks health."** Then the bot's code is the gate, and anyone who can trigger it deploys to `prod`.
- **"Image Updater promotes what staging validated."** It promotes what its strategy and filters select from the registry.
- **"RollingSync is an approval gate."** It waits for health. Approval happens before the merge, or with `maxUpdate: 0` and a manual sync.
- **"A sync window stops changes from reaching prod."** It delays syncs while it is active. Merged changes deploy when it ends, and authorised manual syncs override it when `manualSync` is true.

## Self-check questions

1. In design A, list every identity that can change `prod`'s desired state and the control on each.
2. Why does the promotion job read the digest from Git at the synced revision instead of from the webhook body or the registry?
3. A Rollout in `staging` is halfway through its canary. What is the Application's health, and does `on-deployed` fire?
4. Why does design E become an admin task when prod revisions live in an ApplicationSet's list generator, and how do you avoid it?
5. What extra credential does design C introduce, and which two controls contain it?
6. A team uses one AppProject for both environments and asks why that matters if Git review protects `prod`. Give two concrete reasons.
7. When is RollingSync the right tool for promotion, and what must be added to make it acceptable for production?

> [!success]- Answers
> 1. Prod owners, by merging approved pull requests (branch protection and CODEOWNERS). Nobody else: CI pushes only to `staging` paths, and the promotion job can open pull requests but not merge or bypass. Ravi as an admin may have bypass rights; that is break-glass and should be audited. Argo CD reads only.
> 2. The webhook body is a hint that anyone who reaches the endpoint could forge, and the registry's newest image may not be what `staging` ran. The overlay at the synced revision is exactly what Argo CD deployed to `staging`.
> 3. `Progressing` while the canary moves, or `Suspended` while it waits at a pause step: the Rollout health check passes through the Rollout's `status.phase` and maps `Paused` to `Suspended`. Either way the Application is not `Healthy`, so the trigger condition is false. It fires once the Rollout reports `Healthy` and the Application is synced and healthy.
> 4. Every promotion then edits an ApplicationSet, and ApplicationSet authors can create Applications in any project, which Security.md reserves for admins. Keep the pins in data, such as a file read by a Git files generator in a repository release managers control, with `project` hard-coded in the template.
> 5. A `repository-write` Secret that lets Argo CD push to the destination repository. Contain it by scoping the Secret to that repository and protecting the `environments/*` branches so only the hydrator can push, with merges into the sync branch only through approved pull requests.
> 6. A staging Application (or a mistake in its destination) can target `prod` because the project permits both clusters. And prod-only controls, such as sync windows and a narrow role with `sync` rights, cannot be applied to `prod` alone.
> 7. When one change must reach many clusters in health-gated waves, typically a platform add-on. Add a reviewed merge before it (the human gate), consider `maxUpdate: 0` on the production step so a person starts it, accept that self-heal is off for those Applications, and record the Beta status.

## Exercises

1. Draw your own current promotion path as in the architecture diagram, and mark every credential that can write a production path. For each, decide whether it should exist.
2. Read `notifications_catalog/triggers/on-deployed.yaml` at v3.6.3 and explain the time comparison in its `when` expression: what case does it prevent?
3. Write the promotion job's policy as pseudocode: inputs, checks in order, what it writes, and what makes it idempotent.
4. Design design B for a service with releases several times a day: which environments use Image Updater, which strategy and tag filter, which write-back target, and where the human gate sits.
5. Read `docs/user-guide/source-hydrator.md` at v3.6.3 and design the branch protection rules for a repository with `environments/staging`, `environments/prod-next` and `environments/prod`.

## What changed in your mental model?

Before: pick a promotion model, add a CI job, done. After: a promotion pipeline is a chain of writers and gates. Each environment has exactly one kind of writer; automation proposes and people approve production; every trigger is a hint that is re-checked against Git and Argo CD; and environments are separated in Argo CD as well as in Git. Argo CD's own features (Notifications, health, sync windows, RollingSync, the hydrator) provide evidence and timing, but the decision to promote, and the credential that carries it out, are yours to place.

## Can you explain this to a teammate?

A teammate wants to simplify by giving the promotion bot permission to merge its own pull requests "when staging is healthy for 30 minutes". In two minutes, explain what that changes about who can deploy to `prod`, which boundary disappears, and what you would keep automatic and what you would keep human.

## Red-team this design

> The `shop` team's CI builds `cart:main`, pushes it, and commits the tag to both `envs/staging` and `envs/prod` in one commit, relying on a single AppProject `shop` whose sync window blocks `prod` "until staging is checked". A Notifications webhook with no authentication calls `https://promote.example.com/go?app=...&image=...`, and the bot runs `argocd app sync` on the matching prod Application using an admin token. Image Updater with the `argocd` write-back method keeps `prod` on the newest `semver` tag "as a safety net". Rollback is "sync an older revision from the UI".

What can go wrong?

> [!success]- Discussion
> - **Mutable tag and one commit for both environments:** `prod`'s desired state changes before `staging` is checked; the window only delays the sync, and `cart:main` can point at a different image by then. Promote a digest in a separate, reviewed commit.
> - **One AppProject, window as a gate:** a window is timing, not approval, and the shared project lets staging mistakes reach `prod`. One project per environment.
> - **Unauthenticated webhook carrying the image:** anyone who reaches the endpoint chooses what to deploy; the bot trusts the body. Authenticate, allow-list, and read the digest from Git.
> - **Admin token and direct sync:** the bot can do anything in Argo CD; and syncing does not change Git, so the promotion leaves no record of desired state. Promotions should be commits; the bot should hold no sync rights on `prod`.
> - **Image Updater with `argocd` write-back on `prod`:** it changes the live Application, "pseudo-persistent", and picks the newest tag regardless of validation. Two writers now fight over `prod`.
> - **UI rollback:** refused while automated sync is on, or, with automated sync off, leaves Git untrue. Revert the commit.
> - **Fix:** design A as in the example, Rollouts canary in `prod`, Image Updater only on `staging` with `git` write-back.

## Common interview and system-design question

*"Design a promotion pipeline from staging to production for 30 services on Argo CD. How do you make it fast and safe?"* A strong answer separates build from promotion (build once, promote digests), gives each environment one writer (CI or Image Updater for the first, reviewed pull requests after), uses Argo CD health plus soak time and tests as evidence, uses Notifications only as a trigger that the job re-verifies, keeps merge rights for production with people (CODEOWNERS, branch protection, required diff checks), separates environments with AppProjects and sync windows, and uses Argo Rollouts with analysis inside production. Strong candidates explain why the promotion bot must not merge, what Image Updater can and cannot know, when the source hydrator (Beta) or RollingSync (Beta) fits, where pins live so promotions do not need admin rights, how rollback works (revert, not `argocd app rollback` with automated sync on), and when a dedicated platform such as Kargo is worth its extra moving parts.

## What to build next

Read [[03 - Platform-Team Multi-Tenancy]] to see how per-environment projects, team roles and the per-team ApplicationSet fit into a full tenant design, then [[04 - Fleet Management Across Many Clusters]] for promotion across many production clusters. Module 06's [[04 - Promotion Pipelines]] goes deeper into the automation options for the promotion job, and [[06 - End-to-End Delivery with the Argo Projects]] assembles CI, Argo Events, Argo Workflows, Argo CD and Rollouts into one delivery system.

**Next:** [[03 - Platform-Team Multi-Tenancy]]
