#argocd #app-controller #diff #sync

# How diffing works

> [!abstract] What you will learn
> - What question Argo CD's diff actually answers, and why "Git and the cluster are not byte-identical" is not that question.
> - How desired and live objects are paired, normalized and compared, step by step, from `CompareAppState` down to gitops-engine's `Diff`.
> - How the default client-side three-way diff uses `kubectl.kubernetes.io/last-applied-configuration`, what it detects and what it cannot detect.
> - How server-side diff works: a dry-run server-side apply, the `argocd-controller` field manager, and how webhook mutations are removed.
> - The built-in normalizations (Secrets, roles, endpoints, quantities, status) that keep common objects from looking out of sync.
> - How a per-resource diff becomes resource and application sync status, how the diff cache works, and how secrets are masked before anyone sees a diff.
> - How to read a diff in the UI and with `argocd app diff`, including the exit codes.

## The problem

Asha's `guestbook` Deployment in Git is 25 lines. The live Deployment in the `staging` cluster is 180 lines: the API server filled in defaults (`strategy`, `revisionHistoryLimit`, `terminationGracePeriodSeconds`, `dnsPolicy`), wrote `metadata.managedFields`, `uid`, `resourceVersion`, `generation` and `creationTimestamp`, and the Deployment controller wrote `status`. An autoscaler changes `spec.replicas` every few minutes, and a service mesh webhook injects a sidecar container.

If Argo CD compared these two documents literally, every application would be `OutOfSync` forever. If it ignored too much, real drift (someone running `kubectl edit` to change the image) would go unnoticed. Diffing is the part of Argo CD that decides, for every managed resource on every refresh, whether the difference between Git and the cluster *matters*. When it decides wrongly you get the two most common complaints about Argo CD: "it says OutOfSync but nothing is different" and "someone changed it by hand and Argo CD did not notice".

This chapter explains the decision. How to tune it (`ignoreDifferences`, `resource.customizations`, compare options) is the subject of [[03 - Diff Customization and ignoreDifferences]]. When the comparison runs is in [[01 - Refresh, Hard Refresh and Sync]] and [[12 - Reconciliation Timing and Webhooks]].

## The question a diff answers

Argo CD's diff does not ask "are these two objects equal?". It asks: **"If I applied the desired manifest now, would the live object change?"** The gitops-engine package says so in its first line: it compares Kubernetes resources "using the logic equivalent to `kubectl diff`" (`gitops-engine/pkg/diff/diff.go`, package comment).

Every diff produces two documents, stored per resource as `DiffResult`:

- **`NormalizedLive`**: the live object after normalization.
- **`PredictedLive`**: what the live object would look like after applying the desired manifest, also normalized.

The resource is **modified** exactly when those two serialised documents differ: `Modified: !bytes.Equal(liveBytes, predictedBytes)` in `buildDiffResult`. The UI's diff view shows these two documents side by side. That framing explains most behaviour:

- A field the API server defaulted (present live, absent in Git) does not change when you apply, so it is not a difference.
- A field Git sets to a different value would change, so it is a difference.
- A field someone added by hand that Git never mentioned does not change on a normal client-side apply, so in the default mode it is **not** a difference either. This surprises people; the three-way diff section explains when Argo CD does and does not see such changes.

## The pipeline

```mermaid
flowchart TD
    RS["Repo server: rendered manifests"] --> NT["NormalizeTargetObjects<br/>dedupe, set tracking label or annotation"]
    CC["Cluster cache: live objects"] --> GL["GetManagedLiveObjs<br/>convert live to target's apiVersion"]
    NT --> REC["sync.Reconcile<br/>pair by group, kind, namespace, name"]
    GL --> REC
    REC --> SD["argodiff.StateDiffs"]
    SD --> AI["resolvedIgnores<br/>spec.ignoreDifferences plus resource annotations"]
    SD --> PRE["preDiffNormalize<br/>tracking metadata, managedFieldsManagers"]
    PRE --> CACHE{"Diff cache usable<br/>and resourceVersion unchanged?"}
    CACHE -->|"yes"| OLD["Reuse cached NormalizedLive and PredictedLive"]
    CACHE -->|"no"| D["gitops-engine diff.Diff per pair"]
    D --> MODE{"Server-side diff?"}
    MODE -->|"no"| TW["remarshal, Normalize<br/>three-way diff with last-applied, else two-way"]
    MODE -->|"yes"| SS["dry-run server-side apply as argocd-controller<br/>remove webhook mutations, Normalize"]
    TW --> RES["DiffResult: Modified, NormalizedLive, PredictedLive"]
    SS --> RES
    OLD --> RES
    RES --> ST["Per-resource status, app sync status"]
    RES --> RED[("Redis: managed resources with secrets masked")]
```

### Step 1: desired objects

The repo server returns rendered manifests ([[04 - The Repo Server]]). `NormalizeTargetObjects` in `controller/state.go` removes duplicates (raising a `RepeatedResourceWarning` condition) and stamps each object with the application's tracking label or annotation ([[04 - Resource Tracking]]). Resources excluded by `resource.exclusions` are dropped with an `ExcludedResourceWarning`. Hooks are split off later, because they are not compared for sync status.

### Step 2: live objects and pairing

`GetManagedLiveObjs` in the cluster cache returns the live objects that belong to the application, plus any live object that has the same key as a desired object even if it lacks the tracking marker ([[06 - The Cluster Cache]]). Each live object is converted to the **apiVersion of the desired object** (`ConvertToVersion`, falling back to a `GET` at the desired version), so a Deployment written as `apps/v1` is compared with an `apps/v1` view of the live object.

`sync.Reconcile` in `gitops-engine/pkg/sync/reconcile.go` then pairs them by `ResourceKey`: group, kind, namespace and name, without the version. A desired object with no live partner becomes a pair `(desired, nil)`: missing. A live object with no desired partner becomes `(nil, live)`: extraneous, a candidate for pruning ([[07 - Automated Sync, Self-Heal and Prune]]). If the API server cannot say whether a kind is namespaced, both keys are tried "so we need to check for both in the live objects", to avoid treating an existing object as missing.

### Step 3: ignore rules and pre-diff normalization

`StateDiffs` in `util/argo/diff/diff.go` collects the ignore rules first: the Application's `spec.ignoreDifferences`, plus any `argocd.argoproj.io/ignore-differences` annotation found on the *desired* objects (`resolvedIgnores`). Then `preDiffNormalize`, on deep copies of each pair:

- **Tracking normalization** (`resourceTracking.Normalize` in `util/argo/resource_tracking.go`). With annotation-based tracking, if the live object carries the instance label but no tracking annotation (it was last synced under label tracking), the desired annotation is copied onto the live copy so a tracking-method migration does not mark everything `OutOfSync`. If the desired object has no instance label, the label is removed from the live copy.
- **Managed-fields normalization**, only when an ignore rule for this resource lists `managedFieldsManagers`. Fields that both differ and are owned by a trusted manager are removed from both copies (`managedfields.Normalize`).

Then a composite normalizer is built (`newDiffNormalizer` in `util/argo/diff/normalize.go`) from the ignore normalizer (JSON pointers and jq expressions from the Application, from annotations and from `resource.customizations` in `argocd-cm`) and the known-types normalizer. It is applied inside the diff, as the next sections show. By default the status ignore is part of it: `ignoreResourceStatusField` defaults to `all`, which `GetResourceOverrides` turns into a `/status` ignore for `*/*`, so status differences never count ([[03 - Diff Customization and ignoreDifferences]]).

### Step 4: one diff per pair

For each pair, `diff.Diff` in `gitops-engine/pkg/diff/diff.go` picks the strategy:

```go
serverSideDiff := o.serverSideDiff ||
    (config != nil && resource.HasAnnotationOption(config, syncOptAnnotation, ssaAnnotation))
willUseSSD := serverSideDiff && (o.serverSideDiff || o.serverSideDryRunner != nil)
```

So server-side diff runs when it is enabled for the application, or when the individual desired resource carries `argocd.argoproj.io/sync-options: ServerSideApply=true` and a dry-run runner is available. Otherwise the client-side path runs.

## Client-side diff: normalization, then three-way merge

The client-side path is the default. Before comparing, both sides go through two transformations.

**Re-marshalling** (`remarshal`). The object is serialised and parsed again, which strips Go type information (an `int` and a `float64` with the same value no longer differ). If the kind is a built-in type known to the client-go scheme, the JSON is decoded into the real Go struct with unknown fields disallowed and encoded again. That drops empty `omitempty` fields and puts values in their canonical form; quantities such as `cpu: 1000m` come back as `1`. If decoding fails, typically because Git contains a field the type does not have, the original object is used unchanged: that field then shows as a difference forever, because the API server dropped it from the live object (the first cause listed in `docs/user-guide/diffing.md`).

**Built-in normalization** (`Normalize`):

| What | Why |
|---|---|
| `metadata.creationTimestamp` removed | Exported manifests often carry `creationTimestamp: null` |
| Secrets: `stringData` moved into `data` (base64-encoded), empty values made `""` (`NormalizeSecret`) | The API server stores only `data` |
| Roles and ClusterRoles: an empty `rules` list becomes null; with `resource.compareoptions.ignoreAggregatedRoles: true`, the rules of aggregated roles are ignored (`normalizeRole`) | The aggregation controller writes the rules |
| Endpoints: default `TCP` protocol filled in, subsets sorted (`normalizeEndpoint`) | The API server reorders them |
| Everything else in the composite normalizer: ignore rules, then known types | User and system ignore rules; CRD fields re-formatted with Kubernetes types (for example the Argo Rollouts `spec.template.spec` as a `PodSpec`) |

### The three-way merge

Then the comparison itself. If the live object has the `kubectl.kubernetes.io/last-applied-configuration` annotation, `Diff` calls `ThreeWayDiff(orig, config, live)` with `orig` being that annotation's content. Otherwise it calls `TwoWayDiff`, which is `ThreeWayDiff(config, config, live)`: the desired manifest stands in for "what was last applied".

`ThreeWayDiff` does what `kubectl apply` does:

1. Remove `metadata.namespace` and an empty `annotations` map from `orig` and `config` (`removeNamespaceAnnotation`); live objects always have a namespace, manifests often do not.
2. Build a three-way merge patch from `orig`, `config` and `live`. For kinds in the client-go scheme it is a **strategic merge patch**, which knows that `containers` is a list keyed by `name`, so reordering or adding a container is handled per item. For everything else (custom resources) it is a **JSON merge patch** (RFC 7386, the format where a JSON document lists the fields to set and `null` deletes), after removing from `live` every field that `orig` does not have (`RemoveMapFields`), which takes care of server-side defaults on custom resources.
3. Apply the patch to `live` to get `predictedLive`. For scheme types, both `predictedLive` and `live` are also run through the scheme's defaulting functions (`generateSchemeDefaultPatch`), so a default that the API server would add on apply does not appear as a difference.
4. Compare. StatefulSets get one more workaround (`statefulSetWorkaround`): defaulted fields inside live `volumeClaimTemplates` are removed, because the API server adds defaults there that cannot be reproduced client-side.

What this detects, for a field `f`:

| Git (`config`) | Last applied (`orig`) | Live | Detected? | Why |
|---|---|---|---|---|
| `f: a` | any | `f: b` | Yes | The patch sets `f: a` |
| `f: a` | any | absent | Yes | The patch adds `f` |
| absent | absent | `f: x` | No | Nothing in `orig` or `config` mentions `f`; apply would leave it alone (defaults, controller-written fields, hand-added fields) |
| absent | `f: a` | `f: a` | Yes | The field was removed from Git; apply deletes it |
| absent | no annotation | `f: a` | No | Two-way mode: `orig` is `config`, so apply would not delete `f` |

The last row matters. Objects that Argo CD applied with client-side apply carry the annotation, because client-side apply writes it. Objects created another way (adopted from a `kubectl create`, or applied with server-side apply, which does not write the annotation) fall back to two-way mode, and a field deleted from Git is not reported. Server-side diff does not have this blind spot.

> [!warning] Hand-added fields are invisible to client-side diff
> If someone runs `kubectl edit` and *adds* a field that Git never set (an extra label, a `nodeSelector`), client-side diff reports nothing, because a client-side apply would not remove it either. If they *change* a field Git sets, it is detected. Self-heal ([[07 - Automated Sync, Self-Heal and Prune]]) therefore reverts changed fields but not added ones. If you need added fields detected, the field must be in Git (even with its default value) or you need server-side apply and server-side diff, where field ownership decides.

## Server-side diff

Server-side diff (stable since v3.1.0 according to `docs/user-guide/diff-strategies.md`) replaces the client-side prediction with the API server's own: "This diff strategy will execute a Server-Side Apply in dryrun mode for each resource of the application. The response of this operation is then compared with the live state in order to provide the diff results."

### When it is on

`shouldUseServerSideDiff` in `controller/state.go`:

| Setting | Effect |
|---|---|
| `argocd.argoproj.io/compare-options: ServerSideDiff=false` on the Application | Off, whatever else is set |
| `controller.diff.server.side: "true"` in `argocd-cmd-params-cm` (controller flag `--server-side-diff-enabled`, env `ARGOCD_APPLICATION_CONTROLLER_SERVER_SIDE_DIFF`, default false) | On for every application |
| `argocd.argoproj.io/compare-options: ServerSideDiff=true` on the Application | On for this application |
| `ServerSideApply=true` in `spec.syncPolicy.syncOptions` | On for this application |
| `argocd.argoproj.io/sync-options: ServerSideApply=true` on one resource in Git | On for that resource (`Diff`, as above) |

The docs explain the coupling: server-side diff "is used automatically for Applications that enable the Server-Side Apply sync option, as it most accurately predicts the result of a server-side apply". The structured-merge diff that server-side apply used to trigger is discontinued.

### How it runs

```mermaid
sequenceDiagram
    participant C as "Controller (CompareAppState)"
    participant G as "gitops-engine diff.Diff"
    participant K as "kube-apiserver (destination)"
    C->>G: "pair (desired, live), serverSideDiff=true"
    G->>G: "remarshal and minimal Normalize (no ignore rules yet)"
    alt "live or desired missing"
        G-->>C: "plain create or delete result, no API call"
    else "both present"
        G->>K: "PATCH apply, dryRun=All, fieldManager=argocd-controller"
        K-->>G: "predicted object (defaults, admission webhooks applied)"
        G->>G: "removeWebhookMutation unless IncludeMutationWebhook=true"
        G->>G: "full Normalize both sides, strip managedFields, resourceVersion, generation, last-applied"
        G-->>C: "DiffResult"
    end
```

1. `CompareAppState` builds a dry-run applier for the destination with `getServerSideDiffDryRunApplier` (`controller/sync.go`). When sync impersonation (Beta) is enabled, the dry run runs as the project's destination service account, "matching the identity used by the sync operation" ([[06 - Sync Impersonation and Multi-Tenant Designs]]). The API server authorizes a dry-run apply as a `patch`, so the identity needs patch permission on every managed kind.
2. `diff.Diff` skips the full normalization before the call (`WithSkipFullNormalize`): ignore rules are applied after the dry run, so that an ignored field is still sent and does not look "removed".
3. If either side is missing, there is no API call: "during resource creation a shallow diff (non ServerSide apply based) will be returned" (`ServerSideDiff`). Admission webhooks therefore do not take part in the diff of new resources.
4. Otherwise `K8sServerSideDryRunner.Run` calls `ApplyResource` with `cmdutil.DryRunServer`, `serverSideApply=true` and the manager `common.ArgoCDSSAManager`, which is `argocd-controller`. Server-side apply in gitops-engine always forces conflicts (`o.ForceConflicts = serverSideApply` in `gitops-engine/pkg/utils/kube/resource_ops.go`), so a field another manager took over is predicted with Git's value rather than failing with a conflict. Validating webhooks run too; the docs list this as an advantage: if "a validation webhook identifies a resource to be invalid, that will be informed to Argo CD during the diff stage rather than during the sync stage". A dry-run error surfaces as a `ComparisonError` (`Failed to compare desired state to live state: ...`).
5. **Webhook mutations.** By default (`ignoreMutationWebhook: true` in `NewDiffConfigBuilder`) `removeWebhookMutation` keeps, in the predicted object, only the fields that `argocd-controller` owns according to the predicted `managedFields`, and takes everything else from live. A sidecar injected by a mutating webhook is owned by nobody Argo CD knows, so it does not show up as a difference. A field that disappears in the prediction counts as removed only if `argocd-controller` owned it in live: "SSA only removes fields the applier owned". `argocd.argoproj.io/compare-options: IncludeMutationWebhook=true` on the Application keeps webhook changes in the diff.
6. Both sides are then fully normalized (ignore rules, known types), and `managedFields`, `resourceVersion`, `generation` and the last-applied annotation are removed from both before comparing.

What server-side diff fixes: CRD defaults are now real (the API server applies the CRD's OpenAPI defaults), fields removed from Git are detected through field ownership even without the last-applied annotation, and admission webhooks take part. What it costs: one dry-run API call per changed resource, which is why its results are cached aggressively (next section).

## From diffs to status

`CompareAppState` turns each pair and its diff into a `ResourceStatus`:

| Case | Resource status | Affects app sync status? |
|---|---|---|
| Hook, ignored hook type, `Skip` hook, or a live object that is tracked by a different application or created by another controller with copied annotations (`!isSelfReferencedObj`) | none | No |
| Diff modified, desired missing live, or live not in Git | `OutOfSync` | Yes, except a live-only resource annotated `argocd.argoproj.io/compare-options: IgnoreExtraneous` |
| Otherwise | `Synced` | No |
| Kind or name not permitted by the project | `Unknown` | |
| Desired or live state failed to load | `Unknown` (every resource, and the app) | Yes |

A managed namespace (`CreateNamespace=true` with `managedNamespaceMetadata`) that is not in Git is compared against a generated namespace, and a change to `managedNamespaceMetadata` alone makes the app `OutOfSync`. The application is `Synced` only if no counted resource is `OutOfSync` and nothing failed to load. `status.sync.revision` is set to the resolved SHA the manifests came from.

### The diff cache

Diffs are stored per application in Redis as managed resources (`setAppManagedResources`, [[07 - Redis and the Caching Layers]]). On the next comparison, `useDiffCache` in `controller/state.go` decides whether they may be reused. All of these must hold: no hard refresh; sync status not `Unknown`; no refresh annotation; the comparison not expired (server-side diff ignores this one "to avoid hitting k8s API server too frequently"); as many manifest responses as sources; the same revisions (server-side diff also accepts a new revision when `manifest-generate-paths` saw no change and the targets match the cached ones byte for byte, which never holds for an app with a target Secret); and the spec equal to `status.sync.comparedTo`.

Even with the cache allowed, reuse is per resource: `diffArrayCached` in `util/argo/diff/diff.go` reuses a cached result only if the live object's `resourceVersion` equals the cached one, and diffs the resource afresh otherwise. So a live change is always seen. In practice this means server-side diff calls the API server only for resources whose live object changed, on new revisions, on spec changes and on explicit refreshes, as the docs list.

### Secrets are masked before storage

Before diffs go to Redis, `hideSecretData` in `controller/appcontroller.go` passes every core `Secret` through `diff.HideSecretData`. Each distinct value of a `data` key (and of annotations listed in `resource.sensitive.mask.annotations` in `argocd-cm`) is replaced by a run of `+` characters, with longer runs for different values: "if all three are equal the values would be replaced with same number of plus(+)". The last-applied annotation is masked the same way. The UI can show that a Secret value changed without ever showing the value. For client-side diffs the masked objects are diffed again; for server-side diffs the stored result is masked "as a pair" so webhook-mutation removal is not undone.

## Example

Asha's Deployment in Git, rendered by the repo server and stamped with the tracking annotation:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
  namespace: guestbook
  annotations:
    argocd.argoproj.io/tracking-id: guestbook:apps/Deployment:guestbook/guestbook
spec:
  replicas: 2
  selector:
    matchLabels:
      app: guestbook
  template:
    metadata:
      labels:
        app: guestbook
    spec:
      containers:
        - name: web
          image: registry.example.com/guestbook:1.8.0
          resources:
            requests:
              cpu: 1000m
```

The live object, trimmed to the fields that matter. Argo CD last synced it with client-side apply, so it carries the last-applied annotation (shortened here). Since then an autoscaler set `replicas: 5`, a mesh webhook injected `istio-proxy`, Ravi ran `kubectl label` to add `team: web`, and someone changed the image by hand:

```yaml
# not-validated: trimmed live object for illustration; the annotation value is shortened
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
  namespace: guestbook
  labels:
    team: web
  annotations:
    argocd.argoproj.io/tracking-id: guestbook:apps/Deployment:guestbook/guestbook
    kubectl.kubernetes.io/last-applied-configuration: '{"apiVersion":"apps/v1","kind":"Deployment","spec":{"replicas":2,...,"containers":[{"name":"web","image":"registry.example.com/guestbook:1.8.0","resources":{"requests":{"cpu":"1000m"}}}]}}'
  resourceVersion: "884213"
spec:
  replicas: 5
  revisionHistoryLimit: 10
  template:
    spec:
      containers:
        - name: web
          image: registry.example.com/guestbook:1.8.1-hotfix
          resources:
            requests:
              cpu: "1"
        - name: istio-proxy
          image: registry.example.com/mesh/proxy:1.28.0
      dnsPolicy: ClusterFirst
status:
  readyReplicas: 5
```

How the client-side three-way diff sees each difference:

| Difference | Result | Reason |
|---|---|---|
| `cpu: 1000m` versus `"1"` | Not a diff | `remarshal` through the `apps/v1` Go types gives both the canonical `"1"` |
| `revisionHistoryLimit`, `dnsPolicy` | Not a diff | Absent from Git and last-applied; also filled by scheme defaulting |
| `status` | Not a diff | Removed by the default `/status` ignore |
| `metadata.labels.team` | Not a diff | Absent from Git and last-applied: apply would leave it alone |
| `istio-proxy` container | Not a diff | The strategic merge patch merges `containers` by `name`; `istio-proxy` is in neither Git nor last-applied, so apply would keep it |
| `replicas: 5` | **Diff** | Git says 2; apply would set 2 |
| `image: ...:1.8.1-hotfix` | **Diff** | Git says `1.8.0`; apply would revert it |

The app is `OutOfSync` because of `replicas` and the image. The replicas difference is noise caused by the autoscaler; the image difference is real drift. Ignoring `/spec/replicas` for Deployments ([[03 - Diff Customization and ignoreDifferences]]) leaves exactly the real drift visible.

With server-side diff enabled for the application:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
  annotations:
    argocd.argoproj.io/compare-options: ServerSideDiff=true
spec:
  project: default
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: guestbook
  destination:
    name: staging
    namespace: guestbook
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
```

The dry-run apply as `argocd-controller` predicts `replicas: 2` and the `1.8.0` image; the replicas pointer is then removed from both sides, so only the image shows. The `istio-proxy` container is not owned by `argocd-controller`, so `removeWebhookMutation` takes it from live and it does not show. The `team: web` label is owned by `kubectl-label`, not by `argocd-controller`, so it is not shown either: server-side diff, like server-side apply, only reasons about fields Argo CD owns.

> [!info] Built from
> `gitops-engine/pkg/diff/diff.go` (`Diff`, `ThreeWayDiff`, `threeWayMergePatch`, `remarshal`, `Normalize`, `serverSideDiff`, `removeWebhookMutation`), `util/argo/diff/diff.go` and `normalize.go`, `controller/state.go` (`CompareAppState`, `shouldUseServerSideDiff`), `util/settings/settings.go` (`GetResourceOverrides`) at v3.6.3, and `docs/user-guide/diff-strategies.md` and `diffing.md` at v3.6.3. The Application was validated against the v3.6.3 CRD. The outcomes in the table follow from the code paths named; they were not captured from a cluster.

## Under the hood

All paths are in `argo-cd` at v3.6.3, in the order the code runs during a refresh.

1. **`controller/state.go`, `CompareAppState`.** After loading targets (`GetRepoObjs`), it runs `NormalizeTargetObjects`, filters excluded resources, loads live objects with `liveStateCache.GetManagedLiveObjs`, drops live objects the project does not permit (`IsLiveResourcePermitted`), adds `SharedResourceWarning` conditions for objects tracked by another app, and calls `sync.Reconcile(targetObjsForSync, liveObjByKey, app.Spec.Destination.Namespace, infoProvider)`.
2. **Diff configuration.** `GetResourceCompareOptions` (defaults from `GetDefaultDiffOptions`: `IgnoreAggregatedRoles: false`, `IgnoreResourceStatusField: all`, `IgnoreDifferencesOnResourceUpdates: true`), `shouldUseServerSideDiff`, `useDiffCache`, then `argodiff.NewDiffConfigBuilder()` with `WithDiffSettings(app.Spec.IgnoreDifferences, resourceOverrides, ...)`, `WithTracking`, `WithCache` or `WithNoCache`, `WithIgnoreMutationWebhook(false)` if the Application has `IncludeMutationWebhook=true`, `WithGVKParser` (the destination's schema, from the cluster cache), `WithManager(common.ArgoCDSSAManager)`, `WithServerSideDiff`, and for server-side diff `WithServerSideDryRunner(diff.NewK8sServerSideDryRunner(applier))`.
3. **`util/argo/diff/diff.go`, `StateDiffs`.** `resolvedIgnores` (in `ignore.go`: `ExtractIgnoreDifferencesFromAnnotations` plus `MergeResourceIgnoreDifferences`), `preDiffNormalize`, `newDiffNormalizer` (ignore normalizer then known-types normalizer), the gitops-engine options, then either `diffArrayCached` (when `DiffFromCache` returns a cached list) or `diff.DiffArray`. All of it runs under the tracing span `controller.diff`.
4. **`gitops-engine/pkg/diff/diff.go`, `Diff`.** Chooses the strategy (`willUseSSD`), remarshals and normalizes both sides (skipping the full normalizer for server-side diff), then calls `ServerSideDiff`, or `GetLastAppliedConfigAnnotation` and `ThreeWayDiff`, falling back to `TwoWayDiff` if there is no annotation or the three-way calculation fails ("three-way diff calculation failed: %v. Falling back to two-way diff", logged at verbosity 1).
5. **`ThreeWayDiff` → `threeWayMergePatch` → `applyPatch` → `buildDiffResult`.** Strategic merge for scheme types (`strategicpatch.CreateThreeWayMergePatch` with patch metadata from the Go struct), JSON merge for the rest (`jsonmergepatch.CreateThreeWayJSONMergePatch`), defaults applied to both results, and finally the byte comparison.
6. **`serverSideDiff`.** `serverSideDryRunner.Run`, `jsonStrToUnstructured`, `removeWebhookMutation` (field sets from `managedFields` via structured-merge-diff's `fieldpath` and `typed` packages), `remarshal`, `Normalize`, removal of `managedFields`, `resourceVersion`, `generation` and the last-applied annotation, `buildDiffResult`.
7. **Back in `CompareAppState`.** The status loop described in "From diffs to status", then `setApplicationHealth`. In `controller/appcontroller.go`, `setAppManagedResources` calls `hideSecretData` and stores the `ResourceDiff` list (`TargetState`, `LiveState`, `NormalizedLiveState`, `PredictedLiveState`, `Modified`, `ResourceVersion`) in Redis, where the API server's `ManagedResources` reads it for the UI and CLI.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `OutOfSync` right after every successful sync, on one field | A controller or webhook rewrites a field Git sets (HPA `replicas`, a mesh annotation) | Ignore that field ([[03 - Diff Customization and ignoreDifferences]]); with server-side diff, webhook mutations are already excluded |
| `OutOfSync` on a field that does not exist live | Git contains a field unknown to the type; the API server drops it, and `remarshal` cannot normalize the object | Fix the manifest (often a typo or a field from a newer API version) |
| `OutOfSync` on quantities or durations in a custom resource (`0.1` versus `100m`, `8760h` versus `8760h0m0s`) | Custom resources are not re-marshalled through Go types | `resource.customizations.knownTypeFields` for that CRD |
| `OutOfSync` on CRD defaults | Client-side diff cannot know a CRD's OpenAPI defaults when the object lacks a last-applied annotation | Server-side diff, or write the defaults into Git |
| A field deleted from Git still exists live and the app shows `Synced` | Two-way mode: the live object has no last-applied annotation (created with server-side apply or adopted) | Server-side diff, or a sync with client-side apply to write the annotation |
| Hand-added labels or containers are not reported | Client-side diff only reports what an apply would change | Accept, put the field in Git, or use server-side apply plus server-side diff and review field managers |
| `ComparisonError` mentioning `error running server side apply in dryrun mode` | Dry-run apply rejected: validating webhook, missing `patch` permission for the controller or impersonated account, an invalid object | Read the message; fix the manifest or RBAC. It is the same error the sync would hit |
| `ComparisonError` `predictedLive ... must have the managedFields` or `no managed fields found for manager: argocd-controller` | Server-side diff cannot separate webhook changes from Argo CD's fields | Check the dry run returns `managedFields`; as a stopgap set `IncludeMutationWebhook=true` or `ServerSideDiff=false` for that app |
| Secret shows `++++++++` versus `++++++++++++` | Values differ; masking preserves inequality without revealing values | Expected. Compare the real values out of band if needed |
| UI and `argocd app diff` disagree on an aggregated ClusterRole | The CLI's client-side diff hardcodes `ignoreAggregatedRoles` to false, while the controller reads it from `argocd-cm` | Trust the controller's status; or diff with `--server-side-diff` |

## Debugging

- **See both documents.** In the UI, open the resource and use the **Diff** tab, which compares `NormalizedLiveState` and `PredictedLiveState`. From the CLI, `argocd app diff guestbook` fetches the stored managed resources and re-diffs them client-side; `--server-side-diff` uses the server-side diff API, and defaults to on when the Application has `ServerSideDiff=true`. `--refresh` or `--hard-refresh` refreshes first.
- **Exit codes.** `argocd app diff` exits with `--diff-exit-code` (default 1) when there is a difference and 0 when there is none. Errors from `errors.CheckError` exit with 20 (`ErrorGeneric` in `util/errors/errors.go`); the command's help text says "2 on general errors", which is true only for argument errors (`os.Exit(2)`). The code wins: script on "0, 1, anything else".
- **Diff against something other than Git `HEAD`.** `--revision <sha>` diffs against another revision; `--local <dir> --server-side-generate` uploads local files for rendering by the repo server, sending `*.yaml`, `*.yml`, `*.json`, `*.tpl` and `Chart.lock` unless `--local-include` replaces that list (`docs/user-guide/diff-strategies.md`).
- **Raw stored data.** `argocd app manifests guestbook --source live` and `--source git` print both sides; the managed-resources API (`GET /api/v1/applications/guestbook/managed-resources`, the same call `argocd app diff` makes) returns the stored `ResourceDiff` entries.
- **Controller logs.** At debug level, `useDiffCache` explains every reuse decision (`using diff cache`, `revisionChanged`, `specChanged`, `app.status.expired`). `Reconciliation completed` carries `diff_ms`. Failing ignore patches are logged at debug as `Failed to apply normalization patch` (missing-path errors are suppressed).
- **Conditions.** `ComparisonError` with `Failed to compare desired state to live state: ...` for diff failures; `RepeatedResourceWarning`, `ExcludedResourceWarning` and `SharedResourceWarning` explain resources that are not compared as you expect.
- **Field managers.** For server-side diff questions, `kubectl get deploy guestbook -n guestbook -o yaml --show-managed-fields` shows who owns each field; only `argocd-controller` fields are compared as Argo CD's.

## When to use each diff strategy

| Situation | Strategy | Why |
|---|---|---|
| Plain manifests, client-side apply, few CRDs | Client-side (default) | Cheap, no API calls, well understood |
| Many CRDs with server-side defaults | Server-side diff | The API server applies CRD defaults; no knownTypeFields maintenance |
| Syncing with `ServerSideApply=true` | Server-side diff (automatic) | Predicts exactly what the sync will do |
| Mutating webhooks (service mesh, policy engines) add fields | Server-side diff, default mutation handling | Webhook-owned fields are excluded by ownership |
| You want webhook changes to count as drift | Server-side diff with `IncludeMutationWebhook=true` | Keeps webhook mutations in the prediction |
| Very large applications where API load matters | Client-side, or server-side with the diff cache and `manifest-generate-paths` | Server-side costs one dry-run call per changed resource |
| A validating webhook should block bad manifests before sync | Server-side diff | Rejections appear as comparison errors before any sync |

## Sources

- `argo-cd` `docs/user-guide/diff-strategies.md` at v3.6.3
- `argo-cd` `docs/user-guide/diffing.md` at v3.6.3
- `argo-cd` `docs/user-guide/compare-options.md` at v3.6.3
- `argo-cd` `docs/faq.md` at v3.6.3 (resource limits normalized)
- `argo-cd` `gitops-engine/pkg/diff/diff.go` at v3.6.3: `Diff`, `ServerSideDiff`, `serverSideDiff`, `removeWebhookMutation`, `buildDiffResult`, `TwoWayDiff`, `ThreeWayDiff`, `threeWayMergePatch`, `applyPatch`, `generateSchemeDefaultPatch`, `removeNamespaceAnnotation`, `statefulSetWorkaround`, `GetLastAppliedConfigAnnotation`, `DiffArray`, `Normalize`, `NormalizeSecret`, `normalizeRole`, `normalizeEndpoint`, `HideSecretData`, `remarshal`
- `argo-cd` `gitops-engine/pkg/diff/diff_options.go` at v3.6.3: `applyOptions`, `K8sServerSideDryRunner.Run`
- `argo-cd` `gitops-engine/pkg/utils/kube/resource_ops.go` at v3.6.3: `ForceConflicts` for server-side apply
- `argo-cd` `gitops-engine/pkg/sync/reconcile.go` at v3.6.3: `Reconcile`
- `argo-cd` `gitops-engine/pkg/cache/cluster.go` at v3.6.3: `GetManagedLiveObjs`
- `argo-cd` `gitops-engine/pkg/sync/ignore/ignore.go` and `gitops-engine/pkg/sync/hook/hook.go` at v3.6.3
- `argo-cd` `util/argo/diff/diff.go`, `ignore.go` and `normalize.go` at v3.6.3: `NewDiffConfigBuilder`, `StateDiffs`, `diffArrayCached`, `DiffFromCache`, `preDiffNormalize`, `resolvedIgnores`, `newDiffNormalizer`
- `argo-cd` `util/argo/normalizers/diff_normalizer.go` and `knowntypes_normalizer.go` at v3.6.3
- `argo-cd` `util/argo/managedfields/managed_fields.go` at v3.6.3: `Normalize`
- `argo-cd` `util/argo/resource_tracking.go` at v3.6.3: `Normalize`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `GetDefaultDiffOptions`, `GetResourceOverrides`, `GetSensitiveAnnotations`
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`, `shouldUseServerSideDiff`, `useDiffCache`, `targetsMatchCachedDiff`
- `argo-cd` `controller/sync.go` at v3.6.3: `getServerSideDiffDryRunApplier`, `applyDiffImpersonationConfig`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `hideSecretData`
- `argo-cd` `common/common.go` at v3.6.3: `ArgoCDSSAManager`, `AnnotationKeyIgnoreDifferences`
- `argo-cd` `cmd/argocd/commands/app_diff.go` at v3.6.3: `NewApplicationDiffCommand`, `newClientSideDiffStrategy`
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3: `--server-side-diff-enabled`
- `argo-cd` `util/errors/errors.go` at v3.6.3: `ErrorGeneric`
- RFC 7386, JSON Merge Patch, section 1 ("Null values in the merge patch are given special meaning to indicate the removal of existing values in the target"): https://www.rfc-editor.org/rfc/rfc7386 (read 2026-11-30)

## Key takeaways

- Argo CD's diff asks "would applying Git change the live object?", producing a normalized live and a predicted live per resource; modified means those two differ.
- Desired and live objects are paired by group, kind, namespace and name; live objects are converted to the desired apiVersion first.
- Client-side diff is a three-way merge with the last-applied annotation, falling back to two-way. It ignores fields Git never mentioned, including hand-added ones, and misses fields deleted from Git when there is no annotation.
- Built-in normalization handles Secrets, roles, endpoints, quantities of built-in types and status by default; CRD quantities need known-type fields.
- Server-side diff asks the API server with a dry-run apply as `argocd-controller`, removes webhook mutations by field ownership, and is automatic with `ServerSideApply=true`.
- Diffs are cached in Redis and reused per resource while `resourceVersion` is unchanged; Secrets are masked with `+` runs that preserve equality.

## Common misconceptions

- **"Argo CD compares the YAML in Git with the YAML in the cluster."** It compares a normalized live object with a predicted result of applying Git.
- **"If someone edits a resource by hand, Argo CD always sees it."** Only changes to fields Git sets (or, with server-side diff, fields Argo CD owns).
- **"Server-side diff is just a slower client-side diff."** It uses the API server's defaults, admission chain and field ownership, which client-side diff cannot see.
- **"Server-side diff calls the API server for every resource on every refresh."** Results are cached and reused while the live `resourceVersion` is unchanged.
- **"The UI diff could leak Secret values."** Values are replaced by `+` runs before they are stored.
- **"`IgnoreExtraneous` hides a resource from the diff."** It only stops a live-only resource from making the app `OutOfSync`; the resource still shows as `OutOfSync`.

## Self-check questions

1. What exactly makes `DiffResult.Modified` true?
2. A live ConfigMap has a key `debug: "true"` that Git never had. Client-side diff reports `Synced`. Why? Would it report a difference if Git had contained `debug` and then removed it?
3. Why does `cpu: 1000m` in a Deployment never cause a diff, while `cpu: 0.1` in an Argo Rollout's pod template might without configuration, and what is the Rollout's actual default behaviour at v3.6.3?
4. List three ways server-side diff can be turned on for an application, and the one setting that turns it off regardless.
5. A mesh injects a sidecar into every Deployment. Explain how server-side diff avoids showing it, naming the field manager involved.
6. Under what condition does `diffArrayCached` recompute a resource's diff even though the application-level diff cache is in use?
7. How does Argo CD let the UI show that a Secret changed without showing its value?

> [!success]- Answers
> 1. The JSON serialisation of the normalized live object differs from the JSON serialisation of the predicted live object (`!bytes.Equal(liveBytes, predictedBytes)` in `buildDiffResult`).
> 2. In the three-way merge, neither the desired manifest nor the last-applied annotation mentions `debug`, so the patch leaves it alone and the prediction equals live. If Git had contained it, the last-applied annotation would contain it too (when Argo CD applied with client-side apply), so removing it from Git makes the patch delete it: a difference. Without the annotation (two-way mode) it would still be missed.
> 3. Deployments are built-in types, so `remarshal` decodes them through the Go structs and quantities come out canonical on both sides. Custom resources are not re-marshalled, so only the known-types normalizer can canonicalize them. At v3.6.3 `ensureDefaultCRDsConfigured` registers `argoproj.io/Rollout` `spec.template.spec` as `PodSpec` by default, so Rollouts are already handled; other CRDs need `knownTypeFields`.
> 4. Any of: `controller.diff.server.side: "true"` (all apps), `argocd.argoproj.io/compare-options: ServerSideDiff=true` on the Application, `ServerSideApply=true` in `spec.syncPolicy.syncOptions`; per resource, `argocd.argoproj.io/sync-options: ServerSideApply=true`. `ServerSideDiff=false` on the Application turns it off whatever else is set.
> 5. The dry-run apply returns the predicted object with `managedFields`. `removeWebhookMutation` keeps only fields owned by `argocd-controller` (`common.ArgoCDSSAManager`) and fills everything else from live. The sidecar is owned by another manager, so its value is taken from live and it does not differ.
> 6. When the live object's `resourceVersion` differs from the one stored with the cached diff, or the resource has no cached entry.
> 7. `hideSecretData` passes Secrets through `diff.HideSecretData`, which replaces each distinct value of each key with a run of `+` characters, using the same run for equal values and longer runs for different values, before the diff is stored in Redis.

## Exercises

1. Read `threeWayMergePatch` and `applyPatch` in `gitops-engine/pkg/diff/diff.go`. Predict the client-side diff result for a custom resource where the CRD defaults `spec.retries: 3`, Git omits it, and the live object has no last-applied annotation. Then predict the server-side diff result.
2. Take one of your own Deployments and its live YAML. Without running anything, build the table from the Example section for it: which differences are noise, which are drift, and which would be invisible to client-side diff.
3. Read `removeWebhookMutation`. Design a case where a field that Argo CD set is later changed by another controller via server-side apply with `force`. Which manager owns it now, and does server-side diff report it?
4. Read `useDiffCache` and `targetsMatchCachedDiff`. Explain why an application with a target Secret never reuses the diff cache on a new revision under server-side diff, and what that costs on a monorepo.
5. If you have a test cluster: label a managed resource by hand and observe that the app stays `Synced`; then change a field Git sets and observe `OutOfSync`. Compare `argocd app diff` with and without `--server-side-diff`.

## What changed in your mental model?

Before: Argo CD diffs Git against the cluster and anything different is drift. After: Argo CD predicts what an apply would do and compares that prediction with the live object, after normalizing away the noise it knows about. Client-side diff predicts with a three-way merge and is blind to fields nobody declared; server-side diff lets the API server predict and uses field ownership to decide what is Argo CD's business. Status, cache and masking are all built on those two documents per resource.

## Can you explain this to a teammate?

A teammate says "I added a label with kubectl and Argo CD did not flag it, so self-heal is broken". In two minutes, using the three-way table, explain why that is the designed behaviour of client-side diff, what would be detected, and what you would change if the team needs added fields flagged.

## Red-team this design

> Ravi wants "zero drift" for the `payments` app. He enables self-heal, keeps the default client-side diff, and to stop noise adds a system-wide `resource.customizations.ignoreDifferences.all` with `jsonPointers: [/metadata/labels, /metadata/annotations, /spec/replicas]`. A Kyverno mutating policy adds a `securityContext` to pods; to keep the app green he also sets `IncludeMutationWebhook=true` on a few apps that use server-side diff "so the diff is complete".

What can go wrong?

> [!success]- Discussion
> - **Hand-added fields are still invisible:** client-side diff never reports fields Git does not set, so "zero drift" is impossible with this design; an attacker adding a `hostPath` volume or a sidecar to a running Deployment is not detected or reverted.
> - **System-wide ignores hide real changes:** ignoring all labels and annotations on all resources hides tracking changes, `kubectl.kubernetes.io/restartedAt`, Ingress class annotations and security-relevant annotations everywhere, and `.all` applies to every Application in the instance, not just `payments`.
> - **Ignoring `replicas` everywhere:** fine for HPA-managed Deployments, wrong for StatefulSets whose replica count matters.
> - **`IncludeMutationWebhook=true` with Kyverno:** the injected `securityContext` now counts as drift on every refresh, and self-heal fights the webhook in a loop, throttled only by the self-heal backoff.
> - **Better:** server-side apply and server-side diff for `payments` (ownership-based, sees removed fields), narrow per-app ignores (only `/spec/replicas` on HPA targets), default mutation handling, and admission policies, not diffing, as the control against hand edits.

## Common interview and system-design question

*"How does Argo CD decide that an application is OutOfSync?"* A strong answer walks the pipeline: render desired manifests, pair them with live objects by group, kind, namespace and name, normalize both (built-in rules, ignore rules, known types, default status ignore), and compute a predicted live object, either with a client-side three-way merge using the last-applied annotation or with a dry-run server-side apply. A resource is out of sync when predicted and normalized live differ, or when it is missing or extraneous; hooks and resources owned by others do not count. Strong candidates explain what client-side diff cannot see (undeclared fields, deletions without the annotation, CRD defaults), how server-side diff uses field ownership and strips webhook mutations, how the diff cache keeps it affordable, and that Secrets are masked before storage.

## What to build next

Read [[03 - Diff Customization and ignoreDifferences]] to tune the normalization step for your own resources, then [[04 - Resource Tracking]] to see how Argo CD decides which live objects belong to an application in the first place.

**Next:** [[03 - Diff Customization and ignoreDifferences]]
