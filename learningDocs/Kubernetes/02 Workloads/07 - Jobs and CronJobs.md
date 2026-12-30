#kubernetes #workloads

# Jobs and CronJobs

> [!abstract] What you will learn
> - How a Job turns "run this until it succeeds" into Pods, and how it counts them safely.
> - The three ways to split work: one Pod, a fixed number of completions, or a queue. And how Indexed Jobs give each Pod its own share.
> - What a failure costs: `restartPolicy`, `backoffLimit`, the growing delay between retries, limits per index, and rules that treat a bug and a node drain differently.
> - When a Job counts as finished, and why it can stay unfinished after all the work is done.
> - How Jobs are suspended, stopped by a deadline, cleaned up, and handed over to another controller.
> - How a CronJob decides to start a run: schedule syntax, time zones, overlapping runs and missed runs.
> - Why every Job must be safe to run twice.

## Summary

A Deployment keeps Pods running for ever. If a container exits, even with success, it is started again. That is wrong for work that has an end, such as a report, a backup, a schema migration or a batch of images to convert.

A **Job** is the workload for such work. It creates Pods and retries until a given number of them has **succeeded**, which means that the Pod's containers exited with code 0. Then it stops. A **CronJob** creates Jobs on a repeating schedule.

Four ideas carry the rest of this file:

1. **A Job counts successes, not running Pods.** `completions` says how many successes are needed. `parallelism` says how many Pods may work at the same time.
2. **Failures are budgeted.** A Job retries with growing delays, and gives up when its budget (`backoffLimit`) is used up. By default an evicted Pod uses the budget in the same way as a crashed one. A pod failure policy changes that.
3. **A Job runs once and is then history.** A finished Job never starts again, and most of its fields cannot be changed. To run the work again you create a new Job.
4. **"Exactly once" does not exist here.** The documentation says that the same program may sometimes be started twice, even with one completion and no restarts. The work must be **idempotent**: running it twice must have the same result as running it once.

Everything here describes Kubernetes v1.38.0. Jobs and CronJobs are both in the stable API `batch/v1`. Queues, quotas and gang scheduling for large batch systems are in [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

## A first Job

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: monthly-report
  namespace: shop
spec:
  backoffLimit: 3
  activeDeadlineSeconds: 1800
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: report
          image: registry.example.com/report:2.1.0
          args: ["--month", "2027-02"]
          resources:
            requests:
              cpu: 500m
              memory: 256Mi
```

Only `spec.template` is required, and inside it a `restartPolicy` of `Never` or `OnFailure`. The usual default, `Always`, is rejected, because a Pod that always restarts can never succeed.

The API server fills in the rest:

| Field | Default |
|---|---|
| `completions` and `parallelism`, both unset | `1` and `1` |
| `parallelism`, if only `completions` is set | `1` |
| `completionMode` | `NonIndexed` |
| `backoffLimit` | `6`, or 2147483647 if `backoffLimitPerIndex` is set |
| `podReplacementPolicy` | `TerminatingOrFailed`, or `Failed` if there is a `podFailurePolicy` |
| `suspend` | `false` |
| `activeDeadlineSeconds`, `ttlSecondsAfterFinished` | unset: no time limit, no automatic cleanup |

### The selector is generated

Unlike a Deployment, a Job needs no `selector`. The API server adds the labels `batch.kubernetes.io/controller-uid` and `batch.kubernetes.io/job-name` to the Pod template, and a selector on the first one. The UID is unique for all time, so two Jobs can never claim each other's Pods. The older labels without the prefix, `controller-uid` and `job-name`, are set too.

The second label is the convenient one for you: `kubectl get pods -l batch.kubernetes.io/job-name=monthly-report`.

You can set your own selector together with `manualSelector: true`. The documentation warns against it: with a selector that is not unique, a Job may count or delete the Pods of others.

### What you can change later

The Pod template, the selector, `completionMode`, `podFailurePolicy`, `successPolicy`, `backoffLimitPerIndex` and `managedBy` are immutable. You can change `parallelism`, `backoffLimit`, `activeDeadlineSeconds`, `ttlSecondsAfterFinished` and `suspend`. `completions` can change only for Indexed Jobs, as described below, and a few fields of the template only while the Job is suspended.

So applying a manifest with a new image to an existing Job fails with `field is immutable`. Give each run its own name, or delete the old Job first. `metadata.generateName` lets the server choose a unique name, but it works only with `kubectl create`. `kubectl apply` answers `cannot use generate name with apply`.

## How the Job controller works

The Job controller runs inside `kube-controller-manager`. For each Job it compares the Pods that exist with the number that should be working, and creates or deletes the difference. This is the control loop from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

With a fixed number of completions, the number of active Pods that it wants is:

```text
wanted = min(parallelism, completions - succeeded)
```

So the last Pods of a Job run with less parallelism. With 10 completions and a parallelism of 4, the controller never starts a fourth Pod when only 3 completions are left.

Pods are created in growing batches (1, 2, 4 and so on), as a ReplicaSet does it, and at most 500 per pass. If the first creation is refused, for example by a quota, only a few requests are wasted. The error appears as a `FailedCreate` event on the Job.

### Counting Pods that may vanish

A Deployment can recount its Pods at any time. A Job cannot, because its result depends on Pods that have *finished*, and finished Pods get deleted: by users, by a node that is removed, or by the garbage collector. If a succeeded Pod disappeared before it was counted, the work would be done again.

The solution is a **finalizer**, a marker on an object that keeps it from being removed until somebody takes the marker away ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). Each Job Pod is created with the finalizer `batch.kubernetes.io/job-tracking`. When a Pod finishes, the controller does this:

1. It writes the Pod's UID into `status.uncountedTerminatedPods`.
2. It removes the finalizer from the Pod.
3. It removes the UID from the list and raises `status.succeeded` or `status.failed`.

If the controller crashes between two steps, the next pass can see how far it got. No Pod is lost and none is counted twice. After step 3 the Pod may be deleted freely, and the numbers in the Job's status remain. For Indexed Jobs, successes need no UID, because the list of completed indexes is already a safe record.

This tracking is stable since v1.26 and always on. A Pod of a Job that hangs in `Terminating` with this finalizer is waiting for the Job controller, not for the kubelet.

## Splitting the work

### Three kinds of Job

| Kind | `completions` | `parallelism` | The Job is complete when |
|---|---|---|---|
| Single task | unset, or 1 | unset, or 1 | its Pod has succeeded |
| Fixed number of completions | N | how many at once | N Pods have succeeded, or in Indexed mode one Pod per index |
| Work queue | **unset** | how many workers | at least one Pod has succeeded **and** all Pods have ended |

The work queue form deserves care. The workers take items from a queue that you run elsewhere, and each worker must be able to tell that the queue is empty. As soon as *one* Pod succeeds, the controller creates no new Pods and only waits for the rest. So a worker must not exit with code 0 while work is left. If it does, and another worker then crashes, that worker is not replaced.

`parallelism: 0` pauses a Job. Nothing new is started until you raise it.

### Indexed Jobs

With `completionMode: Indexed`, each completion has a number from 0 to `completions - 1`. The Job is complete when every index has one successful Pod. Indexed mode is stable since v1.24.

A Pod learns its index in four ways:

- the environment variable `JOB_COMPLETION_INDEX`, set in all containers;
- the annotation `batch.kubernetes.io/job-completion-index`;
- the label with the same name;
- its hostname, `<job name>-<index>`.

This replaces a queue whenever the work can be divided in advance: shard 7 of 20, file 12 of 100, or month 3 of 12.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: resize-images
  namespace: shop
spec:
  completionMode: Indexed
  completions: 20
  parallelism: 5
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: resize
          image: registry.example.com/resize:1.0.3
          command: ["sh", "-c", "exec /app/resize --shard=$JOB_COMPLETION_INDEX --shards=20"]
```

`status.completedIndexes` shows the progress in a short form. For example, `0-3,6` means that the indexes 0, 1, 2, 3 and 6 are done.

Two Pods with the same index can exist for a time, for example after a node failure. Only the first success counts. The controller deletes the others when it sees them. Your program must therefore tolerate a second worker on the same shard, at least briefly.

The hostname must be a valid DNS label of at most 63 characters. The API server checks the longest possible hostname when you create the Job, so a long Job name with many completions can be refused.

**Pods that talk to each other.** Create a headless Service (a Service without a virtual address) that selects the Job's Pods, and set `subdomain` in the Pod template to the name of the Service. Pod 0 is then reachable as `resize-images-0.<service>`. Distributed computing frameworks use this to find their first worker. The DNS side is in [[07 - Cluster DNS and Service Discovery]].

**Elastic Indexed Jobs** (stable since v1.31). You can resize a running Indexed Job by changing `completions` and `parallelism` together to the same value. When it shrinks, the Pods with the highest indexes are removed.

### Which pattern to choose

This table is my summary of the documentation's "Job patterns".

| Situation | Pattern | Cost |
|---|---|---|
| The items are known, and each is worth a Pod | Indexed Job | None beyond reading an index |
| Very many small items | Work queue with long-lived workers, or an Indexed Job where one index is a range of items | A queue service, or a rule for the ranges |
| Items arrive while the Job runs | Work queue | A queue service and a changed program |
| Items need different images or resources | One Job per item, created from a template | Many Job objects |
| Workers must talk to each other | Indexed Job with a headless Service, `parallelism` equal to `completions` | All Pods must run at the same time |

Starting a Pod takes much longer than handling a small item. If an item takes one second, a Pod per item wastes most of the time on scheduling, image checks and start-up.

## When Pods fail

### Never or OnFailure

`restartPolicy` decides *who* retries.

| | `Never` | `OnFailure` |
|---|---|---|
| A container exits with an error | The Pod becomes `Failed`. The **Job controller** creates a new Pod, perhaps on another node. | The **kubelet** starts the container again in the same Pod, on the same node. |
| Delay between tries | 10 s, 20 s, 40 s and so on, up to 10 min | The kubelet's container backoff: 0, 10, 20 s and so on, up to 5 min ([[02 - Pod Lifecycle, Probes and Termination]]) |
| `emptyDir` contents | New and empty | Kept |
| Logs of failed tries | One Pod per try, all readable | Only the current and the previous run of the container |
| After the Job has failed | Failed Pods remain | The running Pod is deleted, and its logs with it |
| Pod failure policy, limits per index | Possible | Not possible |

Because of the logs, the documentation suggests `Never` for debugging. `Never` is also the better default, in my view, since a retry can land on a healthy node and more features are available. `OnFailure` fits when a restart in place is cheap and valuable, for example because a large download in an `emptyDir` volume should survive.

A Pod can also fail as a whole, for example when its node dies. The Job controller then creates a new Pod with either policy.

### backoffLimit

`backoffLimit` is the number of **retries** for the whole Job. With the default of 6, the first try and six retries may fail. The seventh failed Pod ends the Job with the reason `BackoffLimitExceeded`.

Three consequences surprise people:

- **The budget is shared.** A Job with 1000 completions and the default limit fails at the seventh failed Pod, even if 990 completions are done. For large parallel Jobs, raise the limit, or use limits per index.
- **Everything counts.** With default settings, a Pod that was evicted, preempted or deleted by hand is a failure like any other. Seven node drains can fail a long Job that has no bug.
- **With `OnFailure`, restarts are added up.** The controller adds the restart counts of all containers in the Job's pending and running Pods. Init containers and sidecars are included in this sum.

The delay between tries doubles with each failure: 10 s, 20 s, 40 s, 80 s, 160 s, 320 s, and then 10 minutes at most. A success sets the delay back to zero, but not the count of failures. In a parallel Job, failures that come together raise the delay together: if five Pods fail at once, the next delay is already 160 seconds. The second worked example adds this up.

### Limits per index

For an Indexed Job, one bad shard should not stop 999 good ones. `backoffLimitPerIndex` gives each index its own budget and its own delay. It is stable since v1.33 and needs `restartPolicy: Never`.

- An index that has used up its budget is written to `status.failedIndexes` and is not tried again. The others continue.
- When all indexes have ended and at least one has failed, the Job is `Failed` with the reason `FailedIndexes`. It does not become `Complete` with gaps.
- `maxFailedIndexes` stops the Job early. If *more* indexes than this have failed, all running Pods are terminated and the reason is `MaxFailedIndexesExceeded`.

`backoffLimit` then defaults to the largest possible number, so in practice only the limits per index count. If you set it too, both apply.

### Pod failure policy: a bug is not a disruption

Some failures should never be retried, such as a wrong argument. Others should never be counted, such as a node drain. `podFailurePolicy` (stable since v1.31) expresses both.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: train-model
  namespace: shop
spec:
  completions: 12
  parallelism: 3
  backoffLimit: 6
  podFailurePolicy:
    rules:
      - action: Ignore
        onPodConditions:
          - type: DisruptionTarget
      - action: FailJob
        onExitCodes:
          containerName: train
          operator: In
          values: [42]
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: train
          image: registry.example.com/train:0.9.4
```

The rules are checked in order, and the first match wins. A failure that matches no rule is counted in the normal way.

| Action | Effect |
|---|---|
| `FailJob` | The whole Job fails at once, with the reason `PodFailurePolicy`. Running Pods are terminated. |
| `Ignore` | The failure is not counted. A replacement is created. |
| `Count` | The normal handling. Useful to stop a later, wider rule from matching. |
| `FailIndex` | This index fails without further tries. Needs `backoffLimitPerIndex`. |

A rule tests either `onExitCodes` or `onPodConditions`, not both. Exit code 0 is never matched, and `In` may not list it. If `containerName` is missing, all containers are checked, init containers included.

**`DisruptionTarget`** is the Pod condition that Kubernetes sets when it ends a Pod for reasons outside the Pod: preemption by the scheduler, eviction through the API (which `kubectl drain` uses), a taint that the Pod does not tolerate, a node that no longer exists, or the kubelet itself because of node pressure or a node shutdown. A container that exceeds its own memory limit does **not** get the condition, because it would probably happen again. The kinds of disruption are compared in [[10 - Disruptions, Eviction and Graceful Shutdown]].

> [!tip] Put the `Ignore` rule first
> This is a rule of thumb. A Pod that is evicted also has an exit code, chosen by how your program reacts to the stop signal. If an exit code rule comes first, it can turn a node drain into a failed Job. To test it, drain a node while the Job runs and watch `status.failed`.

A policy has a side effect: `podReplacementPolicy` becomes `Failed`, and no other value is allowed. The next section explains what this means.

Rules can have a `name` that appears in the failure message. This needs the feature gate `PodFailurePolicyName`, which is new in v1.38, alpha, and off by default.

### When a replacement is created

A Pod that is being deleted keeps running until its grace period ends. `podReplacementPolicy` (stable since v1.34) decides whether the Job waits for that.

- **`TerminatingOrFailed`** (default): the replacement is created as soon as the old Pod has a deletion timestamp. For a time there can be more Pods than `parallelism`, or two for one index. The old Pod counts as failed immediately, even if it ends with success after all.
- **`Failed`**: the replacement is created only when the old Pod has really ended. The old Pod is judged by its final phase.

Choose `Failed` when two workers on the same item would do harm, or when an expensive device such as a GPU cannot be shared for the overlap. The price is a slower replacement, and it can be much slower when a node dies: nobody can report that the Pod has ended, so the Pod stays in `Terminating` until the node returns, its Node object is removed, or an administrator marks it as out of service ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

> [!warning] Do not exit with 0 when the work was cut short
> With the value `Failed`, which every pod failure policy implies, a deleted Pod is judged by its final phase. That phase comes from the exit codes. If your program catches `SIGTERM` during a drain and exits with 0, the Pod becomes `Succeeded`, and the Job counts the unfinished work as done. This is my reading of the code. After a stop signal, exit with a non-zero code unless the work is really complete.

`status.terminating` shows how many Pods are on their way out.

## When a Job is finished

### Two steps to the end

A Job ends in two steps. The first is the decision, and the second is the confirmation that all Pods are gone.

```mermaid
flowchart LR
  R["Running (no condition)"] -- "enough successes" --> SC["SuccessCriteriaMet"]
  R -- "budget, deadline or policy" --> FT["FailureTarget"]
  SC -- "all Pods have ended" --> C["Complete"]
  FT -- "all Pods have ended" --> F["Failed"]
  R -- "suspend is set to true" --> S["Suspended"]
  S -- "suspend is set to false" --> R
```

All names in the diagram except `Running` are **conditions** in `status.conditions`. While a Job works normally it has no condition. `Running` is only the word that `kubectl get jobs` prints then.

`Complete` and `Failed` are final. Since v1.31 they are set only after every Pod of the Job has ended. If your automation wants to react as early as possible, it can watch for `SuccessCriteriaMet` and `FailureTarget`. If it wants to be sure that nothing runs any more, it must wait for `Complete` or `Failed`.

| Reason | Meaning | Condition |
|---|---|---|
| `CompletionsReached` | The needed number of Pods has succeeded | `Complete` |
| `SuccessPolicy` | A rule of the success policy matched | `Complete` |
| `BackoffLimitExceeded` | The retry budget is used up | `Failed` |
| `DeadlineExceeded` | `activeDeadlineSeconds` has passed | `Failed` |
| `PodFailurePolicy` | A `FailJob` rule matched | `Failed` |
| `FailedIndexes` | All indexes ended, some failed | `Failed` |
| `MaxFailedIndexesExceeded` | Too many indexes failed | `Failed` |

> [!warning] A Job can hang after its work is done
> This follows from the rule above (my derivation). Suppose a node dies with a Job Pod on it. The replacement Pod succeeds elsewhere, but the old one stays in `Terminating`, because its kubelet cannot confirm the end. The Job shows `SuccessCriteriaMet` but not `Complete`. A script that waits for `Complete` waits on, and a CronJob with `concurrencyPolicy: Forbid` starts no further runs.

`status.completionTime` is set only on success. For a failed Job, read the `lastTransitionTime` of the `Failed` condition.

### Success policy

Sometimes success does not need every index. In a leader and worker design only the leader's result matters. In a search with many parameters, a few results may be enough. For Indexed Jobs, `successPolicy` (stable since v1.33) says so.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: simulation
  namespace: shop
spec:
  completionMode: Indexed
  completions: 10
  parallelism: 10
  successPolicy:
    rules:
      - succeededIndexes: "0"
      - succeededIndexes: "1-9"
        succeededCount: 5
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: sim
          image: registry.example.com/sim:3.0.0
```

This Job succeeds when index 0 succeeds, or when any five of the indexes 1 to 9 do. The remaining Pods are then terminated. If a failure limit is reached first, the Job fails, and the success policy is ignored.

### Deadline

`activeDeadlineSeconds` in the Job's `spec` limits the time from `status.startTime`, no matter how many Pods were created. It takes precedence over `backoffLimit`. When it passes, all running Pods are terminated.

The Pod template has a field with the same name. That one limits each Pod, and a Pod that exceeds it is a failed try. Make sure that you set the right one.

A deadline is the only built-in protection against a program that hangs. `backoffLimit` does not help there, because a hanging Pod does not fail. The same is true for a Pod that stays `Pending`: it never fails, and the Job waits for ever.

### Cleaning up

A finished Job and its Pods stay in the API, so that you can read the status and the logs. Nobody removes them unless you ask. Large numbers of them put load on the API server and etcd.

- **`ttlSecondsAfterFinished`** (stable since v1.23; TTL means time to live). The Job and its Pods are deleted this many seconds after it became `Complete` or `Failed`. The value `0` deletes them immediately. You can set it on a Job that has already finished. The logs go with the Pods, so collect them first ([[01 - Logging]]).
- **A CronJob** removes its own old Jobs, as described below.

> [!warning] Deleting a Job through the API can leave its Pods running
> For `batch/v1` Jobs, a DELETE request without a `propagationPolicy` orphans the Pods. They keep running without an owner. This default exists for compatibility. `kubectl delete job` is safe, because kubectl asks for background deletion. In your own client code, always set the policy to `Background` or `Foreground`.

A second effect appears with tools that continuously apply manifests, such as GitOps controllers ([[03 - GitOps and Progressive Delivery]]). When the TTL deletes the Job, the tool finds a manifest without an object, and may create the Job again. The work then runs again. Use such a tool's own mechanism for one-time tasks, or leave out the TTL.

## Suspend, queue, delegate

### Suspending a Job

With `suspend: true`, the controller creates no Pods. If the Job is already running, its active Pods are terminated in the normal way, with `SIGTERM` and the grace period. These Pods count neither as successes nor as failures. The Job gets the condition `Suspended`. After `suspend: false` it continues, and completions that were reached before are kept. The deadline starts again from zero, because `status.startTime` is set anew.

Suspending is the building block for queueing. A system such as Kueue lets users create suspended Jobs, and releases each one when there is capacity ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]).

While a Job is suspended and has no active Pods, some fields of the Pod template can be changed, so that the queue can decide where and how large the Pods will be:

| Fields | State in v1.38 |
|---|---|
| Node affinity, node selector, tolerations, labels, annotations and scheduling gates, before the first start | Stable since v1.27 |
| The same fields, also after an earlier start (`MutableSchedulingDirectivesForSuspendedJobs`) | Beta since v1.36, on by default |
| CPU, memory and other container resources (`MutablePodResourcesForSuspendedJobs`) | Beta since v1.36, on by default |

### managedBy

If `spec.managedBy` holds any value other than `kubernetes.io/job-controller`, the built-in controller ignores the Job, and an external controller must do the work. This lets multi-cluster systems accept a normal Job in one cluster and run it in another. It is stable since v1.35 and immutable. If the named controller is not installed, nothing happens at all: no Pods, no events, no status.

### Gang scheduling

`spec.scheduling` asks for all Pods of a Job to be placed together or not at all, through the Workload and PodGroup APIs. The feature gate `WorkloadWithJob` is beta in v1.38 but off by default. It also needs the gate `GenericWorkload` and the API version `scheduling.k8s.io/v1beta1`, both of which are off by default. With the gate off, the API server removes `spec.scheduling` from a new Job without an error or a warning, so the Job runs with normal Pod-by-Pod scheduling (derived from `pkg/api/job/util.go`, `DropDisabledFields`). See [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

### Sidecars in Jobs

A helper container in `spec.containers` that never exits keeps the Pod alive, and the Job never completes. Use a native sidecar instead, which is an init container with `restartPolicy: Always`. The kubelet stops it when the main containers are done ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]).

## CronJobs

A CronJob holds a schedule and a template for Jobs. At each scheduled time its controller creates one Job. From then on, the Job controller does the work. The CronJob controller never looks at Pods.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: nightly-backup
  namespace: shop
spec:
  schedule: "15 1 * * *"
  timeZone: "Etc/UTC"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 3600
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 7200
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: backup
              image: registry.example.com/backup:5.2.1
```

| Field | Default |
|---|---|
| `timeZone` | unset: the local time zone of `kube-controller-manager` |
| `concurrencyPolicy` | `Allow` |
| `startingDeadlineSeconds` | unset: a run can start any time late |
| `suspend` | `false` |
| `successfulJobsHistoryLimit`, `failedJobsHistoryLimit` | `3` and `1` |

A change to the `jobTemplate` applies to future runs only. Jobs that are already running are not touched.

### Schedule syntax

A schedule has five fields:

```text
minute (0-59)   hour (0-23)   day of month (1-31)   month (1-12)   day of week (0-6, Sunday is 0)
```

- `*` means every value, and `?` means the same.
- `1,15` is a list, `9-17` is a range, and `*/10` or `9-17/2` is a step.
- Months and weekdays can be written as names, such as `mon`.
- Macros exist for common cases: `@hourly`, `@daily` or `@midnight`, `@weekly`, `@monthly`, `@yearly` or `@annually`.

Always put quotes around the schedule. An unquoted value that begins with `*` is an alias in YAML, and the file does not parse.

Kubernetes parses schedules with the Go library `robfig/cron`. I read its code for these traps:

- **Sunday is `0` only.** Many Unix systems also accept `7`. Here the API server rejects it.
- **Two day fields mean "or".** If both day fields are restricted, one match is enough. `0 0 13 * 5` runs on every 13th *and* on every Friday, not only on Friday the 13th. "The first Monday of the month" cannot be written as `0 0 1-7 * 1`. Schedule every Monday, and let the program check the date.
- **A step counts as a restriction.** `0 0 */2 * 1` runs on every odd day and also on every Monday.
- **Steps start again in each period.** `*/45` in the minute field runs at minute 0 and 45, so the gaps are 45 and 15 minutes.

The smallest interval is one minute.

### Time zones

`timeZone` (stable since v1.27) takes a name from the IANA time zone database, such as `Etc/UTC` or `Europe/Berlin`. Without it, the schedule follows the clock settings of the control plane, which may not be what you expect, above all on a managed cluster. Set it always.

`TZ=` or `CRON_TZ=` inside `schedule` is rejected.

In a zone with daylight saving time, one local hour is skipped in spring and one is repeated in autumn. A schedule inside this hour is skipped once and runs twice once, as the sixth worked example shows. `Etc/UTC` avoids the problem.

### Overlapping runs

| `concurrencyPolicy` | If the previous Job is still active when a run is due | Good for |
|---|---|---|
| `Allow` | Start another one beside it | Independent, short runs |
| `Forbid` | Skip for now. When the previous Job finishes, the missed run may still start. | Backups, and anything that takes a lock |
| `Replace` | Delete the old Job, and create the new one | Work where only the newest result matters |

Some details matter in practice:

- **`Forbid` delays as much as it skips.** If a scheduled time was missed while a Job ran, the controller starts the run for the *latest* missed time as soon as the old Job ends, unless `startingDeadlineSeconds` has passed. Set a deadline that is shorter than the interval if you want real skipping.
- **`Replace` can overlap for a short time.** The controller deletes the old Job in the background and creates the new one at once. The old Pods still have their grace period.
- **`Replace` can prevent all progress.** If every run takes longer than the interval, each one is killed before it ends.
- **The policy covers only this CronJob's own scheduled Jobs.** Two CronJobs never wait for each other. A Job that you start by hand with `--from` is not considered either (from the code; see below).

### Missed runs

A run can be missed because the control plane was down, because the CronJob was suspended, or because `Forbid` held it back. The controller does not make up for all missed runs. It starts **at most one** Job, for the most recent missed time.

`startingDeadlineSeconds` limits how late that one may be. A run that is later than this is dropped. The documentation warns not to use a value below 10 seconds, because the run might then never start.

If more than 100 times were missed, the controller also records the warning event `TooManyMissedTimes`. It still starts the most recent run. With `startingDeadlineSeconds` set, only the times inside that window are counted.

> [!warning] Unsuspending can start a Job immediately
> Times that pass while `suspend: true` is set count as missed. If you resume a CronJob without a `startingDeadlineSeconds`, the most recent missed run starts at once, perhaps in the middle of the day. A deadline prevents this.

### Names, history and duplicates

The Job's name is `<CronJob name>-<number>`, where the number is the scheduled time in minutes since 1970. The run for 2027-03-01 02:00 UTC is called `<name>-30064440`. The name works as a lock: a second attempt to create the Job for the same time fails, because the name is taken. This prevents most duplicates. Since the controller adds up to 11 characters, a CronJob's name may have at most 52.

Each Job also has the annotation `batch.kubernetes.io/cronjob-scheduled-timestamp` with the scheduled time (stable since v1.32). A program that works on "yesterday" should use this time and not the current clock. Otherwise a run that starts late works on the wrong day. The annotation is on the Job, so the program has to read it through the API.

The history limits decide how many finished Jobs remain. `0` keeps none. With the default of 1 failed Job, a second failure removes the evidence of the first. If the Job template also sets `ttlSecondsAfterFinished`, whichever limit is reached first removes the Job.

### Running it now

```bash
kubectl -n shop create job backup-manual-1 --from=cronjob/nightly-backup
```

This copies the job template and sets the annotation `cronjob.kubernetes.io/instantiate: manual`. The new Job is owned by the CronJob, so the history limits apply to it, and deleting the CronJob deletes it too. But the CronJob does not list it in `status.active`. The controller reports it with the event `UnexpectedJob`, and `Forbid` does not wait for it. Do not start a manual run shortly before a scheduled one if the two must not overlap.

## Idempotency

The documentation is direct about this. For a CronJob, two Jobs might be created for one time, or none. For a Job with one completion, the program may sometimes be started twice. The reasons are the ones that any distributed system has: a node may be cut off but still working, or a Pod may finish its work and fail before it can report it.

Common ways to make work safe to repeat (my summary):

- **Name the unit of work.** Use the date, the index or an order number as a key, and write the result under that key. A second run overwrites the same result.
- **Write, then rename.** Create the output under a temporary name and rename it at the end. A half-written file is never taken for a result.
- **Check first.** Skip the work if a completed result exists.
- **Use the database.** Put the work and its "done" marker in one transaction, or use a unique constraint.
- **Take a lock with an expiry** if two runs must not overlap, and let the storage check it. `Forbid` and `podReplacementPolicy: Failed` lower the risk, but they are not a lock.

## Worked examples

> [!info] Illustrative
> All examples are derived from the documentation and from the v1.38.0 source. Nothing was run on a cluster. Times leave out scheduling, image pulls and the one-second batching of the controller, unless stated.

### Example 1: five completions, two at a time

`completions: 5`, `parallelism: 2`, `restartPolicy: Never`. Each Pod takes 60 s, and the second Pod fails at its end.

```mermaid
sequenceDiagram
  participant J as Job controller
  participant A as API server
  participant K as kubelet
  J->>A: "POST Pods a and b, with the tracking finalizer"
  A-->>K: "Pods bound to nodes by the scheduler"
  K->>A: "PATCH status: a Succeeded, b Failed"
  J->>A: "PUT Job status: UIDs in uncountedTerminatedPods"
  J->>A: "PATCH a and b: remove the finalizer"
  J->>A: "PUT Job status: succeeded 1, failed 1"
  J->>A: "POST two Pods, after a possible delay"
```

1. At 0 s, the wanted number is min(2, 5 - 0) = 2. Pods a and b start.
2. At 60 s, a has succeeded and b has failed. The wanted number is min(2, 5 - 1) = 2, and none is active. If the failure is newer than the last success, the delay is 10 s. If b failed before a succeeded, there is no delay.
3. At about 70 s, c and d start. At 130 s both have succeeded, so 3 are done. The wanted number is min(2, 2) = 2. Pods e and f start.
4. At 190 s both have succeeded. The controller sets `SuccessCriteriaMet`, and, since no Pod is left, `Complete`.

The final status has `succeeded: 5` and `failed: 1`. Six Pods were created.

### Example 2: how long until a broken Job gives up?

The delay after n failures in a row is min(10 s × 2^(n-1), 600 s).

**One Pod at a time**, `backoffLimit: 6`, and the program crashes after 5 s:

| Failed Pods | Time of the failure | Delay that follows |
|---|---|---|
| 1 | 5 s | 10 s |
| 2 | 20 s | 20 s |
| 3 | 45 s | 40 s |
| 4 | 90 s | 80 s |
| 5 | 175 s | 160 s |
| 6 | 340 s | 320 s |
| 7 | 665 s | none, the Job fails |

A wrong password therefore takes about 11 minutes to become a failed Job. With `backoffLimit: 2` it takes 45 seconds.

**Two Pods at a time**, 30 s each: they fail in pairs, so the count goes 2, 4, 6, 8, with delays of 20, 80 and 320 s. The Job fails after 4 × 30 + 420 = 540 s. The documentation gives "at least 9 minutes" for the same case.

**`OnFailure`**, one Pod, a crash after 5 s, `backoffLimit: 6`: the kubelet waits 0, 10, 20, 40, 80 and 160 s before restarts 1 to 6. Restart 6 begins at 6 × 5 + 310 = 340 s. In v1.38.0 the controller ends the Job when it sees the sum of restarts reach 6, so this last try is cut short.

### Example 3: limits per index

An Indexed Job has 10 completions, a parallelism of 3 and `backoffLimitPerIndex: 1`. All even indexes fail always. This is the example from the documentation.

- Each even index runs twice, once and with one retry. That makes 5 × 2 = 10 failed Pods.
- Each odd index runs once, which makes 5 succeeded Pods.
- The final status is `succeeded: 5`, `failed: 10`, `completedIndexes: 1,3,5,7,9` and `failedIndexes: 0,2,4,6,8`. The Job is `Failed` with the reason `FailedIndexes`.
- With `maxFailedIndexes: 5` the result is the same, because 5 is not more than 5. With `maxFailedIndexes: 2`, the Job stops when the third index has failed.
- With only `backoffLimit: 6` instead, the whole Job would end at the seventh failed Pod, and some odd indexes might never have run.

### Example 4: a node drain and backoffLimit 0

A migration must not be retried after a real failure, so it has `backoffLimit: 0`. An administrator drains its node while it runs.

**Without a pod failure policy:** the eviction sets a deletion timestamp. The Pod counts as failed immediately. 1 is more than 0, so the Job fails with `BackoffLimitExceeded`, although the program had no error.

**With the rule `Ignore` on `DisruptionTarget`:** the program ends with a non-zero code after the stop signal, or is killed, and the Pod gets the phase `Failed`. Only then does the controller act. It finds the condition `DisruptionTarget` with the reason `EvictionByEvictionAPI`, does not count the failure, and creates a new Pod. `status.failed` stays 0. A crash with exit code 1 would still end the Job at once.

The migration now starts a second time after the drain. This is only safe if it is idempotent.

### Example 5: a run that is longer than its interval

The schedule is `*/5 * * * *`, and each run takes 7 minutes. The first one starts at 00:00.

| Setting | Runs start at | What happens |
|---|---|---|
| `Allow` | 00:00, 00:05, 00:10, 00:15 | Two runs overlap for 2 minutes in each interval |
| `Forbid` | 00:00, 00:07, 00:14, 00:21 | At 00:07 the run for 00:05 is caught up, at 00:14 the one for 00:10, and at 00:21 the one for 00:20. The time 00:15 is lost. |
| `Forbid`, `startingDeadlineSeconds: 60` | 00:00, 00:10, 00:20 | At 00:07 the time 00:05 is 120 s ago, which is too late. The next run is at 00:10. |
| `Replace` | 00:00, 00:05, 00:10, 00:15 | Each run is killed after 5 minutes. None ever completes. |

The second row explains the common complaint that "Forbid" Jobs start at odd times.

### Example 6: the hour that is missing, and the hour that comes twice

`timeZone: "Europe/Berlin"`, in 2027. I applied the library's rules to the calendar with a small script.

| Schedule | Night of 28 March (02:00 becomes 03:00) | Night of 31 October (03:00 becomes 02:00) |
|---|---|---|
| `30 2 * * *` | **No run.** 02:30 does not exist. | **Two runs**, at 00:30 and 01:30 UTC. Both are 02:30 local time. |
| `0 3 * * *` | One run, at 01:00 UTC | One run, at 02:00 UTC |

The two runs in October are an hour apart and have different Job names, so nothing stops the second one.

## Good practice

- **Make the work idempotent.** Documented. To test it, run the same Job twice and compare the results.
- **Set `activeDeadlineSeconds` on every Job.** Rule of thumb: nothing else ends a program that hangs, and with `Forbid` one hanging run blocks all later ones. Start with several times the normal duration. To test it, let a run sleep and watch it end.
- **Always set `timeZone`, and prefer `Etc/UTC`.** Rule of thumb: the default depends on the control plane, and UTC has no daylight saving time.
- **Set `startingDeadlineSeconds` on purpose.** Rule of thumb: ask how late the run is still useful. To test it, suspend the CronJob over a scheduled time and resume it.
- **Ignore disruptions with a pod failure policy.** Documented as a use case. It matters most for long Jobs and on nodes that come and go, such as spot instances.
- **Give permanent errors their own exit code**, and map it to `FailJob` or `FailIndex`. Documented as a use case. It saves the long retry series of example 2.
- **Set `ttlSecondsAfterFinished` on Jobs that no CronJob owns.** Documented as a recommendation.
- **Choose `backoffLimit` for the size of the Job.** Rule of thumb: 6 is generous for one Pod and tiny for a thousand. Use limits per index for large Indexed Jobs.
- **Spread the schedules.** Rule of thumb: many CronJobs at `0 * * * *` create their Pods in the same second. Choose different minutes. To check, list all schedules in the cluster and count the most frequent one.
- **Limit the number of Jobs in a namespace** with a ResourceQuota on `count/jobs.batch`. The documentation names it as a protection against a badly configured CronJob ([[08 - Resource Requests, Limits and Quality of Service]]).
- **Alert on the result, not only on failures.** Rule of thumb: a CronJob that no longer runs produces no failed Job. Watch the age of `status.lastSuccessfulTime`.
- **Handle `SIGTERM`**, save progress if you can, and exit with a non-zero code if the work is not complete. Suspension, `Replace`, deadlines and drains all use this signal ([[11 - Designing Applications for Kubernetes]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The Job never completes, and the main program is done | A helper container is still running | Make it a native sidecar |
| The Job never completes, and its Pod is `Pending` | It cannot be scheduled, or the image cannot be pulled. This is not a failure, so it is never retried or counted. | Fix the cause. Set a deadline. |
| `SuccessCriteriaMet` but not `Complete` | A Pod is still `Terminating`, often on a dead node | Bring the node back, or remove it properly ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]) |
| `BackoffLimitExceeded`, but the program has no error | Evictions or preemptions were counted | Pod failure policy with `Ignore` on `DisruptionTarget` |
| `BackoffLimitExceeded` and no Pod to read logs from | `restartPolicy: OnFailure`: the Pod was deleted with the Job's failure | Use `Never`, or collect the logs centrally |
| A large Job fails when nearly done | One shared `backoffLimit` | `backoffLimitPerIndex` |
| `field is immutable` when applying a Job | The Pod template changed | New name, or delete the old Job first |
| Two Pods for one index | The old one is still terminating | `podReplacementPolicy: Failed`, and idempotent work |
| The Job is `Complete`, but part of the work is missing | A drained Pod exited with 0 after `SIGTERM`, together with `podReplacementPolicy: Failed` | Exit with a non-zero code when interrupted |
| A queue Job ends with work left | One worker exited with 0 too early | Exit with 0 only when the queue is empty |
| No Pods, no events, no status | `managedBy` names a controller that is not installed | Install it, or create the Job without the field |
| The CronJob creates nothing, `ACTIVE` is 1 | `Forbid`, and an old run hangs | Delete the hanging Job. Set a deadline. |
| The CronJob runs an hour early or late | No `timeZone`, or daylight saving time | Set `timeZone` |
| A run starts right after you resume the CronJob | A missed time was caught up | Set `startingDeadlineSeconds` |
| Pods keep running after their Job was deleted | An API client deleted the Job without a propagation policy | Delete the Pods. Set the policy in the client. |

## Debugging

### Go from the top down

```bash
kubectl -n shop get cronjob nightly-backup
kubectl -n shop get jobs
kubectl -n shop describe job <job>
kubectl -n shop get pods -l batch.kubernetes.io/job-name=<job>
kubectl -n shop logs -l batch.kubernetes.io/job-name=<job> --prefix
kubectl -n shop get job <job> -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.reason}{"\t"}{.message}{"\n"}{end}'
```

```mermaid
flowchart TD
  A{"Does the Job exist?"} -- "no" --> B["Events of the CronJob; suspend, timeZone, status.active, lastScheduleTime"]
  A -- "yes" --> C{"Does it have Pods?"}
  C -- "no" --> D["Events of the Job: FailedCreate; suspend; managedBy; retry delay"]
  C -- "yes" --> E{"State of the Pods?"}
  E -- "Pending" --> F["Scheduling or image problem"]
  E -- "Failed" --> G["Exit code, log, condition DisruptionTarget"]
  E -- "Running" --> H["Hanging program, or a helper container"]
  E -- "Terminating" --> I["Grace period, dead node or finalizer"]
  E -- "Succeeded" --> J["Compare succeeded with completions"]
```

In a pause between retries, a Job has no active Pod and no event explains it. Calculate the delay from `status.failed` before you look for another fault.

`kubectl wait --for=condition=complete job/<job>` does not return when the Job *fails*. It waits until its own timeout. In scripts, watch for `failed` as well, or poll the conditions.

### Events to know

| Object | Reason | Meaning |
|---|---|---|
| Job | `SuccessfulCreate`, `SuccessfulDelete` | A Pod was created or deleted |
| Job | `FailedCreate` | The API server refused the Pod: quota, admission or permissions |
| Job | `Completed` | Success |
| Job | `BackoffLimitExceeded`, `DeadlineExceeded` and the other reasons above | Failure |
| Job | `Suspended`, `Resumed` | `suspend` was changed |
| CronJob | `SuccessfulCreate`, `SawCompletedJob` | A run was started, or ended |
| CronJob | `JobAlreadyActive` | `Forbid` held a run back |
| CronJob | `TooManyMissedTimes` | More than 100 missed times |
| CronJob | `UnknownTimeZone` | The time zone name is not known. No runs start. |
| CronJob | `UnexpectedJob` | A Job that belongs to the CronJob but is not in its list, such as a manual one |

Events are deleted after a while ([[03 - Events, Audit Logs and Tracing]]). For the time of the last runs, read `status.lastScheduleTime` and `status.lastSuccessfulTime`.

### Metrics

These come from `kube-controller-manager`.

| Metric | Use |
|---|---|
| `job_controller_jobs_finished_total` | Finished Jobs, by `result` and `reason` |
| `job_controller_job_pods_finished_total` | Pods that were counted, by `result` |
| `job_controller_pod_failures_handled_by_failure_policy_total` | How often each policy action matched |
| `cronjob_controller_job_creation_skew_duration_seconds` | Time between the scheduled time and the creation of the Job. High values mean that the controller is behind. |

If the controllers cannot keep up with very many Jobs, the flags `--concurrent-job-syncs` and `--concurrent-cron-job-syncs` raise the number of workers. Both default to 5.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| When the retry budget is used up | "Jobs": the Job fails if either count *reaches* `backoffLimit`. The same page also says that the number of failures must have *exceeded* it. | Failed Pods must exceed the limit. With `OnFailure`, the sum of restarts only has to reach it, and with a limit of 0 the first restart is enough (`pkg/controller/job/job_controller.go`, `syncJob` and `pastBackoffLimitOnFailure`). | With `Never` you get all retries. With `OnFailure` the last one is cut short. |
| Replacement with a pod failure policy | "Jobs", section on failures: a replacement is created as soon as the termination becomes apparent. The section on the policy says that it is created only when the Pod is `Failed`. | The second statement is right: the default becomes `Failed` and nothing else is allowed (`pkg/apis/batch/v1/defaults.go`, `pkg/apis/batch/validation/validation.go`). | Expect slower replacement with a policy. |
| How often CronJobs are checked | "CronJob": every 10 seconds, so a `startingDeadlineSeconds` below 10 may prevent all runs. | The controller sets a timer for each CronJob, 100 ms after the next scheduled time (`pkg/controller/cronjob/cronjob_controllerv2.go`). | Small values can work, but a busy or restarting controller misses them. Follow the documentation. |
| Catching up inside the deadline | "CronJob": every minute, a deadline of 200 s, controller back at 10:21:00: the Job starts at 10:22:00, with 3 missed times. | The run for 10:21 is already due and starts at once. The times 10:18 to 10:21 are 4 (`pkg/controller/cronjob/utils.go`, `mostRecentScheduleTime`). | A catch-up run can start as soon as the controller is back. |
| Runs that missed the deadline | "CronJob": they are treated as failed Jobs. | No Job is created, so nothing appears in the failed history (`syncCronJob`). As I read the code, times outside the window are left out before the check that would record `MissSchedule`, so do not expect that event either. | A dropped run is silent. Monitor `lastSuccessfulTime`. |
| Annotation with the scheduled time | "Well-Known Labels, Annotations and Taints": used on Jobs *and Pods* controlled by CronJobs. | The controller sets it on the Job only (`pkg/controller/cronjob/utils.go`, `getJobFromTemplate2`). | The downward API cannot give the scheduled time to the program. |
| Feature gates | "Jobs" says that `PodIndexLabel` must be enabled, and that `JobManagedBy` and `JobPodReplacementPolicy` control when final conditions are set. | These gates no longer exist (`pkg/features/kube_features.go`). The features are always on. | Do not set them. An unknown gate stops the component from starting. |

## Checklist

- [ ] Running the work twice gives the same result.
- [ ] `restartPolicy` was chosen on purpose, and the logs of failed tries can still be read.
- [ ] `backoffLimit`, or the limit per index, fits the number of Pods.
- [ ] A Job deadline exists, and it is on the Job and not on the Pod by accident.
- [ ] Disruptions are not counted as failures, where that matters.
- [ ] Permanent errors have an exit code that ends the Job at once.
- [ ] Helpers are native sidecars.
- [ ] Finished Jobs are cleaned up, by TTL or by history limits.
- [ ] The CronJob sets `timeZone`, `concurrencyPolicy` and `startingDeadlineSeconds`.
- [ ] No schedule lies in an hour that daylight saving time skips or repeats.
- [ ] Somebody is alerted when the last success is too old.
- [ ] API clients delete Jobs with a propagation policy.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the backoff.** Goal: feel how long a broken Job takes to give up. Run a Job whose program always fails, once with `Never` and once with `OnFailure`. Observe the times between the tries, the number of Pods, and what is left to read after the Job has failed.
2. **Drain without damage.** Goal: see the difference that a pod failure policy makes. Run a long Job with `backoffLimit: 0` and drain its node, first without and then with an `Ignore` rule. Observe `status.failed` and the Pod's conditions.
3. **Overtake yourself.** Goal: understand the concurrency policies. Create a CronJob that runs every minute and works for 90 seconds. Try all three policies. Observe the start times and `status.active`, and explain each start time.
4. **Lose an index.** Goal: read the status of an Indexed Job. Run 10 indexes of which two always fail, with a limit per index. Predict `completedIndexes`, `failedIndexes`, `succeeded` and `failed` before you look.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Jobs: `/docs/concepts/workloads/controllers/job/`
- CronJob: `/docs/concepts/workloads/controllers/cron-jobs/`
- Automatic Cleanup for Finished Jobs: `/docs/concepts/workloads/controllers/ttlafterfinished/`
- Handling retriable and non-retriable pod failures with Pod failure policy: `/docs/tasks/job/pod-failure-policy/`
- Indexed Job for Parallel Processing with Static Work Assignment: `/docs/tasks/job/indexed-parallel-processing-static/`
- Job with Pod-to-Pod Communication: `/docs/tasks/job/job-with-pod-to-pod-communication/`
- Disruptions (pod disruption conditions): `/docs/concepts/workloads/pods/disruptions/`
- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`

Kubernetes Enhancement Proposals:

- KEP-19 CronJobs, KEP-2214 Indexed Job, KEP-2232 Suspend Job, KEP-2307 Job tracking without lingering Pods, KEP-592 TTL After Finished, KEP-3140 TimeZone support in CronJob
- KEP-3329 Retriable and non-retriable Pod failures for Jobs, KEP-3715 Elastic Indexed Job, KEP-3850 Backoff Limits Per Index For Indexed Jobs, KEP-3939 Allow Replacement of Pods in a Job when fully terminating, KEP-3998 Job success/completion policy
- KEP-4026 Add job creation timestamp to job annotations, KEP-4368 Job API managed-by label, KEP-4443 More granular Job failure reasons for PodFailurePolicyRule, KEP-5440 Mutable Pod Resources for Suspended Jobs, KEP-5547 Integrate Workload APIs with Job Controller

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/batch/v1/types.go`, `pkg/apis/batch/v1/defaults.go`, `pkg/apis/batch/validation/validation.go`
- `pkg/registry/batch/job/strategy.go` (generated selector, default deletion policy, changes to suspended Jobs)
- `pkg/controller/job/job_controller.go`, `backoff_utils.go`, `indexed_job_utils.go`, `pod_failure_policy.go`, `success_policy.go`, `metrics/metrics.go`
- `pkg/controller/cronjob/cronjob_controllerv2.go`, `utils.go`, `injection.go`, `metrics/metrics.go`
- `pkg/controller/ttlafterfinished/ttlafterfinished_controller.go`, `pkg/controller/podgc/gc_controller.go`
- `vendor/github.com/robfig/cron/v3/parser.go` and `spec.go` (schedule syntax, the library at v3.0.1)
- `staging/src/k8s.io/kubectl/pkg/cmd/create/create_job.go`, `staging/src/k8s.io/kubectl/pkg/cmd/apply/apply.go`, `pkg/printers/internalversion/printers.go`
- `pkg/features/kube_features.go` and `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A Job has `completions: 8`, `parallelism: 3`, and 6 Pods have succeeded. How many Pods should be active, and why?
2. Why does a Job put a finalizer on its Pods, when a ReplicaSet does not?
3. A Job with 500 completions and default settings fails after 480 successes. No program had a bug. What probably happened, and which two settings help?
4. A Job's status shows `SuccessCriteriaMet`, but `kubectl wait --for=condition=complete` does not return. What do you look for?
5. A CronJob with `concurrencyPolicy: Forbid` and the schedule `0 * * * *` normally takes 10 minutes. One run took 70 minutes. When does the next one start, with and without `startingDeadlineSeconds: 300`?
6. What does `0 6 1 * 1` mean?
7. You set `backoffLimit: 0` and `restartPolicy: Never`. Is it now certain that the program runs at most once?
8. A program hangs and never exits. Which of `backoffLimit`, `activeDeadlineSeconds` and `ttlSecondsAfterFinished` ends it?

> [!success]- Answers
> 1. Two. The controller wants min(3, 8 - 6) Pods, because it never runs more Pods than there are completions left.
> 2. A ReplicaSet counts Pods that exist, and can recount at any time. A Job counts Pods that have finished, and these may be deleted. The finalizer keeps each one until it is recorded in the Job's status.
> 3. More than 6 Pods were evicted, preempted or lost with their nodes, and each one was counted. A pod failure policy with `Ignore` on `DisruptionTarget` stops the counting. A higher `backoffLimit`, or `backoffLimitPerIndex` for an Indexed Job, enlarges the budget.
> 4. A Pod of the Job that is still `Terminating`: a long grace period, or a node that is down. The final condition is set only after all Pods have ended.
> 5. If the long run started at 01:00, it ends at 02:10. Without a deadline, the missed run for 02:00 starts at about 02:10. With 300 seconds, 02:00 is too long ago, and the next run starts at 03:00.
> 6. At 06:00 on the first day of every month, and also at 06:00 on every Monday. Two restricted day fields are combined with "or".
> 7. No. The documentation says that the same program may sometimes be started twice. Only idempotent work, or a lock that the storage enforces, is safe.
> 8. Only `activeDeadlineSeconds`. `backoffLimit` counts failures, and a hanging program does not fail. The TTL starts only when the Job has finished.

**Next:** [[08 - Resource Requests, Limits and Quality of Service]]
