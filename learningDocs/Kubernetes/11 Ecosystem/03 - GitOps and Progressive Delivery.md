#kubernetes #ecosystem #operations

# GitOps and Progressive Delivery

> [!abstract] What you will learn
> - What GitOps means as four testable principles, and what it adds to `kubectl apply` in a pipeline.
> - How a GitOps tool works in Kubernetes terms: a controller whose desired state is in Git and whose writes are ordinary API requests.
> - How drift detection depends on field ownership and on mutating admission, and why two controllers can undo each other's work for ever.
> - How pruning, ordering and health checks work in Flux, and where Argo CD differs.
> - How canary and blue-green releases are built from ReplicaSets, Services, EndpointSlices and route weights.
> - A canary traced object by object, and its effect on autoscaling, disruption budgets and readiness.
> - Where continuous integration ends and delivery begins, and how a change moves between environments.

## Summary

Two questions decide how safely software reaches a cluster. *How does the desired state get into the cluster?* GitOps answers that one. *How do users meet a new version?* Progressive delivery answers the second. They are independent: you can use either without the other.

**GitOps** puts the desired state in a versioned store, usually Git, and runs a controller that keeps applying it. The controller uses the same API as `kubectl`. It owns fields, meets admission and can conflict with other writers like everyone else.

**Progressive delivery** releases a version to a small share of traffic, measures it, and then continues or goes back. Kubernetes has no object for this. The tools build it from parts you know: one ReplicaSet for each version, Services that select one version, and a weight in a route.

This is a short chapter. The vault has a complete series on Argo CD, Argo Rollouts and GitOps, which starts at [[00 - How to Read This Book]]. It covers installation, configuration, permissions, scaling and threat models. This chapter adds the Kubernetes side, and says which part of that series to open for each topic.

| Project | Version described here | Kubernetes versions it names |
|---|---|---|
| OpenGitOps principles | v1.0.0 | Not applicable |
| Flux | v2.10.2 (2026-12-10) | 1.35, 1.36, "1.37 and later" |
| Argo CD | v3.6.7 (2026-12-15), in outline | 1.34 to 1.37 |
| Argo Rollouts | v1.11.0 (2026-12-09) | End-to-end tests run on 1.34 to 1.37 |
| Gateway API plugin for Argo Rollouts | v0.18.0 (2026-11-18) | Not stated |
| Flagger | v1.45.0 (2026-09-01) | One end-to-end job names 1.35 |

The table was read on 2026-12-28. The Argo CD series is pinned to Argo CD v3.6.3 and Argo Rollouts v1.10.2, so it is slightly behind these releases. None of the projects names Kubernetes 1.38 explicitly yet. Test before you upgrade a cluster that depends on them.

## The GitOps model in one page

The OpenGitOps project defines four principles for the desired state of a managed system (v1.0.0). The right column is my reading of each for Kubernetes.

| Principle | Statement, shortened | In Kubernetes terms |
|---|---|---|
| Declarative | The desired state is expressed declaratively | Manifests, or something that renders to manifests, such as [[01 - Kustomize]] or [[02 - Helm]] |
| Versioned and immutable | It is stored with immutability and a complete history | A Git commit, or an image-registry artifact named by digest |
| Pulled automatically | Software agents pull it from the source | A controller fetches it. Nobody pushes with a cluster credential |
| Continuously reconciled | Agents observe the system and attempt to apply the desired state | A reconcile loop, not a one-time job |

A pipeline that runs `kubectl apply` after each merge can meet the first two. It fails the last two: it needs a credential for the cluster, and it does nothing about a change made one minute later.

Git is only the usual store. The glossary of the principles accepts any store with immutable versions, access control and an audit trail. Flux can read OCI (Open Container Initiative) artifacts from an image registry and does not then need the Git server at run time.

**What you gain:** a review before each change, a history of intent, a way to rebuild the configuration of a cluster, and no cluster credentials in the build system.

**What you do not gain:** Git holds the desired state only. It does not hold database contents, volumes, or the values that other controllers wrote. [[07 - Backup, Restore and Disaster Recovery]] covers the limits of Git as a recovery path. The controller also becomes a powerful identity, because whoever can merge to the branch can act through it.

For more, open the part "01 GitOps Foundations" of the Argo CD series.

## What a GitOps controller does

### A reconcile loop with a remote desired state

[[01 - Controllers, Informers and the Reconciliation Loop]] describes a normal controller: read `spec`, read the observed state, act on the difference. A GitOps controller changes one part. The custom resource holds only a pointer, and the desired state itself is outside the cluster.

```mermaid
flowchart LR
  G["Git commit"] --> F["1. Fetch"]
  F --> B["2. Build manifests"]
  B --> D["3. Compare with live objects"]
  D --> A["4. Apply differences"]
  A --> P["5. Prune removed objects"]
  P --> H["6. Check health, write status"]
  H -- "timer, new commit, or watch event" --> F
```

It is level-triggered like any other controller. A webhook from the Git server only makes the loop start sooner. A lost webhook costs time, not correctness, as long as the timer runs.

Steps 3 to 5 are normal API requests. Authentication, authorization, admission and validation all apply. A GitOps tool can therefore do no more than its ServiceAccount, or the account it impersonates, may do ([[03 - Authorization and RBAC]]).

### Flux: one controller for each step

Flux splits the loop into controllers that communicate through custom resources. Each has its own API group under `toolkit.fluxcd.io`.

| Controller | Main kinds | Job |
|---|---|---|
| source-controller | `GitRepository`, `OCIRepository`, `HelmRepository`, `HelmChart`, `Bucket` | Fetches a source, verifies it, and offers it inside the cluster as an artifact with a revision |
| kustomize-controller | `Kustomization` | Builds manifests from an artifact, applies them, prunes, checks health |
| helm-controller | `HelmRelease` | Runs Helm install, upgrade, test and rollback as a loop |
| notification-controller | `Provider`, `Alert`, `Receiver` | Sends events out, and accepts webhooks that trigger a reconcile |
| image-reflector-controller | `ImageRepository`, `ImagePolicy` | Scans a registry and selects a tag by policy |
| image-automation-controller | `ImageUpdateAutomation` | Commits the selected tag to Git |

An optional component, source-watcher, composes and splits artifacts.

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: shop
  namespace: shop
spec:
  interval: 1m
  url: https://git.example.com/platform/shop.git
  ref:
    branch: main
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: web
  namespace: shop
spec:
  interval: 10m
  sourceRef:
    kind: GitRepository
    name: shop
  path: ./apps/web/production
  prune: true
  wait: true
  timeout: 5m
  serviceAccountName: web-deployer
```

Do not confuse this `Kustomization` with the file `kustomization.yaml` of [[01 - Kustomize]]. The Flux kind is an object in the cluster that says *where* such a directory is and *how* to apply it.

> [!warning] The default identity is cluster administrator
> Documented: without `serviceAccountName`, a Flux Kustomization is applied with cluster-admin rights. On a shared cluster, set the field, and start kustomize-controller with `--default-service-account` so that a forgotten field is not a privilege.

### Drift detection and field ownership

*Drift* is a difference that appeared in the cluster and not in Git. To find it, a tool must answer a harder question than "are the two files equal?". The live object also holds defaults, `status`, and fields from other writers. The useful question is: *if I applied my manifest now, would anything change?*

Flux lets the API server answer. For each object, kustomize-controller:

1. sends the manifest as a **server-side apply dry run**, with force, under the field manager `kustomize-controller`;
2. compares the answer with the live object: labels, annotations, and everything outside `metadata` and `status`;
3. sends the real apply only if they differ, so that an unchanged object is not written again.

(Derived from `ssa/manager_apply.go` and `ssa/manager_diff.go` in `fluxcd/pkg` at `ssa/v0.83.1`.)

This inherits the rules of [[06 - Declarative Management and Server-Side Apply]]:

| Situation | Result |
|---|---|
| Git sets a field and somebody changes it | Drift. The next reconcile forces the Git value |
| Git does not set a field and a controller sets it | No drift. The dry run leaves the field alone |
| Git sets part of an *atomic* list and somebody changes another part | Drift. The whole list belongs to one manager |
| You remove a field from Git and nobody else owns it | The field is deleted, or returns to its default |

There is one deliberate exception. Flux also takes back fields written by managers whose name starts with `kubectl`, even fields that Git never set. That is why a label added with `kubectl` disappears, and why the documentation warns about `kubectl rollout restart`: Flux removes the `restartedAt` annotation, and the Pods are replaced once more. The documented way to keep such an addition is `--field-manager=flux-client-side-apply`.

Argo CD v3.6 uses client-side apply by default, and compares with a three-way diff against the last-applied annotation. With the sync option `ServerSideApply=true`, it applies with `--server-side --force-conflicts` under the manager `argocd-controller`, and compares with a server-side dry run. The sub-module "Sync, Diff and Health" of the Argo CD series explains both.

### Drift and mutating admission

A mutating webhook or policy can change an object after you send it ([[05 - Admission Control, Webhooks and CEL Policies]]). Then the live object may never equal the file.

- **Mutation of Pods causes no drift.** Sidecar injection changes the Pod, not the Deployment. Git describes the Deployment.
- **Mutation of an object that is in Git can cause drift,** depending on the comparison. A server-side dry run passes through mutating admission too, so prediction and live object contain the same mutation. A client-side comparison does not know about the webhook. If the webhook changes a value that Git sets, the object stays different for ever.
- **Argo CD's server-side diff leaves webhook changes out by default.** The compare option `IncludeMutationWebhook=true` includes them.
- **A webhook that does not support dry run blocks the comparison.** If its configuration declares side effects, the API server rejects the dry-run request, and the tool cannot compare the object.

The best repair is to write the final value in Git, so that the webhook has nothing to change. The second best is an ignore rule for exactly that field.

### Pruning

Apply never deletes an object whose file is gone. A GitOps tool needs a memory of what it applied before.

| | Flux Kustomization | Argo CD Application |
|---|---|---|
| Memory | A list of object references in `status.inventory` | A tracking annotation, `argocd.argoproj.io/tracking-id`, on each object |
| On by default | You must choose: `spec.prune` is required | No. Automated sync does not prune unless `prune: true` |
| What is deleted | Objects in the old inventory that are missing from the new build | Tracked objects that are missing from the rendered manifests |
| Guard | Only objects that still carry this Kustomization's owner labels | Automated prune refuses to empty an Application unless `allowEmpty: true` |
| Protect one object | `kustomize.toolkit.fluxcd.io/prune: disabled` | `argocd.argoproj.io/sync-options: Prune=false` |

Flux deletes with background propagation, so dependents are removed later by the garbage collector ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).

> [!warning] A rename can be a deletion
> Documented for Flux: if you rename a Kustomization that has `prune: true`, all of its workloads are deleted and created again. Moving a file from one Kustomization to another has the same risk. Turn pruning off first, move, check the new owner, and then turn it on again. Protect Namespaces and PersistentVolumeClaims from pruning, because deleting them can delete data.

### Ordering and health

Kubernetes accepts most objects in any order, and controllers wait for what is missing. A few cases need order: a definition before its custom resources, a namespace before its contents, and a webhook's server before the objects that it checks.

**Flux** applies one Kustomization in stages. First come CustomResourceDefinitions (CRDs, the objects that define new kinds), Namespaces, ClusterRoles and CSIDrivers, and it waits for them. Then come kinds whose name ends in `Class`, and it waits again. Then comes the rest. Between Kustomizations, `spec.dependsOn` waits until the other one is `Ready`. This says more when the other one uses `wait: true` or `healthChecks`, because `Ready` then includes the health of its workloads.

**Argo CD** orders one sync by phase (`PreSync`, `Sync`, `PostSync`), then by the annotation `argocd.argoproj.io/sync-wave`, then by kind and name. It waits for a wave to be healthy before the next one.

*Health* means reading `status`. For a Deployment that is the information `kubectl rollout status` uses. For a custom resource the tool needs a convention or a rule: Flux uses kstatus, a library that interprets common conditions, or a CEL (Common Expression Language) expression. Argo CD uses built-in checks and Lua scripts. A custom resource that never reports a condition can look healthy while it is broken.

### Why controllers fight

Two loops with different desired values for one field never finish. Each is correct from its own view. The three usual cases:

| Field | First writer | Second writer | Repair |
|---|---|---|---|
| `spec.replicas` | GitOps tool | HorizontalPodAutoscaler | Remove the field from Git, after the handover described in [[06 - Declarative Management and Server-Side Apply]] |
| Route weights | GitOps tool | Progressive delivery tool | Ignore only the weights, or let the delivery tool create the route |
| Any field of one object | GitOps tool A | GitOps tool B, or two applications of one tool | One owner for each object |

`metadata.managedFields` names the writers:

```bash
kubectl -n shop get deployment web --show-managed-fields -o yaml
```

| Manager | Operation | Subresource | Meaning |
|---|---|---|---|
| `kustomize-controller` | `Apply` | | Flux |
| `argocd-controller` | `Apply` | | Argo CD with server-side apply |
| `kube-controller-manager` | `Update` | `scale` | The HorizontalPodAutoscaler |
| `kubectl-edit`, `kubectl-client-side-apply` | `Update` | | A person or a script |

Look at the field that changes and at `time`. If the owner of one field alternates between two names, you have found the fight.

When a second writer is legitimate, tell the tool to leave that field alone. In Flux this is `spec.ignore` of the Kustomization:

```yaml
spec:
  ignore:
    - paths: [/spec/replicas]
      target:
        kind: Deployment
        name: web
```

If another manager owns the field through apply, Flux drops it from its request. Otherwise it copies the live value into its request, provided that the manifest contains the field. A plain field that the manifest leaves out is not touched anyway. Always set `target`: without it, the rule applies to every object of the Kustomization.

In Argo CD the equivalent is `ignoreDifferences`. By default it affects only the comparison, and a sync still writes the Git value. The sync option `RespectIgnoreDifferences=true` makes it count during the sync as well.

## Argo CD and Flux compared

Both meet the four principles. They differ in shape. The last column is my judgement.

| Aspect | Argo CD v3.6 | Flux v2.10 | What it means |
|---|---|---|---|
| Structure | An application platform: API server, repository server, application controller, Redis cache | A set of controllers with custom resources, and no API server of its own | Argo CD brings more parts and a product for users. Flux feels like an extension of Kubernetes |
| Unit of delivery | `Application`, grouped by `AppProject` | `Kustomization` or `HelmRelease`, plus a source object | Similar expressive power |
| User interface | Web interface and command-line tool included | Command-line tool. Web interfaces are separate projects | Choose Argo CD if many developers want to look at deployments in a browser |
| Permissions | Its own roles and single sign-on, in addition to Kubernetes RBAC (role-based access control) | Kubernetes RBAC with impersonation | Two permission systems give flexibility and need two reviews |
| Helm | Renders the chart and applies the result. There is no Helm release | Runs real Helm releases | With Flux, `helm list` works. With Argo CD, charts pass through one common diff and sync |
| Apply method | Client-side by default, server-side as an option | Server-side in kustomize-controller | See the section on drift |
| Manual changes | Reverted only with `selfHeal: true` | Reverted at the next reconcile. For a `HelmRelease` only if `driftDetection.mode` is `enabled` | Decide this on purpose |
| When drift is seen | It watches managed objects, so soon after the change | At each `interval` | A long Flux interval means drift lives longer |
| Many clusters | One instance often manages many clusters | Usually one instance in each cluster. Remote clusters are possible | A central instance holds many credentials ([[05 - Multi-Cluster Kubernetes]]) |
| Image updates | A separate project, Argo CD Image Updater | Included controllers | |

*Rule of thumb:* choose by who will use it. If the users are application teams who want to see and press, Argo CD fits. If they are platform engineers who want composable objects, Flux fits. To test it, deliver one real application with each, including a failed release and a rollback. Never let both manage the same object.

## Progressive delivery

### What a Deployment cannot do

A rolling update asks one question: is the new Pod ready? ([[04 - ReplicaSets and Deployments]]) A version can be ready and still return wrong answers. Three things are missing:

1. **Control of exposure.** Behind one Service, the share of traffic follows the number of Pods. One percent needs about 100 Pods.
2. **A judgement on real traffic.** No controller in Kubernetes reads an error rate during a rollout.
3. **An automatic way back.** After `progressDeadlineSeconds` a Deployment reports a failure. It does not roll back.

| Pattern | Idea | Extra capacity | Way back |
|---|---|---|---|
| Rolling update | Replace Pods step by step | `maxSurge` | Another rollout |
| Canary | A small share of traffic goes to the new version and grows | The canary Pods, up to a full second set | Set the weight to 0 |
| Blue-green | A full second set is tested, then all traffic moves at once | A full second set | Point the Service back, while the old set still runs |

### The building blocks

**One ReplicaSet for each version.** Each has its own hash label, so a selector can name exactly one version.

**Two Services.** Both select `app: web`, and each also selects one hash. The EndpointSlice controller then publishes different addresses for "stable" and "canary" ([[04 - Services and EndpointSlices]]). A Service is the *name of a group of Pods* here, and not only an address for clients.

**A weight.** Something must split requests between the two Services. An HTTPRoute of the Gateway API does this with `backendRefs[].weight` ([[09 - The Gateway API]]). A service mesh does it for traffic inside the cluster ([[11 - Service Mesh]]). The Ingress API has no weights, so tools use annotations or extra objects of one product ([[08 - Ingress]]).

Without a weight there are two simpler forms: a canary by Pod count, and blue-green, which only changes the selector of one Service.

> [!info] A Service selector change is not atomic for the cluster
> After the change, the EndpointSlices must be rewritten, and every proxy must notice. During that time some nodes still send connections to the old Pods. Argo Rollouts therefore keeps the old ReplicaSet for 30 seconds by default (`scaleDownDelaySeconds`). Existing connections do not move at all, as [[05 - kube-proxy and the Service Data Plane]] explains.

### Argo Rollouts: replaces the Deployment

Argo Rollouts adds the kind `Rollout`. It has the fields of a Deployment and a richer `strategy`. Its controller creates and scales the ReplicaSets itself, and the Deployment controller is not involved. An existing Deployment can stay as the holder of the Pod template through `workloadRef`.

- **Canary:** a list of `steps`, such as `setWeight`, `pause`, `setCanaryScale` and `analysis`.
- **Blue-green:** an `activeService` and an optional `previewService`.
- **Traffic:** built-in support for several ingress controllers and meshes, and plugins for the rest. The Gateway API is supported through a plugin. Traffic router plugins are marked beta.
- **Analysis:** an `AnalysisTemplate` describes queries and conditions. The controller creates an `AnalysisRun` from it, much as a Job is a run of something.

| Result of the AnalysisRun | Effect on the Rollout |
|---|---|
| Successful | Continues |
| Failed, or Error | Aborts: the weight returns to 0 |
| Inconclusive | Pauses, and a person decides |

Open the part "03 Argo Rollouts" of the Argo CD series for all fields and for migration.

### Flagger: wraps the Deployment

Flagger keeps your Deployment and adds a `Canary` object that points at it. For a Deployment `web`, it creates a second Deployment, `web-primary`, and three Services:

| Service | Selects |
|---|---|
| `web` | `app: web-primary` |
| `web-primary` | `app: web-primary` |
| `web-canary` | `app: web` |

The names surprise people. **Your Deployment `web` is the canary.** Between releases Flagger scales it to zero, and all users are served by `web-primary`. When the Pod template changes, or a tracked ConfigMap or Secret does, this happens:

1. `web` is scaled up and starts the new version.
2. At every `interval`, Flagger checks the metrics and raises the weight by `stepWeight`, until it reaches `maxWeight`.
3. It copies the Pod template to `web-primary`. An ordinary rolling update follows.
4. It returns all traffic to the primary and scales `web` to zero.

If the number of failed checks reaches `threshold`, all traffic goes to the primary and `web` is scaled to zero.

```yaml
apiVersion: flagger.app/v1beta1
kind: Canary
metadata: {name: web, namespace: shop}
spec:
  provider: gatewayapi:v1
  targetRef: {apiVersion: apps/v1, kind: Deployment, name: web}
  service:
    port: 80
    targetPort: 8080
    hosts: [shop.example.com]
    gatewayRefs: [{name: public, namespace: gateways}]
  analysis:
    interval: 1m
    threshold: 5
    maxWeight: 50
    stepWeight: 10
    metrics:
      - name: request-success-rate
        interval: 1m
        thresholdRange: {min: 99}
```

With the Gateway API provider, Flagger creates and updates the HTTPRoute, so the route should not be in Git. The documented minimum time for the analysis is `interval * (maxWeight / stepWeight)`, here 5 minutes. A failing release is rolled back after `interval * threshold`, also 5 minutes here.

### Choosing

| | Argo Rollouts | Flagger |
|---|---|---|
| Your workload object | Changes to `Rollout` | Stays a Deployment |
| Pods that serve users between releases | Those of the Rollout | Those of the generated `-primary` Deployment |
| Control | Explicit steps, with manual promotion | An analysis loop, with webhooks as gates |
| Tools that know only Deployments | May not understand `Rollout` | Work, but may look at the wrong Deployment |
| At the end of a canary | The canary ReplicaSet becomes the stable one | The primary is rolled again with the new version |

## CI and CD: where the line is

CI (continuous integration) builds and tests. CD (continuous delivery) brings the result to an environment. In GitOps the handover between them is a commit.

| Step | Who | Needs a cluster credential |
|---|---|---|
| Test, build, scan and sign the image ([[09 - Image and Supply Chain Security]]) | CI | No |
| Write the new image reference to the configuration repository | CI, or an image automation controller | No |
| Validate the rendered manifests | CI | No, if schemas and policies are checked offline |
| Apply and prune | GitOps controller | Yes, its own ServiceAccount |
| Shift traffic and judge | Progressive delivery controller | Yes, its own ServiceAccount |
| Report the result back | The tool's notifications | No |

Three consequences:

- **A green pipeline no longer means "deployed".** The commit is accepted intent. Send the result of the reconcile and of the rollout to the place where people look. Flux can write a commit status to the Git provider.
- **Pin images by digest or by a tag that is never reused.** If a tag is moved, Git does not change, so the controller sees nothing to do.
- **Keep the build system out of the cluster.** It runs code from many people. Its permission should end at a commit, better still at a pull request.

### Secrets

A Secret manifest is only base64-encoded, so it must not be committed as it is. The choices are encrypted files (SOPS, Sealed Secrets) or references to an external store (External Secrets Operator, Secrets Store CSI Driver). [[08 - Secrets Management and Encryption at Rest]] compares them. For GitOps the main question is *where the plain text first appears*. Flux decrypts SOPS files in kustomize-controller. The Argo CD documentation recommends filling in secrets in the destination cluster, and not while manifests are generated, because rendered manifests are cached in Redis. The part "07 Architecture Patterns" of the Argo CD series has a chapter on this.

### Promotion between environments

An environment is a directory, or a repository, with its own values. Promotion is a commit that brings a tested version from one to the next.

| Pattern | How it works | Watch out for |
|---|---|---|
| Directory for each environment | A shared base and one overlay each. Promotion changes the version in the next overlay | A change to the base reaches all environments at once |
| Repository for each environment | Separate access rights for production | More work for each promotion |
| Automation to staging, pull request to production | A controller commits new versions to staging, and a person merges for production | The pull request must name the version that staging tested, not the newest one |
| Rendered manifests | CI commits the final YAML for each environment | More files, but the review shows exactly what will be applied |

Prefer directories to long-lived branches for each environment. *Rule of thumb:* branches drift apart, and a merge carries every difference and not only the version. To test yours, compare two environments and ask whether each difference is intended. For details open "Environments and Promotion Models" in the foundations part of the Argo CD series, and its part "06 Image Updater and Promotion".

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the source of the versions named above. Nothing was run or captured. Hashes `A` and `B` stand for real hash values. All loads are invented.

### Example 1: a canary, object by object

The Rollout has 4 replicas and uses an HTTPRoute through the Gateway API plugin. The metric in the query is a placeholder for one that your gateway exports.

```yaml
apiVersion: v1
kind: Service
metadata: {name: web-stable, namespace: shop}
spec:
  selector: {app: web}
  ports: [{port: 80, targetPort: 8080}]
---
apiVersion: v1
kind: Service
metadata: {name: web-canary, namespace: shop}
spec:
  selector: {app: web}
  ports: [{port: 80, targetPort: 8080}]
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: {name: web, namespace: shop}
spec:
  parentRefs: [{name: public, namespace: gateways}]
  hostnames: [shop.example.com]
  rules:
    - backendRefs:
        - {name: web-stable, port: 80, weight: 100}
        - {name: web-canary, port: 80, weight: 0}
---
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata: {name: success-rate, namespace: shop}
spec:
  metrics:
    - name: success-rate
      interval: 1m
      failureLimit: 2
      successCondition: result[0] >= 0.99
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            sum(rate(gateway_requests_total{service="web-canary",code!~"5.."}[2m]))
            / sum(rate(gateway_requests_total{service="web-canary"}[2m]))
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata: {name: web, namespace: shop}
spec:
  replicas: 4
  selector:
    matchLabels: {app: web}
  template:
    metadata:
      labels: {app: web}
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.5.0
          readinessProbe:
            httpGet: {path: /ready, port: 8080}
  strategy:
    canary:
      stableService: web-stable
      canaryService: web-canary
      trafficRouting:
        plugins:
          argoproj-labs/gatewayAPI: {httpRoute: web}
      analysis:
        startingStep: 1
        templates: [{templateName: success-rate}]
      steps:
        - setWeight: 25
        - pause: {duration: 5m}
        - setWeight: 50
        - pause: {duration: 5m}
```

Before the change, version 1.4.2 is stable with hash `A`. Both Services carry the selector `rollouts-pod-template-hash: A`, which the controller added. Then the image changes to 1.5.0.

| # | What happens | ReplicaSet A | ReplicaSet B | `web-canary` selects | Weight stable : canary |
|---|---|---|---|---|---|
| 1 | The GitOps tool applies the Rollout. The Rollouts controller sees a new template hash and creates ReplicaSet B with 0 replicas | 4 | 0 | A | 100 : 0 |
| 2 | Step `setWeight: 25`. B is scaled to 25% of 4 | 4 | 1 | A | 100 : 0 |
| 3 | The Pod of B becomes available. The controller patches the selector of `web-canary`, and the EndpointSlice controller rewrites its slices | 4 | 1 | B | 100 : 0 |
| 4 | The plugin updates the HTTPRoute. The gateway starts to split requests | 4 | 1 | B | 75 : 25 |
| 5 | Pause of 5 minutes. An AnalysisRun measures once a minute | 4 | 1 | B | 75 : 25 |
| 6 | Step `setWeight: 50`. B is scaled first, and the weight waits until 2 Pods are available | 4 | 2 | B | 75 : 25, then 50 : 50 |
| 7 | Second pause. After it the steps are finished, and B is scaled to the full count | 4 | 4 | B | 50 : 50 |
| 8 | All 4 Pods of B are available. All traffic goes to the canary | 4 | 4 | B | 0 : 100 |
| 9 | The controller records B as stable in `status.stableRS`. It points `web-stable` at B and resets the weights | 4 | 4 | B | 100 : 0 |
| 10 | After 30 seconds, ReplicaSet A is scaled to 0 | 0 | 4 | B | 100 : 0 |

Four things to notice:

- **Capacity comes before traffic.** The weight rises only when enough new Pods are available.
- **The stable set stays at full size** until the end, so the way back needs no new Pods. The price is up to 8 Pods for a 4-replica service. `dynamicStableScale: true` gives up this safety to save capacity.
- **Step 9 moves the names, not the users.** Both Services now select B, so the weights no longer matter. The 30 seconds in step 10 protect clients whose proxy has not yet seen the new selector.
- **"Weight set" means written to the API.** This plugin does not check that the gateway has programmed the route (derived from its `VerifyWeight` function). Read the conditions of the HTTPRoute yourself.

**If the analysis fails** at step 5: three measurements below 99% exceed `failureLimit: 2`. The controller sets the weight to 100 : 0 and scales B down after 30 seconds. The Rollout is `Degraded`. Git still says 1.5.0, and so does the Rollout, so the GitOps tool sees no drift and does not try again. To finish, commit a fixed version or revert the commit.

### Example 2: what the canary saves, and what it can see

The service has 1,000 requests per second, and the new version fails 20% of them. It runs at weight 25. The abort needs 3 failed measurements, one minute apart. I count 3 minutes in total, because the first measurement sees little data.

- Failed requests with the canary: 1,000 x 0.25 x 0.20 x 180 s = 9,000.
- With a rolling update that reaches 100%, and 15 minutes until a person reacts: 1,000 x 0.20 x 900 s = 180,000.

The reverse case matters too. A service with 10 requests per second and a weight of 1% sends the canary 0.1 requests per second, or 6 per minute. One failure in 6 is 83% success, and no failure is 100%. A threshold of 99% cannot be measured in one minute. Small services need larger weights, longer windows, or synthetic load.

### Example 3: autoscaler and disruption budget during the canary

At step 6 there are 4 stable Pods and 2 canary Pods, all with the label `app: web`.

**HorizontalPodAutoscaler (HPA).** It targets the Rollout through the `scale` subresource. It averages over *all* Pods that match the selector, and that includes the canary. Suppose that they use 60% of their CPU request and the target is 50%:

- ratio = 60 / 50 = 1.2
- desired = ceil(1.2 x 6) = 8

The HPA writes `spec.replicas: 8`. The Rollouts controller reads this as the size of the *stable* set: 8 stable Pods plus ceil(8 x 0.5) = 4 canary Pods, 12 in total. The load of 6 x 60% = 360% needed only 8 Pods. During a canary with a traffic router, an HPA therefore tends to add more Pods than the load needs. It errs on the safe side, but leave room in `maxReplicas`, in quotas and on the nodes. (Derived from the formula in [[05 - Autoscaling Pods - HPA, VPA and KEDA]] and `utils/replicaset/canary.go`.)

**PodDisruptionBudget (PDB).** A PDB on `app: web` counts both versions together. With `minAvailable: 3` and 6 healthy Pods, 6 - 3 = 3 evictions are allowed. A node drain could remove both canary Pods, and the budget would be satisfied. Requests for the canary share then fail, until the Rollouts controller sees that no canary Pod is available and sets the weight to 0.

Use a whole number with `minAvailable` here. The Kubernetes documentation allows `maxUnavailable` only when all selected Pods have the same controller, and a canary has two ReplicaSets.

> [!warning] With Flagger, check what your budget selects
> The Pods that serve users have the label `app: web-primary`. A PDB, a NetworkPolicy or a monitoring rule that selects `app: web` matches only the canary, which has no Pods between releases. Write one for the primary as well. (Derived from the labels that Flagger sets.)

**Readiness gates.** The controller waits for *available* Pods, and a Pod with an unmet readiness gate is not ready ([[02 - Pod Lifecycle, Probes and Termination]]). A load balancer controller that sets a gate only after its health check succeeds therefore delays the weight until the balancer can reach the Pod. This is useful. It also means that a broken gate stops the rollout.

### Example 4: two loops, one `replicas` field

Git says `replicas: 3`, Flux reconciles every 10 minutes, and an HPA keeps CPU use at 50% of the request. The load needs 6 Pods.

| Time | Event | `spec.replicas` | CPU use |
|---|---|---|---|
| 0:00 | Stable state | 6 | 50% |
| 0:05 | Flux dry run: 3 predicted, 6 live. This is drift, so it applies with force | 3 | 100% |
| Next HPA pass, every 15 s by default | Ratio 100 / 50 = 2, so ceil(2 x 3) = 6 | 6 | Falls once the new Pods are ready |
| 10:05 | Flux again | 3 | 100% |

Half of the Pods disappear every 10 minutes. It looks like random latency. In `managedFields`, the owner of `f:replicas` alternates between `kustomize-controller` and `kube-controller-manager`. The repair is to stop declaring the field, after making sure that the HPA owns it.

### Example 5: the GitOps tool resets a canary

The same HTTPRoute is in Git, but without weights. The canary is at 75 : 25. A reconcile of the route now does this:

1. The CRD gives each missing `weight` the default 1, so the desired route says 1 : 1.
2. `rules` and `backendRefs` are atomic lists in the CRD. They cannot be shared, so one manager owns all of it.
3. The live values 75 and 25 differ from 1 and 1. The tool applies its version.
4. The canary now receives 1 / (1 + 1) = 50% of the requests, with Pods for 25%, until the Rollouts controller writes the weight again.

With `100` and `0` in Git, as in example 1, the same reconcile takes the canary out of traffic instead, and the analysis then measures nothing.

In Flux, write explicit weights in Git, and add an ignore rule for both:

```yaml
ignore:
  - paths: [/spec/rules/0/backendRefs/0/weight, /spec/rules/0/backendRefs/1/weight]
    target: {kind: HTTPRoute, name: web}
```

The explicit weights matter. Flux copies the live value only into a field that exists in the manifest. If the weight is missing there, any other change to the route still sends the default 1 (derived from `applyDriftResult` in `ssa/manager_apply.go`).

For Argo CD, the plugin's documentation gives an `ignoreDifferences` rule for `.spec.rules[].backendRefs[].weight`. Because a sync applies Git as it is by default, also consider `RespectIgnoreDifferences=true`, and test a sync in the middle of a canary.

## Good practice

- **Start with GitOps, then add progressive delivery.** *Rule of thumb:* a canary needs good metrics and enough traffic. Without them it is a slow rolling update. To test this, release a version that is broken on purpose, and see whether the analysis notices.
- **Leave out of Git what another controller owns.** Documented by Flux for `spec.replicas` with an HPA. The same holds for weights during a canary.
- **Scope every ignore rule to one kind, name and field.** Documented by Flux: a rule without a target matches all objects.
- **Give each team's delivery its own ServiceAccount.** Documented for Flux with `serviceAccountName`. Argo CD has a similar feature, sync impersonation.
- **Protect stateful objects from pruning.** *Rule of thumb:* mark Namespaces, claims and CustomResourceDefinitions. To test it, remove one from Git in a test cluster.
- **Measure the canary alone.** *Rule of thumb:* a success rate over both versions hides a bad canary behind good stable traffic. To test it, check that the query filters by Service, Pod hash or workload.
- **Make versions compatible with their neighbours.** *Rule of thumb:* during a canary two versions run for a long time against the same database. Change schemas in steps that both versions can use, and test the old version against the new schema.
- **Agree on an emergency procedure.** *Rule of thumb:* suspend the reconcile, fix, commit the fix, resume. Without the commit, the resumed loop removes the fix. Practise it once in a test cluster.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A manual fix disappears after some minutes | The GitOps controller reverted drift | Commit the change, or suspend the reconcile first |
| Pods are replaced again after `kubectl rollout restart` | Flux removed the restart annotation | Use `--field-manager=flux-client-side-apply`, or change the template in Git |
| Replica count jumps at regular intervals | Git and an HPA both set `spec.replicas` | Hand the field over and remove it from Git |
| An object is always out of sync | A mutating webhook or a controller changes a field that Git sets | Put the final value in Git, or ignore that field |
| Workloads vanished after a refactoring | A file or a Kustomization was renamed or moved while pruning was on | Restore the commit. Next time turn pruning off before the move |
| `field is immutable` on every reconcile | Git changes an immutable field, such as a selector | Plan a replacement. Force options delete and create again, with downtime |
| One bad manifest blocks others in the same Kustomization | Flux dry-runs a whole stage before it applies any of it | Fix the manifest, or split the Kustomization |
| The canary stays at its old weight | The new Pods are not available | Debug the Pods: scheduling, image, readiness, gates |
| The weight changes, but the traffic does not | The route is not accepted, or the implementation ignores weights | Read the conditions of the HTTPRoute |
| The canary aborts although it is healthy | The query returns no data or an error | Test the query. Allow time for the first data with `initialDelay` |
| The canary share jumps to 50% | The GitOps tool restored a route without weights | Set explicit weights in Git and ignore them |
| Git shows the new version, and users see the old one | The rollout was aborted | Commit a fix or a revert |

## Debugging

Follow the change from Git to the user, and stop at the first place where it is missing.

1. **Fetched?** Read the source object: credentials, branch, network.
2. **Applied?** Read the conditions of the Kustomization or Application: build errors, dry-run errors, permissions.
3. **Does the live object match?** If not, `managedFields` names the owner of the field.
4. **Did the rollout advance?** Read the Rollout or Canary: Pods, analysis, pause.
5. **Does traffic follow?** Compare Service selectors, EndpointSlices, route weights and route conditions.

```bash
# Flux
kubectl -n shop get gitrepository,kustomization.kustomize.toolkit.fluxcd.io
kubectl -n shop describe kustomization.kustomize.toolkit.fluxcd.io web

# Who writes this object?
kubectl -n shop get httproute web --show-managed-fields -o yaml

# A canary with Argo Rollouts
kubectl -n shop get rollout,replicaset,analysisrun
kubectl -n shop get service web-stable web-canary -o wide
kubectl -n shop get endpointslice -l kubernetes.io/service-name=web-canary
```

Hints:

- In Flux, compare `status.lastAttemptedRevision` with `status.lastAppliedRevision`. If they differ, the newest commit was tried and failed.
- `kubectl get service -o wide` prints the selector. The hash tells you which version a Service means at this moment.
- If you stop a tool to test a theory, suspend one object, not the whole controller. Remember to resume it.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| PDB during a canary | Kubernetes, "Specifying a Disruption Budget": `maxUnavailable` works only if all selected Pods have the same controller | v1.38.0 adds up the scale of every controller it finds, so two ReplicaSets of a Rollout are summed (`pkg/controller/disruption/disruption.go`, `getExpectedScale`) | Follow the documentation and use a whole number with `minAvailable` |
| Stable replicas with `setCanaryScale` | Argo Rollouts, "Horizontal Pod Autoscaling": stable = total minus the pinned canary. The traffic management page says that stable stays at full size | v1.11.0 keeps stable at `spec.replicas` unless `dynamicStableScale` is set (`utils/replicaset/canary.go`, `CalculateReplicaCountsForTrafficRoutedCanary`) | The canary Pods come on top. Plan capacity for them |
| Canary size without a traffic router | The same autoscaling page rounds up. The canary page takes the closest whole number | v1.11.0 takes the closest (`approximateWeightedCanaryStableReplicaCounts`) | 41% of 10 is 4 Pods, not 5 |
| `failureLimit` | The Argo Rollouts analysis page has an example with `failureLimit: 3` and says that three failures fail the run. The section on the field calls it the maximum number allowed | v1.11.0 fails when failures are *greater than* the limit (`analysis/analysis.go`) | `failureLimit: 3` fails at the fourth failure |
| Flux reconcile interval | "Core Concepts": every five minutes by default | `spec.interval` is a required field of the Kustomization v1 CRD | There is no default. Choose a value |

## Checklist

- [ ] Every object has exactly one GitOps owner.
- [ ] Fields that belong to autoscalers and delivery tools are not declared in Git, or are ignored precisely.
- [ ] Somebody decided on pruning, and stateful objects are protected from it.
- [ ] No plain secret is in Git or in rendered output.
- [ ] The result of a reconcile and of a rollout reaches the people who merged the change.
- [ ] Canary metrics cover only the canary, and there is enough traffic to judge them.
- [ ] Quotas, nodes and `maxReplicas` leave room for both versions.
- [ ] PDBs and network policies select the Pods that really serve users.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Build a canary by hand.** Goal: understand what the tools automate. Use two Deployments, two Services and one HTTPRoute, without a delivery tool. Move the weight in three steps and then go back. Note every object you had to touch, and the moments when a mistake would have hurt users.
2. **Make the canary fail.** Goal: test the judgement and not only the traffic. Release a version that returns errors for a fifth of its requests. Observe how many requests fail before the abort, and what Git, the Rollout or Canary, and the Services say afterwards.

## Sources

Official Kubernetes documentation (kubernetes.io, repository state of 2026-12-27) and source:

- Server-Side Apply: `/docs/reference/using-api/server-side-apply/`
- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- Deployments: `/docs/concepts/workloads/controllers/deployment/`
- Horizontal Pod Autoscaling: `/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/controller/disruption/disruption.go`, `pkg/controller/podautoscaler/replica_calculator.go`

GitOps:

- OpenGitOps: the GitHub repository `open-gitops/documents` at tag v1.0.0, `PRINCIPLES.md` and `GLOSSARY.md`
- Flux documentation: the GitHub repository `fluxcd/website`, state of 2026-12-15, `content/en/flux/` (Core Concepts, Installation, FAQ, Toolkit Components, Ways of structuring your repositories)
- Flux v2.10.2 and its controllers: the GitHub repositories `fluxcd/flux2` at tag v2.10.2, `fluxcd/kustomize-controller` at v1.10.3 (`docs/spec/v1/kustomizations.md`, `internal/controller/kustomization_controller.go`), `fluxcd/helm-controller` at v1.7.3 (`docs/spec/v2/helmreleases.md`), `fluxcd/source-controller` at v1.10.3, `fluxcd/notification-controller` at v1.10.2, `fluxcd/image-automation-controller` at v1.3.1, and `fluxcd/pkg` at tag `ssa/v0.83.1` (`ssa/`)
- Argo CD: the GitHub repository `argoproj/argo-cd` at tag v3.6.7, `docs/user-guide/` (`auto_sync.md`, `diff-strategies.md`, `resource_tracking.md`, `sync-options.md`, `sync-waves.md`) and `docs/operator-manual/tested-kubernetes-versions.md`

Progressive delivery:

- Argo Rollouts: the GitHub repository `argoproj/argo-rollouts` at tag v1.11.0, `docs/` (Architecture, Canary, BlueGreen, Analysis, Traffic Management, Horizontal Pod Autoscaling, FAQ), `rollout/`, `utils/replicaset/canary.go`, `analysis/analysis.go`, `manifests/crds/`
- Gateway API plugin: the GitHub repository `argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi` at tag v0.18.0, `docs/` and `pkg/plugin/`
- Flagger: the GitHub repository `fluxcd/flagger` at tag v1.45.0, `docs/gitbook/` (How it works, Deployment Strategies, Metrics Analysis, Gateway API tutorial, FAQ), `pkg/canary/`, `pkg/router/`, `artifacts/flagger/crd.yaml`
- Gateway API: the GitHub repository `kubernetes-sigs/gateway-api` at tag v1.7.1, `config/crd/standard/gateway.networking.k8s.io_httproutes.yaml`

## Self-check questions

1. A pipeline runs `kubectl apply` after every merge. Which of the four principles does it not meet, and what follows in practice?
2. An HPA changes `spec.replicas`, and Git does not contain the field. Does Flux see drift? What changes if Git sets it to 3?
3. Why can a mutating webhook make an object permanently out of sync in one tool and not in another?
4. Why does a canary with a traffic router need two Services, although both contain Pods of the same application?
5. The analysis fails and the Rollout aborts. Why does the GitOps tool not start the release again?
6. A team moves from a Deployment to Flagger and keeps its PodDisruptionBudget on `app: web`. What is wrong?
7. Your service handles 5 requests per second. Why is a 1% canary with a one-minute error-rate check a poor design?

> [!success]- Answers
> 1. It is not pulled automatically and not continuously reconciled. The pipeline needs a cluster credential, and later drift is neither seen nor corrected.
> 2. No. The dry run leaves a field alone that Git does not set. If Git sets 3, every reconcile forces 3 and the HPA changes it back, without end.
> 3. A server-side dry run passes through mutating admission, so its prediction contains the mutation. A client-side comparison does not, so a value changed by the webhook always differs from Git.
> 4. The route can only point to Services. Each Service selects one version by its hash label, so each stands for exactly one group of Pods that can receive a weight.
> 5. The abort changes the status, the Services and the weights, but not the Pod template in the Rollout. Git and the Rollout still agree, so there is no difference to apply.
> 6. The Pods that serve users have the label `app: web-primary`. The budget selects only the canary Pods, so the primary is not protected during a drain.
> 7. The canary gets 0.05 requests per second, about 3 per minute. One failure changes the rate by about 33 percentage points, so the check measures chance.

**Next:** [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]
