#kubernetes #extending

# Operators - Patterns, Pitfalls and Lifecycle

> [!abstract] What you will learn
> - What makes a controller an operator, and when a Deployment, a StatefulSet or a Helm chart is enough.
> - What the five capability levels promise, and what they do not tell you.
> - How to design the resources of an operator, including where to put one-time actions such as "take a backup now".
> - How to manage things outside the cluster without creating them twice, losing them, or blocking a deletion for ever.
> - What must be true before an operator scales, fails over, upgrades or restores something.
> - In which order to upgrade an operator, its CRDs and its conversion webhook, and where the way back ends.
> - How to keep an operator's permissions small, and what tenants really get when they may create its objects.
> - What Helm, plain manifests, OLM v0 and OLM v1 do for you, and how to judge an operator that somebody else wrote.

## Summary

An **operator** is a controller with knowledge about one application. You describe the application in a custom resource, for example "a PostgreSQL cluster with three members". The operator does what a trained person would do to create it and keep it healthy: start members in the right order, move the primary role before an update, take backups.

The mechanism is the same as in every controller. [[01 - Controllers, Informers and the Reconciliation Loop]] explains the loop, [[01 - Custom Resources and CRDs]] the type definition (CRD, CustomResourceDefinition), and [[04 - Writing Controllers with controller-runtime]] the code. This file is about the decisions above that level. Eight statements carry most of it:

1. **The value of an operator is its domain knowledge.** An operator that only creates a Deployment from a template is a Helm chart with more permissions and more ways to fail.
2. **The spec describes a state, never an action.** An action that happens once gets its own object.
3. **Status must be reconstructible.** If deleting the whole status would make the operator do damage, the design is wrong.
4. **Outside the cluster there is no garbage collector and no `resourceVersion`.** You need a stable key, a finalizer, and a clear rule for "I cannot tell whether it exists".
5. **Before each dangerous step the operator needs evidence, and must stop if it has none.** Refusing is a feature.
6. **A new operator version is a change to every object it manages**, all at once unless somebody planned otherwise.
7. **A CRD is one global object.** Its versions, its owner and its deletion concern the whole cluster, however many operators you install.
8. **Whoever may create the custom resource borrows the operator's permissions.**

This file describes Kubernetes v1.38.0. The tools are Operator SDK v1.42.3, OLM v0 (Operator Lifecycle Manager) v0.46.0 and OLM v1 (operator-controller) v1.12.0. The three example operators are those of [[06 - Running Stateful Workloads]], in the same versions: CloudNativePG v1.31.0, the Percona Operator for MySQL based on Percona XtraDB Cluster v1.20.0, and Strimzi 1.4.0. Advice is marked **Documented** or **Rule of thumb**. "Derived" means that I read it in source code or concluded it from the mechanism.

Some terms, as the Operator SDK documentation defines them: the **operand** is the managed workload. The **primary resource** is the custom resource that represents it. **Secondary resources** are the objects, inside or outside the cluster, that the operator creates for it.

The examples use an invented operator: kind `Database` in the group `db.example.com`, an object `orders` in the namespace `shop`, and the operator itself in the namespace `db-system`.

## What an operator is, and what it is not

The Kubernetes documentation defines operators as clients of the API that act as controllers for a custom resource. It gives the aim as well: to capture the knowledge of a human operator who looks after specific services, who knows how the system should behave, how to deploy it, and how to react to problems.

So there are three parts. If one is missing, it is something else:

| Parts | Name | Example |
|---|---|---|
| Custom resource + controller + domain knowledge | Operator | "Promote the replica with the most data, but only if the old primary has stopped" |
| Custom resource + controller, generic behaviour | A controller, often a platform building block | A controller that copies a Secret into namespaces |
| Controller without its own type | A plain controller | Something that adds a label to Nodes |
| Templates + a tool that applies them once | A package | A Helm chart |

```mermaid
flowchart LR
  U["User"] -->|"spec: what I want"| CR["Database orders"]
  CR --> OP["Operator"]
  OP -->|"status: what I see"| CR
  OP -->|"creates, owns"| IN["Pods, claims, Services, Secrets"]
  OP -->|"asks, commands"| APP["The database itself: role, lag, health"]
  OP -->|"stable key, finalizer"| EXT["Outside: bucket, DNS record"]
```

The arrow to the database is the one that a template cannot have. A Deployment controller knows `Ready`. An operator can ask "how far behind is this replica?".

### Is something simpler enough?

Every row further down costs more. Stop at the first one that solves your problem. This table is my summary, a **rule of thumb**. To test it, write down the runbook of your application and mark each step that a person has to *decide*. If no step is marked, you do not need an operator.

| Tool | What it does after the installation | Enough when |
|---|---|---|
| Deployment | Replaces pods, rolls out new templates | All copies are equal and hold no data ([[04 - ReplicaSets and Deployments]]) |
| StatefulSet | The same with stable names and volumes, in order | The software finds its members and heals by itself ([[05 - StatefulSets]]) |
| Helm chart or Kustomize | Nothing, until somebody runs it again | Many settings, but no decisions at run time ([[02 - Helm]], [[01 - Kustomize]]) |
| The same, applied by a GitOps tool | Repairs changes to the manifests | You want drift repaired, without new logic ([[03 - GitOps and Progressive Delivery]]) |
| Job or CronJob | Runs a program once or on a schedule | One step of the runbook needs automation, such as a nightly dump ([[07 - Jobs and CronJobs]]) |
| An existing operator | Everything its authors thought of | One exists that passes the evaluation below |
| Your own operator | Everything you write, test and maintain for years | None of the above |

The designers of OLM v1 make the same point about published operators: a sizable part of the OperatorHub catalog consists of operators that are "a simple wrapper around the workload". They suggest that many operators at capability level 1, and some at level 2, could be shipped without an operator and lose very little.

### When not to write one

- **The type would have one instance per cluster and no logic.** Use a chart.
- **You want a nicer interface for twenty fields of a Deployment.** You will add the other two hundred on request, one by one, each as part of an API that you cannot change again.
- **The application is not automated outside Kubernetes either.** An operator automates a procedure that works. It does not invent one. First run the procedure by hand until it is boring.
- **The API is not declarative.** The documentation names the signs: the client says "do this" and wants an answer when it is done, the operations are not create, read, update and delete, or you need tens of requests per second.
- **You would store application data in custom resources.** The documentation advises against it. etcd is not your database.
- **Nobody will maintain it.** An operator needs releases for new Kubernetes versions, new versions of the application and security fixes, for as long as anybody uses it.

## Capability levels

The Operator SDK project defines five levels for what an operator can do with its operand. Many projects use the names in their documentation, so you should know what stands behind them.

| Level | Name | What it demands, shortened from the definition |
|---|---|---|
| 1 | Basic Install | Creates the operand from the custom resource, applies changes of the configuration, waits until it is healthy, and reports that in `status` |
| 2 | Seamless Upgrades | Upgrades the operand and itself. Manages operands that an older version created, or says in `status` that it cannot |
| 3 | Full Lifecycle | Backup, restore, failover, adding and removing members, and reconfiguration in the right order |
| 4 | Deep Insights | Metrics, alerts and events for itself and for the operand |
| 5 | Auto Pilot | Scales, heals and tunes the operand from its own observations, and detects abnormal behaviour |

Three points that are easy to miss:

- **It is a self-assessment.** The definition consists of guiding questions. I found no test in it that a project must pass. CloudNativePG's documentation, for example, calls itself level 5 and calls the framework "a guide for future work".
- **The levels may be independent of each other.** The text says so. An operator can have excellent metrics and no backup.
- **A higher level means more automatic action, which is not always better for you.** An operator that scales by itself needs limits that you set. **Rule of thumb:** use the levels as a list of questions, not as a score. For data, two good answers at level 3 are worth more than everything at level 5. The test is in the evaluation checklist below.

## The API of an operator

[[01 - Custom Resources and CRDs]] has the general rules for types: required and optional fields, enums, defaults, compatible changes. This section adds what matters once a controller acts on the objects. "The conventions" are the Kubernetes API conventions.

### The spec is an intention

**Documented:** fields in `spec` have declarative names and meanings. They "represent the desired state, not actions intended to yield the desired state". The reason is the loop. It is level-based: it may see your object once or a hundred times, and it may miss values in between.

Try the test "what happens if this is reconciled again tomorrow?" on each field:

| Field | Tomorrow | Better |
|---|---|---|
| `spec.replicas: 3` | Still means 3 | - |
| `spec.scaleUp: true` | One more each time? | `replicas` |
| `spec.runBackup: true` | A second backup? And who sets it back? | An object `DatabaseBackup` |
| `spec.restoreFrom: backup-7` | **Overwrites the new data?** | `spec.bootstrap.fromBackup`, valid only at creation and immutable, or an object `DatabaseRestore` |
| `spec.primary: orders-2` | After a failover, the operator moves the role *back* | An action, with the present primary in `status` |
| `spec.restart: true` | A restart loop? | A value that is compared and not executed, see below |

The operator should not write into `spec`. If the user's GitOps tool applies the object from Git, each such write becomes a conflict of two owners. **Documented** in the conventions: values that the system allocates belong in `status`, and new APIs "should almost never" put them into `spec`. Scaling through the `scale` subresource is the accepted exception, and then `replicas` must be missing in the manifest ([[06 - Declarative Management and Server-Side Apply]]).

### Actions are objects

A one-time action has its own beginning, end, result and history. Those are properties of an object. Kubernetes does the same: a Job runs to completion once, and a finished StorageVersionMigration does nothing more. The two example operators with a backup feature do the same. CloudNativePG has the kind `Backup`, Percona has `PerconaXtraDBClusterBackup` and `PerconaXtraDBClusterRestore`.

```yaml
apiVersion: db.example.com/v1
kind: DatabaseBackup
metadata:
  name: orders-before-upgrade
  namespace: shop
spec:
  databaseRef:
    name: orders
status:
  observedGeneration: 1
  startedAt: "2026-12-28T09:00:04Z"
  completedAt: "2026-12-28T09:07:51Z"
  backupID: 5f0c7a1e-20261228T090004Z
  conditions:
    - type: Succeeded
      status: "True"
      observedGeneration: 1
      lastTransitionTime: "2026-12-28T09:07:51Z"
      reason: Completed
      message: Uploaded and verified
```

(An invented type. It shows the shape, not a real API.)

What this gives you:

- **Exactly one meaning.** `Succeeded: True` or `False` is final. The conventions name `Succeeded` for objects with a bounded execution, and `Ready` for long-running ones.
- **Separate permissions.** RBAC (role-based access control) can allow somebody to create backups and not restores.
- **A record** of who asked for what and what came out, until somebody deletes it.
- **A place for cleanup.** A finalizer on the backup object can delete the files. Percona offers this as an option (`percona.com/delete-backup`).

What it costs you: such objects pile up. Give them a retention rule, as `ttlSecondsAfterFinished` does for Jobs. Make the spec immutable with a validation rule, because a changed request after the start has no sensible meaning. And never put a one-time object into a GitOps repository that applies for ever without thinking about what happens in a new cluster. A `DatabaseRestore` in Git runs again there.

**The small alternative** is a value that is compared. `kubectl rollout restart` writes a timestamp into an annotation of the pod template. The controller does not "execute" it. It sees a changed template and rolls it out once. CloudNativePG uses an annotation for a manual password rotation and removes it afterwards. This is fine for harmless actions. It has no result, no history and no permission of its own.

### Status is an observation

**Documented** in the conventions: `status` holds the most recent observations of the actual state. It may also hold results of allocations.

The practical rule follows from what can happen to it. A create request drops `status` if the type has the `status` subresource. So an object that is re-created from Git or from a backup tool starts **without status** and with a **new UID**. Go through your status fields and ask what the operator does if they are empty:

| Kind of status field | After a loss | Right place |
|---|---|---|
| Observation: `readyMembers: 3`, `primary: orders-1` | Observed again | `status` |
| Allocation: `endpoint: orders.example.com` | Must be found again by a key | `status`, plus a way to look it up |
| Progress of an operation: "step 3 of 5" | The operation starts at step 1 | `status`, and every step must be repeatable |
| The only copy of a fact: "the data was initialised" | **The operator initialises again, over the data** | In the thing itself: a marker in the volume, or a question to the database |

The last row is the one that destroys data. Before an operator runs an initialisation, it must look at the volume, not at its own notes.

### Conditions: the rules that matter for operators

A condition is a named statement with the value `True`, `False` or `Unknown`. The field list is in [[01 - Custom Resources and CRDs]], the helper functions are in [[04 - Writing Controllers with controller-runtime]]. The conventions say:

| Rule (**Documented**) | Why it matters here |
|---|---|
| Set all your conditions the first time you see the object, even as `Unknown`. A missing condition means `Unknown`. | `kubectl wait` and GitOps tools can tell "not started" from "not supported" |
| The type name describes a state: `Ready`, not `Deploying`. A transition that takes more than about a minute may be a condition such as `Resizing`. | Database operations are long. `Upgrading: True` is legitimate. |
| Have one summary condition. | People and tools look at `Ready` first |
| Conditions are observations, not a state machine. | The next step must follow from the world, not from the last condition you wrote |
| `phase` is deprecated for new types. | One word cannot say "serving, but the backup fails" |
| Once published, the meaning of a condition is part of the API. | Alerts and scripts depend on it |

Conditions with different polarity confuse. The conventions recommend neither form, but without knowledge a tool cannot tell whether `True` is good. **Rule of thumb:** let `True` be the good value of the summary condition, and explain each other condition in the field description. To test it, show the status to a colleague and ask whether to wake somebody.

A set that has worked for a database, as an illustration:

| Condition | `True` | `False` | `Unknown` |
|---|---|---|---|
| `Ready` | Clients can write | They cannot | The operator cannot reach the database |
| `Upgrading` | A version change is running | None is running | - |
| `BackupHealthy` | The newest backup is younger than the limit | Too old, or the last one failed | No backup configured yet |
| `ReconcileSucceeded` | The last pass ended without error | Blocked. `reason` and `message` say by what | - |

The difference between `False` and `Unknown` in the first row is important. "I cannot see it" is not "it is down". An operator that treats the two alike starts a failover when only its own network is broken.

### observedGeneration

`metadata.generation` counts changes of the spec. The operator writes the number that it has processed into `status.observedGeneration` and into each condition ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). Without it, a pipeline that changes the version and then waits for `Ready` succeeds immediately, because the status still describes the old version.

Two details for operators, the second as a **rule of thumb**:

- **"Observed" does not mean "done".** The number says that the operator has read this spec. Whether the upgrade has finished is in `Ready` and in `status.version`.
- **Set it at the start of long work,** together with `Upgrading: True`. If you set it only at the end, a user sees for an hour that nothing seems to happen.

### References and what you copy

- **Documented:** refer only to objects in the same namespace, unless both sides agree. Handle a reference to something that does not exist, and say so in a condition.
- **Documented:** do not copy content from the referred object into `status`, events or logs. The operator may be allowed to read a Secret that the author of the custom resource may not read. Copying lifts that barrier.
- Watch what you refer to. If the user corrects a missing Secret, the operator should notice at once, not at the next restart.

## Managing things outside the cluster

Many operators create something that Kubernetes does not know: a bucket, a DNS record, a user in a database, a managed database at a cloud provider. Three helpers from inside the cluster are missing there:

| Inside the cluster | Outside |
|---|---|
| A second `create` with the same name fails with `AlreadyExists` | Many APIs create a second one, with a new ID |
| `resourceVersion` detects a stale write | Usually nothing. The last writer wins. |
| The garbage collector deletes what lost its owner | Nobody deletes anything |
| A watch reports changes | You must ask |

### The order of the steps

```mermaid
flowchart TD
  A["Read the custom resource"] --> B{"deletionTimestamp set?"}
  B -- "no" --> C["Finalizer present? If not, write it"]
  C --> D["Look up the external thing by its key"]
  D --> E{"Result?"}
  E -- "found" --> F["Compare, change only the difference"]
  E -- "certainly not there" --> G["Create it, with the key"]
  E -- "error or unclear" --> H["Change nothing. Condition Unknown, retry later"]
  F --> I["Write ID and conditions into status"]
  G --> I
  I --> J["Ask again after a fixed time"]
  B -- "yes" --> K["Delete by key. Already gone counts as success"]
  K --> L["Remove the finalizer"]
```

The cloud code of Kubernetes follows this pattern: the service controller adds its finalizer before it calls `ensureLoadBalancer` (`staging/src/k8s.io/cloud-provider/controllers/service/controller.go`).

### Idempotency keys

An **idempotency key** is a value that makes a repeated request recognisable as the same request. Between "the provider created it" and "I stored the ID" the process can die. Without a key, the next attempt creates a second bucket, and nobody knows about the first.

Two well-known designs compute the key from the object:

- The CSI specification (Container Storage Interface) demands that `CreateVolume` is idempotent by `name`: if a compatible volume of that name exists, the driver must answer with success.
- The default load balancer name in Kubernetes is derived from the UID of the Service (`DefaultLoadBalancerName`).

| Key | Good | Bad |
|---|---|---|
| UID of the custom resource | Unique for all time. A re-created object with the same name does not take over the old thing by accident. | An object restored from a backup has a **new** UID. The operator creates a new, empty thing beside the old one. |
| Cluster ID, namespace and name | Survives a restore, readable for people | Two clusters collide if the cluster ID is missing. A new object silently adopts the old data. |
| ID returned by the provider, stored in `status` | Exact | Lost with the status, and not known before the first success |

**Rule of thumb:** use the UID in the key, store the returned ID in `status` as a shortcut, and offer an explicit field such as `spec.existingID` to adopt something that exists. Also put namespace, name and cluster into tags of the external thing, so that a person can find its owner. To test it, delete the object with its status, create it again from the manifest, and see what your operator does.

### The outside is the truth

The status contains what the operator saw last. Before it acts, it asks again. Three answers need three different reactions:

| Answer | Meaning | Reaction |
|---|---|---|
| Found | Compare and correct | Continue |
| A definite "not found" for a thing that was **never** created | Normal at the start | Create it |
| A definite "not found" for a thing that **existed** | Somebody deleted it, or you ask the wrong account or region | **Stop and report**, if it held data. Creating an empty replacement hides the loss. |
| Timeout, 401, 403, 5xx, or an empty list | You do not know | Never treat it as "not found" |

The last row is the classic accident. The credentials expire, the list comes back empty or with an error, and the operator "repairs" everything (**rule of thumb**: let the code have three results, found, absent and unknown, so that the type system forces you to decide).

**Polling.** The outside sends no events. Return a fixed `RequeueAfter` from every pass and do not shorten the resync period ([[04 - Writing Controllers with controller-runtime]]). The arithmetic is simple: 600 objects, one check every 10 minutes and 3 calls per check are 600 x 3 / 600 s = 3 calls per second, all the time. Compare this with the provider's limit, and remember that the limit is often shared by the whole account. After a restart all 600 objects are checked at once, so put a rate limiter in front of the client.

### Finalizers, and how they fail

A finalizer keeps the object until the cleanup is done. The mechanics are in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]. For an operator, the interesting part is what can stop the cleanup:

| What is missing | How it happens | Prevention |
|---|---|---|
| The operator | It was uninstalled before its objects | Uninstall in the right order, see below |
| The operator, in a namespace that is being deleted | It runs in the *same* namespace as its objects. The namespace controller deletes all Pods first, and no new Pod may be created. The objects are deleted afterwards, and nobody is left to serve their finalizers. | Give the operator its own namespace |
| Its permission | The right to change the objects came from a RoleBinding *in* the deleted namespace. After the Pods, the other types are deleted in no defined order, so the binding may go first. | Grant the rights on your own types cluster-wide |
| The credentials for the outside | They are in a Secret of the same namespace, which may also go first | Keep provider credentials with the operator, or handle this case explicitly |
| The external system | It is down, or the account was closed | A documented way to give up |
| A valid object | A validation rule or a webhook rejects the update that removes the finalizer | Skip validation for objects with a `deletionTimestamp`. Avoid CEL rules at the root that old objects can break. |

(Rows two to four are derived from `pkg/controller/namespace/deletion/namespaced_resources_deleter.go`.)

> [!warning] Never let the operator give up silently
> A finalizer that is removed after ten failures looks friendly and leaves a paid database running that nobody knows. Keep the object, set a condition with the exact reason, and let a person decide. A deletion policy in the spec, for example `deletionPolicy: Retain` or `Delete`, makes the decision explicit *before* the day it is needed. For data, make `Retain` the default (**rule of thumb**).

**Do not use a finalizer where an owner reference is enough.** Objects in the same namespace are cleaned up by the garbage collector without your operator. Each finalizer that you save is one deletion that cannot hang.

## Day-2 operations, done safely

"Day 2" means everything after the installation. A person who does this work checks a few things before each step, often without noticing. An operator has to have these checks in code.

### What must be true before each step

The table is my summary for software with a primary and replicas. The three example operators implement many of these checks, as the last column shows. All statements there are from their documentation.

| Operation | Evidence needed before the step | If it is missing | Seen in |
|---|---|---|---|
| **Remove a member** (scale down) | Its data exists elsewhere. The remaining members have a quorum. It is not the primary. | Do not remove. Set a condition. | Percona: with a changed StatefulSet instead of the custom resource, "nodes can leave the cluster in the wrong order" |
| **Add a member** | A source that can bear the load of a copy. Space. | Wait | - |
| **Restart or update a member** | All *other* members are in sync, not only `Ready` | Wait, without a time limit that forces the step | CloudNativePG updates one instance at a time |
| **Planned switchover** | The candidate has received everything | Choose another, or wait | CloudNativePG: `primaryUpdateStrategy: supervised` leaves this step to you |
| **Failover** | The old primary cannot accept writes any more, or its writes are worthless | **Refuse.** Better down than two primaries. | Percona stops with the event `AutomaticRecoveryRefused` if a recovery could lose data |
| **Backup** | The source is healthy and current. No restore is running. | Fail the backup object visibly | Percona does not start a backup if the cluster is not ready |
| **Restore** | The target is stopped or new. No other restore is running. | Refuse the second one | CloudNativePG restores only into a *new* cluster. Percona rejects concurrent restores. |
| **Version upgrade of the software** | A backup that is known to be restorable. A supported path from the present version. No other operation is running. | Do not start | Percona's `SmartUpdate` does not start while a backup is running |
| **Grow a volume** | The class allows it. The new size is larger. | Reject at validation time | Percona rejects a shrink |

Four patterns stand behind the rows:

1. **Check, act, then check again in the next pass.** Do one step per reconcile and return. The next pass sees the new world. A long function that waits inside holds a worker, and its knowledge gets old.
2. **One dangerous operation at a time per operand.** The queue guarantees that one *key* is not processed twice at once. It does not know that a `DatabaseBackup`, a `DatabaseRestore` and a `Database` concern the same database. Let one controller make all decisions about one operand, or take an explicit lock that is visible in the API, such as a Lease or a field in `status` with a conflict check.
3. **Read live before a step that cannot be undone.** The cache can be behind ([[04 - Writing Controllers with controller-runtime]]). Ask the API server directly, and ask the database itself, immediately before the promotion or the deletion.
4. **Make "stopped, needs a person" a normal state.** It needs a condition, an event, a message that says what to check, and a way for the person to say "continue".

> [!danger] A timeout is not evidence
> "The primary has not answered for 60 seconds, so it is dead" is a guess. It may be cut off and still accept writes. The three ways to turn the guess into knowledge (a majority in the data path, a lease with self-termination, fencing) are in [[06 - Running Stateful Workloads]]. An operator that offers automatic failover must be able to say which of them it uses.

### Pausing

Give people a switch to stop the operator for *one* object, without stopping it for all. CloudNativePG has the annotation `cnpg.io/reconciliationLoop: disabled`, Strimzi `strimzi.io/pause-reconciliation: "true"`. The documentation of CloudNativePG adds the necessary warning: while it is set, there is no self-healing and no failover for this cluster.

Two details that are often forgotten (**rule of thumb**): a paused object needs a visible condition, or it stays paused for a year. And decide what a deletion does while paused. If the finalizer is not served either, the object hangs.

### Work together with the rest of the cluster

- **Drains.** Create a PodDisruptionBudget for the operand ([[10 - Disruptions, Eviction and Graceful Shutdown]]). `maxUnavailable` works only if every pod's owner has a `scale` subresource. For pods that the operator owns directly, the documentation allows only `minAvailable` with an integer.
- **Node autoscaling.** Cluster Autoscaler does not remove a node with a pod whose controller is of an unknown kind. Pods that are owned directly by a custom resource are such pods. Decide on purpose: set `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` if your budget protects the pod, or accept nodes that never go away ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).
- **Pod autoscaling.** Offer the `scale` subresource, and read the count from `spec` only. Do not scale the operand by any second way.
- **Policies.** Your operand's pods must pass Pod Security and other admission rules in the user's namespace. If they are refused, report the message in a condition. Otherwise the user sees an object without any pods and without a reason.

## Upgrading the operator and its CRDs

Up to four things have a version: the operator program, the CRD with its API versions, the stored objects, and the operand. They change at different times. Most upgrade accidents come from a combination that nobody has tested.

### Who owns the CRD?

A CRD exists once per cluster. So exactly one party may write it. The Operator SDK documentation is clear: one operator per CRD, and operators should **not** register their CRDs themselves, because it needs global permissions for a small convenience.

| Owner | Advantage | Watch out |
|---|---|---|
| The delivery pipeline or GitOps, separately from the operator | Order and review are under control | Exclude CRDs from automatic pruning |
| Helm, in `crds/` | Installed before everything else | **Never upgraded by `helm upgrade` and never deleted by Helm** (documented). You must apply the new version yourself. In Helm v4.3.3, `helm install` with server-side apply can change a CRD that already exists, although the docs say otherwise ([[02 - Helm]]). |
| Helm, as an ordinary template | Upgraded with the chart | `helm uninstall` deletes the CRD, and with it **all instances in all namespaces**, unless the chart protects it |
| OLM v0 | Checks the change against existing objects. Keeps CRDs at uninstall. | Maintenance mode, see below |
| OLM v1 | Checks the change before the upgrade | Uninstalling the extension **deletes** the CRDs |
| The operator at its start | Always fits the program | Needs the right to change CRDs. Two operator versions fight over it. |

### The order, and why

| Situation | What happens | Consequence |
|---|---|---|
| New CRD, old operator | Fine if the change only *adds* optional fields. Users can set a field that nobody acts on. | This is the safe intermediate state. Go through it on purpose. |
| Old CRD, new operator | Unknown fields that the operator writes are pruned silently. If it watches a version that is not served, its cache never syncs and the process ends after 2 minutes. | Never start with the program |
| New API version with a conversion webhook, webhook still old | Requests for the new version fail as long as an old pod answers | The webhook must know the version before the CRD serves it |
| Storage version changed while the old operator still runs | *Every* write of the old operator now needs the webhook | Do not change it in the same release |

**Documented** order for a new API version: first deploy the conversion webhook, then add the version to the CRD, then move the clients. The operator is one of the clients. The difficulty is that webhook and controller are often *one* binary, so the program comes both first and last. There are three clean ways out (**rule of thumb**, to be tested with an upgrade from the previous release under load):

1. Ship the webhook code for `v1` one release *before* the CRD serves `v1`.
2. Run the webhook as a separate Deployment with its own rollout.
3. Avoid the webhook: keep the schemas equal and use the strategy `None`.

During a rolling update, old and new webhook pods answer behind the same Service. That is harmless as long as nobody asks for the new version yet.

### A version change over several releases

The six steps for a CRD version are in [[01 - Custom Resources and CRDs]]. Seen from the operator, they are spread over releases like this:

| Operator release | CRD | Operator reads and writes | Stored | Can you go back one release? |
|---|---|---|---|---|
| 1.4 | `v1beta1` | `v1beta1` | `v1beta1` | - |
| 1.5 | + `v1` served. Webhook knows both. | `v1beta1` | `v1beta1` | Yes |
| 1.6 | The same | `v1` | `v1beta1` | Yes, 1.5 can serve both |
| 1.7 | `v1` is the storage version, then the migration runs | `v1` | Mixed, then `v1` | Yes, 1.6 still converts |
| 1.8 | `v1beta1` no longer served | `v1` | `v1` | Yes |
| 1.9 | `v1beta1` removed, webhook removed | `v1` | `v1` | Only with the older CRD, which declares `v1beta1` again |

(My derivation from the documented rules.) The price of this patience is six releases. The gain is that each step has a way back. If you want to support users who skip releases, compress the table, but say in the release notes which release they must not skip. A CRD that removes a version from the list while `status.storedVersions` still contains it is rejected by the API server. OLM v1 checks this before the upgrade as well.

Real projects do this in larger steps. Strimzi requires the conversion of all resources to the `v1` API before an upgrade from any version older than 1.0.0. Percona allows only one minor version of the operator at a time.

### The typed client trap

An operator that was built before a field existed does not know the field. Its Go type has no place for it. If it reads the object into this type and sends the whole object back with `Update`, **the field is gone** (derived from how JSON decoding works). The user's setting disappears because an old operator added a finalizer.

This hits you with "new CRD, old operator", during a rollback, and with two operators of different age. **Rule of thumb:** never send a complete object that others can write to. Use a patch with an optimistic lock for finalizers, server-side apply for the rest, and the `status` subresource for the status. To test it, add an unknown field to the CRD in a test cluster, set it, run the old operator, and look whether it survives.

### The upgrade that restarts everything

An operator computes the desired pod template from the custom resource *and from its own code*. If release 1.6 adds one environment variable, the template of **every** operand differs, and every database in the cluster is rolled, although no user changed anything.

This is not an exotic case. CloudNativePG documents it as the normal result: updating the operator starts a rolling update of every PostgreSQL cluster, by default all at the same time, ending in a switchover. It offers three brakes: delays between clusters and between instances (`CLUSTERS_ROLLOUT_DELAY`, `INSTANCES_ROLLOUT_DELAY`, both 0 by default), a supervised last step, and updates of its agent inside the running pod.

Percona separates the two in the API. The custom resource has a field `crVersion`, the operator version that it belongs to. The new operator keeps some behaviour of an existing cluster tied to it, so that a StatefulSet is not restarted by the operator upgrade alone. The user raises the value when it suits them. Not every change is covered by this, so the release notes still matter.

| Strategy | The operand changes when | Good | Bad |
|---|---|---|---|
| Follow the operator | The operator is upgraded | One version everywhere, little code | One upgrade is a restart of the whole fleet |
| Version in the custom resource | The user raises it | Users choose the time | The operator must carry the code of several versions, and objects stay old for years |
| Follow, but with a limited rate | The operator is upgraded, one after the other | Failures show on the first few | The fleet is mixed for hours or days |

**Rule of thumb:** as an author, make a pod template change an event of the release: a test compares the generated templates of the old and the new version for the same input, and fails if they differ without a note in the changelog. As a user, look in the release notes for exactly this question before each upgrade.

### Rolling out the operator itself

A Deployment with one replica does **not** guarantee one running operator. With the default strategy, `maxSurge: 25%` of 1 is rounded up to 1. The new pod starts while the old one still works. Without leader election, two versions act at the same time and may undo each other's work. controller-runtime has leader election switched off by default.

- **Use leader election even with one replica**, or set `strategy.type: Recreate`. The documentation promises for `Recreate` that old pods are gone before new ones are created, but only for upgrades.
- **Leader election does not exclude a short overlap** ([[02 - Leader Election and Leases]]). Your steps must bear two actors: deterministic names, optimistic locks, idempotency keys.
- **An operator outage is normally harmless for a moment.** The operands continue. What is missing is failover, scaling and repair. So know which of these your users need every minute.
- **The webhooks are different.** While they are down, writes to your type fail (with `failurePolicy: Fail`), and with a conversion webhook also reads. Run at least two replicas if you have webhooks. They serve on all replicas, whoever is the leader.

### Going back

A rollback of the operator image is not always possible. Before the upgrade, find the point of no return:

- Has the CRD's storage version changed, or was a version removed?
- Has the new operator written fields or values that the old one does not understand?
- Has it changed the operand, for example the format of the data files? No operator can turn that back. A backup can.
- Has the state in external systems changed?

**Rule of thumb:** an operator release should do at most one of these four, and the release notes should say so.

## Permissions

An operator is an attractive target. It often may read Secrets, create pods and create roles in every namespace. The mechanics of RBAC are in [[03 - Authorization and RBAC]], the attack view is in [[01 - The Kubernetes Threat Model and Attack Paths]].

### What it needs

| Permission | For | Remark |
|---|---|---|
| `get`, `list`, `watch` on its own types | The cache | All three, even to read one object |
| `update`, `patch` on `databases/status` | Status | Separate from the main resource |
| `patch` or `update` on `databases` | Its finalizer | Not needed without a finalizer |
| `update` on `databases/finalizers` | Owner references with `blockOwnerDeletion` | Only checked if the admission plugin `OwnerReferencesPermissionEnforcement` is on |
| `delete` on a secondary type | Changing the owner references of an object that already exists | Checked by the same plugin. Setting them while creating the object does not need it. See [[09 - Building an Operator Step by Step]] |
| Create, change and delete the secondary types | The work itself | The large part. See below. |
| `create` and `patch` on `events` in `events.k8s.io` | Events | |
| `leases` in its own namespace | Leader election | Not cluster-wide |

### Three permissions that make an operator powerful

- **Secrets.** `list` and `watch` return the content of all of them. A cached read of a single Secret needs exactly these rights on the whole type. Read Secrets without the cache and grant only `get`, or restrict the cache and the permission to certain namespaces.
- **Pods and everything that creates pods.** Whoever may create a pod can use every Secret and every service account of that namespace.
- **Roles and bindings.** The API server lets the operator grant only what it holds itself. So an operator that creates a Role for its operand must hold all permissions of that Role. Strimzi documents this: its operator is bound to the roles of the brokers for no other purpose than to pass them on. The shortcut, the verb `escalate` or `cluster-admin`, removes the limit completely.

### Keeping it small

Strimzi's installation files show a good pattern. The rights are cut into roles by *where* they are needed, and the large one is bound per namespace. In terms of the example:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: database-operator-own-types
rules:
  - apiGroups: ["db.example.com"]
    resources: ["databases", "databasebackups"]
    verbs: ["get", "list", "watch", "patch"]
  - apiGroups: ["db.example.com"]
    resources: ["databases/status", "databasebackups/status"]
    verbs: ["patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: database-operator-own-types
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: database-operator-own-types
subjects:
  - kind: ServiceAccount
    name: database-operator
    namespace: db-system
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: database-operator-operands
rules:
  - apiGroups: [""]
    resources: ["pods", "services", "persistentvolumeclaims"]
    verbs: ["get", "list", "watch", "create", "patch", "delete"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "create", "patch"]
  - apiGroups: ["policy"]
    resources: ["poddisruptionbudgets"]
    verbs: ["get", "list", "watch", "create", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: database-operator-operands
  namespace: shop
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: database-operator-operands
subjects:
  - kind: ServiceAccount
    name: database-operator
    namespace: db-system
```

- **Its own types are cluster-wide.** The operator can then always report in the status that it lacks permission in a namespace, and it can always remove its finalizer. The designers of OLM v1 recommend the same split.
- **The operands are per namespace.** The RoleBinding in `shop` is the administrator's "yes" to databases in this namespace. In other namespaces the operator cannot create pods or read Secrets. The caches of the secondary types must be limited to the same namespaces, or they never sync.
- **The price:** each new namespace needs a binding. That is a line in the namespace template, or in Git.

### Whoever creates the object borrows the rights

RBAC checks the *user* for the custom resource and the *operator* for everything that follows. Nobody checks whether the user could have done the second part. This is called the **confused deputy** problem.

| Field in the spec | What a user with only `create` on `databases` gets |
|---|---|
| `podTemplate`, sidecars, init containers | Pods of their choice in the namespace, although they may not create pods |
| `serviceAccountName` | The rights of that account |
| `secretRef` to any name | An operator that reads the Secret for them and perhaps shows it |
| `secretRef` with a `namespace` | The same across the namespace boundary |
| Free-form configuration or SQL | Whatever the application allows, for example commands on the host of the database |

CloudNativePG's security page is a model of an honest description. It says that write access to a `Cluster` implies control over the resulting pods. It also says that write access to a `DatabaseRole` should be given only to people who may read every Secret of the namespace.

**What to do** (**rule of thumb**, except where noted):

1. Leave dangerous fields out of the type. Offer `resources` and `affinity`, not a whole pod template.
2. **Documented** in the conventions: no references to other namespaces without consent of both sides.
3. Let the operand's pods pass normal admission in the *user's* namespace, so that Pod Security applies to them ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).
4. Do not aggregate your type into the default role `edit` before you have read this table for each field.
5. As an administrator, treat `create` on such a type like `create` on pods, and limit fields with a ValidatingAdmissionPolicy ([[05 - Admission Control, Webhooks and CEL Policies]]).

## Tenants and namespaces

A CRD is global, and so are its webhooks. Different tenants can therefore never have different versions of the same type in one cluster. What can be separated is the operator program.

| Model | Isolation of failures | Upgrades | Permissions | Problem |
|---|---|---|---|---|
| **One operator for all namespaces** | One bug concerns everybody | One, for everybody at once | Large, unless bound per namespace | The default of most tools |
| **One operator, a list of namespaces** | The same | The same | Only the listed namespaces | One set of watches per namespace |
| **One operator per namespace** | Good | Per tenant, within limits | Small | All share the CRD. The oldest operator limits its version. |
| **One control plane per tenant** | Complete | Independent | Per tenant | More clusters, real or virtual ([[11 - Multi-Tenancy]]) |

The projects disagree, which shows that this is a trade-off and not a rule:

- **Strimzi** recommends a single Cluster Operator per Kubernetes cluster. It names conflicts over CRDs and version incompatibility as the reasons.
- **Percona** recommends one operator per namespace to limit the damage of a failure. Its documentation gives the condition as well: a CRD version works with the three latest minor versions of the operator. So upgrade the CRD first, never more than two minor versions ahead of the oldest operator, and then the operators one by one.
- **OLM v1** treats every extension as a singleton of the cluster. Its design document calls the earlier promises of tenant isolation "false promises", because the APIs are global.

> [!warning] Two operators on one object
> If two installations watch the same namespace, both act. Leader election does not help: each installation has its own Lease in its own namespace. The signs are two field managers that alternate, or two backups for each request. Before you install an operator a second time, find out which namespaces the first one watches, and how each of them is configured.

## Ways to build one

The **Operator SDK** (v1.42.3) generates projects of three types. The levels are from the diagram in its documentation.

| Type | You write | How it reconciles | Levels it can reach | Fits |
|---|---|---|---|---|
| **Go** | Go code with controller-runtime | Your function | 1 to 5 | Real domain knowledge |
| **Ansible** | A playbook or role | It runs the playbook for each object, by default at least every 10 hours | 1 to 5 | Existing playbooks. Remember that every task must be idempotent. |
| **Helm** | A chart | The `spec` becomes the chart's values. Drift is compared and repaired, by default every minute. | 1 to 2 | A chart that you want to offer as a type |

A Helm-based operator makes the whole `values.yaml` a public API, without a real schema unless you write one. It adds a finalizer and uninstalls the release when the object is deleted. It cannot make decisions at run time. Compare it honestly with "a chart, applied by a GitOps tool", which has the same abilities without new permissions.

Go projects of the SDK are kubebuilder projects with extras for OLM. At v1.42.3 the SDK is built on kubebuilder v4.6.0 and controller-runtime v0.21.0, while those projects have since released v4.16.0 and v0.25.3. So check the versions in the generated `go.mod`. If you do not need OLM bundles, plain kubebuilder is the shorter way.

The Kubernetes documentation lists more tools, among them Kopf (Python), kube-rs (Rust), the Java Operator SDK, KubeOps (.NET), Metacontroller and shell-operator. The design rules in this file are the same in every language. Before you choose, check that the library has a cache with watches, leader election, and a queue with backoff.

## Packaging and distribution

| | Plain manifests | Helm chart | OLM v0 | OLM v1 |
|---|---|---|---|---|
| Installs with | `kubectl apply --server-side` | `helm install` | `Subscription` | `ClusterExtension` |
| Runs in the cluster | Nothing | Nothing | Two operators | Two controllers. Needs cert-manager. |
| Settings | Kustomize | Values | Environment and placement in the `Subscription` | Alpha, off by default |
| CRD upgrade | You | You, for `crds/` | Automatic, with a check against existing objects | Automatic, with a check of the schema change |
| Upgrade path between versions | Release notes | Release notes | Declared in the catalog | Declared in the catalog, or semantic versions |
| Automatic upgrades | No | No | Yes by default | Yes, within the version range |
| Dependencies | You | Subcharts | Resolved and installed | **Not** resolved |
| Repairs drift | No | No | Partly: the operator's own Deployment (derived from its source) | Yes |
| CRDs at uninstall | Your decision | `crds/`: kept | Kept | **Deleted** |

**Rule of thumb:** use the format in which the vendor tests its releases, usually the chart or the manifests, and let your GitOps tool apply it. OLM makes sense if your platform brings it along, as OpenShift does, or if you manage many operators from catalogs and want the check of upgrade paths. To test the decision, do one upgrade and one uninstall with each candidate in a throwaway cluster.

### The two generations of OLM

The Operator Lifecycle Manager exists in two versions that share the idea of catalogs and almost nothing else.

| | OLM v0 | OLM v1 |
|---|---|---|
| Repository | `operator-framework/operator-lifecycle-manager` | `operator-framework/operator-controller` |
| Read version | v0.46.0 (2026-07-23) | v1.12.0 (2026-09-24) |
| State | **Maintenance mode.** No new features. Fixes only for cluster-wide outages without a workaround, and for vulnerabilities on a best-effort basis. | Actively developed |
| API | `operators.coreos.com`: `CatalogSource`, `Subscription`, `InstallPlan`, `ClusterServiceVersion`, `OperatorGroup` and others | `olm.operatorframework.io/v1`: `ClusterCatalog`, `ClusterExtension` |
| Scope of an installation | A namespace. `OperatorGroup` decides which namespaces the operator watches. | The cluster. One extension, one owner for each object. |
| Permissions | OLM grants what the package asks for, within the limits of the `OperatorGroup` | The controller works with `cluster-admin` |
| Content | Bundles in the format `registry+v1` | The same bundles, with restrictions |

The former separate repositories `catalogd` and `rukpak` are archived. catalogd is now part of the operator-controller repository. A migration path from v0 to v1 does not exist: the documentation says that there is "no concrete migration strategy" because of the conceptual differences.

**What changed in the model.** v0 tried to give each tenant its own operators. To do so it had to merge CRDs, copy objects between namespaces and calculate dependencies. v1 gives this up. An installation is one cluster-scoped object that names a package and a version range:

```yaml
apiVersion: olm.operatorframework.io/v1
kind: ClusterCatalog
metadata:
  name: operatorhubio
spec:
  source:
    type: Image
    image:
      ref: quay.io/operatorhubio/catalog:latest
      pollIntervalMinutes: 60
---
apiVersion: olm.operatorframework.io/v1
kind: ClusterExtension
metadata:
  name: database-operator
spec:
  namespace: db-system
  source:
    sourceType: Catalog
    catalog:
      packageName: database-operator
      version: ">=1.6.0, <1.7.0"
      selector:
        matchLabels:
          olm.operatorframework.io/metadata.name: operatorhubio
```

(The package is invented. The fields are checked against the types of v1.12.0.)

- **catalogd** pulls the catalog image, unpacks it and serves its content inside the cluster. **operator-controller** chooses a bundle that fits, runs its checks, applies the objects and repairs changes.
- **A range upgrades automatically**, a single version never. With `upgradeConstraintPolicy: CatalogProvided` (the default), only the paths that the package author declared are allowed. `SelfCertified` lifts this and also permits downgrades.
- **CRD Upgrade Safety** compares the old and the new CRD. It refuses, among others, removed stored versions, removed fields, new required fields, changed types, changed defaults and stricter limits. It checks the schema, not your objects. `enforcement: None` switches the whole check off.
- **The conditions** `Installed` and `Progressing` tell the state. `Progressing: False` with the reason `Blocked` needs a person.
- **Supported content** (documented): the bundle must support the install mode `AllNamespaces`, must not declare dependencies and must not define an APIService. An operator that uses the `OperatorConditions` API of v0 does not work.

> [!danger] Write access to ClusterExtension is cluster-admin
> The documentation says so directly: operator-controller runs with `cluster-admin`, so creating or changing a `ClusterExtension` is equal to that. Earlier versions asked for a ServiceAccount with limited rights in `spec.serviceAccount`. This field is now **deprecated and ignored**. If you wrote careful roles for an older version, they no longer limit anything. Restrict who may write these objects, and use a ValidatingAdmissionPolicy to limit packages, catalogs and namespaces.

> [!danger] Deleting a ClusterExtension deletes your data objects
> OLM v0 leaves the CRDs in place at an uninstall, "in order to prevent data loss". OLM v1 removes the CRDs with the extension, and the deletion of a CRD deletes all its instances. With the default installation method, the objects of the extension carry an owner reference to the `ClusterExtension`, and the garbage collector removes them (derived from `helm-operator-plugins` v0.9.1, `pkg/client/postrenderer.go`). It knows no order, so the operator may be gone before its own objects are cleaned up. The fifth worked example shows the result.

The next installation method of v1 rolls out the objects in ordered phases, with the kind `ClusterObjectSet`. It is alpha (`BoxcutterRuntime`, off by default), and the kind exists only in the experimental manifests.

## Testing an operator

[[04 - Writing Controllers with controller-runtime]] explains envtest and its limits. An operator needs more levels, because most of its risk lies in time: failures in the middle, old versions, other actors.

| Level | Finds | Cannot find |
|---|---|---|
| **Pure functions**: input is spec plus observed state, output is the next step | Wrong decisions, in milliseconds. The best place for "refuse to fail over if..." | Anything about the API |
| **Template comparison** between two releases | Unplanned restarts of the fleet | - |
| **envtest** | Schema rules, conflicts, finalizers, status | Pods, garbage collection, namespace deletion |
| **A throwaway cluster** | Real pods, volumes, drains, your generated RBAC | Provider specifics |
| **Upgrade from the last release**, with objects and load | Skew between CRD, webhook, operator and operand | - |
| **Interruption** | Everything that is not repeatable | - |

The last row is the most productive one, and it is easy to do: kill the operator after each single write, start it again, and compare the final state. For an operator with 12 writes on its way to a ready database, these are 12 runs. The outside API should be a fake that can fail in three ways: no answer, an error, and *success without an answer*. The third is the one that creates duplicates.

For OLM bundles, `operator-sdk bundle validate` checks the package, and `operator-sdk scorecard` runs tests in a cluster. They check the packaging and basic behaviour, not your failover.

## Choosing an operator that somebody else wrote

You give it permissions in your cluster and make your application depend on its project. [[06 - Running Stateful Workloads]] has nine tests for databases. This list is general. The criteria are my **rules of thumb**.

| Question | Where to look | Warning sign |
|---|---|---|
| **Is it alive?** | Releases of the last year, open security reports, number of maintainers | One maintainer, no release for a year |
| **Which Kubernetes versions?** | Its support table | No statement at all. No statement for the newest version is normal in the first weeks. |
| **What does the API promise?** | Version of the types, conversion between versions, deprecation policy | `v1alpha1` for years, breaking changes in patch releases |
| **What may it do?** | Render the chart, read every ClusterRole | `*`, `cluster-admin`, `escalate`, Secrets in all namespaces without an explanation |
| **What does an upgrade do to my workloads?** | Release notes of the last three versions | "Restarts all instances" only in an issue |
| **What if it is down?** | Documentation, then a test: scale it to zero for an hour | Nobody has written about it |
| **What if I delete the object?** | Documentation of finalizers and volumes, then a test | The data goes with it by default |
| **What if I uninstall it?** | The uninstall page | None exists |
| **Can I leave?** | Can the application run on without it? Is the data in the application's own format? | A private format, or a proxy that only it can configure |
| **Can I see what it does?** | Conditions, events, metrics with documentation | Only a `phase` and the log |
| **What does it refuse?** | Look for the words "refuse", "manual", "not supported" | It claims to heal everything |

The last question is a good shortcut. Authors who know the dangerous cases describe them.

## Common bugs and their signatures

The code-level view, with metrics, is in [[04 - Writing Controllers with controller-runtime]]. This section is about recognising the bug from outside, on an operator whose source you may never have seen.

### Hot loop

The operator reacts to its own write. Typical causes are a time or a counter in `status`, a list in random order, or a field that the API server fills with a default and the operator resets.

*Signature:* `metadata.resourceVersion` of one object rises all the time. `metadata.generation` stands still if the changes are in the status. The operator uses a constant amount of CPU with no work to do. There are no errors.

*Fix:* write only on a difference. Remove values that change by themselves, and show them as metrics.

### Status churn

The slower relative of the hot loop. The status holds measurements: lag in bytes, disk usage, the number of connections. Every change is a complete write of the object into etcd, and every watcher receives it, including the GitOps tool and the dashboards.

*Signature:* like the hot loop, but at the rhythm of a timer, and for all objects together.

*Fix:* **documented** in the conventions: rapidly changing data does not belong into the object. Publish it as a metric. In the status, write the judgement ("lag above the limit"), and change it only when the judgement changes.

### Fight

Two writers want different values for one field. The other side can be a second operator, an autoscaler, a GitOps tool, an admission webhook that changes the object on each write, or a person with `kubectl edit`.

*Signature:* `metadata.generation` rises steadily although nobody works on the object, and two manager names in `managedFields` have recent times. A fight with a *person* looks different: the change is simply gone after a second, and the person tries again. Percona's documentation ("Operator responsibilities by area") has a whole list of such manual actions, with the right way for each.

*Fix:* one owner for each field. For people: say in the documentation which objects are generated, and put the name of the owning custom resource into a label. A webhook that adds a sidecar is a special case: an operator that compares the complete pod spec sees a difference for ever. Compare only the fields that you set, or a hash of your own input that you store in an annotation.

### Finalizer deadlock

*Signature:* `deletionTimestamp` is set and old. The `finalizers` list is not empty. For a namespace, the condition `NamespaceFinalizersRemaining` names the finalizer. The operator's log shows either nothing (it is not running, or does not watch this namespace) or the same error again and again.

*Cause:* one row of the finalizer table above. A less obvious one is a circle: the backup object waits for the database to be deleted, and the database waits until no backup object exists.

*Fix:* restore what is missing, most often by installing the operator again in the same version. Remove a finalizer by hand only after you have done its cleanup yourself.

### Leader election gap

*Signature:* duplicated actions during a rollout: two backups in the same second, two events with the same text from two pods, two external resources. Or the opposite: nobody works, all pods are `Ready`, and the Lease names a holder that no longer exists, for about 15 to 24 seconds after a crash with the default values.

*Fix:* see [[02 - Leader Election and Leases]]. Check first whether leader election is switched on at all.

### Stale cache

*Signature:* rare and not repeatable. One member too many appears and is removed again. An action is done twice, about a second apart. `AlreadyExists` or `Conflict` in the log directly after a successful write.

*Fix:* deterministic names, optimistic locks, and a live read before steps that cannot be undone.

### Lost fields

*Signature:* a user sets a field, `kubectl` confirms it, and a minute later it is gone. There is no error anywhere.

*Cause:* the typed client trap, or a schema that does not declare the field and prunes it. Tell them apart with a server-side dry run. If the field is already missing in the answer, it is the schema.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source, with assumed durations that each example states. The `Database` operator is invented. Nothing was run on a cluster.

### Example 1: the operator dies at the worst moment

The operator creates a bucket for the backups of `orders`. The object has the UID `7d3e...`. One pass has four writes: (1) add the finalizer, (2) create the bucket at the provider, (3) write `status.bucketID`, (4) set the condition. The process is killed after each write in turn.

| Killed after | State | The next pass, with the UID as key | The next pass, with a random name |
|---|---|---|---|
| Nothing | Only the custom resource | Starts with (1) | The same |
| (1) | Finalizer, no bucket | Asks for the key, "not found", creates | Creates |
| (2) | **Bucket exists, the cluster does not know it** | Asks for the key, finds it, continues with (3) | `status` is empty, so it creates **a second bucket**. The first one is lost and is paid for ever. |
| (3) | ID stored | Finds it, sets the condition | The same |
| (4) | Done | No write | No write |

Now the user deletes the object at the worst moment, directly after (2). The finalizer from (1) keeps the object. The operator deletes the bucket by its key and removes the finalizer. If (1) came after (2), the object could vanish between the two, and the bucket would stay.

And if the provider's answer to (2) is a timeout? The operator does not know whether the bucket exists. It returns an error. The next pass asks for the key, and both cases are handled by the same code. No special treatment is needed. That is what the key is for.

### Example 2: a fight, fast and slow

The operator sets `spec.replicas` of an object to 5, and a second tool sets it to 3.

**Both react to events.** The tool needs 200 ms to react, the operator 300 ms. One round takes 0.5 s and contains 2 writes: 4 writes per second, 4 x 86,400 = **345,600 per day**. Each one raises `metadata.generation` by 1. If the object is a StatefulSet, two pods are created and deleted without end.

**The tool compares only every 3 minutes.** The operator corrects the value within a second. 86,400 / 180 = 480 rounds with 2 writes: **960 per day**. For about one second out of 180, the value is wrong. Nobody sees it on a dashboard. Users report that "sometimes a pod restarts".

To tell them apart, read `metadata.generation` twice, ten minutes apart. The fast fight shows a difference of 2,400, the slow one of 6 or 8, a healthy object 0.

### Example 3: one operator upgrade, 400 databases

An operator manages 400 databases with 3 members each. The new release changes the pod template. A member needs 90 s until it is in sync again, and members are updated one after the other: 3 x 90 = 270 s for each database.

| Strategy | Calculation | Duration | What it means |
|---|---|---|---|
| All at once | 270 s | 4.5 minutes | 400 switchovers in the same minutes. If the release is broken, all 400 are affected before anybody looks. Image registry and storage see 400 starts at a time. |
| One after the other | 400 x 270 s = 108,000 s | 30 hours | Safe, and somebody has to watch for 30 hours |
| 10 at a time | 40 x 270 s = 10,800 s | 3 hours | A compromise |
| Start one every 10 minutes | 399 x 600 s + 270 s = 239,670 s | About 66.6 hours | A broken release has touched 6 databases after an hour |

In all cases the fleet runs with two operator templates for that time. If a node fails in the middle, the operator has to do a failover *during* the rollout. That is why "one dangerous operation at a time" must be a rule of the code, and not a hope.

### Example 4: the storage version comes too early

Release 1.7 of the operator adds `v1`, with a conversion webhook in the same program, and makes it the storage version at once. The CRD is applied first, as recommended. Release 1.6 is still running. It writes `v1beta1`, and its webhook knows only `v1beta1`.

1. The API server accepts the CRD: `storage: true` is now on `v1`, and `status.storedVersions` is `["v1beta1","v1"]`.
2. Operator 1.6 writes a status in `v1beta1`. The server must store it as `v1`, so it calls the webhook. The old webhook cannot do this. The write fails.
3. **From this moment, no status, no finalizer and no `kubectl edit` works for any database in the cluster.** Reads in `v1beta1` still work, because the old objects are stored in that version. Plain `kubectl get databases` fails too, since it asks for the version with the highest priority, which is now `v1`.
4. The Deployment is updated. A pod of 1.7 starts and lists `v1`. The stored objects are `v1beta1`, so this needs the webhook as well. The Service sends the call to a *ready* pod, which is the old one. The list fails.
5. If the readiness check of 1.7 waits for the caches, the new pod never becomes ready. The rollout waits for it and keeps the old pod. After 2 minutes the new process ends and starts again. **Nothing resolves this by itself.**
6. If the readiness check does not wait, the new pod is ready, receives a share of the calls, and the situation heals with the last old pod.

The way out in step 5 is to apply the CRD again with `storage: true` on `v1beta1`. This is possible as long as `v1` stays in the list of versions. The way to avoid it is the table in the section on upgrades: teach the webhook first, serve second, store third.

### Example 5: the uninstall that never ends

`orders` has the finalizer `db.example.com/cleanup`. The operator was installed with a tool that removes everything together: Deployment, roles, CRD.

| Step | Who | What happens |
|---|---|---|
| 1 | The tool | Deletes the Deployment. The pods get their grace period and are gone after a few seconds. |
| 2 | The tool | Deletes the CRD `databases.db.example.com` |
| 3 | API server | Marks the CRD as `Terminating`, refuses new objects, and deletes all instances |
| 4 | API server | `orders` has a finalizer, so it only gets a `deletionTimestamp` |
| 5 | - | Nobody removes the finalizer. The operator is gone. |
| 6 | API server | After 1 minute: condition `Terminating` with the reason `InstanceDeletionCheck`. It tries again, for ever. |
| 7 | A person | Installs the operator again. This fails, or has no effect on the CRD, because it is still being deleted. |

**The way out.** Updates of existing objects are still allowed while the CRD is terminating. So the operator can still do its work, if it runs. Install only its Deployment and roles, without the CRD. The operator watches the type, sees `orders` with the `deletionTimestamp`, cleans up and removes the finalizer. The CRD then disappears, and only now the operator may go.

But note what this means: **the deletion of the data can no longer be stopped.** The `deletionTimestamp` cannot be taken back. If the data must survive, scale the operator to zero *before* it can clean up, save the data, and remove the finalizer by hand. What then happens to pods and claims depends on their owner references.

**The right order** would have been: delete the objects and wait, delete the operator, delete the CRD, and check before the first step whether anybody still needs them.

## Good practice

For authors:

- **Documented** (conventions): declarative fields, `status` as observation, conditions from the first visit, `observedGeneration`, no `phase`.
- **Documented** (Operator SDK): one operator per CRD, no registration of CRDs by the operator itself, no operator that installs other operators, no hard-coded namespaces, an own ServiceAccount, no root.
- **Rule of thumb:** put decisions into pure functions, apart from the code that reads and writes. To test it, count how many of your tests need a cluster.
- **Rule of thumb:** give each dangerous step a list of preconditions in the code, next to the step. To test it, make each one false in a test, and expect a refusal with a reason.
- **Rule of thumb:** keep the operands running without the operator. To test it, scale the operator to zero for a day in a test cluster.
- **Rule of thumb:** write the uninstall page before the first release. To test it, let somebody else follow it.

For administrators:

- **Documented** (OLM v1): treat write access to `ClusterExtension` as `cluster-admin`.
- **Rule of thumb:** upgrade operators one at a time, one minor version at a time, CRD first. To test the procedure, run it in a cluster with a copy of your objects and compare the generation of all StatefulSets before and after.
- **Rule of thumb:** manage CRDs separately from the operator, and protect them against pruning. To test it, render what your tool would delete if you removed the operator.
- **Rule of thumb:** alert on objects whose `observedGeneration` lags behind for more than some minutes, on `Ready` other than `True`, and on any `deletionTimestamp` older than an hour. This covers most of the bugs above.
- **Rule of thumb:** check the operator's supported Kubernetes versions before each cluster upgrade ([[06 - Upgrades, Version Skew and API Deprecations]]). The operator often decides the date.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A custom resource exists and nothing happens | The operator is not running, does not watch the namespace, or has no permission | Compare `generation` with `observedGeneration`. Read the operator's log and its namespace setting. |
| The status says `Ready`, but the change is not live | The status describes the old spec | Compare the generations. Wait for both conditions. |
| Two buckets, two DNS records | Created again after a crash, without a key | Idempotency key. Search the provider for tags of the object. |
| An empty database after a restore of the cluster | The operator found no status and initialised again | Mark initialised data in the volume itself. Restore the data by the operator's own procedure. |
| All databases restart after an operator upgrade | The new release generates a different pod template | Read the release notes. Use rollout delays or a version field if the operator has one. |
| A field disappears a minute after it was set | An old typed client writes the whole object back, or the schema prunes it | Upgrade the operator, or correct the CRD |
| `no matches for kind` in the operator's log, and restarts every 2 minutes | The CRD or its version is missing | Apply the CRD of the same release |
| All writes to a type fail with `conversion webhook for ... failed` | The webhook is down, or does not know a version that the CRD uses | Repair the webhook. Go back with the storage version. |
| The CRD stays in `Terminating` | An instance with a finalizer and no operator | Example 5 |
| The namespace stays in `Terminating` | The same, or the operator lived in it | Run the operator elsewhere, with rights on its own types |
| A new `Database` has no pods, and no error is visible | Pod Security, a quota or a policy refuses the pods | Look at the events of the owner of the pods. The operator should report it in a condition. |
| A node is never removed by Cluster Autoscaler | A pod owned directly by a custom resource | The annotation `safe-to-evict`, with a budget |
| `attempting to grant RBAC permissions not currently held` | The operator creates a Role with more than it holds | Grant it exactly these permissions. Not `escalate`. |

## Debugging

1. **Is the operator working at all?** `kubectl -n db-system get deploy,pods,lease`. Look at restarts, and at `holderIdentity` and `renewTime` of the Lease.
2. **Has it seen my change?** Compare the two numbers:

   ```bash
   kubectl -n shop get database orders -o jsonpath='{.metadata.generation}{" "}{.status.observedGeneration}{"\n"}'
   ```

3. **What does it say?** `kubectl -n shop describe database orders` shows conditions and events. Read `reason` and `message`, and check that the condition's own `observedGeneration` is the present one.
4. **May it do what it wants to do?** Ask with its identity:

   ```bash
   kubectl auth can-i create pods -n shop --as=system:serviceaccount:db-system:database-operator
   ```

5. **Who writes?** `kubectl -n shop get database orders -o yaml --show-managed-fields`. Look at `manager`, `subresource` and `time`.
6. **Which secondary objects exist?** Search by the operator's labels, then follow `ownerReferences` downwards. The error is usually on the lowest object that exists.
7. **What does the CRD say?** `kubectl get crd databases.db.example.com -o yaml`: `spec.versions`, `spec.conversion`, `status.storedVersions` and `status.conditions`.
8. **With OLM v1:** `kubectl describe clusterextension <name>`, conditions `Installed` and `Progressing`. **With OLM v0:** follow the chain `Subscription`, `InstallPlan`, `ClusterServiceVersion` in the operator's namespace.

Never "try" with a restart of the operator first. It throws away the queue, the caches and often the only log of the cause.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Webhook field in a CRD | Kubernetes page "Versions in CustomResourceDefinitions", step list for adding a version: `spec.conversion.webhookClientConfig` | The `v1` type has `spec.conversion.webhook.clientConfig` | Use the second form. The first one belonged to the `v1beta1` API of CRDs, which is no longer served. |
| Install modes in OLM v1 | Page "OLM v1 limitations": supports `SingleNamespace` and `OwnNamespace` for compatibility | The gate `SingleOwnNamespaceInstallSupport` is alpha and off (`internal/operator-controller/features/features.go` at v1.12.0) | Only `AllNamespaces` works in a default installation |
| Choice of a catalog in OLM v1 | Page "Install an Extension from a Catalog": you cannot specify a catalog | `spec.source.catalog.selector` exists, and another page of the same documentation describes it | Use the selector if a package is in several catalogs |
| Dependencies between operators | Operator SDK, "Best practices": leave them to OLM's dependency resolution | This exists only in OLM v0. OLM v1 does not resolve dependencies. | Document and install dependencies yourself |
| OLM versions for the Operator SDK | The overview page at v1.42.3 lists OLM 0.26.0 to 0.28.0 as supported | The latest OLM v0 release is v0.46.0 | `operator-sdk olm install` is tested only with old releases |

## Checklist

**Before you write one**

- [ ] The runbook exists, works by hand, and contains decisions
- [ ] No existing operator passes the evaluation
- [ ] Somebody will maintain it for years

**API**

- [ ] Each `spec` field still makes sense if it is reconciled again tomorrow
- [ ] One-time actions are objects with a result and a retention rule
- [ ] The operator survives the loss of the complete `status`
- [ ] Conditions with `observedGeneration`, one summary condition, no `phase`
- [ ] No field lends the user more rights than intended

**Outside the cluster**

- [ ] Finalizer first, creation second, key from the object
- [ ] "Unknown" is a separate result from "absent"
- [ ] A deletion policy is in the spec, and the default keeps data

**Operations**

- [ ] Each dangerous step has preconditions and a refusal
- [ ] One dangerous operation at a time per operand
- [ ] Pause works per object and is visible

**Releases**

- [ ] CRD, webhook and program can be upgraded in the written order, with the old version still running
- [ ] A test detects a changed pod template
- [ ] The point of no return is in the release notes
- [ ] Leader election is on, or the strategy is `Recreate`
- [ ] The uninstall procedure is written down and tested

**As a user of somebody else's operator**

- [ ] ClusterRoles read, supported Kubernetes versions noted
- [ ] Tested: operator down, object deleted, operator uninstalled
- [ ] CRDs protected against pruning

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Find the point of no return.** Take any operator that manages a workload. Write down, from its documentation only, what a deletion of the custom resource, of the operator and of the CRD would each delete. Then do them in the wrong order and compare.
2. **Watch a fleet restart.** Create two instances with an older release of an operator, note the `generation` of the objects that it created, and upgrade the operator. Which generations changed, and did the release notes say so?
3. **Start a fight.** Change a field in an object that an operator generates. Measure how long your change lives. Then find both writers in `managedFields`.
4. **Review a permission set.** Render the manifests of an operator that you use. For each rule, write down one sentence on what an attacker with the operator's token could do. Find one rule that could be bound per namespace.

## Sources

**Kubernetes documentation** (website source at main, 2026-12-27)

- Operator pattern: /docs/concepts/extend-kubernetes/operator/
- Custom Resources: /docs/concepts/extend-kubernetes/api-extension/custom-resources/
- Versions in CustomResourceDefinitions: /docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/
- Controllers: /docs/concepts/architecture/controller/
- Finalizers: /docs/concepts/overview/working-with-objects/finalizers/
- Role Based Access Control Good Practices: /docs/concepts/security/rbac-good-practices/
- Using RBAC Authorization, "Privilege escalation prevention and bootstrapping": /docs/reference/access-authn-authz/rbac/
- Specifying a Disruption Budget for your Application: /docs/tasks/run-application/configure-pdb/
- Deployments, "Strategy": /docs/concepts/workloads/controllers/deployment/

**Kubernetes project**

- API conventions: the GitHub repository `kubernetes/community` at commit fe52063599dd, `contributors/devel/sig-architecture/api-conventions.md`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/controller/namespace/deletion/namespaced_resources_deleter.go`, `pkg/registry/rbac/validation/rule.go`, `staging/src/k8s.io/cloud-provider/cloud.go`, `staging/src/k8s.io/cloud-provider/controllers/service/controller.go`, `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/conversion/webhook_converter.go`, `staging/src/k8s.io/apiextensions-api/pkg/apis/apiextensions/v1/types.go`
- Container Storage Interface specification: the GitHub repository `container-storage-interface/spec` at tag v1.14.0, `spec.md`, "CreateVolume"

**Operator Framework** (read 2026-12-28)

- Operator SDK: the GitHub repository `operator-framework/operator-sdk` at tag v1.42.3, `website/content/en/docs/`: "Operator Capability Levels", "Operator Best Practices", "Common recommendations and suggestions", "Operator Scope", the Helm and Ansible references, "Scorecard", and `internal/helm/`
- OLM v0: the GitHub repository `operator-framework/operator-lifecycle-manager` at tag v0.46.0, `README.md`, `doc/design/subscription-config.md`, `pkg/controller/operators/`, and its documentation in `operator-framework/olm-docs` at commit 0710715: "Uninstall your operator", "Operator scoping with OperatorGroups", "Subscription", "Dependency Resolution"
- OLM v1: the GitHub repository `operator-framework/operator-controller` at tag v1.12.0, `docs/`: "Multi-Tenancy Challenges, Lessons Learned, and Design Shifts", "OLM v1 limitations", "Upgrade support", "Custom Resource Definition Upgrade Safety", "OLM Ownership Enforcement", "Protecting OLMv1 API Access", "Install an Extension from a Catalog", "Uninstall an extension", "ClusterObjectSets" (draft), and `api/v1/`, `internal/operator-controller/features/features.go`, `internal/operator-controller/applier/helm.go`, `manifests/`
- The GitHub repository `operator-framework/helm-operator-plugins` at tag v0.9.1, `pkg/client/postrenderer.go`

**Tools and example operators**

- controller-runtime v0.25.3 and kubebuilder v4.16.0, as described in [[04 - Writing Controllers with controller-runtime]]
- Helm documentation, "Custom Resource Definitions": the GitHub repository `helm/helm-www`, `docs/chart_best_practices/custom_resource_definitions.md` (read 2026-12-28)
- CloudNativePG: the GitHub repository `cloudnative-pg/cloudnative-pg` at tag v1.31.0, `docs/src/`: "Installation and upgrades", "Security", "Failure Modes", "Backup", "Recovery", "Operator capability levels", "Labels and annotations"
- Percona Operator for MySQL based on Percona XtraDB Cluster v1.20.0: the GitHub repository `percona/percona-xtradb-cluster-operator` at that tag, and its documentation in `percona/k8spxc-docs` at commit 277c1ad: "Operator responsibilities by area", "Upgrade the Operator and CRD", "Single-namespace and multi-namespace deployment", "Custom Resource options"
- Strimzi: the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.4.0, `install/cluster-operator/` and `documentation/`: "Managing RBAC resources", "Planning your Cluster Operator deployment", "Required upgrade sequence", "Pausing reconciliation of custom resources using annotations"

## Self-check questions

1. A colleague proposes `spec.restoreFrom: backup-7` in the `Database` type. What can go wrong weeks later, and which two designs avoid it?
2. An object is deleted and re-created from Git. Which two pieces of information about the old object are gone, and what does this mean for an idempotency key made from the UID?
3. The provider's API answers the question "does this bucket exist?" with 403. What should the operator do, and why is this different from 404?
4. Why can a namespace hang in `Terminating` although its operator worked perfectly until the deletion began? Name two ways.
5. A new release adds `v1` to a CRD. Why must the conversion webhook know `v1` before the CRD serves it, and why should `v1` not become the storage version in the same release?
6. An operator runs with `replicas: 1` and without leader election. When do two copies run at the same time?
7. You upgrade an operator, and 400 databases restart although nobody changed them. What happened, and what could the author and you have done?
8. You uninstall an operator by deleting its `ClusterExtension` in OLM v1. How does this differ from an uninstall in OLM v0, and what should you do first?

> [!success]- Answers
> 1. The object is reconciled again and again, and it lives in Git. A later pass, or a new cluster that applies the same file, can overwrite newer data with the old backup. Use a separate object `DatabaseRestore` that ends once, or an immutable bootstrap field that counts only when the database is created.
> 2. The status and the UID. A key made from the UID does not find the old external thing, so the operator creates a new, empty one. An explicit field to adopt an existing ID, and tags with namespace and name, solve this.
> 3. Change nothing, set the condition to `Unknown`, and retry. 403 means "I may not see it" and says nothing about existence. 404 for something that was never created allows a creation. 404 for something that existed and held data should stop the operator as well.
> 4. The operator runs in the same namespace, so its pod is deleted first and nobody serves the finalizers. Or its permission comes from a RoleBinding in this namespace, or its credentials from a Secret there, and these are deleted before the custom resource is cleaned up.
> 5. As soon as `v1` is served, the first request for it, for example from the new operator, needs a conversion of the stored `v1beta1` objects. If `v1` is also the storage version, every write of the old operator needs a conversion too, so all writes fail while the old webhook answers. The way back to the old release is lost as well.
> 6. During each rolling update: `maxSurge: 25%` of one replica is rounded up to one extra pod. It can also happen on a node that is cut off but still runs its pod, while a replacement starts elsewhere. Use leader election, or `Recreate` for the first case, and design every step for a short overlap.
> 7. The new code generates a different pod template, so every operand is rolled. The author could compare templates in a test, limit the rate, or tie the change to a version field in the object. You could read the release notes, set rollout delays if they exist, and upgrade a test cluster first.
> 8. v0 keeps the CRDs and all objects. v1 deletes the CRDs with the extension, and with them all instances. Objects with a finalizer can then hang, because the operator may be gone first. Decide first which objects you still need, delete the others while the operator is running, and wait until they are gone.

**Next:** [[09 - Building an Operator Step by Step]]
