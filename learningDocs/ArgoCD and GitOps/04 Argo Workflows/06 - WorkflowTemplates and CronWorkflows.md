#argocd #workflows #repo-layout #multi-tenancy

# WorkflowTemplates and CronWorkflows

> [!abstract] What you will learn
> - The difference between a `template` (a step definition) and a `WorkflowTemplate` (a stored workflow definition), and the two ways to use a WorkflowTemplate: `templateRef` for one template, `workflowTemplateRef` for the whole spec.
> - How the controller merges a Workflow, its WorkflowTemplate and the controller's workflow defaults, and why the result is frozen into the workflow's status.
> - ClusterWorkflowTemplates: cluster-scoped libraries, the RBAC the controller needs for them, and the trust they imply.
> - CronWorkflows at v4.1.7: `schedules` (the single `schedule` field is gone in v4.0), time zones, `concurrencyPolicy`, missed runs, history limits, `when` and `stopStrategy`.
> - How `argo cron backfill` (Alpha) works, its many sharp edges, and when to backfill with your own workflow instead.
> - How to debug a template that cannot be found, a cron that does not fire, and a backfill that never finishes.

## The problem

Asha's build pipeline from [[05 - Artifacts and Artifact Repositories]] is a Workflow YAML she submits by hand. Now three other teams want the same pipeline, the security team wants every pipeline to run the same image scan, and the nightly report must run at 02:00 every day, catch up after controller outages, never overlap with itself, and occasionally be re-run for past dates.

Copying the YAML into every repository means every fix must be copied too, and nobody can enforce that the scan step is the approved one. Running it from an external cron job means credentials for submitting workflows live somewhere outside the cluster. Argo Workflows offers three resources for this: **WorkflowTemplates** (reusable definitions in a namespace), **ClusterWorkflowTemplates** (the same, cluster-wide) and **CronWorkflows** (a workflow spec plus a schedule).

## Templates versus WorkflowTemplates

The names collide, and the docs say so (`docs/workflow-templates.md`):

- A **template** (lower case) is one entry under `spec.templates`: a container, script, resource, steps, DAG, suspend, HTTP or plugin definition ([[02 - Template Types]]).
- A **WorkflowTemplate** is a Kubernetes resource whose `spec` is a full `WorkflowSpec`: entrypoint, arguments, templates, service account, volumes, everything a Workflow can have. It never runs by itself. The docs note one exception: `priority` must be configured on the Workflow itself.
- A **ClusterWorkflowTemplate** has the same spec but is cluster-scoped, like a ClusterRole (`docs/cluster-workflow-templates.md`).

There are two ways to use one:

```mermaid
flowchart LR
    subgraph Ref1["templateRef: borrow one template"]
        W1["Workflow step or DAG task"] -->|"templateRef name, template, clusterScope"| T1["One template from a WorkflowTemplate or ClusterWorkflowTemplate"]
    end
    subgraph Ref2["workflowTemplateRef: run the whole spec"]
        W2["Workflow with workflowTemplateRef and arguments"] -->|"merge, Workflow wins"| T2["Whole WorkflowSpec of the WorkflowTemplate"]
        T2 -->|"merge, template wins"| D2["workflowDefaults from the controller ConfigMap"]
    end
```

### `templateRef`: borrow one template

A step or DAG task can use `templateRef: {name, template, clusterScope}` instead of `template:` (`docs/workflow-templates.md`). What the controller actually takes, from `GetTemplateFromRef` and `resolveTemplateImpl` in `workflow/templateresolution/context.go`:

- Only the named template, plus the labels and annotations of the WorkflowTemplate's `spec.podMetadata` (added where the template does not already set them, `addPodMetadata`). Spec-level fields of the WorkflowTemplate, such as `arguments`, `volumes`, `serviceAccountName` or `podGC`, do **not** come along. A borrowed template that mounts a volume defined only in the WorkflowTemplate's `spec.volumes` will not find it.
- If the borrowed template is a steps or DAG template that refers to other templates by plain `template: name`, those names are resolved inside the referenced WorkflowTemplate, because the resolution context switches to it (`WithTemplateHolder`).
- Variables such as `{{workflow.parameters.x}}` inside the borrowed template are the **calling** workflow's globals; the docs show this with a Workflow that defines `global-parameter` and a WorkflowTemplate that reads it.
- The first time a template is resolved, it is copied into the workflow's `status.storedTemplates` (`SetStoredTemplate`). Later lookups use the stored copy, so editing the WorkflowTemplate does not change a running workflow.
- A missing template fails the node with "workflow template X not found" or "template Y not found in workflow template X".

### `workflowTemplateRef`: run the whole spec

A Workflow with `spec.workflowTemplateRef: {name, clusterScope}` runs the referenced spec. This is what `argo submit --from workflowtemplate/<name>` and the UI's "Submit" button create (`NewWorkflowFromWorkflowTemplate` in `workflow/common/convert.go`). From `setStoredWfSpec` in `workflow/controller/operator.go` and `JoinWorkflowSpec` in `workflow/util/merge.go`:

1. On the first reconcile the controller fetches the WorkflowTemplate from its informer cache and merges three specs with a Kubernetes strategic merge patch, in this order of preference: **the Workflow's own spec, then the WorkflowTemplate's spec, then the controller's `workflowDefaults`**. A field set in the Workflow wins.
2. Arguments are merged by name: a parameter with a value in the Workflow replaces the template's entry completely (value, default and valueFrom are not mixed across sources). Artifacts follow the same priority.
3. The result is stored in `status.storedWorkflowSpec` and becomes the execution spec. It is recomputed only when the Workflow's `entrypoint` was empty in the stored spec, or `suspend` or `shutdown` changes (`needsStoredWfSpecUpdate`). Editing the WorkflowTemplate does not affect workflows already running.
4. A Workflow with `workflowTemplateRef` may not also define `spec.templates`: "Templates is invalid field in spec if workflow referred WorkflowTemplate reference" (`WorkflowTemplateRefFields` in `workflow/validate/validate.go`).
5. The controller labels the Workflow `workflows.argoproj.io/workflow-template: <name>` or `workflows.argoproj.io/cluster-workflow-template: <name>` (`setWfTemplateLabel`; listed as new in v4.1 in `docs/new-features.md`), which makes "all runs of template X" a label query.

Validation differs for templates. `argo template create` and `argo template lint` go through the Argo Server, which runs `validate.WorkflowTemplate` (`server/workflowtemplate/workflow_template_server.go`). It allows workflow arguments without values, because the submitter supplies them, and allows `{{workflow.parameters...}}` references the template does not declare (`resolveAllVariables` with `workflowTemplateValidation`). `kubectl apply` and Argo CD only get the CRD schema check; the semantic validation then happens when a Workflow uses the template.

> [!info] Template referencing restrictions
> An administrator can set `workflowRestrictions.templateReferencing: Strict` (only Workflows with `workflowTemplateRef` run) or `Secure` (Strict, plus the Workflow errors if the referenced template changes during the run) in the controller ConfigMap. Under either mode a submitter may only set an allow-list of fields on top of the template (`arguments`, `entrypoint`, `suspend`, `shutdown`, `activeDeadlineSeconds`, `priority`, `ttlStrategy`, `podGC`, `volumeClaimGC`, `archiveLogs`, `workflowMetadata`, `workflowTemplateRef`, `metrics`, `artifactGC`), so they cannot override the template's service account, security context or volumes (`ValidateUserOverrides`, `SanitizeUserWorkflowSpec` in `workflow/util/merge.go`, `docs/workflow-restrictions.md`). v4.1 adds `WORKFLOW_USER_OVERRIDE_ALLOWLIST` to extend the list. [[08 - Synchronization, Parallelism and Workflow Restrictions]] covers restrictions in full.

## ClusterWorkflowTemplates

A ClusterWorkflowTemplate is referenced with `clusterScope: true`, either in `templateRef` or in `workflowTemplateRef` (`docs/cluster-workflow-templates.md`). Points that matter in practice:

- **The controller needs cluster RBAC for them.** At start-up the controller checks whether it can access ClusterWorkflowTemplates and starts an informer only if it can; otherwise it logs "Controller doesn't have RBAC access for ClusterWorkflowTemplates" (`createClusterWorkflowTemplateInformer` in `workflow/controller/controller.go`). A Workflow that then uses `workflowTemplateRef` with `clusterScope: true` errors with "cannot get resource clusterWorkflowTemplate at cluster scope" (`fetchWorkflowSpec`). Namespace-scoped installations usually lack this access.
- **Referencing is not access-controlled per tenant.** The controller resolves the reference from its own cache, so a workflow in any namespace can reference any ClusterWorkflowTemplate. Kubernetes RBAC controls who can create, update and delete ClusterWorkflowTemplates, not who can use them.
- **They run as the caller.** The pods of a borrowed template are created in the calling workflow's namespace, with that workflow's service account unless the template sets its own `serviceAccountName`, and with that namespace's Secrets and artifact repository.
- **v4.1 UI.** The Submit panel can now set the target namespace when submitting a ClusterWorkflowTemplate (`docs/new-features.md`).

> [!danger] A ClusterWorkflowTemplate is code that every namespace runs
> Whoever can update a ClusterWorkflowTemplate changes what runs inside every namespace that references it, with each namespace's service account and Secrets. Treat `update` on `clusterworkflowtemplates` as cluster-admin-equivalent for the tenants that use them, manage them through Git with review (Argo CD works well), pin images by digest, and avoid templates that take a command or image as a parameter. The same applies within a namespace to `update` on `workflowtemplates`. [[07 - Threat Model - Argo Workflows]] develops this.

## CronWorkflows

A CronWorkflow wraps a `workflowSpec` (the same type as `Workflow.spec`) with cron options, modelled on Kubernetes CronJobs (`docs/cron-workflows.md`, `CronWorkflowSpec` in `pkg/apis/workflow/v1alpha1/cron_workflow_types.go`):

| Field | Default | Meaning |
|---|---|---|
| `schedules` | required, at least one | List of cron expressions. Each must match the CRD pattern: five fields, or `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`, or `@every <duration>` |
| `timezone` | the controller's local time | IANA time zone name. Implemented by prefixing each schedule with `CRON_TZ=<zone> ` (`withTimezone`) |
| `concurrencyPolicy` | `Allow` | `Allow`, `Forbid` (skip a run while one is active) or `Replace` (stop active runs, then start) |
| `startingDeadlineSeconds` | unset (docs: `0`) | How late a missed run may still start after a controller outage |
| `successfulJobsHistoryLimit` | 3 | Finished successful workflows to keep |
| `failedJobsHistoryLimit` | 1 | Finished failed workflows to keep |
| `suspend` | `false` | Stop scheduling |
| `when` | none | Expression evaluated at each schedule hit; run only if true (v3.6+) |
| `stopStrategy.expression` | none | expr expression; when true, the CronWorkflow stops for good (v3.6+) |
| `workflowMetadata` | none | Labels, annotations and finalizers for the created Workflows |
| `workflowSpec` | required | The Workflow spec, often just a `workflowTemplateRef` |

> [!warning] v4.0 removed `schedule`
> The single-valued `spec.schedule` field, deprecated in v3.6, is removed in v4.0; use `schedules: ["30 1 * * *"]` (`docs/upgrading.md`, `docs/deprecations.md`). `argo convert` rewrites old manifests. If you upgrade from v3 with CronWorkflows in Git, convert them before syncing.

### How a run is created

The cron controller runs inside the workflow controller (`workflow/cron/controller.go`). It keeps one entry per schedule in a `robfig/cron/v3` scheduler (`cronFacade` in `cron_facade.go`); when an entry fires, `cronWfOperationCtx.run` in `workflow/cron/operator.go` does, in order:

```mermaid
sequenceDiagram
    participant S as "robfig/cron scheduler"
    participant O as "cronWfOperationCtx.run"
    participant K as "Kubernetes API"
    S->>O: "Schedule fired, scheduled time T"
    O->>O: "validateCronWorkflow (SpecError condition on failure)"
    O->>O: "checkStopingCondition: stopStrategy.expression"
    O->>O: "enforceRuntimePolicy: suspend, Stopped phase, when, concurrencyPolicy"
    O->>K: "Create Workflow named <cron>-<unix seconds of T>"
    K-->>O: "AlreadyExists is ignored (duplicate submission)"
    O->>K: "Patch CronWorkflow status: active, lastScheduledTime, conditions"
```

- **Name.** The Workflow is named `<cronworkflow name>-<Unix seconds of the scheduled time>` (`getChildWorkflowName`), so a second attempt for the same scheduled time hits `AlreadyExists` and is silently skipped. This is why CronWorkflow names are limited to 52 characters, leaving room for the timestamp within Kubernetes' 63 (`validate.CronWorkflow`). The docs' example name `test-cron-wf-tj6fe` is what `argo submit --from cronwf/test-cron-wf` produces, which uses `generateName` instead (`ConvertCronWorkflowToWorkflow` in `workflow/common/convert.go`).
- **Metadata.** The Workflow gets the label `workflows.argoproj.io/cron-workflow: <name>`, the annotation `workflows.argoproj.io/scheduled-time: <T in RFC 3339>` (which becomes `{{workflow.scheduledTime}}`), the `workflowMetadata` labels and annotations, an owner reference to the CronWorkflow, and the creator labels (`workflows.argoproj.io/creator` and friends). Other labels of the CronWorkflow are not copied (`ConvertCronWorkflowToWorkflowWithProperties`, `toWorkflow`).
- **Submission** goes through the same `SubmitWorkflow` path as the CLI, with the controller's `workflowDefaults`. A failure sets the condition `SubmissionError` and also increments `status.failed` (`reportCronWorkflowError`).
- **Bookkeeping.** Every `CRON_SYNC_PERIOD` (default `10s`) `syncAll` deletes the oldest finished Workflows beyond the history limits (`enforceHistoryLimit`, sorted by finish time) and moves finished Workflows out of `status.active`, counting them into `status.succeeded` or `status.failed` (`reconcileActiveWfs`). `Error` counts as failed.

### Missed runs and schedule changes

When the controller processes a CronWorkflow (on start-up, and whenever the object changes), `runOutstandingWorkflows` checks for a missed run (`shouldOutstandingWorkflowsBeRun`):

- Only if the CronWorkflow has run before (`status.lastScheduledTime` set) and `startingDeadlineSeconds` is set.
- For each schedule it walks forward from the last scheduled time and finds the **latest** missed time. If now is still within `startingDeadlineSeconds` of it, it runs that one; at most one catch-up run happens, as the docs say.
- Not after a schedule change: the controller records the schedules it last used in the annotation `cronworkflows.argoproj.io/last-used-schedule`, and a mismatch means "just updated", which skips catch-up.

### `when` and `stopStrategy`

`when` is evaluated on every schedule hit (`evalWhen` in `operator.go`). Its `{{...}}` tags are substituted from the CronWorkflow variables, with expression tags evaluated in expr; the resulting string is then evaluated with govaluate, as for a step's `when` ([[04 - Parameters, Variables and Expressions]]). The docs use it to run exactly once a day across daylight-saving changes:

```yaml
# not-validated: fragment of a CronWorkflow spec, quoted from docs/cron-workflows.md
schedules:
  - 30 2 * * *
  - 0 3 * * *
when: "{{= cronworkflow.lastScheduledTime == nil || (now() - cronworkflow.lastScheduledTime).Seconds() > 3600 }}"
```

`stopStrategy.expression` is plain expr over `cronworkflow.failed`, `cronworkflow.succeeded` and the other `cronworkflow.*` variables (`checkStopingCondition`). When it becomes true, the CronWorkflow's `status.phase` becomes `Stopped` and it gets the label `cronworkflows.argoproj.io/completed: "true"`; from then on the informer's event filter ignores it (`isCompleted` in `controller.go`) and `enforceRuntimePolicy` skips any CronWorkflow in the `Stopped` phase. Because a run may already be in flight when the condition becomes true, the docs recommend `>=` rather than `==`. Backfilled and failed-to-submit runs also count.

> [!question] Verify: CronWorkflow label and annotation variables
> Reading `expressionEnv` at v4.1.7, `cronworkflow.annotations` is populated from the CronWorkflow's **labels**, not its annotations, and the `.json` forms are passed as byte slices rather than strings. In `when`, the flat keys are also expanded into nested maps by `env.GetFuncMap`, which drops `cronworkflow.labels` because the more specific `cronworkflow.labels.json` exists (`removeConflicts` in `util/expand/expand.go`). The docs list `cronworkflow.labels.<NAME>` and `cronworkflow.annotations.<NAME>` as available. Until you have tested them on your version, base `when` and `stopStrategy` on `cronworkflow.name`, `namespace`, `failed`, `succeeded` and `lastScheduledTime`.

### Daylight saving

With `timezone` set, schedules follow local time, so a schedule inside the skipped hour does not run on the day clocks go forward, and one inside the repeated hour runs twice on the day they go back. `docs/cron-workflows.md` shows tables for `America/Los_Angeles` and the `when` patterns above to get exactly one run per day.

## Backfill

`argo cron backfill` creates the runs a CronWorkflow would have made between two times (`docs/cron-backfill.md`, `cmd/argo/commands/cron/backfill.go`). Its own help text calls it "create a cron backfill(new alpha feature)", so treat it as **Alpha**. Flags and defaults (`docs/cli/argo_cron_backfill.md`): `--start` (required), `--end` (default now), `--argname` (default `cronScheduleTime`), `--format` (default `Mon, 02 Jan 2006 15:04:05 MST`), `--name` (default five random characters), `--parallel`, `--maxworkflowcount` (default 1000).

How it works, from the code:

1. It reads the CronWorkflow and parses its schedule with `cron.ParseStandard`. Multiple `schedules` are joined with commas and fail to parse, `spec.timezone` is ignored (the zone of `--start` is used), `when` is not evaluated, and `suspend` is ignored.
2. It builds one Workflow manifest from `spec.workflowSpec` with `ConvertCronWorkflowToWorkflow`, named `<cron>-backfill-<name>-…`, and adds the parameter `--argname` with the value `{{inputs.parameters.backfillscheduletime}}`. Without `--parallel` it sets `priority` to the maximum `int32` and replaces `synchronization` with a mutex named after `--name`, so runs go one at a time, not necessarily in date order.
3. It lists the scheduled times after `--start` up to and including `--end` (a time exactly at `--start` is excluded), formatted with Go's default time format.
4. It creates a **backfill workflow** `backfill-wf-<random>`, labelled `workflows.argoproj.io/backfill: <cron>`, whose single step loops over the times and runs a resource template that creates each Workflow with `successCondition: status.phase == Succeeded`. More than `--maxworkflowcount` times are split over several backfill workflows.

Consequences the docs spell out:

- The CronWorkflow's `workflowSpec` is pasted into a resource manifest, so it must not reference `{{inputs...}}`, `{{steps...}}`, `{{tasks...}}`, `{{item}}` or `{{workflow.parameters...}}`: the backfill workflow's validator would try to resolve them. Put the real templates in a WorkflowTemplate and make `workflowSpec` a `workflowTemplateRef`. Declare the date parameter with a default in the WorkflowTemplate's `spec.arguments`, not in the CronWorkflow.
- `{{workflow.scheduledTime}}` in a backfilled run is the time the command ran; read the date from the parameter.
- Backfilled Workflows carry the cron label and owner reference, so they count towards history limits, `concurrencyPolicy`, `cronworkflow.succeeded`/`failed` and `stopStrategy`, and are deleted with the CronWorkflow.
- If one backfilled run fails, its step waits for as long as the failed Workflow exists, which with `failedJobsHistoryLimit: 1` can be forever; `argo stop` the backfill workflow.
- The backfill workflow runs with the namespace's default service account (or the one from the workflow defaults), which needs permission to create and get workflows.

The alternative in the docs is your own backfill Workflow that loops with `withSequence` and either creates Workflows from the WorkflowTemplate with a resource template or calls it with `templateRef` (`examples/cron-backfill.yaml`). Use it when the CronWorkflow has several schedules, or when backfilled runs must not count as the CronWorkflow's runs.

## Example

Ravi publishes a cluster-wide image scan. Asha's team keeps its nightly report as a WorkflowTemplate in Git, uses the platform scan through `templateRef`, and schedules it with a CronWorkflow that never overlaps, catches up within ten minutes after an outage, and can be backfilled.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ClusterWorkflowTemplate
metadata:
  name: platform-security
spec:
  templates:
    - name: scan-image
      inputs:
        parameters:
          - name: image
      container:
        image: registry.example.com/platform/scanner@sha256:4f1c0e8a9b2d3c4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789
        args: ["scan", "--fail-on", "critical"]
        env:
          - name: IMAGE
            value: "{{inputs.parameters.image}}"
---
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: nightly-report
  namespace: ci
spec:
  entrypoint: main
  serviceAccountName: report-runner
  podMetadata:
    labels:
      team: shop
  arguments:
    parameters:
      - name: date
        value: today
  templates:
    - name: main
      inputs:
        parameters:
          - name: date
      steps:
        - - name: scan
            templateRef:
              name: platform-security
              template: scan-image
              clusterScope: true
            arguments:
              parameters:
                - name: image
                  value: registry.example.com/shop/report:1.4.2
        - - name: report
            template: build-report
            arguments:
              parameters:
                - name: date
                  value: "{{inputs.parameters.date}}"
    - name: build-report
      inputs:
        parameters:
          - name: date
      script:
        image: alpine:3.20
        command: [sh]
        env:
          - name: REPORT_DATE
            value: "{{inputs.parameters.date}}"
        source: |
          if [ "$REPORT_DATE" = today ]; then REPORT_DATE=$(date -u +%F); fi
          echo "building report for $REPORT_DATE"
---
apiVersion: argoproj.io/v1alpha1
kind: CronWorkflow
metadata:
  name: nightly-report
  namespace: ci
spec:
  schedules:
    - "0 2 * * *"
  timezone: Europe/London
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 600
  successfulJobsHistoryLimit: 7
  failedJobsHistoryLimit: 3
  stopStrategy:
    expression: "cronworkflow.failed >= 5"
  workflowMetadata:
    labels:
      app: nightly-report
  workflowSpec:
    workflowTemplateRef:
      name: nightly-report
```

What happens:

1. At 02:00 London time the scheduler fires. The controller validates the CronWorkflow (including resolving the WorkflowTemplate and the ClusterWorkflowTemplate), checks `stopStrategy`, and, because no run is active, creates `nightly-report-<unix seconds>` with `workflowTemplateRef: nightly-report`.
2. On the Workflow's first reconcile the controller merges the Workflow spec (just the ref) over the WorkflowTemplate spec over the workflow defaults, stores the result in `status.storedWorkflowSpec`, and labels the Workflow `workflows.argoproj.io/workflow-template: nightly-report`. `date` is `today` from the template's arguments.
3. Step `scan` resolves `platform-security`/`scan-image` from the cluster scope and stores a copy in `status.storedTemplates`. The pod runs in `ci` as `report-runner` (the WorkflowTemplate's `serviceAccountName`, which applies to the whole merged spec) with the label `team: shop` from `podMetadata`.
4. If last night's run is still going at 02:00, `Forbid` skips tonight and increments `cronworkflows_concurrencypolicy_triggered`. If the controller was down from 01:55 to 02:05, it creates the 02:00 run on start-up because 02:05 is within 600 seconds of it.
5. After the fifth failed run (counting submission errors), `stopStrategy` stops the CronWorkflow and labels it completed.
6. To re-run three past nights: `argo cron backfill nightly-report -n ci --argname date --start "Mon, 23 Nov 2026 00:00:00 UTC" --end "Thu, 26 Nov 2026 00:00:00 UTC"`. Each created Workflow gets `date` set to a value such as `2026-11-23 02:00:00 +0000 UTC`, which the script receives as `REPORT_DATE`. The times are computed in UTC because `--start` is in UTC, not in `Europe/London`.

> [!info] Built from
> `docs/workflow-templates.md`, `docs/cluster-workflow-templates.md`, `docs/cron-workflows.md`, `docs/cron-backfill.md` and `docs/workflow-restrictions.md` in `argo-workflows` at v4.1.7, with merge order, naming, catch-up and backfill behaviour checked against `workflow/util/merge.go`, `workflow/controller/operator.go`, `workflow/cron/operator.go` and `cmd/argo/commands/cron/backfill.go`. All three resources were validated against the v4.1.7 full CRDs; the scanner image digest is illustrative.

## Under the hood

**WorkflowTemplate by `workflowTemplateRef`**, in the order the code runs (`argo-workflows` at v4.1.7):

1. `setExecWorkflow` (`operator.go`): if the Workflow has `workflowTemplateRef` and the controller is in reference mode, `ValidateUserOverrides` rejects non-allow-listed fields. `setStoredWfSpec` then fetches the template once (`fetchWorkflowSpec`, from `wftmplInformer` or `cwftmplInformer`, counting `workflowtemplate_triggered_total`), joins metadata with the defaults (`JoinWorkflowMetaData`), and merges specs with `JoinWorkflowSpec` (strategic merge via `MergeTo`, then argument and artifact priority fix-ups). In Secure mode it re-fetches on every reconcile and errors if the merge differs: "WorkflowSpec may not change during execution when the controller is set `templateReferencing: Secure`".
2. `woc.execWf` becomes a Workflow whose spec is `status.storedWorkflowSpec`; `setWfTemplateLabel` adds the template label. Validation, global parameters and execution then proceed exactly as for an inline Workflow ([[04 - Parameters, Variables and Expressions]]).

**Template by `templateRef`:** when a step or task is executed, `TemplateContext.ResolveTemplate` (`workflow/templateresolution/context.go`) looks for a stored copy with `GetStoredTemplate`; if none, `GetTemplate` → `GetTemplateFromRef` reads the WorkflowTemplate or ClusterWorkflowTemplate, picks the template by name, adds `podMetadata`, and `SetStoredTemplate` and `SetStoredInlineTemplate` record it. `WithTemplateHolder` switches the context to the referenced resource so nested references resolve there.

**CronWorkflow:**

1. `Controller.Run` (`workflow/cron/controller.go`) starts the informer (filtering out completed CronWorkflows and those of other controller instance IDs), the worker, and `syncAll` every `CRON_SYNC_PERIOD`.
2. `processNextCronItem`, on each add or update: validate, `runOutstandingWorkflows` (catch-up), then remove and re-add one scheduler entry per schedule with `cronFacade.AddJob`. The returned function reports the most recent `Prev` time of all entries as the scheduled time.
3. On a scheduler tick: `cronWfOperationCtx.Run` → `run`: record the schedule annotation if it changed, `validateCronWorkflow`, `checkStopingCondition`, `enforceRuntimePolicy` (suspend, `Stopped`, `evalWhen`, `concurrencyPolicy` with `terminateOutstandingWorkflows` for Replace), `CronWfTrigger` metric, `ConvertCronWorkflowToWorkflowWithProperties`, `util.SubmitWorkflow`, then `persistUpdate` patches status, annotations and labels with a JSON merge patch.
4. `syncAll` → `syncCronWorkflow`: `enforceHistoryLimit` and `reconcileActiveWfs` for each CronWorkflow, using Workflows grouped by their controller owner reference (`groupWorkflows`).

**Backfill:** `backfillCronWorkflow` and `CreateMonitorWf` in `cmd/argo/commands/cron/backfill.go` run in the CLI and talk to the Argo Server API; nothing in the controller is backfill-specific apart from the label constant `LabelKeyCronWorkflowBackfill` in `workflow/common/common.go`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| CronWorkflow rejected or `SpecError` after upgrading to v4 | `spec.schedule` (singular) removed in v4.0 | `argo convert`, or rename to `schedules: [...]` |
| "cron workflow name … must not be more than 52 characters long" | Room is kept for the `-<unix seconds>` suffix | Shorten the name |
| Workflow errors: "Templates is invalid field in spec if workflow referred WorkflowTemplate reference" | Both `workflowTemplateRef` and `templates` set | Move templates into the WorkflowTemplate |
| Node fails: "template X not found in workflow template Y" or "workflow template Y not found" | Typo, wrong namespace, or missing `clusterScope: true` | Fix the ref; WorkflowTemplates must be in the workflow's namespace |
| "cannot get resource clusterWorkflowTemplate at cluster scope" | Controller has no RBAC for ClusterWorkflowTemplates (common in namespaced installs) | Grant it, or use namespaced WorkflowTemplates |
| Borrowed template cannot find a volume or uses the wrong service account | `templateRef` copies only the template, not the WorkflowTemplate's spec | Define volumes and service account in the calling workflow, or use `workflowTemplateRef` |
| Edited the WorkflowTemplate, running workflow unchanged | Spec and templates are frozen in `status.storedWorkflowSpec` and `status.storedTemplates` | Expected; resubmit. In Secure mode the running workflow errors instead |
| Submitter's `serviceAccountName` override rejected: "fields [...] are not permitted when using workflowTemplateRef with templateReferencing restriction" | Strict or Secure mode | Set it in the template, or extend `WORKFLOW_USER_OVERRIDE_ALLOWLIST` deliberately |
| CronWorkflow never fires | `suspend: true`, `status.phase: Stopped` (label `cronworkflows.argoproj.io/completed`), `when` false, or `SpecError` | `argo cron get`; check conditions and phase. `argo cron resume` only clears `spec.suspend`, so a `Stopped` CronWorkflow stays stopped: fix the expression and recreate it |
| Runs at the wrong hour | No `timezone` (controller local time) or DST | Set `timezone`; use the `when` patterns for DST |
| Missed run after an outage not executed | `startingDeadlineSeconds` unset or too small, first ever run, or schedule just changed | Set `startingDeadlineSeconds`; only the latest missed run is caught up |
| Runs skipped every night | `Forbid` with a run that never finishes | Add `activeDeadlineSeconds` to the workflow; watch `cronworkflows_concurrencypolicy_triggered` |
| `SubmissionError` condition, `status.failed` increasing | Workflow submission fails (validation, quota, admission webhook) | Read the condition message; submission errors also feed `stopStrategy` |
| Old runs disappear | History limits (3 successful, 1 failed by default), backfills included | Raise the limits; archive workflows ([[11 - Scaling and Operating Argo Workflows]]) |
| Backfill fails validation | `workflowSpec` uses inputs, steps, tasks, item or workflow-parameter variables, or the CronWorkflow has several schedules | Use `workflowTemplateRef`; backfill multi-schedule crons with your own workflow |
| Backfill never finishes | A backfilled run failed and its step waits while the failed Workflow exists | `argo stop` the backfill workflow; fix and re-run for the failed dates |
| Backfilled runs use the wrong dates | `spec.timezone` ignored; `--start` zone used; non-UTC abbreviations parsed as `+0000` | Give `--start` in the intended zone with an offset layout via `--format` |

## Debugging

- `argo template lint <file>` and `argo cluster-template lint <file>` validate templates the way the Argo Server does; `argo cron lint <file>` validates a CronWorkflow including its referenced templates.
- `argo template get <name> -n ci`, `argo cluster-template list`, `kubectl get wftmpl,cwft -A`.
- On a Workflow: `status.storedWorkflowSpec` (the merged spec actually run), `status.storedTemplates` (copies of borrowed templates), and the labels `workflows.argoproj.io/workflow-template` or `cluster-workflow-template`. `argo list -l workflows.argoproj.io/workflow-template=nightly-report` lists all runs of a template.
- `argo cron get nightly-report -n ci` shows schedules, `LastScheduledTime`, `NextScheduledTime` (the docs note it assumes the controller uses UTC) and active workflows; `kubectl get cwf nightly-report -n ci -o yaml` shows `status.conditions` (`SpecError`, `SubmissionError`), `status.phase`, `succeeded`, `failed`, and the `last-used-schedule` annotation.
- `argo cron suspend` and `argo cron resume` toggle `spec.suspend`; `argo submit --from cronwf/nightly-report` runs it once now (with `generateName`, scheduled time = now); `--scheduled-time` on `argo submit` overrides `workflow.scheduledTime`.
- `argo list -l workflows.argoproj.io/cron-workflow=nightly-report` lists its runs; `argo list -l workflows.argoproj.io/backfill=nightly-report` lists backfill workflows.
- Controller log lines (`workflow/cron/`): "CronWorkflow added", "Running", "CronWorkflow suspended, skipping execution", "CronWorkflow is marked as stopped since it achieved the stopping condition", "'ConcurrencyPolicy: Forbid' and has an active Workflow so it was not run", "'ConcurrencyPolicy: Replace' and has active Workflows", "missed an execution and is within StartingDeadline", "Deleted Workflow due to CronWorkflow history limit"; and "Controller doesn't have RBAC access for ClusterWorkflowTemplates" at start-up.
- Metrics (`docs/metrics.md`): `cronworkflows_triggered_total{name,namespace}`, `cronworkflows_concurrencypolicy_triggered{name,namespace,concurrency_policy}`, `error_count{cause="CronWorkflowSubmissionError"|"CronWorkflowSpecError"}`, `workflowtemplate_triggered_total{name,namespace,cluster_scope,phase}`, `workflowtemplate_runtime`, and `deprecated_feature` for anything still using removed syntax.

## When to use what

| Situation | Use | Why |
|---|---|---|
| A step several workflows share in one namespace | WorkflowTemplate + `templateRef` | One definition; callers keep their own spec |
| A whole pipeline others submit with different arguments | WorkflowTemplate + `workflowTemplateRef` (`argo submit --from`) | Callers pass only arguments; the spec is fixed |
| Platform-wide steps (scan, notify, sign) | ClusterWorkflowTemplate | One copy for all namespaces; mind the trust it implies |
| Tenants must not change service accounts, volumes or security context | `workflowTemplateRef` plus `templateReferencing: Strict` or `Secure` | Allow-list of overridable fields |
| A recurring job | CronWorkflow whose `workflowSpec` is a `workflowTemplateRef` | Scheduling separate from logic; backfill-friendly |
| Never overlap with itself | `concurrencyPolicy: Forbid` plus `activeDeadlineSeconds` | Skips rather than stacks; the deadline stops a stuck run from blocking forever |
| Survive controller restarts | `startingDeadlineSeconds` | Catches up the latest missed run |
| Run N times then stop, or stop after repeated failures | `stopStrategy.expression` | Built in, survives restarts (state in status) |
| Re-run past dates, single schedule | `argo cron backfill` (Alpha) | Generates the runs and serialises them |
| Re-run past dates, several schedules or independent of the cron | Your own Workflow with `withSequence` | Full control; runs do not count as the cron's |
| Event-triggered rather than time-triggered | Argo Events ([[01 - Event-Driven Architecture with Argo Events]]) | A Sensor submits a WorkflowTemplate on an event |

## Sources

- `argo-workflows` `workflow/templateresolution/context.go` at v4.1.7: `GetTemplateFromRef`, `GetTemplate`, `ResolveTemplate`, `resolveTemplateImpl`, `WithTemplateHolder`, `addPodMetadata`
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `setExecWorkflow`, `setStoredWfSpec`, `needsStoredWfSpecUpdate`, `fetchWorkflowSpec`, `setWfTemplateLabel`
- `argo-workflows` `workflow/controller/controller.go` at v4.1.7: `createClusterWorkflowTemplateInformer`
- `argo-workflows` `workflow/util/merge.go` at v4.1.7: `allowedUserOverrideFields`, `ConfigureUserOverrideAllowlistFromEnv`, `ValidateUserOverrides`, `SanitizeUserWorkflowSpec`, `MergeTo`, `JoinWorkflowMetaData`, `JoinWorkflowSpec`
- `argo-workflows` `workflow/util/workflow_name.go` at v4.1.7: `GenerateBackfillWorkflowPrefix`
- `argo-workflows` `workflow/common/convert.go` and `common.go` at v4.1.7: `ConvertCronWorkflowToWorkflow`, `ConvertCronWorkflowToWorkflowWithProperties`, `NewWorkflowFromWorkflowTemplate`, `toWorkflow`, `labelsToPropagate`, `LabelKeyCronWorkflow`, `LabelKeyWorkflowTemplate`, `LabelKeyClusterWorkflowTemplate`, `LabelKeyCronWorkflowBackfill`, `LabelKeyCronWorkflowCompleted`, `AnnotationKeyCronWfScheduledTime`
- `argo-workflows` `workflow/validate/validate.go` at v4.1.7: `Workflow`, `WorkflowTemplateRefFields`, `WorkflowTemplate`, `ClusterWorkflowTemplate`, `CronWorkflow`
- `argo-workflows` `server/workflowtemplate/workflow_template_server.go`, `server/clusterworkflowtemplate/cluster_workflow_template_server.go`, `server/cronworkflow/cron_workflow_server.go` at v4.1.7: server-side validation calls
- `argo-workflows` `pkg/apis/workflow/v1alpha1/cron_workflow_types.go` at v4.1.7: `CronWorkflowSpec`, `StopStrategy`, `CronWorkflowStatus`, `annotationKeyLatestSchedule`, `IsUsingNewSchedule`, `GetSchedulesWithTimezone`, `withTimezone`, `ConditionTypeSubmissionError`
- `argo-workflows` `workflow/cron/controller.go`, `operator.go`, `cron_facade.go` at v4.1.7: `cronSyncPeriod`, `processNextCronItem`, `isCompleted`, `syncAll`, `syncCronWorkflow`, `groupWorkflows`, `run`, `evalWhen`, `shouldExecute`, `enforceRuntimePolicy`, `terminateOutstandingWorkflows`, `runOutstandingWorkflows`, `shouldOutstandingWorkflowsBeRun`, `reconcileActiveWfs`, `enforceHistoryLimit`, `reportCronWorkflowError`, `expressionEnv`, `checkStopingCondition`, `setAsCompleted`, `getChildWorkflowName`, `cronFacade.AddJob`
- `argo-workflows` `cmd/argo/commands/cron/backfill.go` at v4.1.7: `NewBackfillCommand`, `backfillCronWorkflow`, `CreateMonitorWf`
- `argo-workflows` `docs/workflow-templates.md`, `docs/cluster-workflow-templates.md`, `docs/cron-workflows.md`, `docs/cron-backfill.md`, `docs/workflow-restrictions.md`, `docs/upgrading.md`, `docs/deprecations.md`, `docs/new-features.md`, `docs/metrics.md`, `docs/variables.md`, `docs/cli/argo_cron_backfill.md` at v4.1.7
- `argo-workflows` `examples/cron-backfill.yaml` at v4.1.7
- robfig/cron v3 expression format: https://pkg.go.dev/github.com/robfig/cron#hdr-CRON_Expression_Format (read 2026-11-30)

## Key takeaways

- A template is a step definition; a WorkflowTemplate is a stored WorkflowSpec. `templateRef` borrows one template (and only the template); `workflowTemplateRef` runs the whole spec.
- With `workflowTemplateRef`, the Workflow's own fields win over the template's, which win over the controller defaults; the merged spec is frozen in `status.storedWorkflowSpec`, and borrowed templates in `status.storedTemplates`.
- ClusterWorkflowTemplates need controller cluster RBAC, can be referenced from any namespace, and run with the caller's identity: guard who can edit them.
- CronWorkflows at v4 use `schedules` (list); runs are named `<cron>-<unix seconds>`, so duplicates are impossible, and catch-up runs only the latest missed time within `startingDeadlineSeconds`.
- `concurrencyPolicy`, history limits (3 and 1), `when` (govaluate after substitution) and `stopStrategy` (expr) shape what runs; backfills and submission errors count too.
- `argo cron backfill` is Alpha: single schedule only, ignores `timezone`, `when` and `suspend`, needs a `workflowTemplateRef`-based spec, and can wait forever on a failed run.

## Common misconceptions

- **"Editing a WorkflowTemplate fixes the workflows that are running."** They run a frozen copy; only new workflows see the change (and Secure mode errors the running ones).
- **"`templateRef` brings the WorkflowTemplate's volumes and service account."** Only the template and `podMetadata` come along.
- **"Only namespaces I grant can use my ClusterWorkflowTemplate."** Any workflow can reference it; RBAC only protects editing it.
- **"`startingDeadlineSeconds` replays every missed run."** At most one, the latest, and only for a CronWorkflow that has run before and whose schedule did not just change.
- **"CronWorkflow runs get random suffixes like other generated workflows."** Scheduled runs are named after the Unix time of their schedule; only manual `--from cronwf/...` submissions use `generateName`.
- **"`timezone` also applies to backfills."** The backfill command ignores it and uses the zone of `--start`.
- **"`schedule:` still works with a deprecation warning."** It was removed in v4.0.

## Self-check questions

1. A Workflow sets `serviceAccountName: fast` and references a WorkflowTemplate with `serviceAccountName: safe`. The controller's `workflowDefaults` set `serviceAccountName: default-sa`. Which one runs, and under which controller setting would the Workflow be rejected instead?
2. A borrowed template (`templateRef`) mounts a volume `cache` defined in its WorkflowTemplate's `spec.volumes`. Why does the pod fail, and what are two fixes?
3. Why are CronWorkflow names limited to 52 characters?
4. The controller was down from 01:50 to 03:10 for a CronWorkflow with schedules every 30 minutes and `startingDeadlineSeconds: 900`. Which runs happen when it starts?
5. With `concurrencyPolicy: Forbid`, a backfill is running. What happens at the next scheduled time, and why?
6. A team runs `argo cron backfill` for a CronWorkflow whose `workflowSpec.templates` uses `{{inputs.parameters.date}}`. What fails, and what should they change?
7. A CronWorkflow runs every minute, its workflows take 90 seconds, and `stopStrategy.expression` is `cronworkflow.succeeded >= 1`. How many successful runs will it end up with, and why do the docs prefer `>=` over `==`?

> [!success]- Answers
> 1. `fast`: `JoinWorkflowSpec` gives the Workflow's own spec priority over the template, and the template over the defaults. Under `templateReferencing: Strict` or `Secure`, `serviceAccountName` is not on the allow-list, so `ValidateUserOverrides` rejects the Workflow.
> 2. `GetTemplateFromRef` copies only the template (plus `podMetadata`), not the WorkflowTemplate's `spec.volumes`, so the calling workflow has no volume `cache`. Define the volume in the calling workflow's spec, or run the WorkflowTemplate as a whole with `workflowTemplateRef`.
> 3. Scheduled runs are named `<name>-<Unix seconds>`; the suffix is 11 characters including the hyphen, and Kubernetes names in this context are limited to 63.
> 4. One run. `shouldOutstandingWorkflowsBeRun` walks forward to the latest missed time, 03:00, and starts it because 03:10 is within 900 seconds; earlier missed runs are not replayed. Regular scheduling then resumes.
> 5. The scheduled run is skipped. Backfilled Workflows carry the cron label and owner reference, so `reconcileActiveWfs` puts them in `status.active` (within one `CRON_SYNC_PERIOD`), and `Forbid` skips while `status.active` is non-empty.
> 6. The backfill workflow pastes `workflowSpec` into a resource manifest, and its validator cannot resolve `{{inputs.parameters.date}}`. Move the templates into a WorkflowTemplate, reference it with `workflowTemplateRef`, and declare `date` with a default in the WorkflowTemplate's `spec.arguments`.
> 7. Two. When the first run succeeds and the condition becomes true, the next run has already been started a minute earlier; stopping prevents new runs but does not terminate the running one, which then also succeeds. Because counts can move past a value (completions after the stop, backfills and submission errors also count), the docs recommend `>=` so the condition stays true rather than matching a single value.

## Exercises

1. Read `JoinWorkflowSpec` and `MergeTo` in `workflow/util/merge.go`. Predict the merged `spec.arguments.parameters` when the Workflow sets `a: 1`, the template sets `a: 2, b: 3`, and the defaults set `b: 4, c: 5`. Check your answer against the priority loop.
2. Design the Git repository layout for a platform team that owns five ClusterWorkflowTemplates and twenty application teams that each own WorkflowTemplates and CronWorkflows, deployed by Argo CD. Who reviews what, which AppProjects allow which kinds, and how do you stop an application team from creating a ClusterWorkflowTemplate?
3. Write the `when` expression for a CronWorkflow that must run at 01:30 local time exactly once per day in `Europe/London`, and explain how it behaves on both DST change days.
4. Read `cmd/argo/commands/cron/backfill.go` and write down what happens when the number of scheduled times is an exact multiple of `--maxworkflowcount`.
5. Compare `argo cron backfill` with the `backfill-v1` and `backfill-v2` workflows in `examples/cron-backfill.yaml`: list three behaviours that differ (counting, concurrency, failure handling).

## What changed in your mental model?

Before: a WorkflowTemplate is a file you include, and a CronWorkflow is cron plus `argo submit`. After: a WorkflowTemplate is a live object the controller reads once per workflow and then freezes into the workflow's status; `templateRef` and `workflowTemplateRef` copy very different amounts of it; and the merge order decides who controls security-relevant fields unless restrictions say otherwise. A CronWorkflow is a small controller of its own with deterministic run names, a single-shot catch-up, history and counters in its status, and a backfill tool that lives entirely in the CLI. ClusterWorkflowTemplates are shared code that runs with every caller's identity.

## Can you explain this to a teammate?

A teammate changed a WorkflowTemplate to fix a bug and is surprised that tonight's long-running workflow still has the bug while a CronWorkflow run started an hour later does not. In two minutes, explain `status.storedWorkflowSpec`, when it is computed, and what Secure mode would have done instead.

## Red-team this design

> The platform team publishes a ClusterWorkflowTemplate `run-anything` with a template that takes `image` and `command` parameters and runs them, "so teams don't have to write YAML". Application namespaces run Workflows as a service account with permission to deploy to their namespace. Any developer can edit ClusterWorkflowTemplates "to fix typos quickly". Nightly CronWorkflows use `concurrencyPolicy: Allow` and no `activeDeadlineSeconds`. Teams backfill a month at a time with `argo cron backfill --parallel`.

What can go wrong?

> [!success]- Discussion
> - **`run-anything` is a remote-execution service:** anyone who can submit a workflow in any namespace runs any image and command with that namespace's service account and Secrets. Templates should encode the image and command; parameters should be data.
> - **Cluster-wide edit rights:** any developer can change what `run-anything` (and every other ClusterWorkflowTemplate) does in every namespace that references it, including adding steps that read Secrets. Restrict `update` on `clusterworkflowtemplates` to the platform team and deliver changes through reviewed Git.
> - **Referencing is not access-controlled:** even if edit rights were fixed, every namespace can reference every ClusterWorkflowTemplate, so a dangerous template is available to all tenants.
> - **`Allow` without deadlines:** a hanging nightly run never ends, and every night adds another, consuming quota and holding locks or databases. Use `Forbid` (or `Replace`) and `activeDeadlineSeconds`.
> - **`--parallel` month backfills:** thirty runs start at once, each in its own pod plus each backfill step's pod waiting, with no mutex; this can overwhelm downstream systems and the cluster, and failed runs keep backfill steps waiting until they are deleted. Backfill in smaller windows without `--parallel`, or with your own workflow that limits `parallelism`.

## Common interview and system-design question

*"How would you build a self-service pipeline platform on Argo Workflows for many teams?"* A strong answer separates reusable definitions from runs: platform-owned ClusterWorkflowTemplates for shared, security-relevant steps; team-owned WorkflowTemplates in team namespaces, delivered through Git and Argo CD; submission through `workflowTemplateRef` so users pass only arguments; and `templateReferencing: Strict` or `Secure` so submitters cannot override service accounts, volumes or security contexts. Scheduling uses CronWorkflows that reference WorkflowTemplates, with `Forbid`, deadlines, `startingDeadlineSeconds` and history limits, and backfills run as controlled workflows. Strong candidates mention that specs are frozen per run, that ClusterWorkflowTemplates are referenceable by every namespace and run with the caller's identity, the RBAC the controller needs, and the metrics to watch (`cronworkflows_triggered_total`, `cronworkflows_concurrencypolicy_triggered`, `error_count`, `workflowtemplate_triggered_total`).

## What to build next

Turn the build pipeline from [[05 - Artifacts and Artifact Repositories]] into a WorkflowTemplate with one ClusterWorkflowTemplate step, put both in a Git repository with an Argo CD Application per namespace, and add a CronWorkflow that runs it nightly. Then read [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]], which adds the resilience features a scheduled, unattended pipeline needs: retries, exit handlers that report failures, lifecycle hooks and memoized steps.

**Next:** [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]
