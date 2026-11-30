#argocd #image-updater #promotion #repo-layout

# Promotion pipelines

> [!abstract] What you will learn
> - The four questions that tell promotion engines apart: what triggers them, how they decide what to promote, how they write it, and what the reviewer sees.
> - Image Updater as a promotion engine: what it can express, what it cannot, and three ways to chain it across environments.
> - CI-driven commits: build-driven promotion with digests, how the pipeline gathers evidence from Argo CD, and where the promotion job can run (a CI system, Argo Workflows with Argo Events, or a small service).
> - The source hydrator (Beta) as a promotion engine: promotion as moving rendered commits, and the trap of promoting a `hydrateTo` branch that has moved on.
> - How the engines combine, and where Kargo v1.11.12, a dedicated promotion platform outside the Argo project, fits.
> - The failure modes of each engine, and how to debug a promotion that did not happen or happened when it should not have.

## The problem

Three earlier chapters set the stage. [[06 - Environments and Promotion Models]] defined promotion (a change to the next environment's desired state, with a unit, a mechanism and a gate) and compared seven models. [[02 - Environment Promotion Patterns]] turned them into a reference architecture with trust boundaries and five designs. [[09 - The Source Hydrator]] explained Argo CD's own rendering and `hydrateTo` mechanics.

What remains is the engine: the automation that actually notices a candidate, decides it is the right one, and writes it. Asha's team has three candidates. Image Updater can already write new versions ([[01 - Image Updater Architecture]]). Their CI pipeline knows exactly which digest it built and tested. Argo CD's source hydrator can render every environment and wait at a staging branch. Each of these automates a different part of promotion, trusts different evidence and holds different credentials. This chapter compares them as engines, shows how to build the promotion job they leave to you, and shows how they combine.

## Four questions for any promotion engine

| Question | Why it matters |
|---|---|
| **What triggers it?** A registry push, a build, a commit, a health event, a timer | Decides latency and what the engine can know at that moment |
| **How does it decide what to promote?** A version policy over what exists, or the specific artifact a previous environment validated | The difference between "newest allowed" and "what we tested" |
| **How does it write?** Push to a branch, pull request, live object, rendered branch | Decides durability, review and rollback |
| **What does the reviewer see?** A tag bump, a digest bump, a rendered YAML diff, nothing | Decides whether review can catch a mistake |

Add a fifth for security: **which credential does it hold, and can that credential change production on its own?** A promotion engine is a deploy credential with extra steps ([[02 - Environment Promotion Patterns]], "Actors and trust boundaries").

## Engine 1: Image Updater, registry-driven

**Trigger:** the polling interval (default 2 minutes per `ImageUpdater` after its last cycle) or a registry webhook. **Decision:** the newest tag that the strategy, constraint, `allowTags`, `ignoreTags` and optional cosign verification allow ([[02 - Update Strategies and Write-Back Methods]], [[03 - Registries and Authentication]]). **Write:** a commit, a pull request, or, with the `argocd` method, the live Application. **Reviewer sees:** a one-line tag or digest change in an override file, `kustomization.yaml` or values file, and a commit message from the template.

What it expresses well:

- A version *policy* per image, per Application, maintained in one place for many services: "every `1.4.x` patch", "every new digest of `staging`", "the newest calendar version".
- A fast, automatic first environment with no CI write access to the configuration repository.
- A reviewed production step through pull request mode, with labels for merge automation.

What it cannot express:

- **Evidence from a previous environment.** It never looks at another Application's health or revision. Two `ImageUpdater` resources for `staging` and `prod` with the same policy promote the same tag to both at roughly the same time.
- **Bundles.** It moves image versions, one per alias. A configuration change, a chart version, or two images that must move together are outside its model.
- **Rollback awareness.** "Argo CD Image Updater does not honor the rollback status of an Argo CD application" (`docs/basics/update.md`). After a revert, the next cycle proposes the same version again unless the policy excludes it.

Three ways to chain it across environments, from simplest to most automated:

1. **First environment only.** Image Updater writes `staging` with direct Git write-back; a separate promotion job (engine 2) proposes `prod` from what `staging` actually runs. This is the shape [[02 - Environment Promotion Patterns]] recommends, and it keeps the decision "what did staging validate?" in a job that can read staging's state.
2. **Promotion tags.** The promotion job, after checking `staging`, adds a second tag to the validated image (for example `1.4.3-verified`), and the prod `ImageUpdater` uses pull request mode with `allowTags: "regexp:^1\\.[0-9]+\\.[0-9]+-verified$"`. The decision moves into the registry: whoever can push a `-verified` tag can propose production. Make such tags immutable and restrict who may create them.
3. **An environment tag followed by digest.** The promotion job moves a mutable `prod` tag to the validated image, and the prod `ImageUpdater` uses `updateStrategy: digest` on `registry.example.com/guestbook:prod`, writing `prod@sha256:<digest>` to Git through a pull request. Unlike referencing `:prod` directly in manifests (the anti-pattern in [[06 - Environments and Promotion Models]]), Git records the exact digest, Argo CD sees a diff, and rollback is a revert. The registry permission to move `prod` is now part of the production gate.

> [!tip] Image Updater and the source hydrator
> Since v1.3.0, Image Updater supports Applications that use `spec.sourceHydrator`: it treats the dry source as the write-back target (`getApplicationSource` builds the source from `drySource`, and `persistSourceHydratorMutation` writes changes back), so with `git` write-back it commits to the dry source and Argo CD hydrates the result ([[02 - Update Strategies and Write-Back Methods]]). That combines registry-driven version selection with rendered-diff review at a `hydrateTo` branch.

## Engine 2: CI-driven commits, build-driven

**Trigger:** the build itself, and for later environments an event that says the previous environment is done. **Decision:** the exact digest the pipeline built, signed and tested. **Write:** a commit to the first environment, then pull requests. **Reviewer sees:** a digest change, plus whatever the pipeline attaches (test results, a link to the build, `argocd app diff` output).

CI knows something no registry poller can: which build produced which digest from which source commit. That is why [[06 - Environments and Promotion Models]] calls this the safest default for most teams. The mechanics are small:

- **Writing the first environment.** In the configuration repository, `kustomize edit set image registry.example.com/guestbook@sha256:<digest>` in `envs/staging`, or a YAML edit of the image key in a values file, then commit and push with an identity that may write only `staging` paths ([[05 - Repository Layouts]]).
- **Knowing the environment is done.** The pipeline must confirm that Argo CD has compared against *its* commit, synced it and found it healthy. `argocd app wait` alone is not enough, because it returns at once if the Application already looks done on the previous commit; [[08 - CI Integration and the argocd CLI]] shows the loop on `status.sync.revision` and the checks on `status.operationState` that close that gap.
- **Proposing the next environment.** Read the digest from Git at the revision staging synced, not from the registry, and open a pull request against the next environment's path through the Git server's API.

### Where the promotion job runs

The job that waits for evidence and opens the next pull request is the part every engine except a full promotion platform leaves to you. Three places to run it:

| Option | Trigger | Strengths | Weaknesses |
|---|---|---|---|
| The CI system that built the image | The build pipeline continues, polling Argo CD until staging is done | One pipeline per change, build context at hand | Long-running pipeline jobs; CI must hold a Git token for `prod` pull requests and an Argo CD read token |
| Argo Workflows started by Argo Events | A Sensor on an Argo CD Notifications webhook (for example the `on-deployed` trigger) or a registry event submits a `WorkflowTemplate` | Runs in-cluster, retries and exit handlers, audit of every run, no long-lived CI job | More moving parts; the Sensor's webhook must be authenticated, and its ServiceAccount is a privileged actor ([[06 - Argo Events Security and Service Accounts]]) |
| A small promotion service | The same Notifications webhook | Simple, testable policy code | One more service to secure and operate |

Whatever runs it, the rules from [[02 - Environment Promotion Patterns]] hold: treat the triggering message as a hint, re-read Argo CD and Git, and give the job a credential that can open pull requests on `prod` paths but not merge them. The `on-deployed` trigger in Argo CD's catalog fires when the last operation `Succeeded` and health is `Healthy`, "once per commit" (`oncePer: app.status.operationState?.syncResult?.revision` in `notifications_catalog/triggers/on-deployed.yaml` at v3.6.3), which makes it a good hint and nothing more ([[01 - Notifications]], [[05 - Triggers and Trigger Conditions]]).

## Engine 3: the source hydrator, render-driven (Beta)

**Trigger:** a new commit on the dry source. **Decision:** none; every dry commit is rendered for every Application that reads it. **Write:** Argo CD's commit server pushes rendered manifests to each Application's `syncSource` branch, or to its `hydrateTo` branch. **Reviewer sees:** the full rendered YAML diff for that environment. The hydrator is Beta at v3.6.3 (`docs/operator-manual/feature-maturity.md`).

With the hydrator, the promotion unit is a rendered commit. A common layout gives each environment its own destination branch from one dry source: `staging` syncs directly from `environments/staging`, while `prod` sets `hydrateTo: {targetBranch: environments/prod-next}` and syncs from `environments/prod`. Argo CD "will not sync the changes until something moves them to the `environments/prod` branch", and "will not create a PR or otherwise facilitate moving those changes" (`docs/user-guide/source-hydrator.md`). The promotion engine is therefore whatever moves the commit: a person merging a pull request, a CI action, or a tool. The Argo CD docs name GitOps Promoter, an `argoproj-labs` project, as one such tool.

> [!warning] `prod-next` moves with every dry commit
> Every new dry commit is rendered into `environments/prod-next` too. If a second change lands on the dry branch after `staging` validated the first, a pull request from `prod-next` to `prod` now carries both. Promote the specific hydrated commit that corresponds to what staging validated: staging's `status.sourceHydrator.lastSuccessfulOperation.drySHA` (`SourceHydratorStatus` in `pkg/apis/application/v1alpha1/types.go` at v3.6.3) names the dry commit, and the hydrator records the dry SHA for each hydrated commit in its `hydrator.metadata` git note (`AddNote`, `IsHydrated` in `commitserver/commit/hydratorhelper.go`). Merge or fast-forward `prod` to that `prod-next` commit, not to the branch head.

Two more consequences for the pipeline:

- **Signatures.** If hydrated commits are signed and source integrity is enforced, a merge into `environments/prod` creates a commit signed by the merger. The docs warn that verification "will fail unless the merger's public key is also trusted" ([[02 - Supply Chain and Source Integrity]]).
- **The dry change still needs a writer.** The hydrator renders what the dry source says; something still has to change the dry source for a new image. That is CI or Image Updater, so the hydrator is a review and gating layer on top of engine 1 or 2, not a replacement for them.

## Kargo, briefly

Kargo, from Akuity, is not an Argo project. At v1.11.12 it describes itself as "a Kubernetes-native continuous promotion platform that orchestrates the movement of artifacts through environments in GitOps workflows" (`docs/docs/10-home.mdx`). Warehouses monitor repositories and package "the latest revision of each together as a new piece of freight", freight being "boxes containing multiple artifacts", which moves through stages that "can be linked together to form a promotion pipeline", while "the job of deploying ... is left to a GitOps agent like Argo CD" (`docs/docs/50-user-guide/10-core-concepts/index.md`). In this chapter's terms it is a full promotion engine with its own model of evidence and approval, aimed at the case the other engines handle worst: many services and multi-artifact bundles. It is one more privileged writer of desired state, so the credential questions above apply to it unchanged.

## The engines side by side

| | Image Updater | CI-driven commits | Source hydrator (Beta) |
|---|---|---|---|
| Trigger | Interval or registry webhook | Build, then an Argo CD event or poll | Dry commit |
| Decides by | Version policy over what the registry holds | The digest the pipeline built and tested | Nothing; renders every dry commit |
| Knows what staging validated | No | Yes, if the job re-reads staging's state | Yes, via `drySHA` in staging's status, if you use it |
| Unit | One image version per alias | Digest, or any change the pipeline makes | Rendered manifests of one dry commit |
| Writes | Commit, pull request, or live Application | Commit and pull requests | Rendered branch; you move it |
| Reviewer sees | Tag or digest bump | Digest bump plus attached evidence | Full rendered YAML diff |
| Credential it holds | Registry read, Git write or SCM token, Kubernetes access to Applications and Secrets in its namespaces | Git write for the first environment, pull-request rights for later ones, Argo CD read | Argo CD's `repository-write` credential |
| Bundles | No | Yes, whatever the pipeline commits | Yes, whatever the dry commit contains |
| Rollback | Revert; then pin, because it re-proposes | Revert | Revert on the sync branch |
| Maturity at the pinned tags | v1.5.1, `argoproj-labs` | Plain Git and Argo CD | Beta in Argo CD v3.6.3 |

The table points to composites rather than a single winner:

| Composite | Shape | Good for |
|---|---|---|
| CI to `staging`, job to `prod` | CI commits digests to staging; a promotion job opens prod pull requests from staging's synced state | Most application teams |
| Image Updater to `staging`, job to `prod` | Image Updater with `git` write-back writes staging; the job proposes prod | Many services, CI without config-repo write access |
| Image Updater with pull requests on every environment | Pull request mode per environment, promotion tags or an environment tag followed by digest | Teams that want everything driven from the registry |
| Any writer plus the hydrator | CI or Image Updater changes the dry source; prod waits at `hydrateTo`; the job merges the validated hydrated commit | Teams that must review rendered YAML |
| Kargo plus Argo CD | Kargo moves freight between stages; Argo CD deploys each stage | Large fleets, bundles, approval workflows |

## Example

The guestbook uses the second composite. Image Updater writes `staging`; an Argo Workflows `WorkflowTemplate`, submitted by an Argo Events Sensor when Argo CD Notifications reports `guestbook-staging` deployed, proposes `prod` as a pull request with the digest staging runs.

Image Updater for `staging` only. Harbor enforces immutable tags, so the tag it writes is safe to resolve later:

```yaml
apiVersion: argocd-image-updater.argoproj.io/v1alpha1
kind: ImageUpdater
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  writeBackConfig:
    method: "git:secret:guestbook-staging-writer"
    gitConfig:
      branch: main
      writeBackTarget: "kustomization:/envs/staging"
  applicationRefs:
    - namePattern: "guestbook-staging"
      images:
        - alias: guestbook
          imageName: "registry.example.com/guestbook:~1.4"
          commonUpdateSettings:
            updateStrategy: semver
```

The promotion job. It takes the revision from the notification as a hint, checks staging itself, resolves the tag staging runs to a digest, and opens a pull request; its Git token can open pull requests but not merge into `main`, where `envs/prod/` needs a prod owner's approval:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: promote-guestbook
  namespace: ci
spec:
  entrypoint: promote
  serviceAccountName: promotion-job
  arguments:
    parameters:
      - name: revision
  templates:
    - name: promote
      steps:
        - - name: check-staging
            template: check-staging
        - - name: open-pr
            template: open-pr
            arguments:
              parameters:
                - name: digest-ref
                  value: "{{steps.check-staging.outputs.parameters.digest-ref}}"
    - name: check-staging
      outputs:
        parameters:
          - name: digest-ref
            valueFrom:
              path: /tmp/digest-ref
      script:
        image: registry.example.com/tools/promote:1.2.0
        command: [bash]
        env:
          - name: ARGOCD_SERVER
            value: argocd.example.com
          - name: ARGOCD_OPTS
            value: "--grpc-web"
          - name: ARGOCD_AUTH_TOKEN
            valueFrom:
              secretKeyRef:
                name: promotion-argocd-token
                key: token
        source: |
          set -euo pipefail
          REV="{{workflow.parameters.revision}}"
          app=$(argocd app get guestbook-staging --refresh -o json)
          jq -e --arg rev "$REV" '
            .status.sync.revision == $rev and
            .status.sync.status == "Synced" and
            .status.operationState.phase == "Succeeded" and
            .status.operationState.syncResult.revision == $rev and
            .status.health.status == "Healthy"' <<<"$app" >/dev/null
          git clone --quiet https://git.example.com/platform/guestbook-config.git /tmp/repo
          git -C /tmp/repo checkout --quiet "$REV"
          tag=$(yq '.images[] | select(.name == "registry.example.com/guestbook") | .newTag' /tmp/repo/envs/staging/kustomization.yaml)
          digest=$(crane digest "registry.example.com/guestbook:${tag}")
          echo -n "registry.example.com/guestbook@${digest}" > /tmp/digest-ref
    - name: open-pr
      inputs:
        parameters:
          - name: digest-ref
      script:
        image: registry.example.com/tools/promote:1.2.0
        command: [bash]
        env:
          - name: GIT_TOKEN
            valueFrom:
              secretKeyRef:
                name: promotion-git-token
                key: token
        source: |
          set -euo pipefail
          REF="{{inputs.parameters.digest-ref}}"
          BRANCH="promote/guestbook-prod-${REF##*:}"
          git clone --quiet "https://promotion-bot:${GIT_TOKEN}@git.example.com/platform/guestbook-config.git" /tmp/repo
          cd /tmp/repo/envs/prod
          git switch -c "$BRANCH"
          kustomize edit set image "$REF"
          git -c user.name=promotion-bot -c user.email=promotion-bot@example.com \
            commit -am "promote guestbook to prod: ${REF}"
          git push origin "$BRANCH"
          curl -fsS -X POST "https://git.example.com/api/v1/repos/platform/guestbook-config/pulls" \
            -H "Authorization: token ${GIT_TOKEN}" -H "Content-Type: application/json" \
            -d "{\"head\":\"${BRANCH}\",\"base\":\"main\",\"title\":\"Promote guestbook to prod\",\"body\":\"Staging synced and healthy at {{workflow.parameters.revision}}.\"}"
```

What happens: Image Updater commits `newTag: 1.4.3` to `envs/staging`. Argo CD syncs `guestbook-staging`; when it is `Succeeded` and `Healthy`, the `on-deployed` trigger sends one webhook for that revision, and the Sensor (configured as in [[05 - Triggers and Trigger Conditions]]) submits `promote-guestbook` with `revision` set to the synced commit. The job re-checks Argo CD, reads the tag from Git at that commit, resolves it to a digest, and opens a pull request that pins `envs/prod` to `registry.example.com/guestbook@sha256:...`. A prod owner merges, and Argo CD syncs `prod` inside its sync windows. Image Updater never touches `prod`.

> [!info] Built from
> `docs/basics/update-methods.md` ("Git Write-Back Target") in argocd-image-updater v1.5.1; `notifications_catalog/triggers/on-deployed.yaml` and `docs/user-guide/source-hydrator.md` in argo-cd v3.6.3; the revision checks from [[08 - CI Integration and the argocd CLI]]; the `WorkflowTemplate` shape from [[06 - WorkflowTemplates and CronWorkflows]]. The tool image, `crane`, `yq` and the Gitea-compatible pull request API call are illustrative. Not executed for this book.

## Under the hood

The facts each engine depends on, in the order a promotion uses them:

1. **Image Updater picks and writes** (argocd-image-updater v1.5.1). `FilterApplicationsForUpdate` and `UpdateApplication` choose the version from the registry and the live images in `status.summary.images`; `commitChanges` writes it with `commitChangesGit` or `commitChangesPR` (`pkg/argocd/update.go`, `pkg/argocd/git.go`, `pkg/argocd/pr_service.go`). Nothing in that path reads another Application's status.
2. **Argo CD compares and syncs** (argo-cd v3.6.3). A new commit or spec change makes `needRefreshAppStatus` refresh the Application; sync results land in `status.sync.revision`, `status.operationState` and `status.health`, which are the evidence a promotion job reads (`controller/appcontroller.go`).
3. **Notifications emits the hint.** The `on-deployed` trigger's `when` expression requires `app.status.operationState.phase in ['Succeeded']` and `app.status.health.status == 'Healthy'`, with `oncePer` on the sync revision, so it fires once per deployed commit (`notifications_catalog/triggers/on-deployed.yaml`).
4. **The hydrator renders and stages** (argo-cd v3.6.3). `ApplicationSpec.GetHydrateToSource` returns the `hydrateTo` branch when set, so the commit server pushes there instead of to the sync branch, while the Application keeps syncing from `SourceHydrator.GetSyncSource()` (`pkg/apis/application/v1alpha1/types.go`). `WriteForPaths` and `AddNote` in `commitserver/commit/hydratorhelper.go` write the manifests and record the dry SHA as a git note; `SourceHydratorStatus.LastSuccessfulOperation` exposes `drySHA` and `hydratedSHA` on the Application.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `prod` got a version `staging` never ran | Image Updater (or any version-policy engine) on `prod` without evidence from staging | Use Image Updater on the first environment only, or gate prod with promotion tags, digest-followed environment tags, and pull requests |
| A reverted release comes back within minutes | Image Updater ignores rollbacks and re-proposes the newest allowed version | Exclude the bad version with `ignoreTags` or a constraint before reverting |
| Promotion job promoted while staging still ran the old version | Job trusted `argocd app wait` or the webhook body | Check `status.sync.revision` and `status.operationState.syncResult.revision` against the revision, as in the example |
| Prod received a change staging never validated, through the hydrator | Pull request from the `prod-next` head after another dry commit landed | Promote the hydrated commit whose dry SHA matches staging's `lastSuccessfulOperation.drySHA` |
| Merged hydrated promotion fails source verification | Merge commit signed by the merger's key | Trust the merger's key too, or fast-forward to the signed hydrated commit |
| Anyone who can push a tag can deploy to prod | Promotion tags or an environment tag without registry restrictions | Immutable tags, restricted push rights for promotion tags, pull requests on the prod write |
| Prod promotion pull requests pile up | Image Updater pull request mode opens a new request per change set and does not close old ones | Merge promptly or close superseded requests automatically |
| Promotion job could merge its own pull request | Token with merge or admin rights on the prod branch | Token that can only open pull requests; branch protection and CODEOWNERS on `envs/prod/` |
| Fake notifications trigger promotion runs | Unauthenticated webhook to the Sensor or service | Authenticate the webhook, allow-list Applications, and re-read all facts ([[03 - EventSources and Webhook Authentication]]) |
| A config change and an image change that belong together reach prod separately | Image Updater moves images only | Promote both through one CI or hydrator commit, or use a bundle-aware tool |

## Debugging

- **Did the engine see a candidate?** Image Updater: `kubectl -n argocd get imageupdater guestbook-staging -o yaml` (`recentUpdates`, `conditions`) and its logs ([[01 - Image Updater Architecture]]). CI: the pipeline's own log of the digest it wrote.
- **Did Argo CD compare and sync the commit?** `argocd app get guestbook-staging --refresh -o json | jq '.status.sync.revision, .status.operationState.phase, .status.operationState.syncResult.revision, .status.health.status'`.
- **Did the hint fire?** Notifications controller logs and the Application's `notified.notifications.argoproj.io` annotation, which records sent notifications ([[02 - Notifications Internals and Troubleshooting]]); Argo Events Sensor logs for the trigger ([[05 - Triggers and Trigger Conditions]]); `argo list -n ci` for the submitted Workflow.
- **What would the pull request change in prod?** `argocd app diff guestbook-prod --revision <branch-or-sha>` compares the live state with the proposed revision ([[08 - CI Integration and the argocd CLI]]).
- **Hydrator promotions.** `kubectl -n argocd get application guestbook-staging -o jsonpath='{.status.sourceHydrator.lastSuccessfulOperation}'` for the validated dry and hydrated SHAs; on the repository, `git fetch origin refs/notes/hydrator.metadata:refs/notes/hydrator.metadata` and `git notes --ref=hydrator.metadata show <sha>` on `environments/prod-next` commits to find the one with the same dry SHA ([[09 - The Source Hydrator]]).

## When to use each engine

| Situation | Engine | Why |
|---|---|---|
| A typical service with CI and a few environments | CI-driven commits plus a promotion job | Promotes exactly what was built and tested, with reviewed prod pull requests |
| Dozens of services, CI must not write the config repository | Image Updater for the first environment, promotion job for the rest | Central version policy, prod still gated by evidence and review |
| Everything must start from the registry, including prod | Image Updater pull request mode with promotion tags or digest-followed environment tags | Keeps Git as the record while the registry carries the promotion signal |
| Reviewers must see rendered YAML before prod | Source hydrator with `hydrateTo`, fed by CI or Image Updater | Rendered diff in the pull request; Beta, needs a write credential |
| Images, charts and configuration move together across many stages with approvals | A promotion platform such as Kargo, with Argo CD deploying | Bundles and stage graphs are its model |
| A platform add-on that should reach many clusters in waves | ApplicationSet RollingSync after a reviewed merge ([[07 - Progressive Syncs]]) | Orders the sync, not the decision |

## Sources

- argocd-image-updater v1.5.1: `docs/basics/update.md` ("Rollback and image updates"), `docs/basics/update-methods.md` ("Git Write-Back Target", "Git Pull Request"), `docs/basics/update-strategies.md`; `pkg/argocd/argocd.go` (`FilterApplicationsForUpdate`, `getApplicationSource`, `persistSourceHydratorMutation`), `pkg/argocd/update.go` (`UpdateApplication`, `commitChanges`), `pkg/argocd/git.go`, `pkg/argocd/pr_service.go`: https://github.com/argoproj-labs/argocd-image-updater/tree/v1.5.1
- argocd-image-updater v1.3.0 release notes ("support SourceHydrator applications for image updates"): https://github.com/argoproj-labs/argocd-image-updater/releases/tag/v1.3.0 (read 2026-11-30)
- `argo-cd` `docs/user-guide/source-hydrator.md` at v3.6.3 ("Pushing to a "Staging" Branch", "Commit Tracing", signing warning about merge commits)
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `notifications_catalog/triggers/on-deployed.yaml` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSpec.GetHydrateToSource`, `SourceHydrator.GetSyncSource`, `SourceHydratorStatus`, `SuccessfulHydrateOperation`; `commitserver/commit/hydratorhelper.go`: `WriteForPaths`, `IsHydrated`, `AddNote`; `controller/appcontroller.go`: `needRefreshAppStatus`
- Kargo v1.11.12: `docs/docs/10-home.mdx` (description) and `docs/docs/50-user-guide/10-core-concepts/index.md` (Promotions, Stages, Freight, Warehouses): https://github.com/akuity/kargo/tree/v1.11.12/docs/docs (read 2026-11-30)

## Key takeaways

- Promotion engines differ in trigger, decision, write and what reviewers see; the decision ("newest allowed" versus "what staging validated") matters most.
- Image Updater is a version-policy engine with no knowledge of other environments; it shines on the first environment and in pull request mode, and it re-proposes reverted versions.
- CI-driven commits promote exactly the built and tested digest; the promotion job must re-read Argo CD and Git rather than trust a webhook or `app wait`.
- The promotion job can run in CI, in Argo Workflows triggered by Argo Events, or as a small service; in all cases it opens pull requests and cannot merge them.
- The source hydrator (Beta) adds rendered-diff review and a `hydrateTo` gate but needs a writer for the dry source and careful promotion of the right hydrated commit.
- Kargo is a separate promotion platform for bundles and many stages, with Argo CD still deploying.

## Common misconceptions

- **"Image Updater on every environment is a promotion pipeline."** Without evidence from the previous environment, it is parallel deployment of the newest allowed version.
- **"The hydrator promotes for me."** It renders and pushes; moving a commit to the sync branch is your job, and the right commit is not always the branch head.
- **"A Notifications webhook can carry the version to promote."** It is a hint; the job must read what staging actually synced.
- **"Promotion tags in the registry are just labels."** If prod follows them, permission to create them is permission to propose production.
- **"Kargo replaces Argo CD."** Kargo promotes; Argo CD still deploys each stage.

## Self-check questions

1. Two `ImageUpdater` resources use `~1.4` with Git write-back for `staging` and `prod`. CI pushes `1.4.4`. What happens, and what evidence connected the two environments?
2. Why does the promotion job in the example read the tag from Git at the notified revision instead of asking the registry for the newest `1.4.x`?
3. A team follows `registry.example.com/guestbook:prod` with the `digest` strategy and pull request mode. Who effectively proposes production changes, and what does Git record?
4. With `hydrateTo: environments/prod-next`, staging validated dry commit `A`, and dry commit `B` landed an hour later. What does a pull request from `prod-next` to `prod` contain, and how do you promote only `A`?
5. After a revert of `1.4.4` in `staging`, Image Updater writes `1.4.4` again. Why, and what do you change?
6. Name two ways the promotion job's credential could turn it into an unreviewed deploy path.

> [!success]- Answers
> 1. Both controllers see `1.4.4` in the registry and commit it to their environments in their next cycles, independently. Nothing connected them: neither looks at the other Application's health or revision.
> 2. The registry's newest `1.4.x` may be a build staging never ran (pushed after the staging sync). Git at the notified revision says exactly what staging synced and Argo CD reported healthy.
> 3. Whoever can move the `prod` tag in the registry proposes production; the pull request reviewer approves. Git records `prod@sha256:<digest>`, the exact content, so the change is visible and revertible.
> 4. Both `A`'s and `B`'s rendered changes, because `prod-next` received a hydrated commit for each. Find the `prod-next` commit whose `hydrator.metadata` note has dry SHA `A` (staging's `lastSuccessfulOperation.drySHA`) and merge or fast-forward `prod` to that commit only.
> 5. Image Updater ignores rollbacks and picks the newest allowed tag on every cycle. Exclude `1.4.4` with `ignoreTags` (or tighten the constraint) before or with the revert.
> 6. Merge or admin rights on the prod branch (it can approve its own pull request), or push rights to prod paths (it can bypass pull requests). Also an Argo CD token that can sync prod would let it deploy outside Git.

## Exercises

1. For a service you know, answer the four questions for its current promotion process, and mark which answer you would change first.
2. Read `notifications_catalog/triggers/on-deployed.yaml` in argo-cd v3.6.3 and explain each clause of the `when` expression. Under what sequence of events can it fire for a revision that is no longer what the Application runs?
3. Design the registry permissions, tag immutability rules and `allowTags` for the promotion-tag chain (option 2 of engine 1), and list every identity that could make production change.
4. Rewrite the example's promotion job for a hydrator-based layout: inputs, how it finds the right `prod-next` commit, and how it moves `prod` without a merge commit.
5. Compare the example's composite with Kargo for twenty services that each ship an image and a chart: what would you have to build yourself, and what would you have to secure in each case?

## What changed in your mental model?

Before: pick a promotion tool. After: a promotion pipeline is a decision plus a write, and the engines automate different halves. Image Updater automates the write from a version policy but knows nothing about other environments. CI knows exactly what it built but leaves the waiting and proposing to a job. The hydrator renders and stages but never moves anything. The safe designs combine them so that the decision is made from evidence about the previous environment and the write to production is a reviewed commit.

## Can you explain this to a teammate?

A teammate proposes: "Let's put Image Updater on staging and prod with the same constraint, and turn on the hydrator so we can review YAML." In two minutes, explain why that promotes in parallel rather than in sequence, what the hydrator would and would not add, and which piece you would build to connect the environments.

## Red-team this design

> The team runs Image Updater on `staging` and `prod`, both with `newest-build` and Git write-back to `main`. To "add a gate", prod's Application uses the source hydrator with `hydrateTo: environments/prod-next`, and a nightly CI job merges `prod-next` into `prod` if staging is `Healthy`. The CI job uses a token with admin rights "so the merge never fails", and the Notifications webhook that tells it staging is healthy has no authentication.

What can go wrong?

> [!success]- Discussion
> - **Parallel, not sequential:** both `ImageUpdater` resources pick the newest build on their own, so the version that reaches `prod-next` was never tied to staging's validation. `newest-build` also picks whatever was built last, from any branch.
> - **Branch head promotion:** the nightly merge takes everything in `prod-next`, including changes rendered after staging's last validated dry commit. Promote the hydrated commit whose dry SHA matches staging's `lastSuccessfulOperation.drySHA`.
> - **"Healthy" as the only evidence:** health says the pods are up, not that the change is correct, and a staging that is healthy on an older revision passes the check. Check the synced revision too.
> - **Admin token:** the CI job can bypass branch protection and push anything to `prod`; it is now the most powerful deploy credential in the system. Give it rights to open and merge only into the specific branch after required checks, or keep a human merge.
> - **Unauthenticated webhook:** anyone who can reach the endpoint can trigger the merge job; combined with the admin token, that is an unauthenticated production deploy. Authenticate the webhook and re-read Argo CD before acting.

## Common interview and system-design question

*"Compare registry-driven, CI-driven and render-driven promotion for an Argo CD platform."* A strong answer defines promotion as a decision plus a write and contrasts the engines on trigger, decision basis, unit and review: Image Updater (version policy, no cross-environment evidence, pull request mode, ignores rollbacks), CI commits (exact digests, evidence from Argo CD's sync revision and health, a promotion job that proposes but cannot merge), and the source hydrator (Beta, rendered diffs, `hydrateTo` staging branches that need careful promotion of the validated commit). Strong candidates propose composites (CI or Image Updater for the first environment, a job for later ones, the hydrator where rendered review is required), explain where the promotion job runs (CI, Argo Workflows with Argo Events, or a service), secure its credentials, and know when a dedicated platform such as Kargo is worth its cost.

## What to build next

Module 07 combines the projects into full architectures. Start with [[07 Architecture Patterns/_landing]], read [[02 - Environment Promotion Patterns]] for the trust-boundary view of the designs compared here, and [[06 - End-to-End Delivery with the Argo Projects]] for a pipeline that joins Argo CD, Rollouts, Workflows, Events and Image Updater.

**Next:** [[07 Architecture Patterns/_landing]]
