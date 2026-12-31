#kubernetes #security #extending

# Admission Control, Webhooks and CEL Policies

> [!abstract] What you will learn
> - Where admission sits in a write request, and the exact order of everything that runs in v1.38.0: built-in plugins, policies, webhooks, schema validation, quota.
> - What each built-in admission plugin does, and which ones are on by default.
> - How the API server decides whether a webhook is called, and what it sends, accepts and refuses in the exchange.
> - What `failurePolicy` covers, and which errors ignore it.
> - How to write ValidatingAdmissionPolicy and MutatingAdmissionPolicy objects with CEL, parameters, bindings and variables, and what limits their cost.
> - How webhooks take clusters down, how a bootstrap deadlock forms, and how to get out of one.
> - What never passes admission at all.
> - How to choose between a built-in plugin, a policy and a webhook.

## Summary

Authorization decides from the verb, the resource and the name. It does not look inside the object. **Admission control** is the step that does. It runs in the API server after authorization and before storage, for requests that create, update, delete or connect. It never runs for reads.

Admission has two phases. In the **mutating** phase, code may change the object. In the **validating** phase, code may only accept or refuse it. Between the two, the API server checks the object against the rules of its type. So a validating check sees the final object, after every mutation and after it is known to be valid.

The code comes from three places:

| Source | Runs where | Changed how |
|---|---|---|
| **Built-in plugins**, such as `ServiceAccount` or `PodSecurity` | Inside the API server | API server flags and files |
| **Admission webhooks** | In your own HTTPS server, called by the API server | API objects: `MutatingWebhookConfiguration`, `ValidatingWebhookConfiguration` |
| **Admission policies**, written in CEL (Common Expression Language, a small expression language that always terminates) | Inside the API server | API objects: `MutatingAdmissionPolicy`, `ValidatingAdmissionPolicy`, and their bindings |

Both kinds of policy are stable. ValidatingAdmissionPolicy is stable since v1.30 and MutatingAdmissionPolicy since v1.36. Both are served as `admissionregistration.k8s.io/v1` and are on by default in v1.38.

The main trade-off is this. A webhook can do anything, but it puts a network call and somebody else's uptime into the write path of your cluster. A policy can only look at the request, but it cannot be down. The documentation recommends CEL-based admission when it is enough.

This file describes Kubernetes v1.38.0.

## Where admission sits, and the exact order

### The create path

The order below is derived from `createHandler` in `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go`, the function `create` in `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, and the plugin list in `pkg/kubeapiserver/options/plugins.go`.

```mermaid
flowchart TD
  A["Authentication, then authorization"] --> B["Decode, set defaults, record field ownership"]
  B --> C["Mutating phase, round 1: built-in plugins in fixed order"]
  C --> D["MutatingAdmissionPolicy"]
  D --> E["Mutating webhooks, one after another"]
  E --> F{"Did a policy or webhook change something?"}
  F -- "yes" --> G["Round 2, once: all built-in plugins again, then policies and webhooks marked IfNeeded"]
  F -- "no" --> H["Set name and UID, validate the object against its type"]
  G --> H
  H --> I["Validating phase: built-in plugins in fixed order"]
  I --> J["ValidatingAdmissionPolicy"]
  J --> K["Validating webhooks, all in parallel"]
  K --> L["ResourceQuota"]
  L --> M["Write to etcd"]
```

Step by step:

1. **Before admission.** The request is authenticated and authorized. The body is decoded, converted to the internal version, and defaults are filled in. The API server clears system fields such as `metadata.uid` that the client may have sent, and records field ownership in `managedFields`.
2. **Mutating phase, round 1.** Every enabled plugin that can mutate runs in the order of the table below. The first error ends the request. The last two are `MutatingAdmissionPolicy` and `MutatingAdmissionWebhook`.
3. **Mutating phase, round 2.** If a policy or a webhook changed the object, the whole mutating chain runs once more. Built-in plugins always run again. Policies and webhooks run again only under the conditions described in the section on reinvocation. There is no round 3.
4. **Name, UID and type validation.** Only now does the object get its `uid`, its `creationTimestamp` and, if you used `generateName`, its name. Then the type's own validation runs. For a custom resource this includes the schema of its CustomResourceDefinition ([[01 - Custom Resources and CRDs]]).
5. **Validating phase.** Every enabled plugin that can validate runs in the same fixed order, on a copy of the object. Near the end come `ValidatingAdmissionPolicy`, then `ValidatingAdmissionWebhook`, then `ResourceQuota`.
6. **Storage.** The object is written to etcd.

What follows from this order:

- A mutating webhook on a Pod created by a ReplicaSet sees `metadata.generateName` and an **empty** `metadata.name`. A validating webhook sees the generated name.
- A validating webhook is not called for an object that fails type validation.
- A denial by a ValidatingAdmissionPolicy ends the request, so no validating webhook is called. In-process checks are cheap, and network calls come after them.
- Quota is charged late. A comment in the plugin list says that webhooks and quota "must go at the end". If quota came earlier, a request that is refused later would already have been counted.
- Admission says yes to a *request*, not to a stored object. The write can still fail in etcd, for example on a conflict. That is why anything admission changes outside the request must be repairable.

> [!warning] Validating steps can run more than once for one request
> If a generated name is already taken, the create is tried up to 8 times, and each try runs validation and the validating phase again. An update that loses a race is computed again, including the mutating phase. Derived from `store.go`. A webhook that counts calls does not count objects.

### Updates, patches, deletes and connects

| Request | What is different |
|---|---|
| Update and patch | The mutating phase runs inside the read-modify-write step, with the stored object as `oldObject`. If the write loses a race, it repeats with the newer object. A PUT or server-side apply that creates the object is admitted as `CREATE`. |
| Delete | `object` is null and `oldObject` is the stored object. The mutating phase runs too, but there is nothing to patch. A mutating webhook that returns a patch causes an error. MutatingAdmissionPolicy never handles `DELETE`. |
| Delete collection | Each object is admitted separately as a `DELETE`. |
| Connect (`exec`, `attach`, `port-forward`, proxy) | The operation is `CONNECT`. `object` is an options object such as `PodExecOptions`, not the Pod, and `oldObject` is null. |
| Dry run | Runs the whole chain, but stores nothing. |

An **eviction** surprises people. `kubectl drain` sends a `CREATE` for the resource `pods/eviction`, a subresource, so a rule that lists only `DELETE` on `pods` does not match that request. Match `CREATE` on `pods/eviction` as well.

> [!question] Verify this in your cluster
> The documentation does not say whether a check on `DELETE` of `pods` also sees the deletion that follows an accepted eviction. If you depend on such a check, test it with an eviction in a test cluster.

### Why two phases

If each plugin could both change and refuse, the result would depend on order: a check that ran early would approve an object that a later plugin then changed. Splitting the phases gives one invariant: **whatever the validating phase approved is what is stored**. The rule for authors follows directly. Enforce in the validating phase. Use the mutating phase only for convenience, and never count on a mutation being the last one.

## The built-in plugins

The table lists all plugins in v1.38.0 in the order in which the API server runs them. "Phase" says which interface the code implements: M for mutating, V for validating. A plugin with both runs twice, at its position in each phase. The columns "Default" and "Phase" are derived from `plugins.go` and the plugins' source.

| # | Plugin | Default | Phase | What it does |
|---|---|---|---|---|
| 1 | `AlwaysAdmit` | off | M, V | Nothing. Deprecated |
| 2 | `NamespaceAutoProvision` | off | M | Creates a missing namespace on first use |
| 3 | `NamespaceLifecycle` | **on** | M | Refuses creates in a missing or terminating namespace. Refuses deletion of `default`, `kube-system` and `kube-public` |
| 4 | `NamespaceExists` | off | V | Refuses requests in a namespace that does not exist |
| 5 | `LimitPodHardAntiAffinityTopology` | off | V | Allows required pod anti-affinity only per host name |
| 6 | `LimitRanger` | **on** | M, V | Applies the defaults of a LimitRange, then enforces its limits ([[08 - Resource Requests, Limits and Quality of Service]]) |
| 7 | `ServiceAccount` | **on** | M, V | Sets the default service account, adds the token volume and image pull secrets ([[04 - Service Accounts and Workload Identity]]) |
| 8 | `NodeRestriction` | off, but kubeadm enables it | M | Limits what a kubelet may change ([[03 - Authorization and RBAC]]) |
| 9 | `TaintNodesByCondition` | **on** | M | Adds the taint `node.kubernetes.io/not-ready:NoSchedule` to a new Node |
| 10 | `AlwaysPullImages` | off | M, V | Forces `imagePullPolicy: Always`, so every pod must have valid registry credentials |
| 11 | `ImagePolicyWebhook` | off | V | Asks one external service about images. Older than general webhooks, configured by file |
| 12 | `PodSecurity` | **on** | V | Enforces the Pod Security Standards by namespace label ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) |
| 13 | `PodNodeSelector` | off | M, V | Forces a node selector per namespace |
| 14 | `Priority` | **on** | M, V | Turns `priorityClassName` into a number. Refuses unknown classes ([[04 - Priority and Preemption]]) |
| 15 | `DefaultTolerationSeconds` | **on** | M | Adds the 300-second tolerations for not-ready and unreachable nodes |
| 16 | `PodTolerationRestriction` | off | M, V | Default and allowed tolerations per namespace |
| 17 | `EventRateLimit` | off (alpha) | V | Limits the rate of Event writes |
| 18 | `ExtendedResourceToleration` | off | M | Adds tolerations for nodes tainted with the name of an extended resource |
| 19 | `DefaultStorageClass` | **on** | M | Sets the default StorageClass on new claims ([[02 - Persistent Volumes, Claims and Storage Classes]]) |
| 20 | `StorageObjectInUseProtection` | **on** | M | Adds the protection finalizers to volumes and claims |
| 21 | `PodGroupProtection` | **on**, idle | M | Adds finalizers to PodGroups. Acts only with the gate `GenericWorkload`, which is off |
| 22 | `OwnerReferencesPermissionEnforcement` | off | V | Requires delete permission on an object to change its owner references, and permission on the owner's `finalizers` to set `blockOwnerDeletion` |
| 23 | `PersistentVolumeClaimResize` | **on** | V | Allows a claim to grow only if its class allows it |
| 24 | `RuntimeClass` | **on** | M, V | Sets `spec.overhead` from the RuntimeClass |
| 25 | `CertificateApproval` | **on** | V | Requires the permission `approve` on the signer |
| 26 | `CertificateSigning` | **on** | V | Requires the permission `sign` on the signer |
| 27 | `ClusterTrustBundleAttest` | **on** | V | Requires the permission `attest` on the signer of a ClusterTrustBundle |
| 28 | `CertificateSubjectRestriction` | **on** | V | Refuses client certificate requests for the group `system:masters` |
| 29 | `DefaultIngressClass` | **on** | M | Sets the default IngressClass on new Ingresses ([[08 - Ingress]]) |
| 30 | `DenyServiceExternalIPs` | off | V | Refuses new values in `spec.externalIPs` of a Service |
| 31 | `PodTopologyLabels` | **on** | M | Copies the node's region and zone labels to a Pod when it is bound (gate `PodTopologyLabelsAdmission`, beta, on) |
| 32 | `NodeDeclaredFeatureValidator` | **on** | V | Refuses Pod updates that need a feature the node does not declare |
| 33 | `PodResizeValidator` | **on** | V | Refuses an in-place resize that the node could never satisfy |
| 34 | `MutatingAdmissionPolicy` | **on** | M | Runs your mutating CEL policies |
| 35 | `MutatingAdmissionWebhook` | **on** | M | Calls mutating webhooks |
| 36 | `ValidatingAdmissionPolicy` | **on** | V | Runs your validating CEL policies |
| 37 | `AuthorizationConditionsEnforcer` | **on**, idle | V | Finishes conditional authorization. Acts only with the gate `ConditionalAuthorization`, new alpha in v1.38, off |
| 38 | `ValidatingAdmissionWebhook` | **on** | V | Calls validating webhooks |
| 39 | `ResourceQuota` | **on** | V | Counts the request against the namespace's quotas and refuses it if one is exceeded |
| 40 | `AlwaysDeny` | off | M, V | Refuses everything. Deprecated |

Three practical notes:

- `--enable-admission-plugins` **adds** to the default set, and `--disable-admission-plugins` removes from it. The order in the flags has no effect. The old flag `--admission-control`, which replaces the whole set, is deprecated.
- A plugin's own settings come from the file named by `--admission-control-config-file`.
- Many defaults that look like properties of Kubernetes are really admission. A cluster with `ServiceAccount` or `DefaultStorageClass` disabled behaves differently with the same manifests. The documentation calls an API server without the right plugins "an incomplete server".

> [!info] Conditional authorization
> With the alpha gate `ConditionalAuthorization`, an authorizer may answer "yes, if the object looks like this". The condition can only be checked once the final object is known, so plugin 37 checks it in the validating phase, after the policies and before the webhooks. See [[03 - Authorization and RBAC]].

## Admission webhooks

An admission webhook is an HTTPS endpoint. The API server sends it a description of the request and waits for the verdict. The configuration object says where the endpoint is and which requests it wants.

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingWebhookConfiguration
metadata:
  name: cost-center.platform.example.com
webhooks:
  - name: cost-center.platform.example.com
    clientConfig:
      service:
        namespace: platform-webhooks
        name: cost-center
        path: /mutate
      caBundle: Q0EtQlVORExF # placeholder: base64 of the PEM bundle
    rules:
      - operations: ["CREATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods"]
        scope: Namespaced
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "platform-webhooks"]
    admissionReviewVersions: ["v1"]
    sideEffects: None
    failurePolicy: Ignore
    timeoutSeconds: 2
    reinvocationPolicy: IfNeeded
```

### The fields and their defaults

| Field | Default | Meaning |
|---|---|---|
| `name` | required | A fully qualified name, unique within the configuration. It appears in errors and metrics |
| `clientConfig` | required | Exactly one of `service` or `url`. The URL must be `https` |
| `rules` | none | Which operations and resources match. A webhook without rules matches nothing |
| `matchPolicy` | `Equivalent` | Whether other versions of the same resource match too |
| `namespaceSelector` | empty, matches all | Labels of the namespace |
| `objectSelector` | empty, matches all | Labels of the object |
| `matchConditions` | none | Up to 64 CEL expressions that must all be true (stable since v1.30) |
| `failurePolicy` | `Fail` | What to do if the call fails |
| `timeoutSeconds` | 10 | From 1 to 30 |
| `sideEffects` | required | `None` or `NoneOnDryRun` |
| `admissionReviewVersions` | required | Message versions the webhook understands. The API server uses the first one it knows (`v1` or `v1beta1`) |
| `reinvocationPolicy` | `Never` | Mutating webhooks only |

### How the API server decides whether to call

The API server keeps all configurations in a cache. For each webhook it evaluates the request in this order (derived from `ShouldCallHook` in `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/generic/webhook.go`):

1. **`namespaceSelector`.** Compared with the labels of the request's namespace. If the request creates or updates a Namespace, the labels of the *new* Namespace object are used. For any other cluster-scoped resource, the selector is ignored and the webhook stays in the game.
2. **`objectSelector`.** Compared with the labels of the new object and of the old object. **One match is enough.** An object that cannot have labels, such as `PodExecOptions`, never matches a non-empty selector.
3. **`rules`.** One rule must match in scope, operation, group, version and resource together.
4. **`matchPolicy: Equivalent`.** If no rule matched directly, the rules are tried again with the other groups and versions in which the same resource is served. On a match, the object is converted to that version before it is sent.
5. **`matchConditions`.** Evaluated last, on the converted object.

The rules have two traps:

- **Subresources are separate.** `pods` does not match `pods/status`, `pods/exec`, `pods/eviction` or `pods/ephemeralcontainers`. `*` matches all resources but no subresource. `*/*` matches everything. If you check Pods, decide about `pods/ephemeralcontainers` too, because it adds containers to a running pod.
- **Workloads have a side door.** `kubectl scale` and the HorizontalPodAutoscaler write to `deployments/scale`. A rule for `deployments` does not see them.

`matchConditions` can read `object`, `oldObject`, `request` and `authorizer`. The logic has three outcomes:

| Results of the conditions | What happens |
|---|---|
| At least one is `false`, whatever the others are | The webhook is skipped and the request continues |
| All are `true` | The webhook is called |
| None is `false`, at least one is an error | With `Fail` the request is refused with 403. With `Ignore` the webhook is skipped |

The typical error is `no such key`: the expression reads a map key or an optional field that is absent. Guard it with `has()`, `in` or the optional syntax `?`.

> [!warning] An object selector is not a security boundary
> Whoever writes the object writes its labels. The documentation advises `objectSelector` only for webhooks that users opt in to. The same is true for match conditions on labels and annotations. A namespace selector is stronger, but only as strong as the control over who may label namespaces. The label `kubernetes.io/metadata.name` is set by the control plane and is immutable, so prefer it for exemptions ([[07 - Namespaces, Labels, Annotations and Selectors]]).

### Requests that webhooks never see

- **Admission configuration.** Writes to the two webhook configuration kinds, the two policy kinds and the two binding kinds are never sent to webhooks from the API. Otherwise a broken webhook could block its own removal.
- **Access reviews.** Since v1.37, webhooks are not called for TokenReview, SubjectAccessReview, SelfSubjectAccessReview, SelfSubjectRulesReview, LocalSubjectAccessReview and SelfSubjectReview (gate `ExcludeAdmissionWebhookVirtualResources`, beta, on). A failing webhook on these could lock the cluster out of its own authorization.

### The call

The API server sends a `POST` with an `AdmissionReview` object as JSON. The answer must be HTTP 200 with an `AdmissionReview` of the same version. The fields of the request:

| Field | Content |
|---|---|
| `uid` | Random identifier of this one call. It is not the object's UID |
| `kind`, `resource`, `subResource` | The type as sent, possibly converted |
| `requestKind`, `requestResource`, `requestSubResource` | The type as the client requested it |
| `name`, `namespace`, `operation` | As in the request. `name` is empty in the mutating phase with `generateName` |
| `userInfo` | Who asked: username, UID, groups, extra |
| `object`, `oldObject` | The new and the stored object |
| `options`, `dryRun` | The options of the operation, and whether it is a dry run |

The fields of the response:

| Field | Meaning |
|---|---|
| `uid` | Must repeat the request's `uid` |
| `allowed` | The verdict |
| `status` | On refusal: `code` and `message` for the client |
| `patch`, `patchType` | Mutating webhooks only. A base64-encoded JSON Patch, and the word `JSONPatch` |
| `warnings` | Texts shown to the client. A single text over 256 characters may be cut, and after 4096 characters in total the rest is ignored |
| `auditAnnotations` | Keys and values added to the audit event, prefixed with the webhook's name |

The client of a refused request reads `admission webhook "<name>" denied the request: <message>`. Without an error code from the webhook, the HTTP status is 400.

**TLS.** With `service`, the server certificate must be valid for `<service>.<namespace>.svc`. The API server trusts `caBundle`, or its system roots if the field is empty.

**The route.** By default the API server connects to the Service's cluster IP, so the machine it runs on must be able to reach Service addresses. With `--enable-aggregator-routing=true` it picks an endpoint itself, and since v1.37 it spreads single requests over the endpoints (gate `WebhookRoundTripLoadBalancing`, beta, on). A `url` must be resolvable from the API server's own host. Cluster DNS names normally are not. In managed clusters the control plane may live in another network, connected through a tunnel or firewall rules ([[03 - Cluster Architecture]]).

**Who is calling?** By default, a webhook receives no credential and cannot tell the API server from any other client. You can give the API server a client certificate or token for webhooks, in a kubeconfig file that the admission configuration names. The alpha gate `APIServerWebhookAuthenticationToken` (off) adds a kind of token for this purpose. According to "Dynamic Admission Control" it covers issuing the token, not the API server presenting it. At the least, restrict the webhook's port with a NetworkPolicy ([[10 - Network Policies]]).

### Ordering and reinvocation

**Mutating webhooks run one after another.** v1.38.0 sorts the configuration objects by name and keeps the order inside each object (`mutating_webhook_manager.go`). The good practices page still says not to rely on any order, and that is the right advice: other parties install webhooks too.

**Validating webhooks run in parallel.** All matching ones are called even if one refuses. If several refuse, the client sees only one of the errors.

**Reinvocation** exists because order cannot solve everything. Suppose webhook A sets a security setting on every container, and webhook B then adds a sidecar. The sidecar lacks A's setting. With `reinvocationPolicy: IfNeeded`, A is called again. The rules in v1.38.0, derived from the dispatchers:

- A webhook is called again only if it was called in round 1, has `IfNeeded`, and something changed the object **after** its call. Its own change does not count.
- A webhook that did not match in round 1 is not called in round 2, even if it would match now.
- If round 2 changes the object again, later webhooks with `IfNeeded` can still run, but no round 3 follows.

So every mutating webhook must be **idempotent**: applied to its own result, it must change nothing. "Add a container named `proxy` if none exists" is idempotent. "Append a container" is not.

### Side effects and dry run

A side effect is anything the webhook does besides answering, for example creating a DNS record. The object may still be refused later, so the side effect needs a controller that repairs it. `sideEffects: None` declares that there are none. `NoneOnDryRun` promises to skip them if `dryRun` is true. New configurations accept only these two values.

A configuration from an older API version may still hold `Some` or `Unknown`. Then every dry-run request that matches it fails, with `admission webhook "<name>" does not support dry run`. `failurePolicy: Ignore` does not help. `kubectl diff` and server-side dry runs depend on this.

### What failurePolicy covers

`failurePolicy` is about failed *calls*, not about refusals. The table is derived from the two dispatchers. The first four rows agree with the documentation's list.

| What went wrong | `Ignore` lets the request pass? |
|---|---|
| Connection refused, TLS error, timeout | Yes |
| HTTP status other than 2xx | Yes |
| Malformed answer: wrong `uid`, wrong version, `patch` without `patchType` | Yes |
| `patch` is not a readable JSON Patch | Yes |
| `patch` is readable but cannot be applied, for example it adds a label where no `labels` map exists | **No**, HTTP 500 |
| The webhook answered `allowed: false` | **No**, this is a refusal |
| Dry run with side effects | **No**, HTTP 400 |
| The whole API request ran out of time | **No**, HTTP 504 |

With `Fail`, a failed call gives HTTP 500 and the message `Internal error occurred: failed calling webhook "<name>": failed to call webhook: ...`.

> [!warning] A patch can fail on half of your objects
> A JSON Patch `add` to `/metadata/labels/team` needs an existing `labels` map. On an object without labels it fails, and `Ignore` does not save the request. Test the webhook with the smallest valid object, not only with typical ones. Also note that unknown fields in a patch of a built-in type are dropped without an error, because the patched object is decoded without strict checking (derived from the mutating dispatcher).

### Time

Each call has its own `timeoutSeconds`. The API request as a whole has a limit as well: v1.38.0 gives create, update, patch and delete at most 34 seconds (`requestTimeoutUpperBound`). Admission shares this time with everything else, so:

- mutating time is the **sum** of all matching mutating webhooks, plus repeated calls in round 2;
- validating time is the **maximum** of the matching validating webhooks;
- three hanging webhooks with the default of 10 seconds use 30 of the 34 seconds, even with `Ignore`.

## CEL admission policies

### Why they exist

KEP-3488 (a KEP is a Kubernetes Enhancement Proposal, the design document of a feature) names the problems of webhooks: you must build and run a server, each call adds a network hop, and an operator must choose between failing closed, which hurts availability, and failing open, which hurts enforcement. Its answer is to put the *logic* into the API as an expression and to evaluate it in the API server.

An API server that runs users' code needs that code to be bounded. CEL has no unlimited loops, it cannot call other services, and its cost can be counted while it runs. (The variable `authorizer` is the one door to the outside: it asks the cluster's authorizers.) The price is that a policy sees only the request, its parameters, the namespace and the authorizer. It cannot look up other objects or call a registry.

### State in v1.38

| Kind | Stage | Served version | Can match |
|---|---|---|---|
| `ValidatingAdmissionPolicy`, `ValidatingAdmissionPolicyBinding` | Stable since v1.30, no gate left | `v1` | `CREATE`, `UPDATE`, `DELETE`, `CONNECT` |
| `MutatingAdmissionPolicy`, `MutatingAdmissionPolicyBinding` | Alpha v1.32, beta v1.34, stable since v1.36. The gate `MutatingAdmissionPolicy` is on | `v1` by default. `v1beta1` and `v1alpha1` exist, but are off | `CREATE`, `UPDATE`, `CONNECT` |

### Three objects

```mermaid
flowchart LR
  P["Policy: the logic, and the widest possible match"] --- B1["Binding A: where it applies, and with which effect"]
  P --- B2["Binding B"]
  B1 --> X["Parameter object A"]
  B2 --> Y["Parameter object B"]
```

- The **policy** holds the expressions and says which resources it can judge.
- The **binding** puts it into effect. It can narrow the match, choose the parameters, and set the actions. **A policy without a binding does nothing.**
- The **parameter object** holds values such as limits or allow-lists. It can be a ConfigMap or a custom resource.

The split allows different people to own the logic and the values. It also lets one policy have different limits for test and production.

The API server evaluates the policy for each combination of policy, binding and parameter that matches the request. All must pass.

### Matching

`matchConstraints` in the policy and `matchResources` in the binding have the same type. Both must match. Compared with webhooks:

- `resourceRules` can also list `resourceNames`. With `generateName` the name can still be empty when the rule is checked in the mutating phase.
- `excludeResourceRules` removes requests again. Exclusion wins.
- `namespaceSelector`, `objectSelector` and `matchPolicy` work as for webhooks.
- `matchConditions` can also read `params`, but not `variables`, and `namespaceObject` is null there.

Policies from the API are never applied to policies and their bindings, nor to the six access review kinds. They **can** match webhook configurations, which webhooks cannot. Use this to control who may install a webhook.

### Variables available to expressions

| Name | Content |
|---|---|
| `object` | The new object. Null for `DELETE` |
| `oldObject` | The stored object. Null for `CREATE` |
| `request` | The fields of the AdmissionReview request, without `uid`, `object` and `oldObject` |
| `params` | The parameter object. Null if the binding names none |
| `namespaceObject` | The Namespace, without `managedFields` and `ownerReferences`. Null for cluster-scoped objects |
| `variables` | Your own named expressions |
| `authorizer` | Checks whether the requesting user may do something |

Absent optional fields are really absent. Reading `object.spec.template.metadata.annotations` on an object without annotations is an error, not an empty map. Defaults are already filled in, so `object.spec.replicas` of a Deployment is always there. `spec.replicas` of the `Scale` object is not when it is 0, because that field is left out when empty: write `object.spec.?replicas.orValue(0)`.

### Validations, messages and reasons

A validation has an `expression` that must be true. If it is false, the message is chosen in this order:

1. the result of `messageExpression`, if it is a non-empty string on one line and at most 5 KiB;
2. `message`;
3. `failed expression: <expression>`.

`messageExpression` cannot use `authorizer`. An error in it does not change the verdict, only the text. The exception is running out of the cost budget. `reason` sets the HTTP status: `Invalid` (the default) gives 422, `Forbidden` gives 403, `RequestEntityTooLarge` gives 413.

### Actions

The binding's `validationActions` say what a failed validation does:

| Action | Effect |
|---|---|
| `Deny` | The request is refused |
| `Warn` | The client receives a warning |
| `Audit` | The audit event gets the annotation `validation.policy.admission.k8s.io/validation_failure` |

`Deny` and `Warn` cannot be combined. `[Warn, Audit]` is the natural first step of a rollout.

Unlike a webhook, the policy plugin evaluates all matching policies before it answers. The response contains only the first denial. The others are visible only through `Audit`.

### failurePolicy for policies

It covers errors, not false results: an expression that fails to compile or to evaluate, a missing parameter kind, a missing parameter with `parameterNotFoundAction: Deny`, or a budget overrun. `Fail` is the default.

> [!warning] An audit-only binding can still refuse requests
> The documentation says that failures are enforced according to `validationActions`. v1.38.0 does this for errors inside expressions. But if the *configuration* is broken, for example the parameter object is missing and `parameterNotFoundAction` is `Deny`, the request is refused with `failed to configure binding: ...` even if the binding says only `Audit`. The same happens if an `auditAnnotations` expression fails. Derived from `staging/src/k8s.io/apiserver/pkg/admission/plugin/policy/validating/dispatcher.go`. During a trial, set `failurePolicy: Ignore` as well.

### Parameters

| Setting | Effect |
|---|---|
| `paramRef.name` with `namespace` | One fixed object for all requests |
| `paramRef.name` without `namespace`, namespaced kind | The object with that name **in the namespace of the request** |
| `paramRef.selector` | All matching objects. The policy must pass for each one |
| `parameterNotFoundAction` | Required. `Allow`: no parameter means the binding passes. `Deny`: it counts as an error |

A binding with per-namespace parameters must not match cluster-scoped resources. That is a configuration error.

> [!warning] Parameters are part of the policy
> Whoever can edit the parameter can change the rule. A per-namespace ConfigMap is writable for everybody with the role `edit` in that namespace. For limits that a tenant must not raise, keep parameters in a namespace that only administrators can write, or use a custom resource that the default roles do not cover.

To create a policy or binding with parameters, a user also needs read access to them: `get` on all objects of the kind for the policy, and `get` or `list` on what `paramRef` names for the binding. My reading of the reason: without this rule, a policy author could print objects they may not read in the policy's messages.

### Variables and audit annotations

`spec.variables` names expressions for reuse. A variable is evaluated when it is first used, and the result is kept, so its cost counts once. A variable may use only variables above it.

`auditAnnotations` adds information to the audit event even if the request is fine. The key becomes `<policy name>/<key>`. A null or empty value adds nothing. Values are cut at 10 KiB.

### Cost limits

CEL counts **cost units** while it runs. They depend only on the expression and the data, not on the machine. The limits in v1.38.0 (`staging/src/k8s.io/apiserver/pkg/apis/cel/config.go`):

| Limit | Units | Source comment |
|---|---|---|
| One expression | 1,000,000 | About 0.1 seconds |
| All validations of one policy, binding and parameter | 10,000,000 | About 1 second |
| All match conditions of one webhook, or of one policy evaluation | 2,500,000 | About a quarter of a second |

Message expressions use what the validations left over. Audit annotations get a new budget of 10,000,000. In a mutating policy, each mutation has its own.

An overrun is an error, so `failurePolicy` decides. For custom resource schemas the API server also estimates the worst cost when you save the rule. The validation code for policies contains no such estimate, so an expensive policy is found only by a large enough object. Costs grow with nested loops over lists: "each container against each allowed registry" is a product.

### Which CEL functions you may use

The set of functions grows with Kubernetes versions. A *new* expression is checked against the functions of the minimum compatibility version, normally the previous minor version. An expression that is already *stored* runs with the full set. This protects a rollback: the older API server must still understand what is stored (`cel/environment/base.go`). So a function that v1.38 introduces, such as version 1 of the CIDR library, is normally not accepted in new policies until the next minor version.

### Type checking

Syntax errors are refused when you save the policy. Wrong field names are not: the variable `object` can be any type. A controller in `kube-controller-manager` checks the expressions against the schemas of the matched types and writes warnings into `status.typeChecking`. It does not check wildcard rules, it checks at most 10 types, and it does not cover custom resources. It never changes how the policy behaves. Read this field after you create a validating policy. A MutatingAdmissionPolicy has no `status`, so test it with a dry run.

### Mutating policies

A mutation has one of two forms.

**`ApplyConfiguration`** returns a partial object that is merged as in server-side apply ([[06 - Declarative Management and Server-Side Apply]]). It creates missing parents. It cannot remove fields, and it refuses to touch atomic lists, maps and structs, because it would replace them whole.

**`JSONPatch`** returns a list of patch operations. It can remove fields. It has the same weakness as a webhook's patch: the parent must exist. Keys that contain `/` need `jsonpatch.escapeKey()`.

This policy does the same job as the webhook above, without a server:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata:
  name: cost-center.platform.example.com
spec:
  failurePolicy: Ignore
  reinvocationPolicy: Never
  matchConstraints:
    resourceRules:
      - operations: ["CREATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods"]
  matchConditions:
    - name: no-cost-center-yet
      expression: >-
        !has(object.metadata.labels) ||
        !('example.com/cost-center' in object.metadata.labels)
  mutations:
    - patchType: ApplyConfiguration
      applyConfiguration:
        expression: >-
          Object{
            metadata: Object.metadata{
              labels: {"example.com/cost-center": "cc-1042"}
            }
          }
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata:
  name: cost-center-shop.platform.example.com
spec:
  policyName: cost-center.platform.example.com
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: shop
```

`reinvocationPolicy` is required here. Its values are the same as for webhooks, with one difference in v1.38.0: a policy with `IfNeeded` is called again in round 2 even if the only change was its own (derived from `mutating/dispatcher.go`). Idempotence is not optional.

Policies from the API have **no defined order** among themselves. KEP-3962 chose this on purpose, to make authors write mutations that do not depend on order. All mutating policies run before all mutating webhooks.

Like webhooks, policies leave no trace in `managedFields`. Expect a tool that compares manifests to report a difference.

### How fast a change takes effect

Every API server watches policies and bindings, and rebuilds its list at most once per second. For webhooks the documentation says "a few seconds". Each API server does this on its own, so for a moment two API servers can disagree. Do not create a policy and rely on it in the next request of the same script.

## Policies and webhooks from files

Configuration through the API has three gaps, listed in KEP-5793. Nothing is enforced until the objects exist and are loaded. An administrator with enough rights can delete them. And they depend on etcd.

**Manifest-based admission control** closes them. The API server loads webhooks and policies from a directory on its own disk. The feature gate `ManifestBasedAdmissionControlConfig` is beta and on by default since v1.37.

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: ValidatingAdmissionPolicy
    configuration:
      apiVersion: apiserver.config.k8s.io/v1
      kind: ValidatingAdmissionPolicyConfiguration
      staticManifestsDir: /etc/kubernetes/admission/validating-policies
```

You pass this file with `--admission-control-config-file`. The directory contains normal `admissionregistration.k8s.io/v1` objects with these restrictions:

| Rule | Reason |
|---|---|
| Names end in `.static.k8s.io` | No clash with API objects. The API refuses this suffix |
| Policies have no `paramKind`, bindings no `paramRef` | They must not depend on the API |
| Webhooks use `url`, not `service` | The Service network may not exist at start-up |
| One directory per plugin | Each directory holds only the kinds of its plugin |

Behaviour worth knowing:

- An invalid file **at start-up** prevents the API server from starting. An invalid file **at runtime** is logged, and the old configuration stays active.
- Files are watched, with a check every minute as a fallback.
- These policies and webhooks **do** apply to admission configuration objects. That is how you protect a policy from deletion.
- They run before those from the API. For mutating webhooks, `staticOrder` (new in v1.38) can change this.
- Nothing is visible through the API, and each API server has its own files. Compare the `hash` label of the metric `apiserver_manifest_admission_config_controller_last_config_info` across API servers.

This example prevents changes to protected admission objects. In the API, neither a policy nor a webhook could do it for all six kinds:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: protect-admission.static.k8s.io
spec:
  matchConstraints:
    resourceRules:
      - operations: ["UPDATE", "DELETE"]
        apiGroups: ["admissionregistration.k8s.io"]
        apiVersions: ["*"]
        resources: ["*"]
  validations:
    - expression: >-
        oldObject.metadata.?labels[?'platform.example.com/protected'].orValue('') != 'true'
      message: This admission object is protected by the platform team.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: protect-admission.static.k8s.io
spec:
  policyName: protect-admission.static.k8s.io
  validationActions: ["Deny"]
```

> [!warning] You are removing your own emergency exit
> Admission objects from the API can always be deleted, which is the standard way out of a webhook outage. A static policy that protects a webhook configuration also blocks this repair. Protect policies rather than webhooks, and make sure someone can edit the files on the control plane.

## How webhooks break clusters

### Latency

Every matching write waits. Nobody notices 20 ms on a Pod create. But a rule with `*` also matches Leases, Events and every status write if it says `*/*`, and these are the most frequent writes in a cluster. A slow webhook then slows the control plane itself.

### An outage with failurePolicy Fail

If the webhook is down, every matching request fails. What this means depends only on what it matches:

| Matched with `Fail` | Effect of an outage |
|---|---|
| `CREATE` on `pods` | Running pods continue. No new pod starts: no rollouts, no scaling, no replacement after a node failure |
| `DELETE` on `pods` | Pods stay `Terminating`, because the kubelet's final delete is refused as well |
| `UPDATE` on `leases` | Kubelets cannot renew their node Leases, so nodes become `NotReady` ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). The scheduler and controller manager lose leadership after 10 seconds ([[02 - Leader Election and Leases]]) |
| Anything in a namespace that is being deleted | The namespace hangs in `Terminating` |
| `*` | All of the above |

The last column is derived from the clients' behaviour in the source, not from a documentation page.

### An outage with failurePolicy Ignore

Everything continues, without the check. For a security rule this is a hole. An attacker who can overload or stop the webhook removes the rule. For a mutating webhook, objects are created without the change, and they stay that way after the webhook returns. A pod without its sidecar is an example.

The documented pattern combines both: let the **mutating** webhook fail open, and let a **validating** policy refuse objects that lack the mutation. If the validating part is a CEL policy, it cannot be down.

### Bootstrap deadlocks

A deadlock needs one condition: the webhook must approve something that it needs in order to run.

- It matches `CREATE` on `pods` in all namespaces, and all its own pods are gone. Its new pods need its approval.
- It matches the pods of the CNI plugin, of CoreDNS or of `kube-proxy`. After a full restart, the network waits for the webhook, and the webhook waits for the network.
- Two webhooks check each other's namespaces, and both go down.
- Its certificate comes from a certificate controller whose pods the webhook must approve.

The trap is that the cluster works until all replicas are lost at once. A node upgrade or a scale to zero at night is enough.

### Exempting system namespaces

**Documented:** exclude the webhook's own namespace, avoid matching `kube-system`, and do not touch the Leases in `kube-node-lease`. Use the immutable name label, as in the examples in this file.

An exemption is a gap. Whoever may create pods in `kube-system` or in the webhook's namespace bypasses the check. So restrict access to these namespaces with RBAC, and cover them with controls that cannot deadlock: Pod Security levels, or a CEL policy. The usual design is a webhook for normal namespaces and an in-process policy everywhere.

### Leftover configuration

If you uninstall the server first and the configuration second, every matching request fails in between, and the uninstall may fail with it. Remove the configuration **first**. The same applies to scaling a policy engine to zero for maintenance.

### Getting out

1. Find the webhook. Its name is in the error message.
2. Try to repair the server, if this is a matter of minutes.
3. Otherwise delete the configuration object, or patch its `failurePolicy` to `Ignore`. Save it first. This always works while the API server works, because these writes are exempt from webhooks. It does not work if a manifest-based policy protects the object.
4. Stop the tool that restores the configuration, for example a GitOps controller or the engine itself.
5. After the repair, restore the configuration, and look for objects that were created without the check.

If even this fails, the last resort is to start the API server with `--disable-admission-plugins=ValidatingAdmissionWebhook,MutatingAdmissionWebhook`. It turns off **all** webhooks. If `--enable-admission-plugins` names one of the two, remove it there first: the API server does not start with a plugin in both lists. [[13 - Break-Glass and Emergency Access]] has the whole procedure.

## What bypasses admission

| Path | Why | What to do |
|---|---|---|
| Reads (`get`, `list`, `watch`) | Admission is for writes | RBAC |
| Objects that already exist | Admission sees only new requests | Background scans, then replace the objects ([[10 - Policy Engines - Kyverno and Gatekeeper]]) |
| Static pods | The kubelet starts them from a file. If admission refuses the mirror pod, the pod still runs | Protect the node's files |
| The kubelet API, direct access to etcd | They do not pass the API server | [[01 - The Kubernetes Threat Model and Attack Paths]] |
| Subresources you did not match | They are separate resources | Review `pods/ephemeralcontainers`, `pods/exec`, `pods/eviction`, `*/scale`, `*/status` |
| Exempt namespaces and labels | You configured it | Keep the list short and guard who may write there |
| Admission configuration and access reviews | Exempt by design | RBAC, audit, manifest-based policies |
| Aggregated APIs | An extension API server is responsible for admission on its own types | Check whether it supports webhooks and policies ([[01 - API Aggregation and Other Extension Points]]) |
| Forced deletion of an unreadable object | With `ignoreStoreReadErrorWithClusterBreakingPotential`, the object cannot be decoded, so there is nothing to check. It needs the separate verb `unsafe-delete-ignore-read-errors` | Do not grant that verb |

Membership in `system:masters` is **not** in this table. It bypasses authorization, but not admission. Neither do controllers: a Pod created by the ReplicaSet controller is checked like yours. The error then appears on the ReplicaSet, not in your terminal.

## Choosing a mechanism

Take the first row that fits:

| Need | Use |
|---|---|
| Pod hardening at a standard level | Pod Security Admission |
| Default or check inside your own custom resource | The schema and CEL rules in the CustomResourceDefinition |
| Limits on resources per namespace | ResourceQuota and LimitRange |
| Refuse objects based on their own content, the user or the namespace | ValidatingAdmissionPolicy |
| Set or add a field | MutatingAdmissionPolicy |
| The rule must hold from the first request, or protect admission itself | The same, from files |
| Needs other objects, an external system, signatures, or real code | A webhook, or a policy engine that provides one |
| Creates other objects | A controller ([[04 - Writing Controllers with controller-runtime]]) |

| | CEL policy | Webhook |
|---|---|---|
| Runs in | The API server | Your server |
| New failure modes | An expression error | Network, certificates, capacity, deadlock |
| Latency | No network | One round trip per call |
| Can use external data | Only `params` | Anything |
| Language | CEL | Any |
| Testing | Dry run, `Warn`, `Audit` | Unit tests, dry run |
| Upgrades | None of its own | Yours |

[[10 - Policy Engines - Kyverno and Gatekeeper]] shows what engines add, and how they relate to the built-in policies.

## Worked examples

> [!info] These examples are illustrative
> They are built from the documentation and the v1.38.0 source. Nothing was run on a cluster, and no CEL expression was executed: all results were derived by hand. Names, UIDs and addresses are invented.

### Example 1: one AdmissionReview with a patch

The ReplicaSet controller creates a Pod for `web` in `shop`. The webhook `cost-center.platform.example.com` from above matches: the operation is `CREATE`, the resource is `pods`, and `shop` is not on the exemption list.

The API server sends this body to `https://cost-center.platform-webhooks.svc:443/mutate?timeout=2s`. The object is shortened:

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "request": {
    "uid": "0f5c1f6e-6c0e-4a5b-9d0e-2f1f3f6f7a10",
    "kind": {"group": "", "version": "v1", "kind": "Pod"},
    "resource": {"group": "", "version": "v1", "resource": "pods"},
    "requestKind": {"group": "", "version": "v1", "kind": "Pod"},
    "requestResource": {"group": "", "version": "v1", "resource": "pods"},
    "namespace": "shop",
    "operation": "CREATE",
    "userInfo": {
      "username": "system:serviceaccount:kube-system:replicaset-controller",
      "groups": ["system:serviceaccounts", "system:serviceaccounts:kube-system", "system:authenticated"]
    },
    "object": {
      "apiVersion": "v1",
      "kind": "Pod",
      "metadata": {
        "generateName": "web-6d5f8c7b9-",
        "namespace": "shop",
        "labels": {"app": "web", "pod-template-hash": "6d5f8c7b9"}
      },
      "spec": {
        "serviceAccountName": "default",
        "priority": 0,
        "containers": [{"name": "web", "image": "registry.example.com/web:1.4.2"}]
      }
    },
    "oldObject": null,
    "dryRun": false,
    "options": {"apiVersion": "meta.k8s.io/v1", "kind": "CreateOptions"}
  }
}
```

Three details to notice. There is no Pod name, only `generateName`. The requester is the controller, not the person who applied the Deployment. And `serviceAccountName` and `priority` are already set, because the built-in plugins ran first.

The webhook wants to add the label `example.com/cost-center`. The key contains a `/`, which JSON Patch writes as `~1`:

```json
[{"op":"add","path":"/metadata/labels/example.com~1cost-center","value":"cc-1042"}]
```

It encodes this in base64 and answers:

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "response": {
    "uid": "0f5c1f6e-6c0e-4a5b-9d0e-2f1f3f6f7a10",
    "allowed": true,
    "patchType": "JSONPatch",
    "patch": "W3sib3AiOiJhZGQiLCJwYXRoIjoiL21ldGFkYXRhL2xhYmVscy9leGFtcGxlLmNvbX4xY29zdC1jZW50ZXIiLCJ2YWx1ZSI6ImNjLTEwNDIifV0="
  }
}
```

What the API server does with it:

1. It checks that `uid`, version and kind match, and that `patch` comes with a `patchType`.
2. It decodes the patch, applies it to the object in the version it sent, decodes the result into a Pod, and applies defaults again.
3. The object changed, so a second round is requested. The audit event gets `mutation.webhook.admission.k8s.io/round_0_index_0`, with the configuration, the webhook and `"mutated":true`. The index is 0 if this is the first webhook in the list.
4. In round 2, all built-in plugins run again. Our webhook has `IfNeeded`, but nothing changed the object after its call. It is not called again.
5. The Pod gets its name and UID, is validated, passes the validating phase and is stored with three labels.

Now the failure. A person creates a bare Pod without any labels. The patch adds a key below `/metadata/labels`, which does not exist. The patch cannot be applied, and the request fails with HTTP 500 although `failurePolicy` is `Ignore`. The webhook must first add the map: `{"op":"add","path":"/metadata/labels","value":{}}`.

### Example 2: which requests reach the webhook?

This validating webhook uses every filter:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: pod-check.platform.example.com
webhooks:
  - name: pod-check.platform.example.com
    clientConfig:
      service:
        namespace: platform-webhooks
        name: pod-check
    rules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers"]
        scope: Namespaced
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "platform-webhooks"]
    objectSelector:
      matchLabels:
        example.com/check: "true"
    matchConditions:
      - name: not-a-kubelet
        expression: "!('system:nodes' in request.userInfo.groups)"
      - name: not-batch
        expression: "object.metadata.annotations['example.com/tier'] != 'batch'"
    admissionReviewVersions: ["v1"]
    sideEffects: None
    failurePolicy: Fail
    timeoutSeconds: 3
```

"Checked" means that the Pod has the label `example.com/check: "true"`. A dash means that the step is not reached.

| # | Request | Namespace | Object | Rules | Conditions | Result |
|---|---|---|---|---|---|---|
| 1 | Create a checked Pod in `shop`, tier `web` | yes | yes | yes | true, true | **Called** |
| 2 | Create an unlabelled Pod in `shop` | yes | no | - | - | Skipped |
| 3 | Create a checked Pod in `kube-system` | no | - | - | - | Skipped |
| 4 | Update a checked Pod, tier `web`, and remove the label | yes | yes, the **old** object matches | yes | true, true | **Called** |
| 5 | The kubelet updates `pods/status` of a checked Pod | yes | yes | no | - | Skipped |
| 6 | Add an ephemeral container to a checked Pod, tier `web` | yes | yes | yes | true, true | **Called** |
| 7 | Create a checked Pod in `shop` without annotations | yes | yes | yes | true, **error** | **Refused with 403**, not called |
| 8 | A kubelet creates a checked mirror pod without that annotation | yes | yes | yes | **false**, error | Skipped |
| 9 | Delete a checked Pod | yes | yes | no | - | Skipped |

Row 2 shows why the object selector protects nothing: the user leaves out the label. Row 4 shows the exception, since removing the label is still seen once. Row 7 is an outage that waits to happen, and row 8 shows that a `false` beats an error. The safe form of the second condition is:

```text
object.metadata.?annotations[?'example.com/tier'].orValue('') != 'batch'
```

With it, row 7 evaluates to true, and the webhook is called.

### Example 3: a policy with parameters, evaluated on two objects

The platform team limits replicas and image sources in the namespace `shop`. The values live in a ConfigMap in a namespace that only they can write.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: shop-limits
  namespace: policy-params
data:
  maxReplicas: "10"
  registry: registry.example.com/
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: deployment-limits.example.com
spec:
  failurePolicy: Fail
  paramKind:
    apiVersion: v1
    kind: ConfigMap
  matchConstraints:
    resourceRules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: ["apps"]
        apiVersions: ["v1"]
        resources: ["deployments"]
  variables:
    - name: max
      expression: "int(params.data.maxReplicas)"
    - name: badImages
      expression: >-
        object.spec.template.spec.containers
        .filter(c, !c.image.startsWith(params.data.registry))
        .map(c, c.image)
  validations:
    - expression: "object.spec.replicas <= variables.max"
      messageExpression: >-
        'replicas is ' + string(object.spec.replicas) + ', the limit is ' + string(variables.max)
    - expression: "size(variables.badImages) == 0"
      messageExpression: "'images from other registries: ' + variables.badImages.join(', ')"
      reason: Forbidden
  auditAnnotations:
    - key: replicas
      valueExpression: "'requested ' + string(object.spec.replicas)"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: deployment-limits-shop.example.com
spec:
  policyName: deployment-limits.example.com
  paramRef:
    name: shop-limits
    namespace: policy-params
    parameterNotFoundAction: Deny
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: shop
  validationActions: ["Deny", "Audit"]
```

Two Deployments named `web` are sent to `shop`:

- **Object A:** `replicas: 3`, one container with `registry.example.com/web:1.4.2`.
- **Object B:** `replicas: 25`, containers with `registry.example.com/web:1.5.0` and `docker.io/library/busybox:1.36`.

Both pass steps 1 to 4 in the same way:

1. The policy matches: `apps/v1`, `deployments`, `CREATE`.
2. The binding matches: the namespace `shop` has the name label.
3. The parameter `policy-params/shop-limits` is read from the API server's cache.
4. There are no match conditions.

Then the expressions differ:

| Expression | Object A | Object B |
|---|---|---|
| `variables.max` | `int("10")` = 10 | 10 |
| Validation 0 | `3 <= 10` is true | `25 <= 10` is false |
| Message 0 | Not used | `replicas is 25, the limit is 10` |
| `variables.badImages` | `[]` | `["docker.io/library/busybox:1.36"]` |
| Validation 1 | `0 == 0` is true | `1 == 0` is false |
| Message 1 | Not used | `images from other registries: docker.io/library/busybox:1.36` |
| Audit annotation | `requested 3` | `requested 25` |
| Result | Passes this policy | Refused |

For object B, both failures are denials, and the first one supplies the message and the reason. It has no `reason`, so the default `Invalid` applies and the HTTP status is **422**, not 403. The message in the response is:

```text
deployments.apps "web" is forbidden: ValidatingAdmissionPolicy 'deployment-limits.example.com' with binding 'deployment-limits-shop.example.com' denied request: replicas is 25, the limit is 10
```

The words "is forbidden" are fixed text and do not mean 403. The user does not learn about the second problem. The audit event has both, because the binding also says `Audit`:

```json
[
  {"message": "replicas is 25, the limit is 10", "policy": "deployment-limits.example.com", "binding": "deployment-limits-shop.example.com", "expressionIndex": 0, "validationActions": ["Deny", "Audit"]},
  {"message": "images from other registries: docker.io/library/busybox:1.36", "policy": "deployment-limits.example.com", "binding": "deployment-limits-shop.example.com", "expressionIndex": 1, "validationActions": ["Deny", "Audit"]}
]
```

What this policy does **not** catch:

- **Scaling.** `kubectl scale --replicas=25` writes to `deployments/scale`. It needs its own policy, since a `Scale` object has no `spec.template`.
- **Init containers.** Only `containers` is checked. A complete rule covers `initContainers` too, with a guard, because that field is optional.
- **Bare Pods and other workloads.** An image rule belongs on Pods, where all workloads end up.
- **A typo in the parameter.** With `maxReplicas: "ten"`, `int()` fails, and with `Fail` every Deployment in `shop` is refused. Parameters need review like code.

### Example 4: how long can admission take?

A cluster has three matching mutating webhooks and two matching validating ones. The network to all of them hangs. All use the default timeout of 10 seconds and `Ignore`.

- Mutating, in sequence: 10 + 10 + 10 = 30 s.
- Validating, in parallel: max(10, 10) = 10 s.
- Needed: 40 s. Allowed for the whole request: 34 s.

The request fails with HTTP 504 after 34 seconds, although every webhook is set to `Ignore`. With `timeoutSeconds: 2` for all five: 3 × 2 + 2 = 8 s. The request succeeds, slowly. **`Ignore` protects availability only together with short timeouts.**

### Example 5: a deadlock, and the way out

A policy webhook runs with 2 replicas in `policy-system`. It matches `CREATE` on `pods` in all namespaces, with `Fail` and no exemptions.

| Step | What happens |
|---|---|
| 1 | Both nodes that run the webhook are replaced in one maintenance step. Both pods are gone |
| 2 | The ReplicaSet controller sends `CREATE` for a new webhook pod |
| 3 | The API server calls the webhook. The Service has no ready endpoints, so the call fails |
| 4 | `Fail`: HTTP 500. The ReplicaSet gets the event `FailedCreate` |
| 5 | The controller retries with growing delays. Each attempt fails in the same way |
| 6 | Meanwhile, no other pod can be created either: no CNI pod on the new nodes, no CoreDNS replacement |

Existing pods keep running, so nobody may notice until the next rollout. No amount of waiting helps. The way out is to delete the `ValidatingWebhookConfiguration`. The API server never sends that request to a webhook. Then the pods start, and the configuration can be restored.

With `policy-system` excluded by `namespaceSelector`, step 3 does not happen, and the cluster heals by itself. Replicas spread over nodes and a PodDisruptionBudget make step 1 less likely ([[10 - Disruptions, Eviction and Graceful Shutdown]]). They do not remove the deadlock.

## Good practice

**Documented** (Admission Webhook Good Practices, Dynamic Admission Control, Validating Admission Policy):

- Prefer CEL policies when they are enough. Use the schema of a CustomResourceDefinition for your own types.
- Match as little as possible. Keep `matchPolicy: Equivalent`.
- Set a small timeout. Run several replicas behind a Service.
- Exclude the webhook's own namespace, and avoid `kube-system` and node Leases.
- Make mutations idempotent. Patch only what you need. Do not replace whole lists.
- Let mutating webhooks fail open, and validate the final state.
- Roll out with `Ignore` in one test namespace first.
- Limit who may write webhook configurations, and who may write in the webhook's namespace.
- Test before every minor upgrade of Kubernetes. New API fields can make an old check incomplete.
- Check `params != null` in the first validation if a policy needs parameters.

**Rule of thumb:**

- **Start every rule with `[Warn, Audit]` and `failurePolicy: Ignore`.** Count the violations for a week, fix them, then switch to `Deny` and `Fail`. Test: the audit log shows no new violations for a full release cycle.
- **Write expressions for the emptiest valid object.** Absent labels, annotations and init containers are the usual cause of errors. Test: send a minimal object with a server-side dry run.
- **Treat a `Fail` webhook on pods as part of the control plane.** Give it a high priority class, spread it over nodes, and alert on it. Test: scale it to zero in a test cluster and list what stops working.
- **Use short timeouts, and add them up.** The sum of all mutating timeouts plus the largest validating timeout should stay well below 34 seconds. Test: calculate it from the live configurations.
- **Match subresources on purpose.** For every rule, write down why `scale`, `ephemeralcontainers`, `eviction` and `exec` are in or out.
- **Keep the emergency steps in the runbook**, with the command that deletes the configuration and the people who may run it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `failed calling webhook "...": failed to call webhook: ...` | The server is down, slow, unreachable, or its certificate is not trusted | Read the end of the message. Check endpoints, network from the control plane, `caBundle` and certificate names |
| The Deployment exists, but no Pods appear | A Pod was refused. The error is on the ReplicaSet | Read the events of the ReplicaSet |
| `admission webhook "..." denied the request without explanation` | The webhook refused without a message | Fix the webhook. Read its log |
| Fails with HTTP 500 despite `Ignore` | The patch could not be applied | Create missing parent maps in the patch |
| HTTP 504 after about 34 seconds | The sum of webhook timeouts is too large | Shorten timeouts, reduce matches |
| `does not support dry run`, `kubectl diff` fails | An old configuration with `sideEffects: Some` or `Unknown` | Update the webhook and set `None` or `NoneOnDryRun` |
| A policy has no effect | No binding, a wrong `policyName`, selectors do not match, or the write used a subresource | Check the binding, then each match step |
| Everything of one kind is refused with `no such key` | An expression reads an absent field | Use `has()`, `in` or `?` |
| `failed to configure binding: no params found ...` | The parameter object is missing | Create it, or set `parameterNotFoundAction: Allow` |
| `may not mutate atomic arrays, maps or structs` | An `ApplyConfiguration` touches an atomic field | Use `JSONPatch` |
| Two sidecars in one pod | A mutation is not idempotent and ran twice | Test for the container's name first |
| A GitOps tool reports constant drift | A mutation changes what the tool applies | Put the value in the manifest, or tell the tool to ignore the field |
| A namespace hangs in `Terminating` | A webhook refuses or fails on `DELETE` | Repair or remove the webhook |
| `unable to create new content in namespace ... because it is being terminated` | `NamespaceLifecycle` works as designed | Wait, or use another namespace |
| The API server does not start after a change in the static manifest directory | An invalid file | Read the API server log, correct the file |

## Debugging

### Find who changed or refused the object

1. **Read the error.** It names the webhook, or the policy and binding. A refusal by a built-in plugin has the plugin's own text.
2. **Refused in the background?** Look at the events of the owner: ReplicaSet, Job, StatefulSet, DaemonSet.
3. **Changed without a trace?** `managedFields` does not show mutations by admission. Send the manifest with a server-side dry run and compare:

```bash
kubectl apply --dry-run=server -f web.yaml -o yaml
```

4. **List what is installed:**

```bash
kubectl get mutatingwebhookconfigurations,validatingwebhookconfigurations
kubectl get mutatingadmissionpolicies,mutatingadmissionpolicybindings
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings
kubectl get validatingadmissionpolicy deployment-limits.example.com -o jsonpath='{.status.typeChecking}'
```

Configurations loaded from files do not appear in these lists. Look for names ending in `.static.k8s.io` in errors, metrics and audit events.

5. **Use the audit log** for the full story ([[03 - Events, Audit Logs and Tracing]]):

| Annotation | Meaning |
|---|---|
| `mutation.webhook.admission.k8s.io/round_N_index_M` | A mutating webhook was called, and whether it changed the object. N is 0 or 1 |
| `patch.webhook.admission.k8s.io/round_N_index_M` | The patch. Needs the audit level `Request` or higher |
| `failed-open.mutation.webhook.admission.k8s.io/...`, `failed-open.validating.webhook.admission.k8s.io/...` | A call failed and `Ignore` let the request pass |
| `validation.policy.admission.k8s.io/validation_failure` | Failed validations of bindings with `Audit` |

### Metrics worth an alert

| Metric | Watch for |
|---|---|
| `apiserver_admission_webhook_admission_duration_seconds` | Latency per webhook, by `name` and `type` |
| `apiserver_admission_webhook_rejection_total` | `error_type="calling_webhook_error"` is an outage, `no_error` is a normal refusal |
| `apiserver_admission_webhook_fail_open_total` | Checks that were silently skipped |
| `apiserver_validating_admission_policy_check_total` | Results per policy and binding, by `enforcement_action` |
| `apiserver_admission_match_condition_evaluation_errors_total` | Broken match conditions |
| `apiserver_admission_controller_admission_duration_seconds` | Latency per built-in plugin |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Errors and `validationActions` | "Validating Admission Policy": failures are enforced according to `validationActions` if `failurePolicy` is `Fail` | Configuration errors, such as a missing parameter, and failed audit annotations always refuse the request (`plugin/policy/validating/dispatcher.go`) | A trial with `Audit` can block writes. Use `Ignore` during trials |
| Default plugins | "Admission Control in Kubernetes" lists 20 | 26 are enabled. Missing in the list: `PodGroupProtection`, `ClusterTrustBundleAttest`, `PodTopologyLabels`, `NodeDeclaredFeatureValidator`, `PodResizeValidator`, `AuthorizationConditionsEnforcer` (`pkg/kubeapiserver/options/plugins.go`) | Use `kube-apiserver -h` of your version |
| Enabling the policy plugins | The same page: they need a feature gate and `admissionregistration.k8s.io/v1alpha1` | `v1` is enough. No gate exists any more for the validating kind, and the mutating gate is on | Do not enable alpha APIs for this |
| Phase of two plugins | The same page: `NamespaceLifecycle` and `NodeRestriction` are validating | Both run in the mutating phase, without changing the object | They refuse a request before any webhook sees it |
| Order of mutating webhooks | "Admission Webhook Good Practices": no consistent order. "Manifest-Based Admission Control": sorted by configuration name | Sorted by configuration name (`configuration/mutating_webhook_manager.go`) | Do not build on it, but use it when you debug |
| Allowed `reason` values | "Validating Admission Policy" and the API reference include `Unauthorized` | Validation accepts only `Forbidden`, `Invalid`, `RequestEntityTooLarge` (`pkg/apis/admissionregistration/validation/validation.go`) | A policy with `Unauthorized` cannot be saved |
| Metric names | "Dynamic Admission Control" shows `apiserver_admission_webhook_rejection_count` | Deprecated in v1.38.0, replaced by `apiserver_admission_webhook_rejection_total`. The same for `fail_open` (`admission/metrics/metrics.go`) | Change dashboards and alerts |
| Example of a mutating policy | "Mutating Admission Policy": the match condition reads `object.spec.initContainers` without a guard | An absent field is an error, and the example uses `Fail` | Do not copy it as it is. Add `has(object.spec.initContainers)` |

## Checklist

- [ ] I know every webhook in my cluster, its `failurePolicy`, its timeout and its owner
- [ ] No webhook with `Fail` matches its own namespace or the pods it depends on
- [ ] No webhook matches Leases, Events or `*/*` without a written reason
- [ ] The timeouts of all mutating webhooks plus the largest validating timeout stay well below 34 seconds
- [ ] Security rules are enforced in the validating phase
- [ ] Every policy has a binding, and `status.typeChecking` of validating policies shows no warnings
- [ ] Every expression works on an object without labels, annotations and init containers
- [ ] Tenants cannot write policy parameters or exempt themselves with a label
- [ ] Rules for workloads also consider `scale`, `ephemeralcontainers`, `eviction` and `exec`
- [ ] Alerts exist for failed webhook calls and for calls that failed open
- [ ] The emergency removal of a webhook configuration is written down and tested
- [ ] Access to `admissionregistration.k8s.io` and to namespace labels is restricted and audited

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **See the difference between a policy and its binding.** Goal: create a policy that limits replicas, first without a binding, then with `Warn`, then with `Deny`. Observe at which point something happens, what the client sees each time, and how long a change takes to become active.
2. **Find the side door.** Goal: with the limit from the first exercise active on `deployments`, get a Deployment above it without changing the policy. Observe which resource the successful request used, then close the gap.
3. **Break an expression.** Goal: write a validation that reads an annotation without a guard. Observe what happens to objects without annotations under `Fail` and under `Ignore`, and what `status.typeChecking` says.
4. **Build and escape a deadlock.** Goal: register a webhook with `Fail` for all new pods that points to a Service without endpoints. Observe which parts of the cluster keep working, where the error appears for a Deployment, and which single request ends the outage.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- Validating Admission Policy: `/docs/reference/access-authn-authz/validating-admission-policy/`
- Mutating Admission Policy: `/docs/reference/access-authn-authz/mutating-admission-policy/`
- Manifest-Based Admission Control: `/docs/reference/access-authn-authz/manifest-admission-control/`
- Admission Webhook Good Practices: `/docs/concepts/cluster-administration/admission-webhooks-good-practices/`
- Common Expression Language in Kubernetes: `/docs/reference/using-api/cel/`
- Authorization (conditional authorization): `/docs/reference/access-authn-authz/authorization/`
- Kubernetes API Concepts (forced deletion of unreadable objects): `/docs/reference/using-api/api-concepts/`
- Kubernetes API Server Bypass Risks: `/docs/concepts/security/api-server-bypass-risks/`
- Namespaces (the immutable name label): `/docs/concepts/overview/working-with-objects/namespaces/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`

KEPs:

- KEP-3488: CEL for Admission Control
- KEP-3962: Mutating Admission Policies
- KEP-3716: Admission Webhook Match Conditions
- KEP-5793: Manifest Based Admission Control Config
- KEP-5681: Conditional Authorization

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubeapiserver/options/plugins.go` (order and defaults), `staging/src/k8s.io/apiserver/pkg/server/options/admission.go` (flags)
- `plugin/pkg/admission/` (built-in plugins), `staging/src/k8s.io/apiserver/pkg/admission/plugin/namespace/lifecycle/admission.go`, `staging/src/k8s.io/apiserver/pkg/admission/plugin/resourcequota/admission.go`, `staging/src/k8s.io/apiserver/pkg/admission/plugin/authorizer/conditionsenforcer/conditionsenforcer.go`
- `staging/src/k8s.io/apiserver/pkg/admission/chain.go` and `reinvocation.go` (phases and rounds)
- `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go`, `update.go`, `patch.go`, `delete.go`, `rest.go`, and `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go` (request paths)
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/generic/webhook.go`, `predicates/`, `matchconditions/matcher.go`, `mutating/dispatcher.go`, `validating/dispatcher.go`, `request/admissionreview.go`, `errors/statuserror.go` (webhooks)
- `staging/src/k8s.io/apiserver/pkg/util/webhook/client.go`, `staging/src/k8s.io/kube-aggregator/pkg/apiserver/resolvers.go` (connections)
- `staging/src/k8s.io/apiserver/pkg/admission/configuration/mutating_webhook_manager.go` (order)
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/policy/generic/`, `matching/`, `validating/`, `mutating/`, `manifest/` (policies)
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/cel/`, `staging/src/k8s.io/apiserver/pkg/cel/environment/`, `staging/src/k8s.io/apiserver/pkg/apis/cel/config.go` (CEL)
- `staging/src/k8s.io/api/admissionregistration/v1/types.go`, `pkg/apis/admissionregistration/v1/defaults.go`, `pkg/apis/admissionregistration/validation/validation.go`, `pkg/registry/admissionregistration/` (API)
- `pkg/kubeapiserver/admission/exclusion/resources.go` (exempt resources), `pkg/registry/core/pod/storage/eviction.go` (evictions)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A mutating webhook sets a security field and a second one adds a container afterwards. Why can the stored Pod still violate the rule, and what is the reliable way to enforce it?
2. Your webhook has `failurePolicy: Ignore`, yet some requests fail with HTTP 500. The webhook answers every call. What is the likely cause?
3. A policy limits `spec.replicas` on `deployments`. An autoscaler exceeds the limit. Why?
4. A match condition reads an annotation. For which objects does it fail, and what happens to those requests under `Fail` and under `Ignore`?
5. A binding has `validationActions: ["Audit"]`, and somebody deletes the parameter object. `parameterNotFoundAction` is `Deny` and `failurePolicy` is `Fail`. What happens to matching requests in v1.38.0?
6. All pods of a webhook with `Fail` are gone, and it matches its own namespace. Why does waiting not help, and why can you still delete its configuration?
7. Four mutating webhooks have a timeout of 10 seconds and `Ignore`, and all hang. Does the request succeed?
8. How can you stop a cluster administrator from deleting a ValidatingAdmissionPolicy, and what is the price?

> [!success]- Answers
> 1. The first webhook never saw the new container, unless it has `reinvocationPolicy: IfNeeded`, and even that is not a guarantee. Check the final object in the validating phase, best with a ValidatingAdmissionPolicy.
> 2. The patch cannot be applied, for example because it adds a key to a `labels` map that does not exist. This is not a failed call, so `failurePolicy` does not apply.
> 3. It writes to `deployments/scale`, a separate resource. The rule must list it, and the expression must handle a `Scale` object.
> 4. For objects without that annotation, or without any annotations. If no other condition is false, `Fail` refuses the request with 403 without calling the webhook, and `Ignore` skips the webhook.
> 5. They are refused. A missing parameter is a configuration error, and the code does not look at `validationActions` for those.
> 6. Every new webhook pod needs the approval of the webhook that is not running. Writes to admission configuration objects are never sent to webhooks, so the delete always gets through, unless a manifest-based policy blocks it.
> 7. No. The calls run one after another and need 40 seconds. The request ends after at most 34 seconds with HTTP 504.
> 8. With a manifest-based policy on the control plane, which also applies to admission objects. It cannot be removed through the API, it must be kept identical on all API servers by other means, and it also blocks legitimate emergency changes.

**Next:** [[06 - Pod Security - Security Contexts and Pod Security Standards]]
