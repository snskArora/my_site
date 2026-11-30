#argocd #app-controller #diff #sync

# Diff customization and ignoreDifferences

> [!abstract] What you will learn
> - Every place a diff rule can live: `spec.ignoreDifferences` on the Application, the `argocd.argoproj.io/ignore-differences` annotation on a resource, `resource.customizations` and `resource.compareoptions` in `argocd-cm`, and the `compare-options` annotations.
> - The three ways to name a field: JSON Pointer, jq path expression and trusted field managers, what each one can express and how each is applied.
> - How Argo CD merges rules from all sources, how they match a resource, and the matching traps (empty group, exact names, the core-kind key form).
> - Why an ignored field is still overwritten by the next sync, and how `RespectIgnoreDifferences=true` changes that.
> - Known type fields for custom resources, the default status ignore, aggregated roles and `IgnoreExtraneous`.
> - How to test a rule before rolling it out, and how to tell an ignore rule that works from one that silently matches nothing.

## The problem

Asha's `checkout` Deployment is scaled by a HorizontalPodAutoscaler (HPA, the Kubernetes controller that changes `spec.replicas` based on load). Git says `replicas: 2`; the cluster says 7. A service mesh injects an init container. A cert-manager CA injector writes `caBundle` into a webhook configuration. Each of these makes the application `OutOfSync`, every few minutes, forever. Automated sync with self-heal then "fixes" them, the HPA and the injector put them back, and the two controllers fight.

[[02 - How Diffing Works]] showed that Argo CD normalizes both sides before comparing. This chapter is about the part of that normalization you control: telling Argo CD that certain differences are not its business. Done well, `OutOfSync` means real drift again. Done badly, a broad rule hides exactly the drift you care about, or a rule silently matches nothing and you never find out. And there is a second half that surprises almost everyone: ignoring a field in the *diff* does not stop Argo CD from writing it during a *sync*.

## Where rules can live

| Where | Scope | Who usually owns it | Field selectors available |
|---|---|---|---|
| `spec.ignoreDifferences` on the Application | One application; matched by group, kind, optional name and namespace | App team | JSON Pointers, jq expressions, managed-fields managers |
| `argocd.argoproj.io/ignore-differences` annotation on a resource in Git | That one resource | Whoever writes the manifest | JSON Pointers only |
| `resource.customizations.ignoreDifferences.<group_kind>` in `argocd-cm` | Every application in the instance, for that group and kind | Platform team | JSON Pointers, jq expressions, managed-fields managers |
| `resource.customizations.ignoreDifferences.all` in `argocd-cm` | Every resource of every application | Platform team | Same |
| `resource.customizations.knownTypeFields.<group_kind>` | Every application; re-formats CRD fields | Platform team | Field path plus Kubernetes type |
| `resource.compareoptions` in `argocd-cm` | Instance-wide switches | Platform team | `ignoreResourceStatusField`, `ignoreAggregatedRoles`, `ignoreDifferencesOnResourceUpdates` |
| `argocd.argoproj.io/compare-options` annotation | `IgnoreExtraneous` on a resource; `ServerSideDiff`, `IncludeMutationWebhook` on an Application | App or platform team | Not field-level |

The docs summarise the scope choice: "The diffing customization can be configured for single or multiple application resources or at a system level" (`docs/user-guide/diffing.md` at v3.6.3).

Not in this chapter: `ignoreResourceUpdates`, which looks similar but decides whether a cluster *event* triggers a refresh at all, not whether a field counts in a diff (`docs/operator-manual/reconcile.md`; [[12 - Reconciliation Timing and Webhooks]]). And `ignoreApplicationDifferences` on an ApplicationSet, which decides which fields of generated *Applications* the ApplicationSet controller leaves alone ([[06 - Controlling Resource Modification and Deletion]]).

## Three ways to name a field

### JSON Pointers

A JSON Pointer (RFC 6901, the syntax that addresses one value in a JSON document with `/`-separated keys, such as `/spec/replicas`) names exactly one location. The ignore normalizer turns each pointer into a JSON Patch `remove` operation (`{"op": "remove", "path": <pointer>}`) and applies it to both the live and the desired object before they are compared (`NewIgnoreNormalizer` in `util/argo/normalizers/diff_normalizer.go`). A `/` inside a key is written `~1`, as the docs show for `/metadata/labels/node-role.kubernetes.io~1worker`; a `~` is written `~0`.

Pointers address list items only by index (`/spec/template/spec/containers/0/image`). If the order changes, the pointer points at something else. Use them for map keys and scalar fields.

### jq path expressions

jq is a JSON query language; a path expression selects locations by content. Argo CD wraps each expression in `del(...)`, compiles it with gojq, and runs it on both objects. That makes list items addressable by content:

```text
.spec.template.spec.initContainers[] | select(.name == "istio-init")
```

Three rules come from the code. Each expression must produce exactly one result: "JQ patch did not return any data" and "JQ patch returned multiple objects" are errors. Each run has a timeout of 1 second by default (`DefaultJQExecutionTimeout`), reported as `JQ patch execution timed out (1s)`. The timeout is set with `controller.ignore.normalizer.jq.timeout` in `argocd-cmd-params-cm` (controller flag `--ignore-normalizer-jq-execution-timeout-seconds`, env `ARGOCD_IGNORE_NORMALIZER_JQ_TIMEOUT`, default `0s`, meaning the built-in 1 s). The diffing doc names the key `ignore.normalizer.jq.timeout`, but the controller's StatefulSet reads `controller.ignore.normalizer.jq.timeout` (`manifests/base/application-controller/argocd-application-controller-statefulset.yaml`), and `docs/operator-manual/argocd-cmd-params-cm.yaml` agrees with the manifest. The code wins: use the `controller.` key. The CLI has its own `--ignore-normalizer-jq-execution-timeout` on `argocd app diff` and `argocd app sync`.

> [!warning] A failing rule fails quietly
> When a patch cannot be applied, the normalizer logs `Failed to apply normalization patch` at **debug** level and continues with the next one; errors about a path that does not exist are not logged at all (`shouldLogError`). A jq timeout or a typo therefore looks exactly like "the rule does not match": the field keeps showing in the diff. Test every new rule (Debugging below).

### Trusted field managers

Every Kubernetes object records in `metadata.managedFields` which field manager (a named client, such as `kube-controller-manager` or `kubectl-edit`) last set each field. `managedFieldsManagers` lists managers whose changes should win over Git. The docs' example: ignore "all fields owned by `kube-controller-manager` for all resources belonging to this application".

The mechanism is different from pointers and jq. It runs earlier, in `preDiffNormalize` (`util/argo/diff/diff.go`), and only when both live and desired objects exist. `managedfields.Normalize` (`util/argo/managedfields/managed_fields.go`) converts both to typed values using the destination cluster's schema, compares them, and for each trusted manager removes from both objects the fields that **differ and are owned by that manager**: "If config mutates a field that belongs to one of the trustedManagers it will remove that field from both live and config objects". Fields the manager owns but that agree with Git stay in the comparison, which is harmless because they match.

The strength is that you do not need to know the paths: whatever the HPA (`kube-controller-manager`) changes is excluded. The weakness is the same: whatever that manager changes, including fields you did not think of, is excluded. A manager name that someone else can use (`kubectl-edit`, `kubectl-client-side-apply`, `helm`) turns the rule into "hand edits are not drift".

## How rules are merged and matched

```mermaid
flowchart LR
    A["spec.ignoreDifferences"] --> M["Merged rule list"]
    B["ignore-differences annotation<br/>on desired objects"] --> M
    C["resource.customizations<br/>ignoreDifferences.group_kind and .all"] --> M
    S["resource.compareoptions<br/>ignoreResourceStatusField"] -->|"adds /status"| C
    M --> MF["managedFieldsManagers<br/>preDiffNormalize"]
    M --> IN["JSON Pointers and jq<br/>ignore normalizer"]
    K["knownTypeFields<br/>plus built-in Rollout PodSpec"] --> KN["known-types normalizer"]
    MF --> D["Both sides normalized, then diffed"]
    IN --> D
    KN --> D
```

Rules are additive. Nothing overrides anything; every matching rule from every source is applied:

- `resolvedIgnores` (`util/argo/diff/ignore.go`) appends the rules from `argocd.argoproj.io/ignore-differences` annotations, read from the **desired** objects, to `spec.ignoreDifferences`. The annotation docs: "These resource-level rules are merged with any matching entries in `spec.ignoreDifferences` at diff time. If there is an overlap of the rules, the superset is effective."
- `NewIgnoreNormalizer` appends the JSON Pointers and jq expressions of every `resource.customizations` override.
- `HasIgnoreDifference`, used for managed-fields managers, merges the override for the exact `group/kind`, the `*/*` override and every matching Application rule, removing duplicates.

Matching an Application rule against a resource (`ignoreNormalizer.Normalize` and `HasIgnoreDifference`):

| Field | Match | Consequence |
|---|---|---|
| `group` | Glob (`util/glob`) | `'*'` matches every group. Omitted or empty matches only the core group (`""`), so a Deployment rule without `group: apps` matches nothing |
| `kind` | Glob | `'*'` matches every kind; the field is required by the CRD |
| `name` | Exact, or any if empty | No globs; one rule per name |
| `namespace` | Exact, or any if empty | |

System-level keys are parsed by `appendResourceOverridesFromSplitKeys` and `convertToOverrideKey` (`util/settings/settings.go`): the part after `resource.customizations.ignoreDifferences.` is `<group>_<kind>`, or `<kind>` alone for core kinds, or `all`, which becomes `*/*`.

> [!warning] Core kinds and managed-fields managers at system level
> For a core kind written without a group, such as `resource.customizations.ignoreDifferences.Service`, the override key becomes `Service`. JSON Pointers and jq expressions work with it, because the normalizer parses a key without `/` as a kind in the core group (`getGroupKindForOverrideKey`). But `HasIgnoreDifference` looks the override up as `fmt.Sprintf("%s/%s", group, kind)`, which is `/Service`, so `managedFieldsManagers` in that customization is never applied at v3.6.3. This is derived from reading the source, not from the docs. The form `resource.customizations.ignoreDifferences._Service` (empty group before the underscore) produces the key `/Service`, which both paths understand; or put the manager rule in `.all` or on the Application.

### The default rules you already have

- **Status.** `resource.compareoptions` defaults to `ignoreResourceStatusField: all` (`GetDefaultDiffOptions`). `GetResourceOverrides` turns that into a `/status` JSON Pointer on the `*/*` override, so status never counts. `crd` limits it to `apiextensions.k8s.io/CustomResourceDefinition`; `none` (also `off` or `false`) disables it; an unrecognised value falls back to `all` with the warning `Unrecognized value for ignoreResourceStatusField`. The docs suggest `crd` over `none` if you must diff status, "Since it is common for `CustomResourceDefinitions` to have their `status` committed to Git".
- **Aggregated roles.** `ignoreAggregatedRoles: true` makes the diff ignore `rules` on any Role or ClusterRole that has an `aggregationRule` (`normalizeRole` in gitops-engine). Default false.
- **Rollout pod templates.** The known-types normalizer always registers `argoproj.io/Rollout` `spec.template.spec` as `PodSpec` unless you configure that kind yourself (`ensureDefaultCRDsConfigured`). The Rollout example in the diffing doc is therefore already the default.

No `ignoreDifferences` entries ship in the stock `argocd-cm` (`manifests/base/config/argocd-cm.yaml` at v3.6.3 contains only `ignoreResourceUpdates` defaults).

## Known type fields

Custom resources that embed Kubernetes types (a `PodSpec`, a `Quantity`, a `Duration`) are not re-marshalled through Go structs the way built-in kinds are, so `cpu: 0.1` in Git and `cpu: 100m` live look different. `resource.customizations.knownTypeFields.<group_kind>` lists fields to re-format with a Kubernetes type before comparing:

- `field` is a dot-separated path; lists along the path are walked item by item (`normalize` in `util/argo/normalizers/knowntypes_normalizer.go`).
- `type` is one of the types listed in `util/argo/normalizers/diffing_known_types.txt` (generated from `k8s.io/api/core/v1`, 247 entries at v3.6.3, such as `core/v1/PodSpec`, `core/v1/ResourceRequirements`), plus `core/Quantity` and `meta/v1/Duration`, registered in `init`.
- An unknown type is logged as `Failed to configure known field normalizer: type '<type>' is not supported` and skipped.

The FAQ's examples of what this fixes: "`'1000m'` normalized to `'1'`", "`'3072Mi'` normalized to `'3Gi'`", "`8760h` normalized to `8760h0m0s`" (`docs/faq.md` at v3.6.3). Server-side diff makes most of this unnecessary, because the API server returns the stored form ([[02 - How Diffing Works]]).

## Resource-level controls

**`argocd.argoproj.io/ignore-differences`.** A YAML value with a `jsonPointers` list, placed on the resource in Git. The code reads it from the desired objects only, and only `jsonPointers` (an annotation with a parse error or no pointers is skipped silently). The docs list "Application (when managed by an ApplicationSet)" as a target; in the code that works because the generated Application is itself a desired object of a parent application (app of apps), where its annotation is read like any other resource's. It does not change how the Application diffs its own children.

**`argocd.argoproj.io/compare-options: IgnoreExtraneous`.** On a resource, it stops a live resource that is *not* in Git from making the application `OutOfSync`. The resource itself still shows `OutOfSync` and still counts for health: "This only affects the sync status. If the resource's health is degraded, then the app will also be degraded" (`docs/user-guide/compare-options.md`). It is meant for objects generated by tools, combined with `Prune=false` ([[05 - Sync Options]]).

**`ServerSideDiff=true|false` and `IncludeMutationWebhook=true`** on an Application choose the diff strategy and whether webhook mutations count ([[02 - How Diffing Works]]).

## Ignoring in the diff is not ignoring in the sync

The diffing rules only decide sync *status*. When a sync runs (for any reason: a new commit, a manual sync, self-heal of another field), the desired manifest is applied as it is in Git, ignored fields included. The docs: "By default, Argo CD uses the `ignoreDifferences` config just for computing the diff between the live and desired state which defines if the application is synced or not. However during the sync stage, the desired state is applied as-is" (`docs/user-guide/sync-options.md`, "Respect ignore differences configs").

So Asha's ignored `replicas: 2` is quiet until the next commit to `checkout`, whose sync sets the Deployment back to 2 replicas until the HPA reacts.

`RespectIgnoreDifferences=true` in `spec.syncPolicy.syncOptions` changes the sync. In `SyncAppState` (`controller/sync.go`), `normalizeTargetResources`:

1. Runs the same normalization as the diff (`diff.Normalize` with the comparison's diff config, so annotation rules, system rules and managed-fields managers are all included).
2. For each resource that **exists live**, computes a patch from the normalized live object to the real live object, which is exactly the set of ignored fields with their live values, and applies it to the normalized desired object. `status` is removed from the live side first, because merging it would make `argocd-controller` a co-owner of `status` under server-side apply.
3. Restores non-ignored fields that a strategic merge "replace" strategy may have clobbered (`restoreNonIgnoredFields`).
4. Applies that patched object instead of the Git object.

For a resource that does not exist yet, the Git object is applied as is: "Note that the `RespectIgnoreDifferences` sync option is only effective when the resource is already created in the cluster." If normalization fails, the operation ends in phase `Error` with `Failed to normalize target resources: ...`.

> [!tip] For replicas, consider removing the field from Git
> With an HPA, the cleanest fix is often not to declare `spec.replicas` at all, so neither the diff nor the sync has an opinion. Be careful with the transition under client-side apply: if the last-applied annotation still contains `replicas`, the next apply deletes the field (that is the "removed from Git" row of the three-way table in [[02 - How Diffing Works]]), and the API server then defaults it to 1. Add `RespectIgnoreDifferences=true` with a `/spec/replicas` rule for the transition sync, or migrate with server-side apply, where only fields Argo CD owns are removed.

## Example

Asha's application uses all three selector styles, and opts into respecting them during sync:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: checkout
  destination:
    name: prod
    namespace: checkout
  ignoreDifferences:
    # The HPA owns replicas; only for this Deployment.
    - group: apps
      kind: Deployment
      name: checkout
      jsonPointers:
        - /spec/replicas
    # The mesh injects an init container; match it by name, not index.
    - group: apps
      kind: Deployment
      jqPathExpressions:
        - .spec.template.spec.initContainers[]? | select(.name == "istio-init")
    # The CA injector owns caBundle on this webhook configuration.
    - group: admissionregistration.k8s.io
      kind: ValidatingWebhookConfiguration
      name: checkout-validator
      managedFieldsManagers:
        - cainjector
  syncPolicy:
    automated:
      selfHeal: true
    syncOptions:
      - RespectIgnoreDifferences=true
```

Ravi's instance-wide settings in `argocd-cm`: a CRD whose resource quantities need canonical formatting, the documented `caBundle` rule for all mutating webhooks, and status diffing limited to CRDs:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  resource.customizations.ignoreDifferences.admissionregistration.k8s.io_MutatingWebhookConfiguration: |
    jqPathExpressions:
    - '.webhooks[]?.clientConfig.caBundle'
  resource.customizations.knownTypeFields.batch.example.com_Pipeline: |
    - field: spec.steps.resources
      type: core/v1/ResourceRequirements
  resource.compareoptions: |
    ignoreResourceStatusField: crd
```

And a team that cannot edit the Application marks one field on its own manifest:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: checkout-runtime
  namespace: checkout
  annotations:
    argocd.argoproj.io/ignore-differences: |-
      jsonPointers:
      - /data/last-rotated
data:
  last-rotated: "2026-11-01T00:00:00Z"
  mode: production
```

What happens on the next commit that touches `checkout`: the diff ignores `replicas`, the mesh init container, `caBundle` changes made by `cainjector`, and `last-rotated`. The sync, because of `RespectIgnoreDifferences=true`, writes the live values of those fields back instead of Git's, so the HPA's replica count survives. The `Pipeline` CRD's `steps[].resources` compare canonically. CRD status is compared, every other status is not.

> [!info] Built from
> `docs/user-guide/diffing.md`, `docs/user-guide/sync-options.md` ("Respect ignore differences configs"), `docs/user-guide/annotations-and-labels.md` (`ignore-differences`) and `docs/faq.md` at v3.6.3; `util/argo/normalizers/diff_normalizer.go`, `knowntypes_normalizer.go` and `util/settings/settings.go` for the accepted formats. The Application was validated against the v3.6.3 CRD. `cainjector` is used here as the field manager name of the CA injector; check the real name in your cluster with `kubectl get ... --show-managed-fields` before relying on it. `batch.example.com/Pipeline` is an invented CRD.

## Under the hood

All paths are in `argo-cd` at v3.6.3.

1. **Settings.** `GetResourceOverrides` (`util/settings/settings.go`) reads the legacy `resource.customizations` YAML map, then `appendResourceOverridesFromSplitKeys` reads every `resource.customizations.<type>.<group_kind>` key (`health`, `useOpenLibs`, `actions`, `ignoreDifferences`, `ignoreResourceUpdates`, `knownTypeFields`; anything else is an error "resource customization type %s not supported"), then adds the `/status` rule according to `GetResourceCompareOptions`. The controller's cluster cache watches `argocd-cm`, and relevant changes invalidate the caches ([[06 - The Cluster Cache]]).
2. **Refresh trigger.** Changing `spec.ignoreDifferences` makes `needRefreshAppStatus` (`controller/appcontroller.go`) refresh at level 2 with the reason `spec.ignoreDifferences differs`; the comparison then records the rules in `status.sync.comparedTo.ignoreDifferences`. Edited `argocd-cm` rules take effect at each application's next comparison, with one catch: the diff cache. While the cache is usable, `diffArrayCached` reuses a resource's stored diff as long as its live `resourceVersion` is unchanged, and system-level rules are not part of the cache checks. Client-side diff stops using the cache once the comparison expires (`timeout.reconciliation`); server-side diff keeps using it after expiry ([[02 - How Diffing Works]]). A refresh disables the cache for that comparison, so refresh the affected applications after changing system rules.
3. **Diff configuration.** `CompareAppState` (`controller/state.go`) calls `argodiff.NewDiffConfigBuilder().WithDiffSettings(app.Spec.IgnoreDifferences, resourceOverrides, compareOptions.IgnoreAggregatedRoles, m.ignoreNormalizerOpts)`.
4. **`StateDiffs`** (`util/argo/diff/diff.go`): `resolvedIgnores` → `preDiffNormalize` (tracking normalization; `HasIgnoreDifference` and `managedfields.Normalize` for managers, with the parseable type from the destination's GVK parser) → `newDiffNormalizer` (`NewIgnoreNormalizer`, then `NewKnownTypesNormalizer`) passed to gitops-engine as `diff.WithNormalizer`.
5. **gitops-engine `Normalize`** runs the composite normalizer on both sides (client-side diff), or after the dry-run apply (server-side diff, where `WithSkipFullNormalize` defers it so the ignored field is still sent to the API server).
6. **Sync.** `SyncAppState` (`controller/sync.go`) checks `syncOp.SyncOptions.HasOption("RespectIgnoreDifferences=true")`, loads the OpenAPI schema for CRDs (`getOpenAPISchema`), and calls `normalizeTargetResources`, which uses `diff.Normalize` (`util/argo/diff/normalize.go`), `getMergePatch` and `applyMergePatch` (strategic merge for scheme types, OpenAPI patch metadata for CRDs, JSON merge otherwise), then `restoreNonIgnoredFields`.
7. **Elsewhere.** `GetIgnoreResourceUpdatesOverrides` appends the *system-level* ignore rules to the `ignoreResourceUpdates` rules when `ignoreDifferencesOnResourceUpdates` is true (the default), so a cluster event that only changes an ignored field does not trigger a refresh. Application-level rules are not part of this. The CLI's `argocd app diff` builds its own diff config from the Application and the server's resource overrides (`newClientSideDiffStrategy` in `cmd/argocd/commands/app_diff.go`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Rule has no effect on a Deployment | `group` omitted (matches only the core group) or `kind` misspelled | `group: apps`; check with `argocd admin settings resource-overrides ignore-differences` |
| jq rule has no effect, no error visible | Expression returns nothing or several results, or times out; logged only at debug | Test the expression on the live JSON with `jq`; add `[]?` for optional lists; raise `controller.ignore.normalizer.jq.timeout` if it is genuinely slow |
| JSON Pointer ignores the wrong container after a chart upgrade | Pointer uses a list index and the order changed | Use a jq `select(.name == ...)` expression |
| Pointer on a label key with `/` never matches | `/` inside a key not escaped | Write `~1` (and `~0` for `~`) |
| System-level `managedFieldsManagers` for a core kind (`Service`, `ConfigMap`) does nothing | Override key `Service` is looked up as `/Service` by `HasIgnoreDifference` | Use `resource.customizations.ignoreDifferences._Service`, `.all`, or the Application |
| Ignored field is reset on every sync (HPA replicas drop after each deploy) | Diff rules do not apply to sync | `RespectIgnoreDifferences=true`, or remove the field from Git |
| `RespectIgnoreDifferences` did not protect a newly created resource | Only effective when the resource exists live | Expected; the first apply uses Git |
| Sync fails with `Failed to normalize target resources` | A rule or the OpenAPI schema cannot be applied during sync normalization | Read the message; fix the rule; check the CRD schema is served |
| Hand edits are no longer detected anywhere | A broad rule (`.all` with `managedFieldsManagers: [kubectl-edit]` or wide pointers) | Narrow it to the group, kind and name that need it |
| Annotation rule ignored | Annotation has a YAML error or uses `jqPathExpressions` | Only `jsonPointers` are supported in the annotation; validate the YAML |
| CRD quantities still differ | Wrong `type` (logged as not supported) or path, or the CRD is not the configured group and kind | Check the controller log at startup and the key's `<group>_<kind>` |
| Changed `argocd-cm` rules seem not to apply to unchanged resources | Cached diffs are reused while the live `resourceVersion` is unchanged; server-side diff keeps the cache even after the comparison expires | Refresh the affected applications (a refresh skips the diff cache) |
| jq timeout setting has no effect | Configured as `ignore.normalizer.jq.timeout`, the key the diffing doc names | Use `controller.ignore.normalizer.jq.timeout` and restart the controller |

## Debugging

- **Test a system rule offline.** `argocd admin settings resource-overrides ignore-differences ./deploy.yaml --argocd-cm-path ./argocd-cm.yaml` "Renders ignored fields using the 'ignoreDifferences' setting specified in the 'resource.customizations' field of 'argocd-cm' ConfigMap" (`docs/user-guide/commands/argocd_admin_settings_resource-overrides_ignore-differences.md`).
- **Test an Application rule.** `argocd app diff checkout` applies the Application's rules client-side; an empty output with exit code 0 means everything is ignored or equal. Compare with the UI's **Diff** tab, which shows the controller's stored result.
- **Find the right manager name.** `kubectl get deploy checkout -n checkout -o yaml --show-managed-fields` lists each manager and the fields it owns. Use the exact `manager` string.
- **Check what the controller compared.** `status.sync.comparedTo.ignoreDifferences` on the Application shows the rules the last comparison used.
- **Controller logs at debug level.** `Failed to apply normalization patch: ...` with group, kind, name and namespace; `error building typed results` for managed-fields normalization that could not parse the objects (the objects are then compared un-normalized). At info level at startup or settings reload: `Ignore status for all objects`, `Not ignoring status for any object`, `Using diffing customizations to ignore resource updates`.
- **Sync side.** An operation message `Failed to normalize target resources: ...` or `failed to load openAPISchema: ...` means `RespectIgnoreDifferences` could not run.

## When to use which control

| Situation | Use | Why |
|---|---|---|
| One field on one resource is owned by a controller (HPA replicas) | `spec.ignoreDifferences` with `name` and a JSON Pointer, plus `RespectIgnoreDifferences=true` | Narrowest rule; sync keeps the controller's value |
| A webhook adds list items (sidecars, init containers) | jq `select` by name; or server-side diff, which excludes webhook mutations by default | Index-free and order-proof |
| The same controller-owned field on a kind across all apps (`caBundle`) | `resource.customizations.ignoreDifferences.<group_kind>` | One rule for the instance |
| A controller changes many fields you cannot enumerate | `managedFieldsManagers`, scoped by group, kind and name | Ownership-based; never trust a human-facing manager name |
| A team cannot edit the Application (ApplicationSet-generated) | `argocd.argoproj.io/ignore-differences` on the manifest | Lives with the resource; JSON Pointers only |
| CRD fields formatted differently (`0.1` versus `100m`) | `knownTypeFields`, or server-side diff | Canonical formatting before comparison |
| Tool-generated objects not in Git should not mark the app `OutOfSync` | `IgnoreExtraneous` on those objects, with `Prune=false` | Status only; health still counts |
| You want status in Git compared | `ignoreResourceStatusField: crd` (or `none`) | The default ignores all status |
| A field changes constantly and floods refreshes | `ignoreResourceUpdates` ([[12 - Reconciliation Timing and Webhooks]]) | Different mechanism: event filtering, not diffing |

## Sources

- `argo-cd` `docs/user-guide/diffing.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md` at v3.6.3 ("Respect ignore differences configs")
- `argo-cd` `docs/user-guide/compare-options.md` at v3.6.3
- `argo-cd` `docs/user-guide/annotations-and-labels.md` at v3.6.3 (`ignore-differences`, `compare-options`)
- `argo-cd` `docs/user-guide/commands/argocd_admin_settings_resource-overrides_ignore-differences.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`controller.ignore.normalizer.jq.timeout`)
- `argo-cd` `docs/operator-manual/reconcile.md` at v3.6.3 (`ignoreResourceUpdates`)
- `argo-cd` `docs/faq.md` at v3.6.3 (resource limits normalized)
- `argo-cd` `manifests/base/config/argocd-cm.yaml` and `manifests/base/application-controller/argocd-application-controller-statefulset.yaml` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ResourceIgnoreDifferences`, `IgnoreDifferences.Equals`, `OverrideIgnoreDiff`, `KnownTypeField`
- `argo-cd` `util/argo/normalizers/diff_normalizer.go` at v3.6.3: `NewIgnoreNormalizer`, `ignoreNormalizer.Normalize`, `jqNormalizerPatch.Apply`, `DefaultJQExecutionTimeout`, `shouldLogError`
- `argo-cd` `util/argo/normalizers/knowntypes_normalizer.go`, `util.go` and `diffing_known_types.txt` at v3.6.3
- `argo-cd` `util/argo/diff/ignore.go` at v3.6.3: `HasIgnoreDifference`, `resolvedIgnores`, `ExtractIgnoreDifferencesFromAnnotations`, `MergeResourceIgnoreDifferences`
- `argo-cd` `util/argo/diff/diff.go` and `normalize.go` at v3.6.3: `StateDiffs`, `preDiffNormalize`, `Normalize`, `newDiffNormalizer`
- `argo-cd` `util/argo/managedfields/managed_fields.go` at v3.6.3: `Normalize`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `GetResourceOverrides`, `appendResourceOverridesFromSplitKeys`, `convertToOverrideKey`, `GetDefaultDiffOptions`, `GetResourceCompareOptions`, `GetIgnoreResourceUpdatesOverrides`
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`, `normalizeTargetResources`, `getMergePatch`, `applyMergePatch`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `needRefreshAppStatus`
- `argo-cd` `gitops-engine/pkg/diff/diff.go` at v3.6.3: `Normalize`, `normalizeRole`
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3: `--ignore-normalizer-jq-execution-timeout-seconds`
- RFC 6901, JavaScript Object Notation (JSON) Pointer: https://www.rfc-editor.org/rfc/rfc6901 (read 2026-11-30)

## Key takeaways

- Diff rules come from the Application, from resource annotations, and from `argocd-cm`; they are additive, and every matching rule applies.
- JSON Pointers remove one location, jq expressions remove locations selected by content, and managed-fields managers remove fields that differ and are owned by a trusted manager.
- An empty `group` matches only the core group; `name` and `namespace` are exact.
- Failing rules fail quietly (debug log at most), so test them with `argocd admin settings resource-overrides ignore-differences` and `argocd app diff`.
- Status is ignored by default, Rollout pod templates are normalized by default, and CRD quantities need `knownTypeFields` or server-side diff.
- Ignoring a field in the diff does not stop the sync from writing it; `RespectIgnoreDifferences=true` copies live values of ignored fields into the applied object, for resources that already exist.
- The jq timeout key is `controller.ignore.normalizer.jq.timeout`, whatever the diffing page says.

## Common misconceptions

- **"`ignoreDifferences` makes Argo CD leave that field alone."** Only the diff. The sync writes Git's value unless `RespectIgnoreDifferences=true`.
- **"`managedFieldsManagers` ignores every field that manager owns."** Only the fields that differ from Git and are owned by it; and that is still broad.
- **"System-level rules override Application rules."** Neither overrides the other; they are merged.
- **"The ignore annotation supports the same syntax as `spec.ignoreDifferences`."** JSON Pointers only.
- **"`IgnoreExtraneous` hides a resource."** It only keeps a live-only resource from making the app `OutOfSync`; the resource still shows and its health still counts.
- **"`ignoreResourceUpdates` is a stronger `ignoreDifferences`."** It filters cluster events that trigger refreshes; it does not change diff results.

## Self-check questions

1. A rule `kind: Deployment, jsonPointers: [/spec/replicas]` has no effect. What is the most likely cause?
2. Why is a jq expression usually better than a JSON Pointer for sidecar containers, and what two jq outcomes make the rule fail?
3. Explain exactly which fields `managedFieldsManagers: [kube-controller-manager]` removes from the comparison.
4. Asha ignores `/spec/replicas` and pushes an unrelated change. What happens to the replica count during the sync, with and without `RespectIgnoreDifferences=true`?
5. Ravi configures `resource.customizations.ignoreDifferences.ConfigMap` with `managedFieldsManagers: [config-syncer]` and it does nothing, while a JSON Pointer in the same key works. Why, and what are two fixes?
6. Where do you set the jq timeout, and what is the default?
7. What does `ignoreResourceStatusField: crd` do, and what is the default?

> [!success]- Answers
> 1. `group` is missing. An empty group matches only the core group, and Deployments are in `apps`. Add `group: apps`.
> 2. Pointers address list items by index, which breaks when the order changes; a jq `select(.name == "...")` matches by content. The rule fails if the expression returns no result or more than one (`JQ patch did not return any data`, `JQ patch returned multiple objects`), and also on timeout.
> 3. In `preDiffNormalize`, `managedfields.Normalize` compares live and desired as typed values and, for each managed-fields entry of `kube-controller-manager` on the live object, removes from both sides the fields that are in that manager's field set **and** differ between live and desired. Fields it owns that equal Git stay.
> 4. Without the option, the sync applies Git's `replicas` and the Deployment scales to the Git value until the HPA reacts. With it, `normalizeTargetResources` removes `replicas` from the desired object and copies the live value back in before applying, so the count is unchanged. For a resource that does not exist yet, Git's value is used either way.
> 5. The key `ConfigMap` becomes the override key `ConfigMap`. The ignore normalizer parses it as core-group kind `ConfigMap`, so pointers work, but `HasIgnoreDifference` (the only path for managers) looks up `/ConfigMap` and finds nothing. Fixes: use `resource.customizations.ignoreDifferences._ConfigMap`, or put the manager rule in `.all` or in the Application's `spec.ignoreDifferences`.
> 6. `controller.ignore.normalizer.jq.timeout` in `argocd-cmd-params-cm` (env `ARGOCD_IGNORE_NORMALIZER_JQ_TIMEOUT`, flag `--ignore-normalizer-jq-execution-timeout-seconds`); the default `0s` means the built-in 1 second.
> 7. It limits the automatic `/status` ignore to CustomResourceDefinitions, so status of every other kind is compared. The default is `all`: status is ignored on every resource.

## Exercises

1. Read `NewIgnoreNormalizer` and `ignoreNormalizer.Normalize` in `util/argo/normalizers/diff_normalizer.go`. Write down, for a Deployment named `checkout`, which of these rules apply: `group: '*' kind: '*'`; `group: apps kind: Deploy*`; `kind: Deployment`; `group: apps kind: Deployment namespace: other`.
2. Take a live Deployment with an injected sidecar from your own cluster (or a docs example). Write a jq path expression that removes only the sidecar, and predict what happens if the sidecar is absent on some Deployments.
3. Design the ignore rules for an application whose Deployments are scaled by an HPA, whose Secrets are rotated by an external operator, and whose webhook configurations get `caBundle` injected. Decide for each whether it belongs in the Application, an annotation or `argocd-cm`, and whether `RespectIgnoreDifferences=true` is needed.
4. Read `normalizeTargetResources` in `controller/sync.go`. Explain why `status` is removed from the live object before the patch is computed, using the comment in the code.
5. If you have a test cluster: add a rule with a deliberate typo in the group, observe that nothing changes and nothing is logged at info level, then find the mistake with `argocd admin settings resource-overrides ignore-differences` or `argocd app diff`.

## What changed in your mental model?

Before: `ignoreDifferences` tells Argo CD to leave a field alone. After: diff rules remove fields from both sides of a comparison, nothing more. They come from several places and add up; they match by glob on group and kind but exactly on name; they fail silently; and they say nothing about what a sync writes unless `RespectIgnoreDifferences=true` copies live values in. Each rule is also a hole in drift detection, so it should be as narrow as the controller it accommodates.

## Can you explain this to a teammate?

A teammate added `ignoreDifferences` for `/spec/replicas` and is surprised that every deploy still scales the service down to 2 for a minute. In two minutes, explain why, what `RespectIgnoreDifferences=true` does step by step, and the alternative of removing the field from Git, including the one-time transition trap.

## Red-team this design

> To silence noise across 400 applications, Ravi adds to `argocd-cm`: `resource.customizations.ignoreDifferences.all` with `managedFieldsManagers: [kube-controller-manager, kubectl-edit, kubectl-client-side-apply, helm]` and `jqPathExpressions: ['.metadata.annotations', '.spec.template.metadata.annotations']`. App teams may also add `argocd.argoproj.io/ignore-differences` annotations freely. Every app has automated sync with self-heal and `RespectIgnoreDifferences=true`.

What can go wrong?

> [!success]- Discussion
> - **Hand edits become invisible:** `kubectl-edit` and `kubectl-client-side-apply` are the managers of human changes. Any field someone edits by hand and that differs from Git is removed from the diff, so drift detection and self-heal are disabled for exactly the changes that matter.
> - **`RespectIgnoreDifferences` preserves the edits:** with the option on, the sync copies the live values of ignored fields into the applied object, so a malicious image change made with `kubectl edit` is not only undetected, it is actively kept on every sync.
> - **All annotations ignored:** this hides `kubectl.kubernetes.io/restartedAt` (rollout restarts from Git), Ingress and Service annotations that change routing or exposure, and pod template annotations that drive sidecar injection or secret mounts.
> - **Free-form resource annotations:** any team can blind Argo CD to any field of its resources, including security context fields, without review of the Application; treat the annotation as a privileged control in code review.
> - **`helm` as a trusted manager:** anything installed or changed by Helm outside Argo CD is trusted over Git.
> - **Better:** narrow rules per group, kind and name; trusted managers only for controllers (never human-facing clients); no blanket annotation ignores; `RespectIgnoreDifferences` only where a controller owns the field; admission policy to block manual edits in production.

## Common interview and system-design question

*"Your Argo CD application is always OutOfSync because an HPA changes replicas. How do you fix it properly?"* A strong answer distinguishes the diff from the sync: add a narrow `ignoreDifferences` rule (group `apps`, kind, name, `/spec/replicas`) so status is correct, and add `RespectIgnoreDifferences=true` or remove `replicas` from Git so syncs do not reset the count, explaining the one-time deletion trap under client-side apply. Strong candidates compare JSON Pointers, jq and managed-fields managers, warn that manager-based rules with human-facing managers disable drift detection, mention server-side diff and server-side apply as the ownership-based alternative, and explain how to test a rule since failures are silent.

## What to build next

Read [[04 - Resource Tracking]] to see how Argo CD decides which live objects an application owns, which is the other half of "what does this diff cover?". Then [[05 - Sync Options]] covers `RespectIgnoreDifferences`, `ServerSideApply` and the other options that change what a sync writes.

**Next:** [[04 - Resource Tracking]]
