#kubernetes #security #ecosystem

# Policy Engines - Kyverno and Gatekeeper

> [!abstract] What you will learn
> - What a policy engine adds to the CEL policies that are built into the API server, and what it costs.
> - Which Kyverno policy kinds exist in v1.20.0, and why the classic `ClusterPolicy` no longer does anything there.
> - How Kyverno turns policies into webhook rules, in-tree policies, background scans, exceptions and reports.
> - How Gatekeeper builds a new API kind from a template, and how Rego, CEL, audit, mutation, external data and expansion fit together.
> - Where each engine enforces a rule, and why the same rule can be enforced twice or not at all.
> - How the two engines fail when their pods are down: the defaults are opposite.
> - How to write one rule three ways, and how to roll it out without an outage.

## Summary

A **policy engine** is a set of controllers and webhooks that you install in the cluster. It lets you write rules as API objects and enforces them for you. This is called *policy as code*: rules are files that you review, test and deploy like any other code.

Kubernetes already has this for simple rules. A ValidatingAdmissionPolicy or MutatingAdmissionPolicy is an API object with expressions in CEL (Common Expression Language), and the API server evaluates it itself ([[05 - Admission Control, Webhooks and CEL Policies]]). This file calls them **in-tree policies**. They see one request at a time. An engine goes further in five directions:

1. **Existing objects.** It checks what is already stored and reports violations.
2. **More data.** It can read other objects or ask an external service.
3. **More actions.** It can create, copy and delete objects, not only accept, refuse or change the one in the request.
4. **Process.** It has exceptions, reports, and a command line tool that tests rules before they reach a cluster.
5. **Images.** It can verify signatures and attestations of container images.

The price is a webhook in the write path of your cluster, with powerful credentials, its own upgrades and its own outages.

The two common engines differ in style. **Kyverno** has one kind per action, written in CEL. **Gatekeeper** separates the logic (a ConstraintTemplate, in Rego or CEL) from its use (a Constraint, with parameters). Rego is the language of OPA, the Open Policy Agent, a general policy engine that Gatekeeper embeds.

Two facts from the current releases matter more than any comparison table:

- **Kyverno v1.20 does not execute `ClusterPolicy` or `Policy` any more.** Only the newer CEL-based kinds are enforced.
- **Both engines can hand a rule to the API server** by generating an in-tree policy. Then the check keeps working while the engine is down.

This file describes Kyverno v1.20.0 (released 2026-11-12), Gatekeeper v3.24.0 (released 2026-12-09, with OPA v1.23.0), and Kubernetes v1.38.0.

> [!warning] Neither project names Kubernetes 1.38 yet
> Kyverno's release page lists v1.34 to v1.37 for v1.20. Gatekeeper's release policy assumes compatibility with the Kubernetes versions supported at the time, and its test workflows at v3.24.0 use 1.35 to 1.37. Test before you combine either with 1.38.

## What an engine adds, and what it does not

| Capability | In-tree policy | Kyverno v1.20.0 | Gatekeeper v3.24.0 |
|---|---|---|---|
| Validate a request | Yes | Yes | Yes |
| Mutate a request | Yes | Yes | Yes, with its own mutator kinds |
| Check existing objects | No | Background scan | Audit |
| Results as API objects | No, only audit events and warnings | PolicyReport and ClusterPolicyReport | The `status` of each Constraint |
| Read other objects | Only `params` and the namespace | `resource.Get` and `resource.List`, cached entries | Replicated data, Rego only |
| Ask an external service | No | `http` functions, image registry functions | Providers, Rego and mutators |
| Verify image signatures | No | ImageValidatingPolicy | Through a provider |
| Change existing objects | No | MutatingPolicy with `mutateExisting` | No |
| Create or copy objects | No | GeneratingPolicy | No |
| Delete objects on a schedule | No | DeletingPolicy | No |
| Check a Deployment with a rule for Pods | Write it yourself | Automatic for pod rules | With an ExpansionTemplate |
| Exceptions | Selectors and match conditions | PolicyException objects | Match fields and namespace exclusion |
| Test outside a cluster | No official tool | `kyverno apply`, `kyverno test` | `gator test`, `gator verify` |
| Works when no engine pod runs | **Yes** | Only for generated in-tree policies | Only for generated in-tree policies |

The table is my summary of the two projects' documentation and custom resource definitions at the tags above.

Three limits are shared by all of them:

- **Admission sees only writes.** Neither engine can refuse a read. Everything that bypasses admission also bypasses the engine at request time.
- **A scan reports, it does not repair.** A violating Pod found by a scan keeps running.
- **An engine is not a security boundary against administrators.** Whoever can delete its webhook configuration or edit its policies can switch it off. Protect both with RBAC (role-based access control, [[03 - Authorization and RBAC]]).

## The shared architecture

```mermaid
flowchart TB
  P["Policy objects (custom resources)"] -->|watch| C["Engine controllers"]
  C -->|"write webhook rules (Kyverno)"| W["Webhook configurations"]
  C -->|"generate (optional)"| V["ValidatingAdmissionPolicy and binding"]
  R["Write request"] --> A["API server"]
  V -.->|"evaluated inside"| A
  A -->|AdmissionReview| H["Engine webhook pods"]
  H -->|"allow, deny, warn, patch"| A
  S["Scanner or audit"] -->|"list existing objects"| A
  S -->|"write results"| Q["Reports or status"]
```

There are three separate paths, and a rule can take one, two or all of them:

1. **The webhook path.** The API server sends the request to an engine pod and waits.
2. **The in-tree path.** The engine has translated the rule into an in-tree policy. The API server evaluates it alone.
3. **The scan path.** The engine lists existing objects on a timer and evaluates the rule against each one. No request is involved, so nothing can be refused.

A scan has no request, and this has consequences for every rule you write. There is no user, no old object and no real operation. A rule that reads `request.userInfo` cannot give a correct answer in a scan. The two engines differ in what they fill in:

| Field in a scan | Kyverno | Gatekeeper |
|---|---|---|
| Operation | Always `CREATE` (derived from `pkg/controllers/report/utils/scanner.go`) | Not set |
| User | Empty | Not set |
| Old object | Null | Not set |

So `request.operation == 'CREATE'` is true in a Kyverno scan and false in a Gatekeeper audit. A Gatekeeper rule with that condition reports zero violations forever.

## Kyverno

### The policy kinds in v1.20.0

All current kinds are in the API group `policies.kyverno.io`, and the documentation marks them as stable. Each has a cluster-scoped and a namespaced form.

| Kind | Short name | Namespaced form | What it does |
|---|---|---|---|
| `ValidatingPolicy` | `vpol` | `NamespacedValidatingPolicy` | Accepts, warns, reports or refuses |
| `MutatingPolicy` | `mpol` | `NamespacedMutatingPolicy` | Changes new objects, and optionally existing ones |
| `GeneratingPolicy` | `gpol` | `NamespacedGeneratingPolicy` | Creates or copies objects after a trigger |
| `DeletingPolicy` | `dpol` | `NamespacedDeletingPolicy` | Deletes matching objects on a cron schedule |
| `ImageValidatingPolicy` | `ivpol` | `NamespacedImageValidatingPolicy` | Verifies image signatures and attestations |
| `PolicyException` | none | always namespaced | Exempts objects from named policies |

The versions `v1`, `v1beta1` and, for the cluster-scoped kinds and PolicyException, `v1alpha1` (deprecated) are served. Write `v1`.

The older kinds are in the group `kyverno.io`:

| Kind | State in v1.20.0 | Replacement |
|---|---|---|
| `ClusterPolicy`, `Policy` | Deprecated since v1.19. **Not executed** | The kinds above |
| `CleanupPolicy`, `ClusterCleanupPolicy` | Deprecated since v1.19. **Not executed** | `NamespacedDeletingPolicy`, `DeletingPolicy` |
| `PolicyException` in `kyverno.io` | Deprecated since v1.19. **Not executed** | `PolicyException` in `policies.kyverno.io` |
| `GlobalContextEntry` | Supported (`kyverno.io/v2`) | None needed |
| `UpdateRequest` | Supported, internal work queue | None needed |

> [!danger] An upgrade to Kyverno v1.20 can silently end enforcement
> Old `ClusterPolicy` objects stay in the cluster after the upgrade, but no controller evaluates them. The Helm chart blocks the upgrade while such objects exist, unless you set `upgrade.acknowledgeLegacyPoliciesNotEnforced=true`. The plain YAML manifests do **not** block it. Migrate first, and check the metric `kyverno_legacy_policies_total` before you upgrade. New legacy objects are refused with a message that contains `Kyverno v1.20 removed execution of legacy kyverno.io policy types`.

The definitions of the old kinds are still installed, so you can export the objects or go back to an older release. The release announcement plans their removal in v1.21. Most examples on the internet still use `ClusterPolicy`. They do not work on v1.20.

**Why the change?** The old kinds had their own pattern language. The new kinds reuse the fields of the in-tree policies, `matchConstraints`, `matchConditions`, `variables` and `validations`, and add to them. One language covers both, and a rule can move between the engine and the API server.

### The controllers

Kyverno runs as four Deployments:

| Deployment | Job | More replicas give you |
|---|---|---|
| `kyverno-admission-controller` | Answers the webhooks. One replica, chosen by leader election, also manages certificates and webhook configurations | Availability and throughput |
| `kyverno-background-controller` | Generates objects and mutates existing ones, driven by `UpdateRequest` objects | Availability only |
| `kyverno-reports-controller` | Background scans, and the final reports | Availability only |
| `kyverno-cleanup-controller` | Runs DeletingPolicies, and deletes objects whose `cleanup.kyverno.io/ttl` label has expired | Availability |

The chart and the release manifest set no replica count, so you get **one** replica of each. The documentation asks for at least three admission controller replicas for high availability.

### From policy to webhook

Kyverno does not register one static webhook. Its webhook controller watches the policies and rewrites `kyverno-resource-validating-webhook-cfg` and `kyverno-resource-mutating-webhook-cfg` so that they match exactly what the policies need. Without a policy on Pods, the API server sends no Pods to Kyverno.

The steps for a ValidatingPolicy, derived from `pkg/controllers/webhook/validating.go` and `controller.go`:

1. The controller leaves out policies with `evaluation.admission.enabled: false` and policies for which an in-tree policy was generated.
2. A policy with its own `matchConditions`, a `timeoutSeconds` or `matchPolicy: Exact` gets its own webhook entry. The conditions are copied into it, so the API server filters before it calls.
3. The other policies share entries, one per failure policy and pair of selectors.
4. The policy names become part of the URL path. The webhook pod evaluates only the policies named there.
5. The selectors from Kyverno's ConfigMap are merged in. By default they exclude the namespaces `kube-system` and `kyverno`.

`failurePolicy` defaults to `Fail`. No entry gets a timeout unless the policy sets one, so the Kubernetes default of 10 seconds applies. For a GeneratingPolicy the code always uses `Ignore`.

> [!warning] Two filters protect the system namespaces, not one
> The ConfigMap `kyverno` has the key `webhooks` with the namespace selectors, and the key `resourceFilters` with entries such as `[*/*,kube-system,*]`. The first acts in the API server, the second inside Kyverno. If you want a policy to apply in `kube-system`, changing only the selectors is not enough. By default, `resourceFilters` also drops Nodes, Events and ReplicaSets, and `excludeGroups: system:nodes` drops requests from kubelets.

### Anatomy of a ValidatingPolicy

The fields that also exist in a ValidatingAdmissionPolicy mean the same. These are the additions:

| Field | Default | Meaning |
|---|---|---|
| `validationActions` | `Deny` | `Deny`, `Warn`, `Audit`. In the in-tree design this is in the binding. Kyverno has no binding |
| `evaluation.admission.enabled` | `true` | Evaluate requests |
| `evaluation.background.enabled` | `true` | Evaluate existing objects |
| `evaluation.mode` | `Kubernetes` | `JSON` evaluates any JSON document, for example a Terraform plan, with the command line tool |
| `webhookConfiguration.timeoutSeconds` | not set | 1 to 30 |
| `autogen.podControllers` | on for pod rules | Also check workloads that contain a pod template |
| `autogen.validatingAdmissionPolicy.enabled` | `false` | Hand the rule to the API server |

There is no `paramKind`. Values come from `variables`, which can call Kyverno's own functions: `resource.Get("v1", "configmaps", "policy-params", "limits")` reads another object, `http.Get` calls a service, and `globalContext.Get` reads a cached entry.

**What lookups cost.** `resource.Get` is a request to the API server in the middle of another request. A **GlobalContextEntry** avoids it. It keeps a kind of object in memory with a watch, or polls an external address at an interval. Each replica has its own copy, so two replicas can briefly disagree.

**What limits CEL.** Kyverno v1.20.0 gives one admission request a budget of 10,000,000 cost units for **all** its policies together (`pkg/cel/requestbudget`). The API server gives the same amount to each combination of policy, binding and parameter. A cluster with many expensive policies can therefore reach the limit in Kyverno first.

If several policies with `Deny` fail, Kyverno returns all their messages. In-tree policies return only the first. The refusal has no HTTP code, so the client sees 400.

### Rules for Pods, applied to Deployments

A rule on Pods has an old problem: the user applies a Deployment, it is accepted, and the refusal appears later on the ReplicaSet. Kyverno solves it with **autogen**. If a policy matches `pods` (and at most `pods/ephemeralcontainers` besides), has one resource rule and uses no object selector, no resource names and no exclusions, Kyverno derives variants for DaemonSets, Deployments, StatefulSets, ReplicaSets, ReplicationControllers, Jobs and CronJobs. It rewrites the paths in the text of the expressions: `object.spec` becomes `object.spec.template.spec`, and for CronJobs `object.spec.jobTemplate.spec.template.spec`.

Consequences, partly derived from `pkg/cel/autogen`:

- The user gets the refusal immediately.
- The variants use the same operations as the policy. A rule with only `CREATE` does not check an *update* of a Deployment. The new Pods are still checked.
- The Deployment is checked as written. A default that LimitRange or a mutating webhook would add to the Pod is not there yet, so a Deployment can be refused although its Pods would pass.
- The generated variants are visible in `status.autogen`.

Switch it off with `autogen.podControllers.enabled: false`, or name the controllers you want.

### Handing a rule to the API server

With `autogen.validatingAdmissionPolicy.enabled: true`, Kyverno creates a ValidatingAdmissionPolicy `vpol-<name>` and the binding `vpol-<name>-binding`, sets `status.generated: true`, and removes the policy from its webhook. MutatingPolicy has the same switch, `autogen.mutatingAdmissionPolicy.enabled`. The rule then has no network call and no dependency on Kyverno's pods. Scans and reports go on.

It is not always possible. Kyverno skips the generation and writes the reason to `status.conditionStatus.message` if:

- **Pod controller autogen is active.** An in-tree policy cannot carry the variants. Autogen is on by default for pod rules, so for such a rule you must set `podControllers.enabled: false` as well.
- An exception for the policy has compensating controls, described below.
- The controller lacks permission to write in-tree policies.

A rule that uses Kyverno's own functions cannot run in the API server either, because the API server does not have them.

> [!warning] The generated policy covers more namespaces
> Kyverno's webhook leaves out `kube-system` and `kyverno`. The generated binding has no namespace selector of its own, so the in-tree policy applies there too, unless the policy's `matchConstraints` exclude them (derived from `pkg/admissionpolicy/builder.go`). A rule that was harmless as a webhook can then stop system pods. Put the exclusion into the policy.

> [!question] Verify the generated object, not only the source
> Translation between two systems is where surprises live. After Kyverno generates an in-tree policy, read the result. Compare its `failurePolicy`, selectors and `matchConditions` with your policy, and test one object that must pass, one that must fail, and each exception.

### Mutating, generating, deleting

**MutatingPolicy** uses the same `ApplyConfiguration` and `JSONPatch` mutations as the in-tree kind. Mutations inside one policy run in order. The order between policies is not guaranteed. The webhook is registered with `reinvocationPolicy: IfNeeded`, so mutations must be idempotent. With `evaluation.mutateExisting.enabled: true` a trigger also changes objects that already exist. The admission controller writes an `UpdateRequest`, and the background controller performs the change later with its own permissions.

**GeneratingPolicy** reacts to a trigger, for example a new Namespace, and creates objects such as a default NetworkPolicy, or copies a Secret into it:

```yaml
apiVersion: policies.kyverno.io/v1
kind: GeneratingPolicy
metadata:
  name: default-deny-ingress
spec:
  evaluation:
    synchronize:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE"]
        resources: ["namespaces"]
  generate:
    - template:
        interpolate: cel
        value: |
          apiVersion: networking.k8s.io/v1
          kind: NetworkPolicy
          metadata:
            name: default-deny-ingress
            namespace: (( object.metadata.name ))
          spec:
            podSelector: {}
            policyTypes: ["Ingress"]
```

The expressions in this example were not executed. The `template` form is beta since v1.19. The alternative is a CEL expression with `generator.Apply`. With `synchronize`, a deleted or changed copy is restored. But if the policy defines the objects itself, as here, deleting the policy also deletes them, unless `orphanDownstreamOnPolicyDelete` is on. Copies of an existing source object stay. Think about that before you remove a policy that generated your network isolation. Generation is asynchronous, so for a moment the namespace exists without the NetworkPolicy.

**DeletingPolicy** runs on a cron `schedule`, with a minimum of one minute, and deletes objects that match its `conditions`. It is not an admission policy at all. The cleanup controller needs `delete` permission for the kind.

**ImageValidatingPolicy** verifies signatures and attestations with Cosign or Notary and can replace image tags by digests. It is a real network client: it calls the registry during admission, and caches results for 60 minutes by default. How signing works, and what to trust, is in [[09 - Image and Supply Chain Security]].

Kyverno acts with its own ServiceAccounts here. If a policy should create Deployments, the background controller needs that permission. You grant it with a ClusterRole that has the label `rbac.kyverno.io/aggregate-to-background-controller: "true"`.

### Exceptions

A **PolicyException** exempts objects without touching the policy:

```yaml
apiVersion: policies.kyverno.io/v1
kind: PolicyException
metadata:
  name: legacy-batch-no-limit
  namespace: policy-exceptions
spec:
  policyRefs:
    - name: require-memory-limit
      kind: ValidatingPolicy
  matchConditions:
    - name: only-the-legacy-job
      expression: >-
        object.metadata.namespace == 'batch' &&
        object.metadata.?labels[?'app'].orValue('') == 'legacy-import'
  validations:
    - expression: "object.metadata.?annotations[?'example.com/ticket'].orValue('') != ''"
      message: This exception needs a ticket annotation.
  properties:
    reason: Memory profile unknown until the rewrite
```

The CEL in this example was not executed.

- `matchConditions` select the objects.
- `validations` are **compensating controls**, new in v1.20. The exception is granted only if they all hold. They are evaluated only for ValidatingPolicy and its namespaced form. Other kinds ignore them, with a warning.
- `images` and `allowedValues` do not exempt the object. They pass lists to the policy, which must read them as `exceptions.allowedImages` and `exceptions.allowedValues`.
- `expiresAt` sets an end date.

> [!question] Verify expiry before you rely on it
> Test `expiresAt` on your version, in the webhook and in any generated in-tree policy, with an exception that ends in a few minutes. Whatever the result, delete exceptions when their reason is gone. An object that nobody removes is not a process.

Exceptions are **off by default**. You enable them with `--enablePolicyException=true` and must also set `--exceptionNamespace`. Name one namespace that only the policy owners can write to. With `*`, everyone who can create a PolicyException anywhere can exempt their own workloads. This matters because Kyverno's default roles are aggregated into the built-in role `admin`, which gives namespace administrators write access to PolicyExceptions and to all the namespaced policy kinds.

### Background scans and reports

The reports controller watches the kinds that policies match. It evaluates an object again when the object or a policy changes, after a delay of 30 seconds, and at the latest after `--backgroundScanInterval`, by default one hour. Results are aggregated after 10 more seconds (delays from `pkg/controllers/report`).

```mermaid
flowchart LR
  A["Admission webhook"] --> E["EphemeralReport"]
  B["Background scan"] --> E
  E --> R["PolicyReport (one per object)"]
  R --> U["kubectl, dashboards, alerts"]
```

- `EphemeralReport` and `ClusterEphemeralReport` (`reports.kyverno.io/v1`) are internal.
- `PolicyReport` and `ClusterPolicyReport` (`wgpolicyk8s.io/v1alpha2`) are the result. The API comes from the Kubernetes Policy Working Group. A PolicyReport is in the namespace of the object it describes, and its `scope` names that object.
- The group `openreports.io/v1alpha1` is an alternative, off by default and introduced as alpha.
- A result is `pass`, `fail`, `warn`, `error` or `skip`. An exempted object is `skip`, or `pass` if the exception says so.

Reports describe **what exists now**. They are not a history. A refused request leaves no report, because the object does not exist. You find it in Kyverno's events and metrics. If the object is deleted, its report goes too.

Scans have two properties that surprise people. They ignore `resourceFilters` and the webhook's namespace selectors by default, so `kube-system` appears in reports although admission skips it. And with `--validatingAdmissionPolicyReports`, which the chart turns on, they also evaluate ValidatingAdmissionPolicies that you wrote yourself. That gives in-tree policies the background scan they lack.

Reports use etcd space. For very large clusters, Kyverno documents a separate Reports Server that keeps them elsewhere.

## Gatekeeper

### Two objects, and a kind that you create

Gatekeeper splits a rule into two parts:

1. A **ConstraintTemplate** (`templates.gatekeeper.sh/v1`) contains the logic and the schema of its parameters.
2. A **Constraint** says where the rule applies, with which parameters and with which effect.

The Constraint's kind does not exist until you create the template. Gatekeeper reads `spec.crd.spec.names.kind`, for example `K8sRequiredLimits`, and generates a CustomResourceDefinition for it in the group `constraints.gatekeeper.sh/v1beta1` ([[01 - Custom Resources and CRDs]]). The name of the template must be the kind in lower case.

```mermaid
sequenceDiagram
  participant U as "Policy author"
  participant A as "API server"
  participant G as "Gatekeeper"
  U->>A: "create ConstraintTemplate"
  A-->>G: "watch: new template"
  G->>G: "compile Rego or CEL"
  G->>A: "create CRD for kind K8sRequiredLimits"
  U->>A: "create Constraint of that kind"
  Note over A: "the generated schema checks spec.parameters"
  A-->>G: "watch: new Constraint"
  G->>A: "write status.byPod"
```

**Why the split?** It separates people. A few specialists write and test templates. Many teams create Constraints and only fill in parameters. The API server checks those parameters against the schema, so a misspelled type is refused on creation. The in-tree design with policy, binding and parameter object is similar.

It has a price in deployment: a Constraint cannot be created until the CRD is established. Apply templates first, wait, then apply Constraints.

A Constraint's `spec.match` selects objects by `kinds`, `scope`, `namespaces`, `excludedNamespaces`, `labelSelector`, `namespaceSelector`, `name` and `source`. All that you set must match. An empty `match` matches **everything**.

### Rego or CEL

| | Rego | CEL |
|---|---|---|
| Engine name in the template | `Rego` | `K8sNativeValidation` |
| Reads the object as | `input.review.object` | `object`, `variables.anyObject` |
| Reads parameters as | `input.parameters` | `variables.params` |
| Other objects | `data.inventory`, after replication | No |
| External data | `external_data` | No |
| Can become an in-tree policy | No | Yes |
| Result | One `violation` for every match found | One result per false validation |

A Rego rule describes when a violation exists. It looks like this inside a template:

```yaml
targets:
  - target: admission.k8s.gatekeeper.sh
    code:
      - engine: Rego
        source:
          version: "v1"
          rego: |
            package k8srequiredlimits

            is_update if input.review.operation == "UPDATE"

            containers contains c if some c in input.review.object.spec.containers
            containers contains c if some c in input.review.object.spec.initContainers

            violation contains {"msg": msg} if {
              not is_update
              some c in containers
              some r in input.parameters.limits
              not input.review.object.spec.resources.limits[r]
              not c.resources.limits[r]
              msg := sprintf("container %v has no %v limit", [c.name, r])
            }
```

All lines in the body of `violation` must be true together. For each combination of `c` and `r` where they are, one violation exists. `not` is true when the expression is false or **undefined**, for example because the field is missing. That is why the rule needs no guard for absent `resources`. The same idea protects the audit, where the operation is not set. The documentation asks authors to handle request fields that are missing or empty. `not is_update` is true in both cases, while a condition such as `input.review.operation == "CREATE"` would never be. This Rego fragment was written from the documentation and was not executed.

Rego v1 syntax is optional and needs `version: "v1"`. Without it, and in the older field `targets[].rego`, the v0 syntax applies.

If a template has several engines, only one is used, and CEL wins over Rego. There is no fallback from one to the other. The project's own advice is to define the logic in one engine only.

> [!warning] Unknown keys under `source` are not refused
> The schema leaves `code[].source` open. In v3.24.0 the key for match conditions is `matchCondition`, in the singular (`pkg/drivers/k8scel/schema/schema.go`), and a key that the code does not know is dropped without an error. Test every template with an object that must pass and one that must fail.

### Enforcement actions and enforcement points

`spec.enforcementAction` says what a violation does:

| Action | At admission | In an audit |
|---|---|---|
| `deny` (default) | Refused with HTTP 403 | Reported |
| `warn` | Accepted, the client sees a warning | Reported |
| `dryrun` | Accepted silently | Reported |
| `scoped` | As listed in `scopedEnforcementActions` | As listed there |

`scoped` lets one Constraint act differently at each **enforcement point**:

| Enforcement point | Where |
|---|---|
| `validation.gatekeeper.sh` | Gatekeeper's webhook |
| `vap.k8s.io` | A generated in-tree policy (CEL templates only) |
| `audit.gatekeeper.sh` | The audit |
| `gator.gatekeeper.sh` | The command line tool `gator`, for example in a build pipeline |

```yaml
spec:
  enforcementAction: scoped
  scopedEnforcementActions:
    - action: deny
      enforcementPoints:
        - name: "vap.k8s.io"
        - name: "audit.gatekeeper.sh"
    - action: warn
      enforcementPoints:
        - name: "validation.gatekeeper.sh"
```

Two traps are documented. Without `enforcementAction: scoped`, the list is ignored. With it, a point that you do not list is **off**, including the audit. Use the name `"*"` for all points.

### Generated in-tree policies

For CEL templates this is on by default (beta). Gatekeeper creates the ValidatingAdmissionPolicy `gatekeeper-<template>` and one binding for each Constraint. The Constraint itself is the parameter object. The mapping is simple: `deny` becomes `Deny`, `warn` becomes `Warn`, `dryrun` becomes `Audit`.

So with default settings a CEL rule is enforced **twice**: first by the in-tree policy, then by the webhook. The API server runs policies before validating webhooks, so a refusal comes from the policy, and its message has the format of an in-tree policy. The webhook is the second line.

- The generated policy inherits the match rules and the namespace selector of Gatekeeper's webhook, and the exclusions from its `Config` object.
- Its failure policy is `Fail`, unless the template or `--default-k8s-native-validation-failure-policy` says otherwise. This is separate from the webhook's failure policy, which is `Ignore`.
- A binding is created 30 seconds after the Constraint's CRD by default (`--default-wait-for-vapb-generation`). The delay gives the API servers time to learn the new kind.
- The alpha mode `--vap-generation-mode=constraint` creates one policy per Constraint with the parameters written into it. The API server then does not depend on the Constraint's CRD at start-up. But everyone who can read in-tree policies can read the parameters.

### Audit

The audit pod evaluates existing objects every 60 seconds (`--audit-interval`). By default it lists **all** objects of all kinds from the API server, in pages of 500. With `--audit-match-kind-only=true` it lists only the kinds that Constraints name, which helps only if every Constraint names its kinds.

Results appear in three places:

- **In the Constraint's status**: `status.totalViolations` is the full number. `status.violations` lists at most 20 objects (`--constraint-violations-limit`), because one API object has a size limit. Do not count that list.
- **In the log** of the audit pod, one JSON line per violation with `event_type` `violation_audited`.
- **In metrics**, such as `gatekeeper_violations`.

Export to files is beta and on, but does nothing until you create a `Connection` object. An audit on demand, with an `AuditTrigger` object, is alpha and off.

Run **one** audit replica. Several would overwrite each other's status. The audit pod also generates the CRDs and in-tree policies, so if you want no audit, disable the audit *operation* and keep the pod.

### Deployments and expansion

A Constraint for Pods does not check a Deployment. An **ExpansionTemplate** (beta) tells Gatekeeper to build a temporary Pod from `spec.template` and to test it against all Constraints for Pods:

```yaml
apiVersion: expansion.gatekeeper.sh/v1beta1
kind: ExpansionTemplate
metadata:
  name: expand-workloads
spec:
  applyTo:
    - groups: ["apps"]
      kinds: ["DaemonSet", "Deployment", "StatefulSet"]
      versions: ["v1"]
    - groups: ["batch"]
      kinds: ["Job"]
      versions: ["v1"]
  templateSource: spec.template
  enforcementAction: warn
  generatedGVK:
    group: ""
    version: v1
    kind: Pod
```

`enforcementAction` overrides the action of every Constraint for these temporary Pods. `warn` is a good choice: the user learns about the problem, and the real Pod is still refused. The temporary Pod is a guess. It lacks what other webhooks would add, such as a sidecar. Mutators with `match.source: Generated` can imitate them. Compared with Kyverno's autogen, which rewrites the rule, expansion rewrites the object. It works for any rule, but only in the webhook, the audit and `gator`, not in a generated in-tree policy.

### Mutation

Gatekeeper mutates with declarative kinds in `mutations.gatekeeper.sh`. You cannot use Rego or CEL here:

| Kind | Version to use | What it changes |
|---|---|---|
| `Assign` | `v1` | Any field outside `metadata` |
| `AssignMetadata` | `v1` | Adds a label or annotation. It cannot change an existing one |
| `ModifySet` | `v1` | Adds items to a list or removes them |
| `AssignImage` | `v1alpha1` | Domain, path or tag of an image |

```yaml
apiVersion: mutations.gatekeeper.sh/v1
kind: Assign
metadata:
  name: no-privilege-escalation
spec:
  applyTo:
    - groups: [""]
      kinds: ["Pod"]
      versions: ["v1"]
      operations: ["CREATE"]
  match:
    scope: Namespaced
    excludedNamespaces: ["kube-system"]
  location: "spec.containers[name:*].securityContext.allowPrivilegeEscalation"
  parameters:
    assign:
      value: false
    pathTests:
      - subPath: "spec.containers[name:*].securityContext.allowPrivilegeEscalation"
        condition: MustNotExist
```

This one covers `containers` only. `initContainers` needs a second mutator.

**Why so limited?** Two mutations that are each idempotent can still fight each other: one adds a prefix, the other adds a different one in front. Gatekeeper's designers chose a small language in which any set of mutators converges on a stable result. Kyverno and the in-tree policies give you more freedom and leave convergence to you.

### Data from elsewhere

**Replication.** A rule such as "no two Ingresses may use the same host" needs the other objects. A `SyncSet` (alpha) lists kinds that Gatekeeper copies into memory. Rego reads them as `data.inventory`. The copy lags behind, and two requests at the same moment do not see each other, so such a rule can be passed in a race. The audit finds the result later. Kyverno's lookups have the same race. No admission check can close it, because admission holds no lock across requests.

**Providers.** A `Provider` (beta) names an HTTPS service with a CA bundle and a timeout in seconds. Rego calls it with `external_data`, and mutators through `externalData`. Answers are cached for 3 minutes. The model is safer than letting policy authors call any address: an administrator decides which hosts exist. For this reason the default manifests also disable Rego's built-in function `http.send`. Image signature checks work through such a provider.

### Exempting namespaces

There are three ways, and they act in different places:

| Method | Acts in | If Gatekeeper is down | Affects the audit |
|---|---|---|---|
| Label `admission.gatekeeper.sh/ignore` on the namespace | API server | No effect on the namespace | No, it is still audited |
| `Config` object named `config` (alpha), field `spec.match` | Gatekeeper | The webhook is still called | Yes, per process |
| `excludedNamespaces` in the Constraint | Gatekeeper | The webhook is still called | Yes, for this Constraint |

A label that switches off all policies is dangerous if everybody can set it. So Gatekeeper has a second webhook, `check-ignore-label.gatekeeper.sh`, with failure policy `Fail`. It allows the label only on namespaces named in `--exempt-namespace` or matching the prefix and suffix flags. The flags alone exempt nothing. They only permit the label.

## Engines beside in-tree policies

The question is not "engine or in-tree". Most clusters that need an engine should still enforce the critical rules in the API server.

| Put the rule in | When |
|---|---|
| An in-tree policy written by hand | The object alone decides, and you need nothing from an engine |
| An in-tree policy **generated** by the engine | The object alone decides, and you also want scans, reports or templates |
| The engine's webhook | The rule needs other objects, external data or image verification |
| A scan only | The check is slow, or a refusal would do more harm than the violation |
| None of these | Pod hardening at a standard level: use Pod Security Admission ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) |

The order in which one request meets them, in v1.38.0:

1. MutatingAdmissionPolicy, including generated ones.
2. Mutating webhooks, in order of configuration name: Gatekeeper's `gatekeeper-mutating-webhook-configuration` before Kyverno's `kyverno-resource-mutating-webhook-cfg`. Do not build on this order.
3. Validation against the type.
4. ValidatingAdmissionPolicy, including generated ones.
5. Validating webhooks of both engines, in parallel.

You can run both engines, for example during a migration. Then never mutate the same field from both.

### What an engine costs

- **Latency.** Kyverno publishes a benchmark for v1.18.1: 16 validating policies, three replicas and 50 parallel clients gave 57 ms on average and 106 ms at the 99th percentile for a Pod create, API server time included. With 500 clients the average was 321 ms. Treat the numbers as an order of magnitude, not a promise.
- **Reach.** Gatekeeper's default webhooks match `CREATE` and `UPDATE` on **all** resources, whether or not a Constraint exists for them. That includes the Leases that every node renews. Kyverno registers only what policies need, but one policy on `*` has the same effect.
- **Privilege.** Gatekeeper's ServiceAccount can read every object in the cluster, Secrets included, because audit must be able to. Kyverno's controllers have the `view` role and rights to write webhook configurations, and the background controller can write Roles and RoleBindings. The engine's namespace is as sensitive as `kube-system`.
- **Attack surface.** An engine evaluates input from every user, and sometimes rules from tenants. In October 2026 the Kyverno project published 26 security advisories, 11 of them rated critical, all fixed in v1.19.2. In several, the author of a *namespaced* policy could make Kyverno act outside that namespace with its own credentials, for example CVE-2026-122313 in `NamespacedMutatingPolicy` (GitHub security advisories of `kyverno/kyverno`, read 2026-12-28). The lesson is general: **whoever writes policies borrows the engine's identity.**
- **Upgrades.** An engine has its own release cycle, and its versions must fit your Kubernetes version. Kyverno supports each minor release for about three months.

## How their webhooks fail

The general mechanics are in [[05 - Admission Control, Webhooks and CEL Policies]]. What follows is specific to the engines. All values are the defaults of the release manifests.

| | Kyverno v1.20.0 | Gatekeeper v3.24.0 |
|---|---|---|
| Webhook replicas | 1 | 3 |
| Validating webhook on failure | **`Fail`** | **`Ignore`** |
| Mutating webhook on failure | `Fail`, from the policy | `Ignore` |
| Validating timeout | 10 s | 3 s |
| Mutating timeout | 10 s | 1 s |
| Kinds that are sent | Only those that policies match | All |
| Namespaces left out | `kube-system`, `kyverno` | `gatekeeper-system`, labelled ones |
| Engine down, rule in the webhook | Matching writes are refused | Matching writes pass **unchecked** |
| Engine down, rule in an in-tree policy | Enforced | Enforced |

Neither default is wrong. Kyverno chooses enforcement, Gatekeeper chooses availability and relies on the audit to find what slipped through. But you must know which one you have.

**`Ignore` does not cover errors inside the engine.** If a pod answers, the call did not fail. When a Rego evaluation breaks, Gatekeeper answers `allowed: false` with code 500 (derived from `pkg/webhook/policy.go`). The API server treats this as a refusal. In Kyverno, a CEL error in a policy with `failurePolicy: Ignore` does not refuse the request, because the engine reads the policy's setting too.

**Failing closed with Gatekeeper needs preparation.** If you only change `failurePolicy` to `Fail`, an outage refuses every create and update in the cluster, including node Leases. Nodes then become `NotReady`, although they are healthy ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). Its documentation also describes a deadlock: with all nodes gone, a new Node cannot register because the webhook must approve it, and the webhook has no node to run on. First reduce the webhook's rules to the kinds you need and exempt the system namespaces. Or move the rule into generated in-tree policies, which can fail closed without this risk.

**Kyverno has the same deadlock** if a policy matches Nodes or CertificateSigningRequests, which have no namespace and so escape the namespace selector. `--excludeBootstrapResources=true` adds a match condition for both. It is off by default, and with it policies for those kinds are not enforced.

**Recovery is the same for both.** Delete the webhook configuration for resources. The API server never sends that request to a webhook. Kyverno re-creates its configuration when it is healthy again. Gatekeeper's must be deployed again from its manifest or chart.

> [!question] Verify `--autoUpdateWebhooks=false` before you use it
> Kyverno's flag `--autoUpdateWebhooks=false` stops the management of webhook rules, and the documentation says that you are then responsible for the webhook configuration. Leave the flag at its default. If you must turn it off, read the webhook configurations that exist afterwards on your version, and test with an object that a policy must refuse.

## Worked examples

> [!info] These examples are illustrative
> They are built from the projects' documentation, the custom resource definitions and the source at the tags named above. Nothing was run on a cluster, and no expression was executed. Results and messages were derived by hand.

### Example 1: one rule, three ways

The rule: **every container of a Pod must have a memory limit.** Without one, a leaking container can use up the node's memory ([[08 - Resource Requests, Limits and Quality of Service]]). Pod Security Admission does not cover this.

The details decide whether the rule is right:

- Init containers count. Ephemeral containers do not, because the API does not allow resources on them.
- Since v1.38 a limit for the whole pod, `spec.resources.limits.memory`, is a stable field. A check that looks only at containers would refuse such a Pod.
- Only `CREATE` is checked. Limits cannot be removed later. If the rule also matched `UPDATE`, it would block label and finalizer changes on old Pods that violate it.
- `kube-system` is left out. For example, the kube-proxy DaemonSet that kubeadm installs sets no memory limit.

**In-tree:**

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: require-memory-limit.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE"]
        resources: ["pods"]
  variables:
    - name: required
      expression: "['memory']"
    - name: podLimits
      expression: "object.spec.?resources.?limits.orValue({})"
    - name: containers
      expression: "object.spec.containers + object.spec.?initContainers.orValue([])"
    - name: missing
      expression: >-
        variables.containers.filter(c,
          variables.required.exists(r,
            !(r in variables.podLimits) &&
            !(r in c.?resources.?limits.orValue({}))))
        .map(c, c.name)
  validations:
    - expression: "size(variables.missing) == 0"
      messageExpression: "'containers without a memory limit: ' + variables.missing.join(', ')"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: require-memory-limit.example.com
spec:
  policyName: require-memory-limit.example.com
  validationActions: ["Deny"]
  matchResources:
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system"]
```

**Kyverno.** The expressions are identical. The binding is gone, and the actions are in the policy:

```yaml
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: require-memory-limit
spec:
  failurePolicy: Fail
  validationActions: ["Deny"]
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE"]
        resources: ["pods"]
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system"]
  variables:
    - name: required
      expression: "['memory']"
    - name: podLimits
      expression: "object.spec.?resources.?limits.orValue({})"
    - name: containers
      expression: "object.spec.containers + object.spec.?initContainers.orValue([])"
    - name: missing
      expression: >-
        variables.containers.filter(c,
          variables.required.exists(r,
            !(r in variables.podLimits) &&
            !(r in c.?resources.?limits.orValue({}))))
        .map(c, c.name)
  validations:
    - expression: "size(variables.missing) == 0"
      messageExpression: "'containers without a memory limit: ' + variables.missing.join(', ')"
```

The namespace selector repeats Kyverno's default for the webhook. It is there for the day when somebody turns on the generated in-tree policy.

**Gatekeeper.** The list of required limits becomes a parameter:

```yaml
apiVersion: templates.gatekeeper.sh/v1
kind: ConstraintTemplate
metadata:
  name: k8srequiredlimits
spec:
  crd:
    spec:
      names:
        kind: K8sRequiredLimits
      validation:
        openAPIV3Schema:
          type: object
          properties:
            limits:
              type: array
              items:
                type: string
  targets:
    - target: admission.k8s.gatekeeper.sh
      code:
        - engine: K8sNativeValidation
          source:
            matchCondition:
              - name: skip-updates
                expression: "!(has(request.operation) && request.operation == 'UPDATE')"
            variables:
              - name: podLimits
                expression: "object.spec.?resources.?limits.orValue({})"
              - name: containers
                expression: "object.spec.containers + object.spec.?initContainers.orValue([])"
              - name: missing
                expression: >-
                  variables.containers.filter(c,
                    variables.params.limits.exists(r,
                      !(r in variables.podLimits) &&
                      !(r in c.?resources.?limits.orValue({}))))
                  .map(c, c.name)
            validations:
              - expression: "size(variables.missing) == 0"
                messageExpression: "'containers without a required limit: ' + variables.missing.join(', ')"
---
apiVersion: constraints.gatekeeper.sh/v1beta1
kind: K8sRequiredLimits
metadata:
  name: pods-need-memory-limit
spec:
  enforcementAction: deny
  match:
    kinds:
      - apiGroups: [""]
        kinds: ["Pod"]
    excludedNamespaces: ["kube-system"]
  parameters:
    limits: ["memory"]
```

Gatekeeper's webhook receives updates as well, so the template skips them itself. The condition says "not an update" and not "is a create", because an audit has no operation.

**The same requests against each version.** Default settings are assumed, with only one of the three installed at a time:

| # | Request | In-tree | Kyverno | Gatekeeper |
|---|---|---|---|---|
| 1 | Pod, every container has a limit | Accepted | Accepted | Accepted |
| 2 | Pod, container `web` has no limit | Refused, 422 | Refused, 400 | Refused, 422, by the generated policy |
| 3 | Pod, only the pod-level limit is set | Accepted | Accepted | Accepted |
| 4 | Pod, only an init container has no limit | Refused | Refused | Refused |
| 5 | Deployment whose template has no limit | **Accepted**, its Pods are refused | **Refused** by autogen | **Accepted**, its Pods are refused |
| 6 | Pod without limits, in a namespace where a LimitRange sets a default memory limit | Accepted, the limit was added before the check | Accepted | Accepted |
| 7 | Deployment like in 5, in the namespace of 6 | Accepted, and its Pods run | **Refused**, although its Pods would run | Accepted, and its Pods run |
| 8 | New label on an old Pod without limits | Accepted | Accepted | Accepted |
| 9 | Row 2 while all engine pods are down | Refused | Refused, 500, the webhook cannot be called | Refused by the generated policy |
| 10 | Row 1 while all engine pods are down | Accepted | **Refused**, 500 | Accepted |
| 11 | Old Pods without limits that nobody touches | Unknown | `fail` in a PolicyReport | Listed in the Constraint's status |

Rows 5 and 7 show both sides of autogen. Row 10 is the cost of a webhook that fails closed: correct Pods are refused too. For row 7, either give the template an explicit limit or switch autogen off.

The messages for row 2, derived from the source:

```text
In-tree:    ... ValidatingAdmissionPolicy 'require-memory-limit.example.com' with binding 'require-memory-limit.example.com' denied request: containers without a memory limit: web
Kyverno:    admission webhook "vpol.validate.kyverno.svc-fail" denied the request: Policy require-memory-limit failed: containers without a memory limit: web
Gatekeeper: ... ValidatingAdmissionPolicy 'gatekeeper-k8srequiredlimits' with binding 'gatekeeper-k8srequiredlimits-pods-need-memory-limit' denied request: containers without a required limit: web
```

If the generation of in-tree policies is off, Gatekeeper's webhook refuses with 403: `admission webhook "validation.gatekeeper.sh" denied the request: [pods-need-memory-limit] containers without a required limit: web`.

**Moving Kyverno's version into the API server** takes this addition, and row 10 changes to "Accepted". Row 5 changes to "Accepted" as well, because autogen is off:

```yaml
spec:
  autogen:
    podControllers:
      enabled: false
    validatingAdmissionPolicy:
      enabled: true
```

### Example 2: from audit to enforcement

The rule from example 1 goes into a cluster where 128 running Pods violate it. The goal is zero refused deployments on the day of enforcement.

**Step 1: observe.** Nothing is refused, and errors in the rule do no harm.

| | Setting |
|---|---|
| In-tree | `validationActions: ["Audit"]` in the binding, `failurePolicy: Ignore` |
| Kyverno | `validationActions: ["Audit"]`, `failurePolicy: Ignore` |
| Gatekeeper | `enforcementAction: dryrun`, and `failurePolicy: Ignore` in the template's `source` |

**Step 2: count.** This is where the engines earn their place.

- *Kyverno.* A new policy puts all matching objects in the queue. After 30 s they are scanned, and 10 s after that the reports are built. So the first complete reports need at least 40 s, plus the scan itself. Count results with `result: fail` in the PolicyReports. Because of autogen, a Deployment and its Pods are reported separately, so 128 bad Pods give more than 128 results. Count by the kind in `scope`.
- *Gatekeeper.* The next audit starts within 60 s. Then `status.totalViolations` is 128, and `status.violations` has 20 entries. The other 108 are in the audit log.
- *In-tree alone.* The 128 Pods are invisible until they are created again. You learn about them one by one from the audit log ([[03 - Events, Audit Logs and Tracing]]), as rollouts happen. A quarterly job shows up after a quarter. Kyverno's reports controller can scan for in-tree policies as well.

**Step 3: fix at the source.** Change the manifests, not the Pods. The number falls as rollouts replace Pods. Watch the number per namespace, because each team can fix only its own.

**Step 4: warn.** Set `["Warn", "Audit"]`, or `enforcementAction: warn`. People now see a message in their terminal. Controllers and pipelines ignore warnings, so this step informs people and protects nothing.

**Step 5: enforce in part.** Start with namespaces that have no violations.

- *In-tree:* a second binding with `Deny` and a namespace selector.
- *Gatekeeper:* a second Constraint of the same kind with `deny` and `namespaces`.
- *Kyverno:* there is no binding, so this needs a second policy with its own selector.

New violations cannot appear in those namespaces any more, while others continue to clean up.

**Step 6: enforce everywhere**, with exceptions for the known rest. Each exception has an owner and an end.

**Step 7: decide about failure, last.** Set `failurePolicy: Fail` only when the rule has run without errors for a full release cycle, and only for a path that can afford it: an in-tree policy always, a webhook only with enough replicas and a tested recovery.

The order of steps 6 and 7 is deliberate. `Deny` and `Fail` are different risks, one from the rule and one from the engine. If you switch both on the same day, you cannot tell which one broke the rollout.

> [!warning] Enforcement strikes later than you expect
> `Deny` never touches a running Pod. A violating workload fails when its Pods are next replaced, perhaps at night when a node is drained. A Deployment with 3 running Pods and an unfixed template then loses one, and the replacement is refused. That is why step 3 must reach zero, not "nearly zero".

### Example 3: what an outage costs

**A hanging network with both engines installed.** Both match a Pod create with a mutating and a validating webhook, and all policies are set to `Ignore`. Mutating calls run one after another, validating calls in parallel:

- Mutating: Gatekeeper 1 s + Kyverno 10 s = 11 s.
- Validating: the larger of 3 s and 10 s = 10 s.
- Total: 21 s for every Pod create, below the API server's limit of 34 s. The Pod is created, unchecked.

With Kyverno's default `Fail`, the request ends after 11 s with an error instead. With `timeoutSeconds: 3` in Kyverno's policies and `Ignore`, the total is 1 + 3 + 3 = 7 s.

**The base load of a webhook that matches everything.** A kubelet renews its Lease every 10 s. A cluster with 500 nodes makes 500 / 10 = 50 Lease updates per second. Gatekeeper's two default webhooks match them, so that is 50 × 2 = 100 calls per second before anybody deploys anything. Exempting `kube-node-lease` removes them: add the namespace to `--exempt-namespace` and set the ignore label on it.

## Good practice

**Documented:**

- Run at least three replicas of Kyverno's admission controller (High Availability). Run one Gatekeeper audit pod (Audit).
- Exclude the engine's own namespace, and select it by the immutable label `kubernetes.io/metadata.name`, not by an object label that users can set (Kyverno, Security vs Operability).
- Do not put other applications into the engine's namespace (Kyverno, Installation).
- Use one engine per ConstraintTemplate, in the `code` list (Gatekeeper, Constraint Templates).
- Give every Constraint `spec.match.kinds`. An empty match covers everything (Gatekeeper, How to use Gatekeeper).
- Do not put secrets into Constraint parameters (Gatekeeper, Integration with Kubernetes Validating Admission Policy).
- Set `scope: Namespaced` when a Constraint uses namespace fields, because those fields also match cluster-scoped objects.
- Restrict network access to the engine's pods. Kyverno installs no NetworkPolicy by default (Kyverno, Security).

**Rule of thumb:**

- **Put every rule that needs only the object into the API server**, generated or by hand. Why: it cannot be down. Test: scale the engine to zero in a test cluster and send a violating object.
- **Treat policy authors like cluster administrators.** Give tenants namespaced policy kinds only if you accept that they borrow the engine's identity. Test: `kubectl auth can-i create namespacedmutatingpolicies.policies.kyverno.io` as a tenant.
- **Test policies in the build pipeline, with objects that must fail.** A rule that never matches passes every positive test. Use `kyverno test` or `gator verify`.
- **Use the engine for an inventory before you use it to refuse.** The scan is the part without risk.
- **Do not generate what a GitOps tool already manages.** Two owners of one object fight each other. If you generate objects, make one side the only owner ([[03 - GitOps and Progressive Delivery]]).
- **Alert on the absence of results.** Watch `gatekeeper_audit_last_run_time` and the age of reports. Zero violations and a dead scanner look the same.
- **Subscribe to the engine's security advisories** and plan for quick upgrades.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| After an upgrade to Kyverno v1.20 nothing is refused any more | The policies are still `ClusterPolicy` objects | Migrate to `policies.kyverno.io`. Until then, go back to v1.19 |
| `failed calling webhook "vpol.validate.kyverno.svc-fail"`, no Pods start | All admission controller pods are down, with `Fail` | Restore the pods, or delete the two `kyverno-resource-*` webhook configurations |
| Violating objects appear although Gatekeeper is installed | The webhook was unreachable and failed open | Look at `apiserver_admission_webhook_fail_open_total` and the audit. Move the rule to an in-tree policy |
| A policy never applies in `kube-system` | Excluded by selector and `resourceFilters` (Kyverno) or by label (Gatekeeper) | Decide whether you want it, then change each filter |
| `status.generated` is `false` although generation is enabled | Autogen for pod controllers is active, or an exception has compensating controls | Read `status.conditionStatus.message` |
| A Deployment is refused, although its Pods would pass | Autogen or expansion checks it before defaults are added | Put the value into the template, or use `warn` for expansion |
| `no matches for kind "K8sRequiredLimits"` | The template's CRD is not there yet, or the template has an error | Check `status.byPod[].errors` and `status.created` of the template. Apply in two steps |
| An audit finds nothing, admission works | The rule depends on `operation` or `userInfo` | Write the condition so that a missing value counts as a match |
| `status.violations` always has 20 entries | The limit per Constraint | Read `totalViolations`, the log or the export |
| A `scoped` Constraint disappeared from the audit | `audit.gatekeeper.sh` is not listed | List it, or use `"*"` |
| A PolicyException has no effect | Exceptions are disabled, or it is in the wrong namespace | Read the warning shown on creation. Check both flags |
| A generated or mutated object is missing | The background controller lacks permission | Read the `UpdateRequest` and its status, add an aggregated ClusterRole |
| Generated objects vanished | The policy or the trigger was deleted with `synchronize` on | Set `orphanDownstreamOnPolicyDelete` before removing the policy |
| A GitOps tool reports constant drift | A mutation changes what the tool applies | Put the value into the manifest, or ignore the field |
| An uninstall leaves the cluster refusing writes | The pods were removed before the webhook configurations | Delete the configurations first. Both charts have a hook for this |

## Debugging

**1. Who refused?** The message tells you:

| Text | Source |
|---|---|
| `ValidatingAdmissionPolicy 'vpol-...'` | Generated by Kyverno |
| `ValidatingAdmissionPolicy 'gatekeeper-...'` | Generated by Gatekeeper |
| `admission webhook "...kyverno.svc-fail..."` or `"...-ignore..."` | Kyverno. The word shows the failure policy |
| `admission webhook "validation.gatekeeper.sh"` | Gatekeeper. The Constraint's name is in brackets |
| `failed calling webhook` | Nobody refused. The call failed |

**2. Is the policy active?**

```text
kubectl get vpol,mpol,gpol,ivpol,dpol
kubectl get vpol require-memory-limit -o jsonpath='{.status.conditionStatus}'
kubectl get constrainttemplates
kubectl get constraints
kubectl get k8srequiredlimits pods-need-memory-limit -o yaml
```

A Kyverno policy is ready when its conditions, such as `WebhookConfigured`, are true. A Constraint has one entry per Gatekeeper pod in `status.byPod`. If one pod is missing or has an old `observedGeneration`, that pod still answers with the old rule.

**3. Does the request reach the engine?** Read the webhook configurations and check the rules and selectors against your request. For Kyverno, the list of policy names is in the URL path. If the policy is not there, it was generated in-tree, has admission disabled, or is not ready.

**4. Reproduce it without the cluster.** `kyverno apply policy.yaml --resource pod.yaml`, or `gator test -f=policies/ -f=pod.yaml`. Kyverno's `--explain` prints which expression decided, including the values it read, so treat the output as sensitive. If the result differs from the cluster, the cause is in matching, exceptions or another admission step, not in the rule.

**5. Is the engine healthy?** Check that the webhook pods are ready, then these metrics:

- API server: `apiserver_admission_webhook_admission_duration_seconds` and `apiserver_admission_webhook_fail_open_total`, by webhook name.
- Kyverno: `kyverno_admission_review_duration_seconds`, `kyverno_validating_policy_results_total`.
- Gatekeeper: `gatekeeper_validation_request_count`, `gatekeeper_validation_request_duration_seconds`, `gatekeeper_audit_last_run_time`.

Kyverno also keeps the Lease `kyverno-health` in its namespace. Its annotation `kyverno.io/last-request-time` is renewed every 10 s. While it is older than 100 s, the controller does not rewrite the webhook rules (derived from `pkg/controllers/webhook/controller.go`).

### Where the docs and the code differ

These rows compare each project's documentation with its own release.

| Topic | What the docs say | What the release does | What it means for you |
|---|---|---|---|
| Storage version of `policies.kyverno.io` | It moves to `v1` in v1.20 (Upgrading Kyverno, release announcement) | The v1.20.0 manifest and CRDs still store `v1beta1` and serve `v1` | Write `v1`. Do not remove `v1beta1` from anything yet. Check `storedVersions` before the next upgrade |
| Removal of `ClusterPolicy` | "will be removed in v1.20" (Migrating to CEL Policies) | The CRDs are still installed. The objects are not executed | Existing objects are visible but have no effect |
| In-tree generation and pod autogen | Generation is skipped when `podControllers` "is configured" (ValidatingPolicy) | It is skipped whenever autogen applies, which is the default for pod rules (`generate-vap.go`) | Set `podControllers.enabled: false` yourself |
| `--generateValidatingAdmissionPolicy`, `--validatingAdmissionPolicyReports` | Default `false` (Configuring Kyverno) | The chart and the manifest set both to `true` | The feature is available. Each policy must still ask for it |
| `--sync-vap-enforcement-scope` | "will be removed in Gatekeeper v3.24" (Integration with Kubernetes Validating Admission Policy) | Still present in v3.24.0, default `true` | Do not set it. It will disappear later |

## Checklist

- [ ] No `ClusterPolicy`, `Policy` or `CleanupPolicy` is left before an upgrade to Kyverno v1.20.
- [ ] You know for each rule where it is enforced: in-tree, in the webhook, or only in a scan.
- [ ] Rules that need only the object run in the API server.
- [ ] The failure policy of every webhook is a decision, not a default.
- [ ] A Gatekeeper webhook with `Fail` does not match Leases, Nodes or system namespaces.
- [ ] The webhook has at least three replicas on different nodes. The audit has one.
- [ ] Every new rule started with `Audit` or `dryrun`, and was counted before it was enforced.
- [ ] Every rule was tested with an object that must fail.
- [ ] Conditions on operation or user work in a scan.
- [ ] Generated in-tree policies were read and tested, including the exceptions.
- [ ] Exceptions are allowed in one protected namespace only, and each has an owner.
- [ ] Only trusted people can write policies, exceptions and the engine's configuration.
- [ ] An alert fires if the scanner stops, and if a webhook fails open.
- [ ] The recovery command is in the runbook and was tried.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **See both failure modes.** Install one engine and enforce the memory limit rule through its webhook only. Scale the engine to zero, then create a good and a bad Pod. Repeat with the generated in-tree policy. Observe which requests are refused, and by whom.
2. **Lose a rule in the audit.** Write a Gatekeeper rule that applies only if the operation equals `CREATE`. Compare what admission refuses with what the audit reports for the same object. Then repair the rule.
3. **Measure the reach.** Install Gatekeeper without any Constraint and watch the number of webhook calls in the API server's metrics for a few minutes. Find out which kinds cause them.
4. **Practise a rollout.** Create ten Deployments, some without limits. Take the rule from `Audit` to `Deny` without a single failed replacement Pod. Prove it by restarting every Deployment at the end.

## Sources

**Kyverno**, documentation from the GitHub repository `kyverno/website`, branch `release-1.20` (commit of 2026-12-17), published on kyverno.io:

- Policy types: Overview, ValidatingPolicy, MutatingPolicy, GeneratingPolicy, DeletingPolicy, ImageValidatingPolicy, CEL Libraries, Global Context Caching (`/docs/policy-types/`)
- Guides: Migrating to CEL Policies, Policy Exceptions, Policy Reports, High Availability, Troubleshooting, Security (`/docs/guides/`)
- Installation: Installation, Configuring Kyverno, Scaling Kyverno, Upgrading Kyverno, Releases (`/docs/installation/`)
- "Announcing Kyverno 1.20!", 2026-11-12 (`/blog/`)

Code: the GitHub repository `kyverno/kyverno` at tag v1.20.0, `config/crds`, `charts/kyverno`, `pkg/controllers/webhook`, `pkg/controllers/admissionpolicygenerator`, `pkg/controllers/report`, `pkg/admissionpolicy`, `pkg/cel`, `pkg/webhooks`, `pkg/deprecations`, and the release file `install.yaml`. Security advisories of the same repository, read 2026-12-28.

**Gatekeeper**, documentation and code from the GitHub repository `open-policy-agent/gatekeeper` at tag v3.24.0:

- `website/docs`: How to use Gatekeeper, Constraint Templates, Handling Constraint Violations, Enforcement points in Gatekeeper, Integration with Kubernetes Validating Admission Policy, Audit, Mutation, Background Information on Mutation, External Data, Validating Workload Resources using ExpansionTemplate, Replicating Data, Exempting Namespaces, Failing Closed, Emergency Recovery, Customizing Admission Behavior, Admission Review Input, Runtime flags, Metrics, Operations, The gator CLI
- `deploy/gatekeeper.yaml`, `pkg/webhook`, `pkg/drivers/k8scel`, `pkg/util/enforcement_action.go`, and the v3.24.0 release notes
- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3, `pkg/webhook/admission/response.go`, for the answer to an internal error

**Kubernetes** (kubernetes.io):

- Validating Admission Policy (`/docs/reference/access-authn-authz/validating-admission-policy/`)
- Mutating Admission Policy (`/docs/reference/access-authn-authz/mutating-admission-policy/`)
- Dynamic Admission Control (`/docs/reference/access-authn-authz/extensible-admission-controllers/`)
- Resource Management for Pods and Containers (`/docs/concepts/configuration/manage-resources-containers/`)
- Resize CPU and Memory Resources assigned to Containers (`/docs/tasks/configure-pod-container/resize-container-resources/`)

## Self-check questions

1. A team upgrades Kyverno from v1.19 to v1.20 with the YAML manifests. All `ClusterPolicy` objects are still listed. Is the cluster protected?
2. A Kyverno policy on Pods has `autogen.validatingAdmissionPolicy.enabled: true`, but no in-tree policy appears. What is the most likely reason, and what do you give up to fix it?
3. All Gatekeeper pods are down. For a rule written in Rego and a rule written in CEL, what happens to a violating Pod under default settings?
4. A Gatekeeper rule works at admission, but the audit always reports zero. Name the usual cause.
5. Why is it dangerous to change only `failurePolicy` to `Fail` in Gatekeeper's default validating webhook?
6. `status.violations` has 20 entries. How many violations are there?
7. Why should `Deny` and `Fail` not be switched on at the same moment?
8. A tenant asks for the right to create `NamespacedMutatingPolicy` objects in their own namespace. What do you have to consider?

> [!success]- Answers
> 1. No. v1.20 does not execute `ClusterPolicy`. The objects are kept so that you can export them or go back. The YAML manifests do not block the upgrade, unlike the Helm chart. The policies must be migrated to the kinds in `policies.kyverno.io` first.
> 2. Autogen for pod controllers is on by default for rules on Pods, and an in-tree policy cannot carry its variants. Set `podControllers.enabled: false`. You give up the immediate refusal of Deployments. The refusal then appears when the Pods are created.
> 3. The Rego rule exists only in the webhook, which fails open, so the Pod is accepted. The next audit after recovery reports it. The CEL rule was also generated as an in-tree policy, so the API server refuses the Pod.
> 4. The rule depends on something an audit does not have: the operation, the user, or the old object. For example, a condition that the operation equals `CREATE` is never true in an audit.
> 5. The webhook matches creates and updates of all resources. During an outage everything is refused, including node Leases, so healthy nodes become `NotReady`. New Nodes cannot register either, which can make the outage permanent. Reduce the scope first, or use in-tree policies.
> 6. You cannot tell from the list. It is cut at 20 by default. `status.totalViolations` has the number.
> 7. They are different risks. `Deny` refuses objects that violate the rule. `Fail` refuses objects, good ones too, when the check cannot be made. If both change together and something breaks, you do not know which one caused it.
> 8. Kyverno evaluates and applies the policy with its own identity, not with the tenant's. A gap in the confinement gives the tenant the engine's rights, and published advisories describe such gaps. The version must be current, and you must be ready to treat policy authors as highly trusted. The default role `admin` already includes this right when Kyverno's chart is installed.

**Next:** [[11 - Multi-Tenancy]]
