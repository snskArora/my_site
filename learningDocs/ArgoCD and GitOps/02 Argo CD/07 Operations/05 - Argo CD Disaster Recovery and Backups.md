#argocd #operations #troubleshooting #secrets

# Argo CD disaster recovery and backups

> [!abstract] What you will learn
> - Where every piece of Argo CD state lives, which of it must be backed up, which can be rebuilt, and what is lost with each component.
> - Exactly what `argocd admin export` writes at v3.6.3, what it leaves out (and why those gaps hurt in a real restore), and how `argocd admin import` creates, updates and prunes.
> - How a restored instance re-adopts the workloads already running in managed clusters, and what breaks that adoption.
> - The traps of a restore: in-flight operations that run again, applications in other namespaces silently skipped, two controllers fighting over one cluster, and a namespace deletion that cascades into every cluster.
> - How to combine a declarative Git setup with exports and secret backups into a recovery plan with known recovery point and recovery time.
> - Why a backup file is one of the most sensitive artefacts in your platform, and how to protect it.

## The problem

Argo CD itself is rarely the thing you are protecting; the workloads are. Yet when the Argo CD namespace is deleted by mistake, the management cluster dies, or an upgrade goes wrong, the question "how do we get Argo CD back" arrives at the worst moment, and with it a second question: "will the new Argo CD do something terrible to the clusters it finds?" A restore that recreates Applications with the wrong names, without their credentials, or with half-finished sync operations can do more damage than the outage.

The HA guide opens with the reassuring sentence "Argo CD is largely stateless. All data is persisted as Kubernetes objects, which in turn is stored in Kubernetes' etcd. Redis is only used as a disposable cache and can be safely rebuilt without service disruption." That is true, and it tells you exactly what to protect: a small set of Kubernetes objects. This chapter makes the set precise, walks through the built-in backup tool from its source, and lays out a recovery plan. High availability, which keeps Argo CD running through the loss of a pod or node, is a different problem covered in [[06 - Argo CD High Availability]].

## Where the state lives

```mermaid
flowchart TB
    subgraph Git["Git and registries (outside Argo CD)"]
        D["desired state: manifests, charts, values"]
        H["hydrated branches (source hydrator)"]
    end
    subgraph NS["argocd namespace (etcd)"]
        A["Applications, AppProjects, ApplicationSets"]
        CM["argocd-cm, argocd-rbac-cm, known hosts, TLS certs"]
        SEC["argocd-secret, cluster, repository and credential Secrets"]
        OTH["argocd-cmd-params-cm, notifications, GPG keys, referenced Secrets"]
    end
    subgraph Disp["Disposable"]
        R["Redis: manifests, trees, revoked tokens, OIDC tokens"]
        T["repo-server and commit-server /tmp clones"]
        M["controller memory: cluster caches"]
    end
    subgraph MC["Managed clusters"]
        W["workloads with tracking annotations"]
        SA["argocd-manager ServiceAccount and its token"]
    end
    D --> A
    A --> W
    SEC -.->|"credentials for"| SA
```

| State | Where | Back up? | Lost if not backed up |
|---|---|---|---|
| Desired state | Git, Helm and OCI registries | Already the source of truth; protect the Git server itself | Everything; outside Argo CD's scope |
| `Application`, `AppProject`, `ApplicationSet` objects | Argo CD namespace (and other namespaces for apps in any namespace) | Yes, unless all are generated from Git (app of apps, ApplicationSets) | Which apps exist, their targets and sync policies; `status` (history, last operation) |
| `argocd-cm`, `argocd-rbac-cm`, `argocd-ssh-known-hosts-cm`, `argocd-tls-certs-cm` | Argo CD namespace | Yes, or declarative in Git | SSO, RBAC, resource customizations, tracking settings, trusted hosts and CAs |
| `argocd-secret` | Argo CD namespace | Yes | `server.secretkey` (signs every Argo CD-issued token), admin and local account passwords and API token lists, webhook secrets, the self-signed server certificate |
| Cluster, repository and credential-template Secrets | Argo CD namespace, labelled `argocd.argoproj.io/secret-type` | Yes | Access to every managed cluster and private repository |
| `argocd-cmd-params-cm`, `argocd-notifications-cm`, `argocd-notifications-secret`, `argocd-gpg-keys-cm`, Secrets referenced as `$name:key` | Argo CD namespace | Yes, separately (see the next section) | Tuning, `application.namespaces`, notifications, signature verification, SSO client secrets |
| TLS Secrets for the API server, repo server, Dex; `argocd-redis` | Argo CD namespace | Usually regenerate | Regenerated or re-issued; clients may need new CAs |
| Redis contents | Redis pods, no persistence by default | No | Regeneration load, empty UI trees for a while, SSO users log in again; the logout revocation list (below) |
| Clones and caches | Repo-server and commit-server `/tmp`, controller memory | No | Re-clone and re-list on start |
| Managed workloads | Managed clusters | Not Argo CD's job (use cluster backups) | They keep running while Argo CD is down |

The last row is the reason Argo CD outages are usually survivable: the pull model means nothing in a managed cluster depends on Argo CD being up. While Argo CD is down there is no drift correction, no new deployment and no self-heal, but nothing is removed either. What [[02 - Desired State and Reconciliation Loops]] calls the reconciliation loop simply stops, and resumes when a controller with the same Applications comes back.

## What `argocd admin export` writes

`argocd admin export` (`NewExportCommand` in `cmd/argocd/commands/admin/backup.go`) talks to the Kubernetes API directly with your kubeconfig, not to the Argo CD API, so it works when the API server is down. It writes one multi-document YAML stream to stdout or to `-o <file>`, in this order:

1. `argocd-cm`, `argocd-rbac-cm`, `argocd-ssh-known-hosts-cm`, `argocd-tls-certs-cm`. Each `Get` must succeed, or the command exits.
2. Every Secret in the namespace for which `isArgoCDSecret` (`admin.go`) is true: named `argocd-secret`, or carrying the label `argocd.argoproj.io/secret-type` (cluster, repository, repo-creds, the write variants, `scm-creds`), or annotated `managed-by: argocd.argoproj.io` (Secrets the API server created). Secrets are written with their `data`, base64-encoded, not encrypted.
3. Every `AppProject` in the namespace.
4. Every `Application` in the namespace, plus those in namespaces matched by `--application-namespaces` (or, if the flag is absent, by `application.namespaces` in `argocd-cmd-params-cm`; matching uses `IsNamespaceEnabled` with glob and regular-expression patterns).
5. Every `ApplicationSet`, with the same rule using `--applicationset-namespaces` or `applicationsetcontroller.namespaces`. A forbidden list only logs a warning.

For each object, the `export` function deletes the whole `metadata` block and puts back only `name`, `labels`, `annotations` and `finalizers`, plus `namespace` when it differs from the Argo CD namespace. `uid`, `resourceVersion`, `ownerReferences`, `creationTimestamp` and `managedFields` are gone, which is what makes the file re-creatable. `status` stays unless you pass `--strip-status`; everything else at the top level, including an Application's `operation` field, stays too.

### What it leaves out

`isArgoCDConfigMap` lists only the four ConfigMaps above, and `isArgoCDSecret` only the Secrets above. At v3.6.3 an export therefore does **not** contain:

| Missing object | Consequence after a restore from the export alone |
|---|---|
| `argocd-cmd-params-cm` | Process tuning is back to defaults; `application.namespaces` is empty, so applications in other namespaces are not reconciled (and are not imported, see below) |
| Secrets referenced from `argocd-cm` as `$<secret>:<key>` (labelled `app.kubernetes.io/part-of: argocd`, as [[09 - Configuration Surfaces]] requires) | SSO client secrets and similar references resolve to nothing; logins fail |
| `argocd-notifications-cm`, `argocd-notifications-secret` | No notifications |
| `argocd-gpg-keys-cm` | Projects that require signed commits fail to compare ([[03 - Supply Chain and Source Integrity]]) |
| TLS Secrets (`argocd-server-tls`, `argocd-repo-server-tls`, `argocd-dex-server-tls`, `argocd-commit-server-tls`), `argocd-commit-server-gpg-signing-key`, `argocd-redis` | Regenerated, re-issued, or (for the signing key) hydrated commits are no longer signed with the old key |
| Anything in managed clusters (the `argocd-manager` ServiceAccount and its token Secret) | Unaffected by an Argo CD loss; needed again only if a managed cluster is rebuilt |

> [!danger] The backup file is a master key
> An export contains `server.secretkey`, every cluster's bearer token or client certificate (often cluster-admin), and every repository credential, base64-encoded. Anyone holding the file can mint Argo CD tokens and act on every managed cluster directly. Encrypt it before it leaves the cluster, store it where only the recovery role can read it, and treat a leaked backup like a leak of all those credentials at once: rotate them.

### Two documentation notes the code contradicts

- `docs/operator-manual/disaster_recovery.md` says `argocd admin export` "will not fail if you run it in the wrong namespace". At v3.6.3 the command first reads `argocd-cmd-params-cm` (unless both namespace flags are given) and then `argocd-cm`, each with `errors.CheckError`, so a namespace without Argo CD makes it exit with an error. The real trap is the opposite one: run against a namespace that holds a *different* Argo CD instance, it succeeds and exports the wrong instance. Always pass `-n` explicitly.
- The same page uses `docker run ... quay.io/argoproj/argocd:$VERSION`, matching the CLI version to the server version. That advice is sound: the export and import code reads whatever the CLI binary understands, so use the CLI from the same release as the instance.

## What `argocd admin import` does

`NewImportCommand` reads the whole file (`-` for stdin), lists the live Argo CD objects, and then reconciles them against the backup, much like a small sync:

```mermaid
flowchart TD
    L["List live objects: 4 ConfigMaps, Argo CD Secrets, Applications, AppProjects, ApplicationSets"] --> P["pruneObjects map"]
    B["SplitYAML backup"] --> E{"for each backup object"}
    E -->|"no namespace"| NS["set Argo CD namespace"]
    NS --> SK{"matches --skip-resources-with-label?"}
    E --> SK
    SK -->|"yes"| Skip["skip"]
    SK -->|"no"| AN{"Application or ApplicationSet outside allowed namespaces?"}
    AN -->|"yes"| Silent["skip silently"]
    AN -->|"no"| EX{"live object exists?"}
    EX -->|"no"| Create["Create from backup as is"]
    EX -->|"yes, equal"| Unch["unchanged"]
    EX -->|"yes, different"| Upd["Update: labels, annotations, finalizers, data or spec, status if present"]
    Create --> Rem["remove key from pruneObjects"]
    Upd --> Rem
    Unch --> Rem
    Rem --> PR{"left in pruneObjects"}
    PR -->|"--prune"| Del["delete (Applications: finalizers removed first)"]
    PR -->|"no --prune"| Need["print: needs pruning"]
```

The details that matter, in the order the code runs:

1. **Client settings.** The import raises its Kubernetes client to `QPS = 100`, `Burst = 50`.
2. **Allowed namespaces.** `--application-namespaces` and `--applicationset-namespaces` default to `application.namespaces` and `applicationsetcontroller.namespaces` in the *target* cluster's `argocd-cmd-params-cm`. On a fresh install those are empty, so every Application or ApplicationSet in another namespace is skipped with a bare `continue`: no message, and not counted. Pass the flags explicitly.
3. **Namespace mapping.** Objects without a namespace (everything that lived in the Argo CD namespace at export time) are placed in the namespace you import into. You can therefore restore an instance exported from `argocd` into a namespace with another name.
4. **Equality.** `specsEqual` compares annotations (ignoring `kubectl.kubernetes.io/last-applied-configuration`), labels, finalizers, and then `data` (Secrets, ConfigMaps), `spec` (projects, ApplicationSets) or `spec` and `status` (Applications, ignoring `reconciledAt` and `observedAt`). With `--stop-operation`, an Application that has an `operation` is never considered equal.
5. **Create.** A missing object is created exactly as it is in the backup, including an Application's `status` (the Application CRD has no status subresource, so the status is stored) and including its `operation` field. ApplicationSets do have a status subresource, so their exported status is dropped on create.
6. **Update.** `updateLive` copies labels, annotations and finalizers, then `data` for Secrets and ConfigMaps, `spec` for projects and ApplicationSets, and `spec` plus `status` (only if the backup has one) for Applications. With `--stop-operation`, it also clears the live Application's `operation`. A conflict is printed; with `--override-on-conflict`, the update is retried with the latest `resourceVersion`.
7. **Tracking.** With `--ignore-tracking`, for an object that already exists, the live value of the `argocd.argoproj.io/tracking-id` annotation and the `app.kubernetes.io/instance` label are copied into the backup object first, so importing does not change which Application claims Argo CD's own configuration objects when Argo CD manages itself ([[01 - Declarative Setup and Self-Management]]).
8. **Prune.** Live objects not found in the backup are listed as `needs pruning`. With `--prune` they are deleted; for Applications the import first removes all finalizers, so a pruned Application is deleted **without** cascading to its resources. Prompts are controlled by `--prompts-enabled`, which defaults to the local CLI configuration (off unless you turned it on), so pruning normally does not ask.
9. **Dry run.** `--dry-run` prints `created`, `updated` and `pruned` lines with `(dry run)` and changes nothing.

> [!warning] `--stop-operation` does not touch created Applications
> The flag only applies on the update path (`updateLive`) and in `checkAppHasNoNeedToStopOperation`. An Application that does not exist yet is created from the backup as is. If the export was taken while a sync was running, the restored Application carries that `operation`, and the controller will run it again, possibly a sync to an old revision with `prune`. Derived from the code: strip `operation` from the file before restoring into an empty namespace, or export with no syncs in flight.

One more edge case from the code: the prune switch has cases for Secrets, AppProjects, Applications and ApplicationSets, but the prune list also contains the four Argo CD ConfigMaps. If a hand-edited backup lacks one of them, `--prune` reaches `log.Fatalf("Unexpected kind 'ConfigMap' in prune list")` part-way through, after deleting whatever came earlier in Go's random map order.

## How a restored instance re-adopts workloads

Nothing in a managed cluster refers to the Argo CD that deployed it, except the tracking metadata on each object. With the default `annotation` method ([[04 - Resource Tracking]]), every managed object carries `argocd.argoproj.io/tracking-id: <app instance name>:<group>/<kind>:<namespace>/<name>`, plus `argocd.argoproj.io/installation-id` if an installation ID is set. The *app instance name* is the Application's name when it lives in the controller's namespace, and `<namespace>_<name>` otherwise.

A restored controller therefore adopts existing workloads, with no redeploy, when all of these hold:

- The Application has the same name, and, for apps in other namespaces, the same namespace.
- `argocd-cm` has the same `application.resourceTrackingMethod`, `application.instanceLabelKey` and `installationID` (the export includes `argocd-cm`, so restoring it covers this).
- A cluster Secret exists for the same destination (same `server` URL, or the same `name` for destinations given by name), with working credentials.
- The repository credentials let the repo server render the same manifests.

Then the first refresh finds the live objects by their tracking IDs, diffs them against Git, and reports `Synced` or `OutOfSync` as before. Automated sync applies only real differences.

For ApplicationSet-generated Applications, the export removed the owner reference. When the ApplicationSet controller next updates a generated Application (the default `sync` and the `create-update` policies), its create-or-update callback calls `controllerutil.SetControllerReference` and re-adopts it. Under `create-only` or `create-delete`, existing Applications are left alone and stay without an owner reference, so deleting the ApplicationSet later will not delete them.

> [!danger] Never run two controllers with the same Applications
> A restored instance with the same Application names and the same installation ID (it came from the same `argocd-cm`) claims exactly the same objects as the original. If the original is still running, for example after a "partial" outage of the management cluster that later recovers, both reconcile the same clusters; with self-heal on both, they overwrite each other's changes indefinitely. Before bringing up a restored instance, make sure the old controller is gone or scaled to zero, and revoke its cluster credentials if it might come back.

> [!danger] Deleting the Argo CD namespace can cascade into every cluster
> Applications declared with `resources-finalizer.argocd.argoproj.io` (all ApplicationSet-generated ones by default) are deleted by cascading to their resources ([[11 - Orphaned Resources, Finalizers and Application Deletion]]). When the namespace is deleted, Kubernetes marks every Application for deletion while the controller may still be running; any Application it processes before its own pod goes away has its workloads deleted. Derived from the finalizer mechanics: never "reinstall" Argo CD by deleting its namespace. To uninstall without touching workloads, remove the finalizers from Applications first (or delete them with `argocd app delete --cascade=false`), then delete the namespace.

## A recovery plan

Two terms help: the **recovery point objective** (RPO) is how much recent change you can afford to lose, and the **recovery time objective** (RTO) is how long recovery may take.

| Approach | What it covers | RPO | RTO | Weak spots |
|---|---|---|---|---|
| Declarative setup in Git (Argo CD config, projects, root Applications or ApplicationSets) plus secrets from an external store | Everything except runtime-generated Secrets and status | Last commit | Install, bootstrap one root Application, wait for reconciliation | Secrets created through the UI or CLI (clusters, repos, tokens) unless they are also declared; `server.secretkey` |
| `argocd admin export` on a schedule | The four ConfigMaps, Argo CD Secrets, projects, Applications, ApplicationSets, status | Last export | One `import` | The gaps listed above; in-flight `operation` fields; the file is a master key |
| Cluster-level backup of the namespace (a backup tool or etcd snapshot) | Every object in the namespace, including the gaps | Last backup | Tool-dependent restore | Restores everything verbatim, including `operation` fields and owner references whose UIDs no longer exist |
| Standby instance in another cluster, kept in sync from Git | Continuous | Seconds to minutes | Switch DNS, scale up the standby controller | Must stay scaled down or credential-less until failover (two-controller fight) |

The usual answer combines the first two: Git for everything you can declare ([[01 - Declarative Setup and Self-Management]], [[02 - App of Apps and Cluster Bootstrapping]]), external secret storage for credentials ([[05 - Secrets in GitOps]]), and a scheduled export as the safety net for whatever was created imperatively, plus a separate backup of the objects the export omits.

A restore into a new cluster, in order:

1. Install the **same Argo CD version** as the backup came from ([[02 - Upgrades and Breaking Changes]] for why versions matter), with the controller scaled to zero if you want to inspect before anything reconciles.
2. Restore the objects the export omits: `argocd-cmd-params-cm` (with `application.namespaces`), referenced Secrets, notifications, GPG keys.
3. `argocd admin import -n argocd --dry-run --application-namespaces '<globs>' --applicationset-namespaces '<globs>' backup.yaml`, read the output, then run it without `--dry-run`.
4. Check that no restored Application has an unexpected `operation`, that cluster Secrets connect (`argocd admin cluster stats`), and that repositories authenticate.
5. Make sure the old instance cannot reconcile, then scale the controller up and watch the first refreshes: everything should be `Synced` or show only real drift.
6. Update webhooks and DNS if the API server's address changed; users log in again.

## Example

Ravi wants a nightly safety-net export of the `argocd` namespace (apps also live in `team-*` namespaces), written to a dedicated volume that only the recovery role can read, from a ServiceAccount with exactly the permissions the export needs.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: argocd-backup
  namespace: argocd
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-backup
  namespace: argocd
rules:
  - apiGroups: [""]
    resources: ["configmaps", "secrets"]
    verbs: ["get", "list"]
  - apiGroups: ["argoproj.io"]
    resources: ["appprojects", "applications", "applicationsets"]
    verbs: ["list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: argocd-backup
  namespace: argocd
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: argocd-backup
subjects:
  - kind: ServiceAccount
    name: argocd-backup
    namespace: argocd
---
# With application.namespaces set, export lists Applications and ApplicationSets across all namespaces.
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: argocd-backup-apps
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["applications", "applicationsets"]
    verbs: ["list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: argocd-backup-apps
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: argocd-backup-apps
subjects:
  - kind: ServiceAccount
    name: argocd-backup
    namespace: argocd
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: argocd-export
  namespace: argocd
spec:
  schedule: "15 2 * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        spec:
          serviceAccountName: argocd-backup
          restartPolicy: OnFailure
          containers:
            - name: export
              image: quay.io/argoproj/argocd:v3.6.3
              command: ["/bin/sh", "-c"]
              args:
                - argocd admin export -n argocd -o /backup/argocd-$(date +%Y%m%d).yaml
              volumeMounts:
                - name: backup
                  mountPath: /backup
          volumes:
            - name: backup
              persistentVolumeClaim:
                claimName: argocd-backup
```

The restore after losing the management cluster, from a workstation with the new cluster's kubeconfig:

```bash
argocd admin import -n argocd --dry-run \
  --application-namespaces 'team-*' --applicationset-namespaces 'team-*' \
  argocd-20261130.yaml
argocd admin import -n argocd \
  --application-namespaces 'team-*' --applicationset-namespaces 'team-*' \
  argocd-20261130.yaml
```

> [!info] Built from
> `cmd/argocd/commands/admin/backup.go` (`NewExportCommand`, `NewImportCommand`, `export`, `updateLive`) and `admin.go` (`isArgoCDSecret`, `isArgoCDConfigMap`, `getAdditionalNamespaces`) at v3.6.3, which define the objects read and therefore the RBAC verbs; `docs/operator-manual/disaster_recovery.md` and `docs/user-guide/commands/argocd_admin_import.md` at v3.6.3. The PersistentVolumeClaim `argocd-backup` is assumed to exist. The export also reads `argocd-cmd-params-cm`, covered by the Role. Encrypting and shipping the file off-cluster is left to your tooling, because the stock image has no encryption tool for this.

The export runs in-cluster with the ServiceAccount's token (the `--kubeconfig` flag is documented as "Only required if out-of-cluster"). Because `application.namespaces` is set, the export switches to cluster-wide lists for Applications and ApplicationSets and filters them, which is why the ClusterRole is needed. The import's explicit namespace flags make sure `team-*` Applications are not silently skipped on the fresh cluster, whose `argocd-cmd-params-cm` was restored in step 2 of the plan or is still empty.

## Under the hood

The export and import paths in the order they run, all in `argo-cd` at v3.6.3:

1. **`cmd/argocd/commands/admin/admin.go`, `NewAdminCommand`.** Registers `export` and `import` under `argocd admin`, whose description says it "requires direct Kubernetes access".
2. **`NewExportCommand`.** Builds a dynamic client from `cli.AddKubectlFlagsToCmd` (kubeconfig, context, `-n`), creates namespaced clients with `newArgoCDClientsets`, calls `getAdditionalNamespaces` (a strict `Get` of `argocd-cmd-params-cm`) unless both namespace flags were given, switches the Application and ApplicationSet clients to cluster scope when extra namespaces apply, then `Get`s the four ConfigMaps, lists Secrets (filter `isArgoCDSecret`), AppProjects, Applications and ApplicationSets (filter `IsNamespaceEnabled`), passing each to `export`.
3. **`export`.** Saves name, finalizers, apiVersion, kind, labels, annotations and namespace; removes `metadata` (and `status` with `--strip-status`); restores the saved fields (namespace only if not the Argo CD namespace); marshals with `sigs.k8s.io/yaml` and writes `---`.
4. **`NewImportCommand`.** Sets QPS and burst, reads the input, resolves allowed namespaces, lists live objects into `pruneObjects` keyed by `kube.ResourceKey`, splits the backup with `kube.SplitYAML`, and for each object applies the skip label, namespace defaulting, kind-specific client and namespace filter, optional `updateTracking`, then create, unchanged (`specsEqual` and `checkAppHasNoNeedToStopOperation`) or update (`updateLive`, `retry.RetryOnConflict` with `--override-on-conflict`).
5. **Prune loop.** For each remaining live object: skip label check, then with `--prune` the kind switch (Applications get `SetFinalizers(nil)` first), `promptUtil.Confirm`, and `Delete`; without it, `needs pruning`.
6. **Supporting code.** `util/security/application_namespaces.go`, `IsNamespaceEnabled`; `util/session/state.go`, `loadRevokedTokens`; `applicationset/controllers/applicationset_controller.go`, `createOrUpdateInCluster` (re-adoption with `SetControllerReference`); `manifests/crds/application-crd.yaml` (`subresources: {}`) and `applicationset-crd.yaml` (status subresource).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| After import, applications in `team-*` namespaces are missing, no error shown | Target `argocd-cmd-params-cm` has no `application.namespaces`; import skips them silently | Restore `argocd-cmd-params-cm` first or pass `--application-namespaces` and `--applicationset-namespaces` |
| A restored Application immediately starts syncing an old revision | Export captured an in-flight `operation`; created objects keep it | Remove `operation` from the backup before importing into an empty namespace; export with no syncs running |
| SSO login fails after restore with otherwise working config | Referenced Secrets (`$name:key`) were not in the export | Back them up separately or source them from an external store |
| Projects with signature verification show comparison errors | `argocd-gpg-keys-cm` not exported | Restore the GPG keys ConfigMap |
| Everything `Unknown` with cluster connection errors | Cluster Secrets restored but tokens expired or rotated, or exec-based credentials depend on the old cluster's workload identity | Re-register clusters (`argocd cluster add`) or update the Secrets |
| Applications show every resource as missing and want to create them | Application names or namespaces changed, tracking settings or installation ID differ, or a different destination | Restore with identical names and `argocd-cm`; fix destinations |
| Two Argo CD instances fight, resources flap | Old controller still running with the same Applications and installation ID | Stop the old controller and revoke its credentials |
| Workloads deleted across clusters during a "reinstall" | Namespace deleted while Applications had resource finalizers and the controller was alive | Remove finalizers or non-cascade delete before deleting the namespace; restore workloads from Git |
| `export` exits with a not-found error | Wrong namespace (no `argocd-cmd-params-cm` or `argocd-cm`), despite the docs saying it will not fail | Pass `-n <argocd namespace>` |
| `import --prune` aborts with `Unexpected kind 'ConfigMap' in prune list` | The backup lacks one of the four Argo CD ConfigMaps | Use an unedited export; review what was already pruned |
| CI pipelines get `invalid session` after restore | `argocd-secret` not restored, so `server.secretkey` and the token lists changed | Restore `argocd-secret` or issue new API tokens |
| Generated Applications not deleted when their ApplicationSet is deleted | Owner references were stripped by export and the ApplicationSet uses `create-only` or `create-delete` | Delete them explicitly, or let a `sync` policy re-adopt them first |

## Debugging

- **Inspect a backup before trusting it:** count objects per kind (`grep -c '^kind: Application$' backup.yaml` and so on), check for `operation:` at the top level of Applications, and confirm the expected namespaces appear.
- **Rehearse:** run `argocd admin import --dry-run` against a scratch cluster with the same Argo CD version. Lines read `<group>/<kind> <name> in namespace <ns> created (dry run)`, `updated (dry run)`, `<group>/<kind> <name> needs pruning`, and the run ends with `Import process completed successfully in namespace <ns> at <time>, duration: <d>`. Forbidden or not-found errors per object appear as warnings and do not stop the import.
- **After restore:** `argocd admin cluster stats` for connection status and cached resources per cluster; `argocd app list` for sync and health; Application conditions for `ComparisonError` with repository or cluster messages ([[07 - The Troubleshooting Playbook]]).
- **Metrics:** `argocd_cluster_connection_status` should return to 1 for every cluster and `argocd_app_info` should show the expected sync and health mix ([[03 - Argo CD Metrics and Alerting]]).
- **Who claims an object:** read its `argocd.argoproj.io/tracking-id` and `argocd.argoproj.io/installation-id` annotations and compare with the restored Application name and `argocd-cm`.

## When to use which approach

| Situation | Approach | Trade-off |
|---|---|---|
| Argo CD config, projects and apps can all be declared | Declarative setup in Git, bootstrapped from one root Application | Discipline: nothing may be created through the UI |
| Teams create apps, clusters or repos through the UI or CLI | Scheduled `argocd admin export`, encrypted and stored off-cluster | Must add the omitted objects separately; file protection |
| Need everything in the namespace, verbatim | Cluster-level backup tool or etcd snapshot | Restores in-flight operations and stale owner references too |
| RTO of minutes for a large fleet | Warm standby fed from the same Git, controller scaled down | Strict procedure to avoid two active controllers |
| Before a major upgrade | Export (the upgrade overview recommends a backup for major releases) plus a tested rollback path | Rollback across CRD changes still needs care |
| Migrating Argo CD to a new namespace or cluster | Export, import into the new namespace (namespace-less objects follow), then switch | Apps in other namespaces keep their namespace; old instance must stop first |

## Sources

- `argo-cd` `cmd/argocd/commands/admin/backup.go`, `NewExportCommand`, `NewImportCommand`, `export`, `updateLive`, `updateTracking`, `checkAppHasNoNeedToStopOperation`, `isSkipLabelMatches`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/admin.go`, `NewAdminCommand`, `newArgoCDClientsets`, `isArgoCDSecret`, `isArgoCDConfigMap`, `specsEqual`, `getAdditionalNamespaces`, at v3.6.3
- `argo-cd` `common/common.go`, ConfigMap names, `LabelKeySecretType`, `AnnotationKeyManagedBy`, `AnnotationInstallationID`, at v3.6.3
- `argo-cd` `util/security/application_namespaces.go`, `IsNamespaceEnabled`, at v3.6.3
- `argo-cd` `util/settings/settings.go` and `util/settings/accounts.go` (keys stored in `argocd-secret`), at v3.6.3
- `argo-cd` `util/session/state.go`, `loadRevokedTokens`, `RevokeToken`, at v3.6.3
- `argo-cd` `util/cli/cli.go`, `AddKubectlFlagsToSet`, at v3.6.3
- `argo-cd` `applicationset/controllers/applicationset_controller.go`, `createOrUpdateInCluster`, `createInCluster`, at v3.6.3
- `argo-cd` `manifests/crds/application-crd.yaml`, `applicationset-crd.yaml`, `appproject-crd.yaml`, at v3.6.3
- `argo-cd` `docs/operator-manual/disaster_recovery.md`, `docs/operator-manual/high_availability.md` (introduction), `docs/operator-manual/upgrading/overview.md`, `docs/user-guide/resource_tracking.md`, `docs/user-guide/commands/argocd_admin_export.md`, `docs/user-guide/commands/argocd_admin_import.md`, at v3.6.3

## Key takeaways

- Argo CD's durable state is a small set of Kubernetes objects; Redis, clones and caches are disposable, and managed workloads keep running while Argo CD is down.
- `argocd admin export` writes four ConfigMaps, Argo CD-labelled Secrets, projects, Applications and ApplicationSets, with metadata reduced to name, labels, annotations, finalizers and (outside the Argo CD namespace) namespace; it omits `argocd-cmd-params-cm`, referenced Secrets, notifications and GPG keys.
- The export is a master key: it contains `server.secretkey` and every cluster and repository credential.
- `argocd admin import` creates, updates and optionally prunes; it silently skips apps outside the allowed namespaces of the target, recreates Applications with any captured `operation`, and prunes Applications without cascade.
- A restored instance adopts running workloads when names, namespaces, tracking settings, installation ID, cluster destinations and credentials match.
- The two catastrophic mistakes are running two controllers over the same Applications and deleting the Argo CD namespace while Applications carry resource finalizers.
- Combine Git for everything declarable, an external secret store, a scheduled encrypted export, and a rehearsed restore.

## Common misconceptions

- **"The export is a complete backup of Argo CD."** It omits `argocd-cmd-params-cm`, referenced Secrets, notifications configuration and GPG keys.
- **"Redis must be backed up."** It holds only regenerable caches and session state; see [[07 - Redis and the Caching Layers]] for what is lost and how each piece comes back.
- **"Restoring Argo CD redeploys every workload."** With matching names and tracking settings, the restored controller adopts the existing objects and applies only real differences.
- **"`--stop-operation` makes a restore safe from replayed syncs."** It acts only on Applications that already exist.
- **"`import --prune` deletes the resources of pruned Applications."** It removes their finalizers first, so their resources stay.
- **"If Argo CD is down, our clusters are unmanaged and at risk of being cleaned up."** Nothing is removed while it is down; the risk is the restore and the namespace deletion, not the outage.

## Self-check questions

1. Which three categories of Secret does `isArgoCDSecret` select?
2. Name four objects an export at v3.6.3 does not contain, and the symptom each causes after a restore.
3. You import a backup into a fresh install. Why might Applications from `team-a` be missing, and what tells you so?
4. An Application was mid-sync when the export ran. What happens when you import it into an empty namespace with `--stop-operation`?
5. What conditions let a restored controller adopt existing workloads without redeploying them?
6. Why should the old controller be stopped before a restored instance starts, even though the restored instance has the same configuration?
7. What does `argocd admin import --prune` do to an Application that is not in the backup, and to its resources?

> [!success]- Answers
> 1. The Secret named `argocd-secret`; any Secret with the label `argocd.argoproj.io/secret-type`; any Secret annotated `managed-by: argocd.argoproj.io`.
> 2. `argocd-cmd-params-cm` (tuning lost, `application.namespaces` empty so other-namespace apps not reconciled), Secrets referenced as `$name:key` (SSO and similar references fail), `argocd-notifications-cm` and `argocd-notifications-secret` (no notifications), `argocd-gpg-keys-cm` (signature-verified projects fail to compare). The TLS Secrets and `argocd-redis` are also omitted but regenerate.
> 3. The target's `argocd-cmd-params-cm` has no `application.namespaces`, so the import's allowed-namespace list is empty and each `team-a` Application hits a silent `continue`. Nothing tells you, except the missing `created` lines; pass `--application-namespaces`.
> 4. The Application does not exist, so it is created as is, including its `operation`; `--stop-operation` only affects the update path. The controller then runs that operation.
> 5. Same Application name (and namespace for apps outside the control-plane namespace), same tracking method, label key and installation ID in `argocd-cm`, cluster Secrets for the same destinations with valid credentials, and repository access that renders the same manifests.
> 6. Both instances have the same Application names and installation ID, so both claim the same objects by tracking ID; with self-heal they overwrite each other.
> 7. It removes the Application's finalizers and then deletes it, so the Application disappears but its resources in the destination cluster stay.

## Exercises

1. Read `isArgoCDSecret` and `isArgoCDConfigMap`, list every object in your own Argo CD namespace (or a mental model of a typical one), and mark which an export would include. Design the extra backup for the rest.
2. Write a short script (in any language) that reads an export file and reports, per kind, how many objects it holds, which Applications have a top-level `operation`, and which namespaces appear. Explain what each check protects against.
3. Predict the output of `argocd admin import --dry-run` for a backup taken yesterday against an instance where one Application was created today and one AppProject was deleted today.
4. Design a warm-standby setup for an instance managing 40 clusters, including how you guarantee only one controller is active and how you switch DNS and webhooks.
5. Read `updateLive` and explain why importing an older backup over a running instance reverts credentials rotated since the backup and drops `argocd-cm` keys added since the backup, while an Application's `status` is kept when the backup was taken with `--strip-status`.

## What changed in your mental model?

Before: "back up Argo CD" means dump the namespace, and restoring means applying it. After: the durable state is a known, small set of objects; the built-in export captures most but not all of it and carries the keys to every cluster; the import behaves like a small sync with its own blind spots (allowed namespaces, created operations, non-cascading prune); and the real risks of a recovery are not data loss but a restored instance acting on clusters: replaying operations, fighting an old controller, or a namespace deletion cascading through finalizers.

## Can you explain this to a teammate?

A teammate proposes: "Let's just add a nightly `argocd admin export` and call DR done." In two minutes, explain what the export misses, why the file must be encrypted and access-controlled, what the import does with applications in other namespaces and with in-flight operations, and why a restore needs the old controller stopped first.

## Red-team this design

> The platform team's DR runbook: nightly `argocd admin export > backup.yaml` from a laptop with the default kubeconfig context, committed to the platform Git repository so it is versioned. To restore, install the latest Argo CD release in a new cluster, run `argocd admin import - < backup.yaml`, and point DNS at it. To reinstall a broken instance, `kubectl delete namespace argocd` and start over.

What can go wrong?

> [!success]- Discussion
> - **Default kubeconfig context:** the export may target the wrong cluster or namespace; at best it fails, at worst it exports another instance. Pass `--context` and `-n` explicitly and verify object counts.
> - **Backup in Git:** the file contains `server.secretkey` and every cluster and repository credential in base64; everyone with read access to the repository now has cluster-admin on the fleet. Encrypt and store it with restricted access.
> - **Latest release on restore:** import and the controller then run a different version than the data came from; CRD and behaviour changes may bite. Restore with the same version, then upgrade.
> - **Plain import:** applications in other namespaces are skipped silently on the fresh install; in-flight operations are replayed; omitted objects (`argocd-cmd-params-cm`, referenced Secrets, notifications, GPG keys) are missing.
> - **DNS switch without stopping the old instance:** if the old cluster comes back, two controllers fight over every cluster.
> - **`kubectl delete namespace argocd`:** Applications with resource finalizers can cascade-delete workloads in every managed cluster while the controller is still alive.
> - **Better design:** declarative Argo CD configuration in Git with secrets from an external store, an in-cluster scheduled export with a least-privilege ServiceAccount, encrypted off-cluster storage, a separate backup of omitted objects, a rehearsed same-version restore with explicit namespace flags and an `operation` check, a fencing step for the old instance, and an uninstall procedure that removes finalizers first.

## Common interview and system-design question

*"Your Argo CD management cluster is gone. Walk me through getting back to normal, and what you would have done beforehand."* A strong answer separates what keeps running (workloads in managed clusters) from what stopped (reconciliation), lists the durable state and where each piece comes from (Git, external secret store, export), describes a same-version restore with omitted objects first, an import with explicit namespace flags and a check for captured operations, and explains adoption through tracking IDs, names and installation ID. Strong candidates fence the old instance, treat the backup as a credential store, mention the logout-revocation and `server.secretkey` consequence, and warn against deleting the namespace with finalizers in place.

## What to build next

Do exercise 2, then rehearse a restore on a scratch cluster. Then read [[06 - Performance Tuning]]: a restored instance with hundreds of applications refreshing at once is the first load test it gets.

**Next:** [[06 - Performance Tuning]]
