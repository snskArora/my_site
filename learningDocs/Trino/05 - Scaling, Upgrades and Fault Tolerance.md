#trino #kubernetes #performance

# Scaling, Upgrades and Fault Tolerance

> [!abstract] What you will learn
> - What the chart's two worker autoscalers do, and which signals can mislead them.
> - How a worker shuts down step by step, and how to calculate its grace periods.
> - Why a rolling update cannot keep a cluster working across Trino versions.
> - What a coordinator restart breaks, and why its Deployment strategy matters.
> - Why the default graceful shutdown does not fit a Spot interruption notice.
> - How `QUERY` and `TASK` retries differ, and what changes when `TASK` is on.
> - How to size the S3 exchange, and which connectors can write when retries are on.

This file covers Trino 484 and Helm chart 1.45.0. It uses the terms from [[01 - How Trino Works]]. The complete deployment is in [[04 - Deploying Trino on EKS]]. Trino Gateway and blue-green upgrades are in [[07 - Workload Management and Multiple Clusters]].

## Summary

- **Scaling out helps new work most.** Scaling in removes workers that may still be running tasks. By default, losing a task that is still needed fails its query.
- **Graceful shutdown always waits two grace periods**, even on an idle worker. At the default of 2 minutes each, that is at least 4 minutes, plus task time and shutdown time.
- **The chart has graceful shutdown off and gives worker pods 30 seconds.** Turning it on also means raising `worker.terminationGracePeriodSeconds`. The chart only checks for twice the grace period, which leaves no time for tasks.
- **Different Trino versions can't work together.** The coordinator marks workers on another version `INVALID`. A version upgrade in place is an outage, even if Kubernetes reports a healthy rollout.
- **The chart runs one coordinator.** When it stops, its running queries are lost. Retries don't protect against this.
- **Spot gives at most about 2 minutes, not a guaranteed 2 minutes.** Use Spot workers only for work that can survive sudden worker loss, such as suitable `TASK` workloads. Keep the coordinator on On-Demand capacity.
- **`QUERY` repeats the query's distributed work. `TASK` repeats individual tasks** and needs an exchange manager. Both limit which connectors can write.
- **Under `TASK`, the normal per-query memory limits are not enforced.** Scheduling reserves estimated memory for each task instead.

## Choosing a scaling approach

Separate three decisions: how many worker pods you want, whether there are Kubernetes nodes for them, and whether Trino can use the new workers. An autoscaler for pods makes the first decision. A node autoscaler such as Karpenter (which creates and removes Kubernetes nodes) makes the second. Trino makes the third when it sees an `ACTIVE` worker.

| Approach | Good fit | Main problem |
|---|---|---|
| Fixed worker count | Steady or latency-sensitive work | You pay for idle capacity. |
| Scheduled changes | Predictable busy times | Unexpected load is not covered. |
| CPU-based HPA | CPU-heavy work that lasts longer than worker startup | Queries waiting on S3, memory or a queue may use little CPU. |
| KEDA with query metrics | Queued work, or a cluster that can scale to zero | Bad triggers can remove workers during a query. |

**HPA** (Horizontal Pod Autoscaler) is the Kubernetes feature that changes a pod count based on metrics. **KEDA** (Kubernetes Event-driven Autoscaling) adds more metric sources. It handles scaling between zero and one, and it creates an HPA to scale from one upwards.

### What scaling out can do

A new pod needs a Kubernetes node, its image, a started JVM (Java Virtual Machine, which runs Trino) and registration with the coordinator. New queries can use it once it is `ACTIVE` and the scheduler's node list has refreshed. In the default mode, existing hash stages don't gain workers, and assigned splits don't move. Leaf scans can often use it. See [[01 - How Trino Works]].

Under `TASK`, tasks that don't have a worker yet can use new workers, which makes scaling out more useful during long queries. Running tasks don't move.

**Rule of thumb:** autoscale when the busy period is much longer than the time from scaling decision to `ACTIVE` worker. Otherwise, keep spare workers or scale on a schedule. Test this by measuring each startup step and comparing query times with a fixed worker count.

### HPA in the chart

| Helm value | Default | When to change it | Risk |
|---|---|---|---|
| `server.autoscaling.enabled` | `false` | To scale workers on CPU or memory. | The default shutdown settings are unsafe for running queries. |
| `server.workers` | `2` | With HPA, this becomes **`minReplicas`**. Set it to your normal minimum. | Too low causes slow starts and small clusters. |
| `server.autoscaling.maxReplicas` | `5` | Match it to your subnet, node, quota and data source limits. | Too high can overload the coordinator or a source, and cost more. |
| `server.autoscaling.targetCPUUtilizationPercentage` | `50` | Set it from load tests. It is a percentage of the **CPU request**. | A wrong request gives a wrong scaling signal. |
| `server.autoscaling.targetMemoryUtilizationPercentage` | `80` | Set it to `""` to remove this metric. **Rule of thumb:** do so for Trino, because the JVM can keep heap memory after queries finish. To test it, compare pod memory with Trino's memory pool before, during and after load. | Memory can keep replicas high, or add workers that don't relieve the busy node. Without this metric, you need separate memory alerts. |
| `server.autoscaling.behavior` | `{}` | Set scale-in limits to suit your shutdown time. | Kubernetes defaults can remove many workers at once. |

Kubernetes HPA also works as follows (**Documented**):

- The basic formula is `desired = ceil(current replicas × current metric / target metric)`. The default tolerance is 10%. With several metrics, the **largest** result wins.
- If a container is missing the relevant resource request, pod utilization is undefined, and HPA takes no action for that metric. The chart's worker `resources` is empty by default, so set requests. This includes any sidecar (an extra container in the pod), because pod resource metrics cover all its containers.
- Resource metrics need a metrics API, which is usually provided by Metrics Server.
- By default, scale-in uses a 300-second stabilization window and can then remove up to 100% of replicas in 15 seconds, down to the minimum. Scale-out has no stabilization window. It can add 4 pods or 100% of current replicas every 15 seconds, whichever is larger.
- A stabilization window reduces rapid changes. **It doesn't wait for queries to finish.**

When the chart creates an HPA or KEDA object, it leaves out the Deployment's `replicas` field, so a Helm upgrade doesn't set the count. The two autoscalers can't both be enabled.

### KEDA in the chart

| Helm value | Default | When to change it | Risk |
|---|---|---|---|
| `server.keda.enabled` | `false` | To scale on external metrics. Install KEDA and its resource definitions first. | It can't be used together with `server.autoscaling`. |
| `server.keda.minReplicaCount` | `0` | Set it above zero to avoid a cold start. This value, not `server.workers`, sets the minimum. | Zero means the first query waits for a whole worker startup. |
| `server.keda.maxReplicaCount` | `5` | Match it to the limits you checked for HPA. | Same as HPA. KEDA's own default is 100, but the chart sets 5. |
| `server.keda.pollingInterval` | `30` seconds | Shorten it if finding the first query takes too much of your startup time. | More load on the metrics system. |
| `server.keda.cooldownPeriod` | `300` seconds | Increase it to wait longer before scaling **to zero**. | It doesn't control scaling from many workers to fewer. Use HPA behavior for that. |
| `server.keda.initialCooldownPeriod` | `0` seconds | Set it to delay the cooldown after the object is first created. | Too long keeps idle capacity. |
| `server.keda.fallback` | `{}` | Set a safe replica count for metric failures. KEDA supports it for `Value` and `AverageValue` triggers, but not for CPU or memory triggers. | Too low a count removes workers during a metrics outage. |
| `server.keda.advanced` | `{}` | Put HPA scale-in behavior here. | Default HPA scale-in still applies if you leave it out. |
| `server.keda.triggers` | `[]` | You need at least one. Rendering fails if the list is empty. | Wrong or missing metrics cause wrong scaling. |

> [!danger] `RequiredWorkers` alone can remove workers from a running query
> The chart's commented example uses `trino_execution_name_ClusterSizeMonitor_RequiredWorkers`. In the code, this is the largest worker requirement among **queries that are still waiting for workers**. Once enough workers have joined, it returns to `0`, even though the query is now running. Used alone, it can wake a cluster, but it can't keep it up. Add a signal for running work, such as `trino_execution_name_QueryManager_RunningQueries`.

**Documented:** `RunningQueries` counts active queries that are executing or queued.

> [!warning] `RunningQueries` can miss active queries
> The code counts only queries in the `RUNNING` state. It misses states such as `QUEUED`, `PLANNING`, `STARTING` and `FINISHING`. If KEDA relies on this metric, **it can remove workers that a query still needs, and the query can fail**. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

The code also has a separate `QueuedQueries` metric. Other states can still fall into gaps between these metrics. Stabilization helps to cover short gaps. **Queued queries don't always mean you need more workers:** a resource group may be limiting concurrency on purpose.

The metric type also matters. KEDA's default is `AverageValue`. Its documentation says `Value` doesn't average the metric across replicas, so the HPA formula multiplies by the current replica count.

- With `AverageValue`, a total of 5 and a target of 1 asks for 5 workers.
- With `Value`, the same total asks for `3 × 5 / 1 = 15` workers when 3 are running, up to your maximum.

**Rule of thumb:** use `AverageValue` with a target of 1 when the metric is already a worker count. The chart example uses `Value`, so it can overshoot as workers arrive. To test this, replay the metric with several replica counts and compare the HPA's desired count.

A Prometheus query that returns nothing is not the same as zero. Check how your trigger handles missing data. Don't use fallback to hide a broken query.

## Removing a worker safely

### Which worker is removed

For ordinary scale-in, the Kubernetes ReplicaSet controller (which keeps the right number of matching pods running) chooses a pod. It doesn't look at Trino tasks. Its general order removes pending pods first, followed by the pods with the lowest `controller.kubernetes.io/pod-deletion-cost`. It then considers pods on nodes with more replicas, and after that newer pods. With one worker per Kubernetes node, the node rule often doesn't separate them. **A newer worker isn't necessarily an idle one.**

### Worker states

| State | Set by | Meaning |
|---|---|---|
| `ACTIVE` | Worker | Can receive new work. |
| `SHUTTING_DOWN` | Shutdown request | Waits, finishes tasks, waits again and exits. It can't go back to another state. |
| `DRAINING` (code only) | Drain request | Waits, finishes tasks and waits again, but doesn't exit. It can return to `ACTIVE`. |
| `DRAINED` (code only) | Worker, when draining is finished | Still running and ready to be stopped. It can return to `ACTIVE`. |
| `INACTIVE` | Coordinator | A health check failed for a reason other than a connection failure. |
| `INVALID` | Coordinator | The environment or Trino version is different. |
| `GONE` | Coordinator | The connection could not be made. |

`SHUTTING_DOWN` after `DRAINED` goes straight to stopping the server. From `DRAINING`, it starts the **full** shutdown wait again. Coordinators reject both shutdown and draining requests. The graceful shutdown documentation only describes `SHUTTING_DOWN`. `DRAINING` and `DRAINED` come from the code, so test any tool you build that uses them. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### The full shutdown sequence

```mermaid
sequenceDiagram
  participant K as "Kubernetes"
  participant H as "preStop hook"
  participant W as "Worker"
  participant C as "Coordinator"
  K->>H: "Pod deletion starts the termination clock"
  H->>W: "PUT SHUTTING_DOWN to /v1/info/state"
  C->>W: "Checks state and stops choosing the worker"
  W->>W: "First grace period"
  W->>W: "Wait until all tasks are done"
  W->>W: "Second grace period"
  W->>W: "Stop services for up to 30 seconds, then exit"
  W-->>H: "Process 1 exits, so the hook can end"
```

1. Kubernetes starts the pod's termination clock **before** it runs the `preStop` hook (a command that runs before the stop signal).
2. The chart's hook asks the worker to shut down. It then waits for process 1 to exit.
3. The worker changes state and waits for the first `shutdown.grace-period`. This gives the coordinator time to see the new state. The coordinator starts checks every 5 seconds, and the default uniform scheduler can reuse its node list for up to 5 seconds. A slow request can add to this, so 10 seconds is **not** a guaranteed limit.
4. The worker waits for its active tasks. There is **no time limit** on this step. It checks again for tasks before moving on. A task can stay active until its output has been read, so a slow consumer or client can delay shutdown.
5. The worker waits for the second grace period, so the coordinator can see the final task states. It waits both times even if it has no tasks.
6. It gives its internal services up to 30 seconds to stop, and then asks the JVM to exit. This 30 seconds doesn't strictly limit the whole exit.
7. If the pod's time runs out first, Kubernetes forces it to stop. If `preStop` is still running at that point, Kubernetes allows a single extra 2 seconds. That isn't enough time to finish queries.

If Trino receives a normal stop signal (`SIGTERM`) without the hook, this process doesn't run. Airlift's shutdown handler stops Trino's services, and the task manager fails unfinished tasks with `SERVER_SHUTTING_DOWN`. Airlift is the Java server library that Trino uses.

### Calculate the pod's termination time

Use this formula:

`T_pod ≥ D_hook + (2 × G) + T_tasks + T_stop + margin`

- `D_hook` is the time before Trino accepts the shutdown request.
- `G` is `shutdown.grace-period`.
- `T_tasks` is the longest time you will wait for tasks **after the first grace period**.
- `T_stop` covers stopping services. Allow at least 30 seconds, and add margin for the JVM to exit.

| Helm value or property | Default | When to change it | Risk |
|---|---|---|---|
| `worker.gracefulShutdown.enabled` | `false` | Turn it on for planned worker removal in clusters that don't use `TASK` retries. | Long waits use capacity. It doesn't protect against crashes. |
| `worker.gracefulShutdown.gracePeriodSeconds` | `120` | **Rule of thumb:** keep 120 for normal scale-in. Only lower it after testing how long the coordinator takes to see state changes under heavy load. | If it is too short, the coordinator can assign work late or miss a final task state. |
| `shutdown.grace-period` | `2m` in Trino | The chart sets this from the value above when graceful shutdown is on. Don't also set it yourself. | Duplicate or conflicting settings. |
| `worker.terminationGracePeriodSeconds` | `30` | Use the formula above and your longest acceptable task wait. | Too short kills tasks. Too long delays rollouts and node removal. |
| `worker.gracefulShutdown.user` | `admin` | Use a separate user that only needs this access. | It needs permission to write system information. |
| `worker.lifecycle` | `{}` | Only use it if you need your own hook. | Rendering fails if it is combined with chart-managed graceful shutdown. You then have to configure everything yourself. |

With graceful shutdown enabled, the chart rejects a pod termination time below `2 × gracePeriodSeconds`. It accepts exactly twice the grace period. **That leaves no time for tasks, the hook or stopping the server.** Passing this check doesn't mean your values are safe.

> [!danger] A rejected shutdown request leaves the worker `ACTIVE`
> The chart's `curl` command doesn't use `--fail`. If Trino rejects the request, for example with a 403 response (access denied), the hook carries on and waits for process 1. Until something else stops it, the worker can keep receiving tasks. It can then be killed when its termination time ends. Test for the worker log message `Shutdown requested`, not just for a hook that started. From the code, one possible cause is `management.user` set on workers to a different user than the hook's. See [[12 - Authentication and TLS]].

Trino's `default` access control denies shutdown requests. The chart handles this by adding read and write permission on system information for the shutdown user to the worker's file-based rules. It creates those rules if you have none. If the worker's access control has `type: properties`, rendering fails, because the chart can't merge the rule. This includes shared settings that the worker inherits. Use worker `configmap` rules, or disable the chart's hook and build your own. Trino documentation also lists Ranger and `allow-all` as ways to allow the request. Don't use `allow-all` just to make shutdown work. See [[13 - Authorization, Secrets and AWS Permissions]].

The chart's hook uses plain HTTP on `localhost` and sends a user header without a password. Test it again after you change HTTP, TLS (encryption for network connections), authentication or ports. See [[12 - Authentication and TLS]].

### What a PodDisruptionBudget does

A **PodDisruptionBudget** (PDB) limits how many matching pods can be unavailable because of requests to the Kubernetes Eviction API. Node drains normally use that API. The chart creates a worker PDB only if you set `worker.podDisruptionBudget`.

| Event | Does a PDB limit it? |
|---|---|
| A normal node drain using the Eviction API | Yes |
| HPA or KEDA reducing the Deployment's replica count | **No.** The controller deletes pods directly. |
| A Deployment rolling update | **No.** The Deployment strategy controls it. |
| Someone deleting a pod directly | No |
| Spot reclaiming the instance, or a crash | It can't prevent it. |

A PDB doesn't know about Trino queries. It doesn't extend a pod's termination time either. A PDB that never allows an eviction can block maintenance.

### Node removal has its own limits

Your node tool must allow at least as much time as the pod needs:

- **Karpenter:** the checked v1.15 documentation says graceful consolidation and drift follow disruption budgets and respect blocking PDBs. `karpenter.sh/do-not-disrupt` also blocks normal voluntary disruption. It doesn't prevent forceful methods, such as expiration and interruption. If you set a NodePool `terminationGracePeriod`, it can override both blocking PDBs and that annotation. If a pod's termination time is longer than the node's, **the node's limit wins**. The default `expireAfter` is `720h` (30 days).
- **EKS managed node groups:** node updates respect PDBs. Availability Zone rebalancing and lowering the desired node count do not. AWS says that if eviction takes longer than **15 minutes** in those two cases, the node is terminated anyway. A lifecycle hook on the Auto Scaling group can extend this. Setting a one-hour pod termination time doesn't extend the node's limit by itself.

**Rule of thumb:** put workers on nodes managed separately from short-lived web services, so you can set suitable removal times. Test an idle worker and a busy one through the **same path** as production: HPA scale-in, Karpenter consolidation, or a node group update.

## Upgrades and rollback

### Why a rolling version update doesn't work

When checking a worker, the coordinator compares the environment first and then the exact Trino version. If either is different, the worker becomes `INVALID`. This is true even if the worker is trying to drain, because the check happens before the coordinator uses the worker's reported state. Trino hides `INVALID` workers from normal node lists and gives them no new work.

```mermaid
flowchart TD
  change["Change the image to another Trino version"] --> rolls["Kubernetes updates both Deployments"]
  rolls --> case1["Old coordinator and new workers"]
  rolls --> case2["New coordinator and old workers"]
  case1 --> invalid["Workers on another version are INVALID"]
  case2 --> invalid
  invalid --> few["Too few usable workers until versions match"]
  rolls --> lost["The old coordinator stops"]
  lost --> failed["Its running queries are lost"]
```

The coordinator and workers have separate Deployments. One `helm upgrade` can change both, but Helm doesn't coordinate them for Trino. Kubernetes doesn't check Trino's version rules either:

- The chart's readiness check only looks for a local `/v1/info` response with `starting` set to `false`. A worker can be **Ready in Kubernetes but `INVALID` in Trino**.
- A successful rollout, including one checked with Helm's `--wait` option, doesn't prove that the coordinator can use the workers.
- `maxSurge` and `maxUnavailable` control pod counts, not Trino compatibility. Adding extra pods doesn't make mixed versions work.
- Worker graceful shutdown can't save queries after their coordinator is gone. Any remaining tasks may delay worker shutdown. By default, a task can be treated as abandoned after 2 minutes without contact (`task.client.timeout`).

An update that **doesn't change the Trino version** is different. Workers on the same version can work together, as long as their configuration is also compatible. For example, different `node.environment` values still make a worker `INVALID`. Don't assume that mixed catalog or engine settings are safe. If a change also restarts the coordinator, its queries are still lost.

### Pod template changes also cause restarts

By default, the chart adds checksums of important ConfigMaps (Kubernetes objects that hold configuration) to pod templates. A change to a catalog restarts **both** roles. Changing shared additional configuration can also restart both. Access control changes may not restart pods if you configure a refresh period. File 04 covers the chart's rendering. The main point here is to **check the rendered difference before you treat a change as harmless**.

### Coordinator strategy

The chart always runs **one** coordinator replica. It doesn't set a Deployment strategy by default, so Kubernetes uses `RollingUpdate`. The default 25% surge rounds up to 1 pod, and the default 25% unavailable rounds down to 0. Kubernetes can therefore run **two coordinators at once**.

Both coordinators match the same Service, but they don't share query state. During the overlap, worker announcements and client requests might reach either one. A client may ask the new coordinator about a query that only the old one knows. This is not high availability.

**Rule of thumb:** set `coordinator.deployment.strategy.type: Recreate` if you update in place. It stops the old pod before starting the new one during an upgrade. This avoids the overlap, **but still causes downtime and loses the old coordinator's queries**. To test it, send queries during a non-production rollout and check for overlap, recovery time and client errors. Kubernetes doesn't apply the same guarantee when someone manually deletes a pod.

| Helm value | Default | When to change it | Risk |
|---|---|---|---|
| `coordinator.deployment.strategy` | `{}`, so Kubernetes uses `RollingUpdate` | Use `type: Recreate` for planned updates in place. | Clear downtime instead of two coordinators. |
| `worker.deployment.strategy` | `{}`, so Kubernetes uses `RollingUpdate` | For same-version changes, set surge and unavailable counts to suit your spare capacity. | Removing too many workers reduces capacity. Adding too many needs more Kubernetes nodes. |
| `worker.deployment.progressDeadlineSeconds` | `600` | Increase it if normal node creation and startup take longer. | Too high delays a failure alert. Reaching the limit doesn't make Helm roll back by itself. |
| `coordinator.deployment.revisionHistoryLimit` and `worker.deployment.revisionHistoryLimit` | `10` each | Keep enough old Kubernetes revisions for your process. | This doesn't replace a tested Helm rollback. |
| `coordinator.terminationGracePeriodSeconds` | `30` | Set it from your tests. Increasing it doesn't make Trino wait for queries. | Too long slows recovery. Too short can interrupt cleanup. |

Kubernetes doesn't include terminating pods in a Deployment's available replica count. A worker rollout can therefore use more resources than `replicas + maxSurge`. With one worker per Kubernetes node, **old terminating workers and new workers may need separate nodes**. Check EC2 quota, subnet IP addresses, Spot or On-Demand capacity, and the node pool's limits.

### An in-place upgrade with a maintenance window

Use this method if you accept an outage. If you can't, create a separate cluster and move new queries to it, as described in [[07 - Workload Management and Multiple Clusters]].

1. Read the Trino release notes for **every version you will pass**, plus the chart changes. Check plugins, clients, authentication and changed or removed properties.
2. Test the exact image and chart outside production. Include real catalogs, representative queries and a rollback. Save the current values, chart version and image digest (a fixed identifier for the image).
3. Check the rendered changes. Make sure there is enough capacity for both old terminating pods and new pods.
4. Stop new queries **at their source**: the client scheduler, a load balancer or a gateway. The chart doesn't provide a switch that stops new queries while letting existing ones finish.
5. Wait for running queries to finish, or cancel them with their owners' agreement. Give extra attention to writes.
6. Upgrade both roles to one version. Expect the coordinator and workers to be temporarily incompatible. `Recreate` controls only the coordinator's overlap. It doesn't put the two Deployments in order.
7. Check `system.runtime.nodes`, not just the pods. Confirm that the expected number of workers are `ACTIVE` on the correct version.
8. Run tests that cover reading, joining, writing to a safe test table and each important catalog. Then let clients return in stages.

### Rollback

A rollback is **another version change**. It needs the same outage or second cluster, because the old coordinator can't use new workers either.

- Return the chart version, values and image digest to a known working set **together**. A new chart may not be compatible with old values, and the reverse may be true too.
- Reversing a Helm release doesn't undo table changes, data commits, external database migrations or changes made outside Helm.
- Before you upgrade, check that the older Trino version can read any table format features that the new one might write. Don't turn on new features until the rollback period is over. See [[09 - Table Formats]].
- If a write's result is unclear, inspect the target before you run it again. The client may have lost its connection after the write committed.

## Coordinator failure

The chart runs one coordinator, and Trino doesn't provide automatic coordinator failover for these queries. If the coordinator stops:

| Item | What happens |
|---|---|
| Queued and running queries | Their state is lost. Clients must submit them again if it is safe. |
| In-memory query history | Lost. Use an external event listener if you need lasting history. See [[14 - Monitoring and Troubleshooting]]. |
| Worker tasks | They can't complete the query without the old coordinator. They may remain until they are cancelled or time out. |
| Retries in progress | Lost. `QUERY` and `TASK` both depend on the coordinator's memory. |
| Exchange files | They can remain in S3 and need cleanup. A replacement coordinator **can't use them to resume a query**. |
| Writes near the commit | The client may not know the result. Check the target before trying again. |

On a normal stop, the coordinator tries to fail its queries with `SERVER_SHUTTING_DOWN` before it exits. Clients may see a connection error instead. A crash may not send any final error.

**Rule of thumb:** run the coordinator on an On-Demand Kubernetes node that is separate from query workers. Protect that node from voluntary consolidation. Set its resources from measurements, and give it a suitable priority. This reduces the chance of restarts but doesn't remove this single point of failure. To test recovery, stop a non-production coordinator and measure how long it takes before new queries work. Don't raise the chart's replica count outside Helm: multiple coordinators don't become one shared coordinator.

Two clusters behind a gateway can keep accepting **new** queries if one fails. They don't move a running query. See [[07 - Workload Management and Multiple Clusters]].

## Spot interruptions

Spot Instances use spare EC2 (Amazon's virtual machine service) capacity, and AWS can take them back. AWS normally issues an interruption notice **2 minutes before** it stops or terminates the instance. There are important limits:

- AWS sends notices on a **best-effort** basis. Hibernation starts immediately, so it doesn't give a 2-minute warning.
- A **rebalance recommendation** warns that a Spot Instance has a higher risk of interruption. It can arrive earlier, but it can also arrive with the 2-minute notice. It is best effort too.
- EKS says managed node pods **may not receive the full 2 minutes**, because there is a delay before eviction and evictions run in sequence. Some pods may not receive a stop signal at all.
- For Spot workloads on managed node groups, EKS recommends a pod termination time of **30 seconds or less** and no long-running `preStop` hooks. It recommends On-Demand capacity if you need guaranteed graceful termination.
- Managed node groups enable Capacity Rebalancing for Spot. They try to add a replacement after a rebalance recommendation, but if the 2-minute notice arrives first, draining can start before the replacement is ready.
- Karpenter can react to the 2-minute notice if interruption handling is set up with its SQS queue (Amazon's message queue service). It starts draining the old node and creating a replacement. The checked v1.15 documentation says it doesn't drain in response to rebalance recommendations.

### Does graceful shutdown fit?

| Setup | Minimum time before tasks and delays | Does it fit? |
|---|---|---|
| Default grace period | `2 × 120 = 240 s`, plus stopping the server | **No.** This is already longer than 120 s. |
| 45 s grace period | `2 × 45 = 90 s`, leaving 30 s of the notice | **No reliable task time.** Stopping the server may use all 30 s. |
| 15 s grace period | `2 × 15 = 30 s`, plus up to 30 s to stop services | **Not guaranteed.** It leaves at most 60 s before eviction delays, tasks and other shutdown work. It may also be too short for the coordinator. |
| EKS recommendation of 30 s or less | A 15 s grace period uses all 30 s | **No.** There is no time left for tasks or stopping the server. |

A longer pod termination time **doesn't delay AWS taking back the instance**. Don't make a grace period unsafe for normal scale-in just to fit Spot. Design for sudden worker loss instead.

**Rule of thumb for Spot:** use a separate batch cluster for repeatable work with supported connectors, `TASK` retries and S3 exchange storage. Put the coordinator and any minimum required capacity on On-Demand nodes. Use several suitable instance types and Availability Zones, but compare cross-zone traffic costs in [[03 - Hardware and Sizing on AWS]]. To test it, repeatedly end non-production workers during scans, joins and writes. Compare failures, repeated work and total cost with On-Demand.

On a `TASK` Spot cluster, the simplest choice is to leave graceful shutdown off and use a pod termination time of 30 seconds or less. If `SIGTERM` reaches Trino in time, it can report its unfinished tasks as failed. If it doesn't, the coordinator has to detect the worker loss. This setting applies to **planned scale-in too**, so it also repeats work there. The chart has one worker Deployment per release. It can't give Spot and On-Demand workers different shutdown settings. Use separate clusters if you need both behaviors.

> [!warning] Losing a Spot worker can make retries need more memory
> Under `TASK`, Trino treats `REMOTE_HOST_GONE`, `TOO_MANY_REQUESTS_FAILED`, `REMOTE_TASK_MISMATCH` and `REMOTE_TASK_ERROR` as possible signs of a worker crash caused by memory pressure. By default, a retry after one of these errors asks for **3 times** as much memory. This comes from the code, because the documentation doesn't cover these errors. Several interruptions can make a small task reserve a whole worker. `SERVER_SHUTTING_DOWN` isn't in this list, but a Spot interruption won't always produce it. See the calculation in Example 4.

## Fault-tolerant execution

**Fault-tolerant execution** means retrying failed work. Set it with `retry-policy`:

| | `NONE` (default) | `QUERY` | `TASK` |
|---|---|---|---|
| What is retried | Nothing | The query's distributed stages, as a whole | Individual tasks |
| Scheduler | Pipelined: stages can stream to each other | Pipelined | Event-driven: tasks use stored exchange data |
| Exchange manager | Not used for normal exchanges | Only needed for larger results | **Required** |
| Good fit | Interactive work where clients can retry | Many short queries | Long batch queries |
| Main cost | Lost work after a failure | A failure near the end can repeat nearly all the work | S3 requests and transfers, scheduling work and added latency |
| Coordinator failure | Not recovered | **Not recovered** | **Not recovered** |

Set the same policy and exchange configuration on the coordinator and all workers, and restart them together. The `retry_policy` session property can change the policy for one query. However, Trino documentation says that switching modes on a cluster is not tested. It says to normally use this property only to set `NONE`. Server defaults are chosen at startup, so **changing the session doesn't turn the cluster into one tuned for another mode**. `retry-policy.allowed` can limit the choices.

### `QUERY` retries

Trino can retry non-fatal internal and external errors, as well as `CLUSTER_OUT_OF_MEMORY`. It doesn't retry ordinary user errors, such as invalid SQL. Work that only runs on the coordinator, including some commit steps, is **never restarted** because it may not be safe to repeat.

To avoid returning duplicate rows, Trino holds the distributed output in a deduplication buffer on the coordinator until it can safely release it. The default is `32MB`. If the output outgrows this buffer, it needs an exchange manager to use external storage. Without one, the query fails with `Exchange manager must be configured for the failure recovery capabilities to be fully functional`. **This limit applies to output, not to the amount of data scanned.**

### `TASK` retries

Each task writes its exchange output to storage. If a consumer fails, it can usually read the stored input again, so Trino doesn't need to rerun a completed producer. A failed task can be retried on another worker. Intermediate data stays available until the exchange closes.

Not every failure can be recovered:

- User errors and fatal errors aren't retried.
- Missing exchange data (`EXCHANGE_DATA_UNRECOVERABLE`) gets one retry per partition, because storage might have had a temporary problem. Trino doesn't recreate missing producer output in this case.
- A task can still be too large for every worker, even when it has one to itself.
- Too many failures use up its attempts. The default is the first try **plus 4 retries, so 5 attempts**.
- Coordinator failure still loses the query. Some coordinator-only stages get one attempt. Those that read worker output can be retried.

### Retry settings

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `retry-policy` | `NONE` | Choose a mode for the whole cluster's workload. | Writes that can't be retried fail. `TASK` also changes memory and scheduling. |
| `retry-policy.allowed` | `NONE`, `QUERY`, `TASK` | Remove policies you don't want sessions to use. | The list must include the configured `retry-policy`, or the configuration is invalid. Sessions that ask for a policy that isn't listed get an error. |
| `query-retry-attempts` | `4` | Lower it if repeated full queries cost too much. | Too low loses recoverable queries. Too high repeats more work. |
| `task-retry-attempts-per-task` | `4` | Raise it only for a measured number of temporary losses, after fixing their cause. | More repeated work, and larger memory requests after crash-like errors. |
| `retry-initial-delay` | `10s` | Raise it if workers need longer to recover. | It delays recovery, which matters most for short queries. |
| `retry-max-delay` | `1m` | Match it to longer recoveries. | Too short can keep adding load to a failing service. Too long can leave capacity idle. |
| `retry-delay-scale-factor` | `2.0` | Raise it to slow down repeated failures sooner. It must be at least 1. | Longer waits. |
| `exchange.deduplication-buffer-size` | `32MB` | For `QUERY`, only raise it for a small, measured output excess. Otherwise, use external exchange storage. | More coordinator memory for each affected query. |

With `TASK`, internal or external errors can delay **new task scheduling for the whole query**, not just the failed task. If failures continue after one delay has passed, the next delay can be longer.

## What changes under `TASK`

**Documented:** the `TASK` policy changes some defaults, unless you set those properties yourself. The documentation gives two defaults for fault-tolerant execution. It doesn't say whether they also apply with `QUERY`. In the code, they only apply with `TASK`. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

| Property | Normal default | Default with fault-tolerant execution | When to change it | Risk |
|---|---|---|---|---|
| `task.concurrency` | The node's physical CPU count, from 2 to 32 | `8` | Change it only after testing CPU and memory per task. Use a power of two. | More memory or context switching if too high. Idle CPU if too low. |
| `exchange.compression-codec` | `NONE` | `LZ4` | Consider `ZSTD` if S3 or network throughput is the limit and you have spare CPU. | More CPU use. `NONE` sends and stores more data. |

An explicit server setting overrides the new default. The scheduler and planner also follow **different rules**, which aren't simple changes to defaults:

| Area | Default mode | `TASK` rule |
|---|---|---|
| Placement | The uniform scheduler considers split queues. | The node allocator considers **requested memory and reported memory use**. It prefers the worker with the most available memory by its calculation. It doesn't measure CPU. |
| Tasks per worker | At most one task from a stage on each worker. | Several tasks from a stage can run on one worker if memory allows. |
| Local data | The scheduler considers preferred workers. | By default, a remotely accessible task with a preferred worker can wait up to 2 minutes for it. Then it can use another worker. |
| No matching worker | Depends on the scheduling path. | Waits up to **10 minutes** by default, then fails with `NO_NODES_AVAILABLE`. Workers that are simply full don't count as a missing match. |
| Hash partitions | Up to 100 by default. | Up to **50** by default. The scheduler can combine partitions into one task and can sometimes split a large one. |
| Task order | Uses the query's stage policy. | There are standard, speculative and eager speculative tasks. **Speculative** tasks start before all their input stages finish. Ordinary speculative tasks wait until no standard tasks are waiting for a node. Eager speculative tasks are considered first, with a memory overcommit, because they may let a query finish early. |
| Maximum query memory | `query.max-memory`, `query.max-total-memory` and `query.max-memory-per-node` apply. | **These limits aren't enforced.** The worker memory pool and low-memory killer control memory. |
| Low-memory killer | Can kill a query. | Can kill a task. The default `total-reservation-on-blocked-nodes` policies avoid choosing whole `TASK` queries. |
| Skewed writer partitions | Some partitioned writes can rebalance skew across tasks. | This **skewed-partition rebalancer isn't available**. |
| Maximum writer tasks | The planner applies the normal limit on tasks across workers. | The planner doesn't apply that limit. FTE target sizes and the soft hash-writer limit guide the task count. |
| Dynamic filters | Collected through join operators. | Where possible, the planner adds a separate collection step before the build-side exchange. If it can't, it removes that filter. |

**Dynamic filters** use values from one side of a join to skip data on the other. File 06 covers them and adaptive plans: [[06 - Query Optimization]].

**Documented:** adaptive planning and adaptive reordering of partitioned joins are both on by default. The code's default for join reordering is **off**, so set `fault-tolerant-execution-adaptive-join-reordering-enabled=true` if you need it. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Runtime adaptive partitioning, which the documentation doesn't cover, is also off in the code. Check your server's startup configuration before you rely on any of these features.

### Memory requests and retries

**Documented:** the first estimate is fixed. It comes from `fault-tolerant-execution-task-memory`, which is `5GB` by default. If a task fails because it goes over the memory available on a node, Trino restarts it and asks for **the full node**.

> [!warning] In the code, a retry may not get a full node
> After a memory failure, the code normally multiplies the request by 3 instead of asking for the full node straight away. A large task can fail more than once and use up its attempts. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**Code behaviour:** Trino also learns from finished tasks in the stage. It uses the larger of the configured starting value and, by default, the 90th percentile estimate (a value that about 90% of observations don't exceed). The documentation doesn't cover retries after a suspected worker crash. The code treats them like memory failures. After either one:

1. Trino starts with the larger of its last request and its peak use.
2. It multiplies that value by `3.0` by default.
3. If only one attempt remains, it asks for as much memory as possible.
4. It also considers estimates from other tasks in the stage.
5. It limits the request to the **largest worker memory pool** it knows about.

This is a scheduling reservation. It doesn't enlarge the JVM heap. If one task needs more than any worker can provide, retries won't fix it. The scheduler's code also says it doesn't handle clusters with **different worker sizes** well. **Rule of thumb:** use workers with similar memory pools in `TASK` clusters. To test this, compare memory requests, waiting tasks and retries.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `fault-tolerant-execution-task-memory` | `5GB` | Lower it if tasks reliably use less and memory reservations leave CPU idle. Raise it if first attempts often run out of memory. | Too low repeats work. Too high allows fewer tasks to run. |
| `fault-tolerant-execution-coordinator-task-memory` | `2GB` | Change it only if tasks on the coordinator are often too large or reserve too much. | It affects coordinator capacity. This setting isn't listed in the main FTE documentation. |
| `fault-tolerant-execution-task-memory-growth-factor` | `3.0` (code only) | It controls the code's retry steps above. Lower it if measured memory growth is usually smaller. | Too low can use all the attempts before a task gets enough memory. |
| `fault-tolerant-execution-task-memory-estimation-quantile` | `0.9` | Raise it if a few large tasks often run out of memory. | A higher value can reserve too much for other tasks. |
| `fault-tolerant-execution-memory-requirement-increase-on-worker-crash-enabled` | `true` | **Rule of thumb:** on a Spot cluster, consider `false` if interruption records show that losses cause unnecessary memory growth. Test real memory crashes as well as interruptions. | With `false`, retries after a **real** memory crash can use the same request and fail again. |
| `fault-tolerant-execution-task-runtime-memory-estimation-overhead` | `1GB` | Change it only if reported memory use regularly differs from safe placement. | Too low can overfill workers. Too high leaves memory unused. |
| `task.low-memory-killer.policy` | `total-reservation-on-blocked-nodes` | Consider `least-waste` if losing long-running tasks is the main cost. | It may not choose the largest task. `none` can leave a full cluster stuck. |
| `node-scheduler.allowed-no-matching-node-period` | `10m` | Match it to replacement time after all matching workers are gone. | Too short fails recoverable queries. Too long hides a capacity problem. |
| `node-scheduler.exhausted-node-wait-period` | `2m` | Lower it if waiting for a preferred worker costs more than reading the data elsewhere. | Less use of local data. |

Several of these advanced settings come from code and are not in the main FTE documentation. Check them again before each upgrade. File 02 covers memory pools, headroom and the low-memory killer: [[02 - Memory, the JVM and Spill]].

### Task sizing

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `fault-tolerant-execution-standard-split-size` | `64MB` of weighted source data | **Documented:** use it to control task size when automatic sizing causes problems. Consider a higher value if many short scan tasks spend most of their time on scheduling. | Larger tasks lose more work in a failure. Small tasks add S3 and coordinator work. |
| `fault-tolerant-execution-max-task-split-count` | `2048` | Use it as protection when split weights are wrong. | A low value can create many tasks. A high value can create a very large task. |
| `fault-tolerant-execution-hash-distribution-compute-task-target-size` | `512MB` | Lower it if tasks run out of memory or repeat too much work. Raise it if too many are very short. | Too large makes retries costly. Too small adds overhead. |
| `fault-tolerant-execution-hash-distribution-write-task-target-size` | `4GB` | Balance output file size against retry cost and memory. | Larger values can repeat more writing. Smaller values can create more files. |
| `fault-tolerant-execution-max-partition-count` | `50` | **Documented:** don't raise it above 50. Lowering it might reduce small files in small workloads. | Higher values can cause instability and poor performance. Lower values reduce how finely work can be divided. |
| `fault-tolerant-execution-task-descriptor-storage-max-memory` | 15% of the coordinator's JVM heap | Change it if task descriptors fill their limit and the coordinator has spare heap. | Task descriptors use coordinator memory. More of it can lead to GC (garbage collection) pressure or memory errors. |
| `max-tasks-waiting-for-node-per-query` | `50` | Keep the default unless you've measured a scheduling limit while workers have free memory. | More coordinator work. It doesn't create worker capacity. |

Stages that distribute data without a hash use adaptive targets. These start at `512MB` for processing and `4GB` for writing. By default, after every 64 tasks, Trino multiplies the target by 1.26, up to `50GB`. These are **targets, not hard memory or task size limits**.

If estimates are available, hash stages aim for at least twice as many tasks as active nodes. The soft maximum for writer tasks is 2,000. Partition sizes, missing estimates and fixed mappings can produce a different count. **Always compare actual task input, run time, peak memory and failures before changing these settings.**

The exchange file system also has a separate limit, `exchange.max-output-partition-count`, which is `50` by default and isn't in the main FTE table. If you raise only the execution partition count, a query can fail with `MAX_OUTPUT_PARTITION_COUNT_EXCEEDED`. Don't raise both just to avoid this error, because Trino documentation already advises against more than 50 partitions.

## Exchange storage on S3

The **exchange manager** stores intermediate data for retries. It is not spill, the file system cache or client result spooling. **Spill** moves an operator's data to disk to free memory. The **file system cache** keeps copies of source data. **Client result spooling** stores query results for clients. Each uses different settings and is sized differently.

```mermaid
flowchart LR
  p["Producer task"] -->|"encrypted exchange files"| s3["Exchange bucket"]
  s3 -->|"read input"| c["Consumer task"]
  c -. "task fails" .-> r["Retry on another worker"]
  s3 -->|"read the same input again"| r
  co["Coordinator"] -->|"tracks output and cleans up"| s3
```

### What is stored

Each producer task and attempt gets a path like this: `<six random hex characters>.<query>.<exchange>.<task>/<attempt>/`. Below it are one or more `<partition>_<number>.data` files, and an empty `committed` object when the output is complete. Trino chooses a base location at random for each producer task. The random prefix spreads object names.

When an exchange closes, Trino tries to delete its objects. Worker or coordinator failures can leave objects and unfinished multipart uploads (large S3 uploads sent in parts). Both can add storage costs.

- **Documented by Trino:** add a lifecycle rule to expire abandoned exchange objects.
- **Documented by AWS:** use a separate `AbortIncompleteMultipartUpload` action for unfinished uploads. It doesn't delete completed objects, so one rule action can't replace the other.
- **Rule of thumb:** set the expiration to be **longer than your longest possible query**, including queue time and all retries, with a safe margin. 7 days is a reasonable start only if every query is certain to finish well before that. To test the rule, check old abandoned objects in a separate bucket. Never expire data that a running query may still need.
- Use a separate bucket for the exchange, not a table's bucket. Give each cluster its own base location. If versioning is enabled, you also need a rule for older object versions.

### Access and encryption

**Documented:** connecting to AWS S3 requires `exchange.s3.aws-access-key` and `exchange.s3.aws-secret-key`. You can also set `exchange.s3.iam-role`, the IAM role to assume.

> [!warning] Static keys weaken security
> The code **doesn't need static keys**. Without them or an exchange IAM role, it uses the AWS SDK default credentials provider. This can use a correctly configured EKS Pod Identity or IRSA role. **Pod Identity** and **IRSA** (IAM Roles for Service Accounts) are two ways to give a pod temporary AWS permissions. Long-lived keys can leak and need to be rotated. Test pod credentials before you consider static keys. If you use static keys, keep them in a Kubernetes Secret, not in Helm values. The code rejects them if you also set `exchange.s3.iam-role`. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Set `exchange.s3.region` even if the environment has a region. The code requires a region or a custom endpoint. [[04 - Deploying Trino on EKS]] covers pod identity, and [[13 - Authorization, Secrets and AWS Permissions]] covers least-privilege access.

The role needs to list the exchange prefix, read, write and delete its objects, and stop unfinished uploads. KMS encryption also needs the right KMS permissions. **AWS KMS** (Key Management Service) manages encryption keys.

Trino encrypts exchange data with a random key for each query by default. The documented property is `fault-tolerant-execution.exchange-encryption-enabled`, which is `true` by default. The code has a newer name for it, but still accepts this one: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Keep encryption on. **S3 server-side encryption is a separate layer.**

`exchange.s3.sse.type` is `NONE` by default. This means Trino doesn't send an encryption header. It doesn't turn off the bucket's own default encryption. `S3` requests S3-managed encryption, and `KMS` requires `exchange.s3.sse.kms-key-id`. The request that creates the empty `committed` object doesn't include these headers in 484. **A bucket policy that requires an explicit encryption header on every upload can therefore reject the final step.** Use a compatible bucket policy with default encryption, and test a complete `TASK` query.

### S3 throughput and buffers

An exchange uses the network **twice**: producers upload data and consumers download it. This traffic competes with table reads and writes. Compression reduces it but uses CPU. Under `TASK`, the exchange between worker stages goes through storage.

AWS says S3 supports at least 3,500 write-type requests or 11,000 GET/HEAD requests per second **per partitioned prefix**. A partitioned prefix is a group of object names that S3 has given its own request capacity. S3 scales these gradually, so it can return `503 Slow Down` while it does. Six random characters don't mean S3 has already created a partition for every possible prefix. The published rate is **not a limit on the whole bucket**. Trino's documentation recommends multiple buckets if exchange requests are throttled.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `exchange.base-directories` | None. You must set at least one. | Add buckets if measurements show request throttling. | More buckets need the same access, encryption and cleanup setup. A missing bucket can fail tasks. |
| `exchange.sink-buffers-per-partition` | `2` | Raise it if upload parallelism is the limit and workers have memory. | More memory for each task. |
| `exchange.sink-buffer-pool-min-size` | `10` buffers | Raise it if tasks with few output partitions are limited by uploads. | More memory for those tasks. |
| `exchange.s3.upload.part-size` | `5MB` | Raise it if small upload parts cause too many requests and you have enough task memory. | **Each buffer also gets larger.** |
| `exchange.sink-max-file-size` | `1GB` | Change it only if file size is a proven problem. | Smaller files add requests. Ordered output can exceed this target. |
| `exchange.source-concurrent-readers` | `4` | Raise it if exchange reads are slow while the network, S3 and memory have room. | More memory and simultaneous requests. |
| `exchange.s3.async-client-concurrency` | `100` | Raise it if the S3 client is the limit and the network and S3 have room. | More sockets and request bursts. It isn't in the main FTE settings table. |
| `exchange.s3.max-error-retries` | `10` retries for each S3 request | Change it after finding the cause of S3 errors. | More retries can hide throttling and slow a task. The code counts the first try too, so it makes one fewer retry: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| `exchange.max-page-storage-size` | `16MB` | Raise it only if valid data causes `Max row size` errors. | More memory. This doesn't fix unexpectedly large rows. |

The most buffer memory one exchange sink can use is approximately:

`max(output partitions × buffers per partition, minimum buffers) × part size`

With the defaults and 50 output partitions: `max(50 × 2, 10) × 5 MB = 500 MB`. Buffers are created **as needed**, so this is a possible maximum, not memory that every task uses at once. It doesn't include exchange readers, join tables, aggregations or other memory. Include all of these in your task memory tests.

### Size the bucket and network

S3 general purpose buckets don't have a fixed disk to fill, but you still have to plan for throughput, requests, temporary storage cost and cleanup. Estimate:

- **Write traffic:** exchange output after compression, plus repeated producer work.
- **Read traffic:** bytes read by consumers, plus repeated reads. With a replicated exchange (broadcast), **several consumers can read the same stored data**. Don't assume reads always equal writes.
- **Peak storage:** exchange output that is live at the same time across queries and failed attempts, plus abandoned objects waiting for cleanup.
- **Requests:** uploads, multipart operations, reads, lists and deletes. Small partitions and small upload parts can create many requests.
- **Network time:** total upload and download data divided by the sustained worker network throughput you can safely use.

Use an S3 **gateway endpoint** (a private route from your VPC, or Virtual Private Cloud, to S3) and a bucket in the same Region. AWS doesn't add a charge for the gateway endpoint itself. S3 requests, storage and other services can still cost money. The route and endpoint policy must allow access to the exchange bucket. File 08 covers S3 tuning and request costs: [[08 - Object Storage, File Formats and Caching]].

**Local disk isn't a substitute.** Workers must share exchange storage so that retries on another worker can read it. Trino documents local storage only for standalone clusters that aren't in production. An ordinary disk on each worker doesn't meet this need in a multi-worker cluster. A shared directory may work technically, but this file doesn't recommend it for production.

## Connector support

The two Trino documentation pages give **different write support lists**:

- `installation/query-resiliency.md` lists only six: Delta Lake, Hive, Iceberg, MySQL, PostgreSQL and SQL Server. It says other connectors support reads only.
- `admin/fault-tolerant-execution.md` lists eleven. It adds BigQuery, MariaDB, MongoDB, Oracle and Redshift.

This file follows the **eleven connectors' own pages**, because they are the most specific. Each one says that reads and writes are supported with any retry policy. The exception is Hive, where writes are supported only on non-transactional tables. For connectors that aren't on either list, it follows `query-resiliency.md`: they support reads only.

> [!warning] Some documented writes fail with retries on
> "Writes are supported" doesn't cover every operation. With retries on, the code rejects MySQL `MERGE`, inserts through JDBC connectors when non-transactional inserts are on, and non-transactional `MERGE`. The PostgreSQL page says `MERGE` needs the non-transactional setting, which the code rejects with retries on. Test each operation before you rely on it. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

JDBC (Java Database Connectivity) is Java's standard way to connect to databases. The shared JDBC code lets each connector state whether it supports retries for ordinary writes. The last column shows the limits in the code, so **check the operation** as well as the connector.

| Connector | Reads | Documented writes with `QUERY` or `TASK` | Code details and limits |
|---|---|---|---|
| Iceberg | Yes | Yes | No general retry rejection was found in its write methods. Table and operation rules still apply. |
| Delta Lake | Yes | Yes | No general retry rejection was found in its write methods. Table and operation rules still apply. |
| Hive | Yes | **Non-transactional tables only** | The code rejects `CREATE TABLE AS` (CTAS) and writes to transactional tables when retries are on. |
| PostgreSQL, SQL Server, MySQL, MariaDB, Oracle, Redshift | Yes | Yes | These clients set `supportsRetries=true`. With retries on, ordinary inserts and CTAS work only when **non-transactional inserts are off**. Other operations depend on the connector. **MySQL rejects `MERGE` with retries.** In the code, PostgreSQL supports `MERGE` through the shared code, which requires a primary key and rejects non-transactional `MERGE` with retries. |
| MongoDB | Yes | Yes | With retries on, inserts and CTAS use a temporary collection and IDs for successful writers. |
| BigQuery | Yes | Yes | For inserts and CTAS, its write code uses temporary tables and writer IDs. Trino 484 doesn't implement BigQuery `MERGE`. |
| Snowflake, ClickHouse, SingleStore | Yes | **No** | Their clients set `supportsRetries=false`, so ordinary inserts and CTAS fail. |
| DuckDB | Yes | **No** | Its client sets `supportsRetries=false`, so ordinary inserts and CTAS fail. |
| Druid, Exasol | Yes | No | Their clients set `supportsRetries=false`, and their insert methods also reject inserts. |
| Cassandra, Ignite | Yes | **No** | Their own methods for inserts and CTAS reject retries. |
| Kafka, Google Sheets | Yes | **No** | Their own insert methods reject retries. |
| Lakehouse | Yes | **No** (it isn't on either list) | The code passes the retry mode to the connector for the table format. Some writes may therefore work, but they aren't documented. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |

"Reads: yes" means the retry system isn't limited to connectors that support retryable writes. It **doesn't guarantee the same answer** if source data changes between attempts. For external databases, check snapshots and transaction rules. Repeated scans can also increase database load.

This table doesn't cover every connector. For any other connector, check its 484 documentation and the method used by your exact write operation. An operation can fail for reasons that have nothing to do with retries. Procedures, schema changes, materialized views, `UPDATE`, `DELETE` and `MERGE` can use different code from `INSERT`.

> [!warning] Retry support is not a promise of exactly one external result
> Trino and the connector can avoid counting output from failed attempts. This doesn't cover an unclear commit, every procedure, direct database side effects or a client that resubmits a write. Use transactions, unique keys or other safe-to-repeat methods when the target supports them. Check the target before retrying an unclear result.

For connector details, see [[09 - Table Formats]], [[10 - Relational and Warehouse Connectors]] and [[11 - Streaming, Search and NoSQL Connectors]].

## Worked examples

### Example 1: calculate a graceful shutdown

> [!info] Illustrative calculation
> This was built from `NodeStateManager.java` in Trino 484 and the worker Deployment template in chart 1.45.0. The task time, hook delay and extra margin are assumptions.

Assume `G = 120 s`, up to 1,800 s for tasks, 30 s to stop services, 10 s of hook delay and 60 s of extra margin:

`10 + (2 × 120) + 1,800 + 30 + 60 = 2,140 s`

Round up to `2,400 s` (40 minutes). Tasks still running after the extra time are interrupted when the pod is killed.

- An idle worker still spends at least `2 × 120 = 240 s` in the two waits, plus the hook and shutdown.
- A pod time of `240 s` passes the chart check but **leaves 0 s** for tasks and stopping.
- If an EKS managed node group uses the 15-minute (900 s) limit described above, `2,400 s` **won't fit** for lowering the desired node count or rebalancing zones. You need a suitable lifecycle hook, a different removal process or a shorter task limit.

### Example 2: HPA with slower scale-in

> [!info] Illustrative Helm values
> These were built from chart 1.45.0's `values.yaml`, `autoscaler.yaml` and `deployment-worker.yaml`, the Kubernetes HPA documentation and Example 1. The counts and resources are placeholders. Set sizes using [[03 - Hardware and Sizing on AWS]].

```yaml
# helm-values
server:
  workers: 4
  autoscaling:
    enabled: true
    maxReplicas: 12
    targetCPUUtilizationPercentage: 65
    targetMemoryUtilizationPercentage: ""
    behavior:
      scaleDown:
        stabilizationWindowSeconds: 900
        policies:
          - type: Pods
            value: 1
            periodSeconds: 300
worker:
  resources:
    requests:
      cpu: "14"
      memory: 112Gi
    limits:
      memory: 112Gi
  gracefulShutdown:
    enabled: true
    gracePeriodSeconds: 120
    user: trino-shutdown
  terminationGracePeriodSeconds: 2400
coordinator:
  deployment:
    strategy:
      type: Recreate
```

Suppose 4 workers average 90% of their CPU request. With a 65% target:

`ceil(4 × 90 / 65) = ceil(5.54) = 6 workers`

Later, 6 workers average 20%:

`ceil(6 × 20 / 65) = ceil(1.85) = 2 workers`

The minimum raises this to 4. The 900-second window uses the highest recent recommendation before reducing the count. The policy then allows one pod to be removed every 300 seconds. **Those 300 seconds don't wait for the previous pod to finish terminating.** Several terminating workers can overlap. Keep enough `ACTIVE` workers for your workload, as well as `query-manager.required-workers`.

These shutdown settings are for an On-Demand cluster. They don't make Spot removal graceful.

### Example 3: KEDA signals for waking up and staying up

> [!info] Illustrative Helm values
> These were built from chart 1.45.0's KEDA template and commented trigger, Trino's `ClusterSizeMonitor.java` and `DispatchManager.java`, and KEDA v2.21 documentation. The Prometheus service label, server address, thresholds and worker counts are assumptions. Check the actual metrics before you use them. Merge this block with tested shutdown settings.

```yaml
# helm-values
server:
  autoscaling:
    enabled: false
  keda:
    enabled: true
    pollingInterval: 30
    cooldownPeriod: 1800
    minReplicaCount: 0
    maxReplicaCount: 12
    advanced:
      horizontalPodAutoscalerConfig:
        behavior:
          scaleDown:
            stabilizationWindowSeconds: 900
            policies:
              - type: Pods
                value: 1
                periodSeconds: 300
    triggers:
      - type: prometheus
        metricType: AverageValue
        metadata:
          serverAddress: http://prometheus.example.com
          threshold: "1"
          query: max(trino_execution_name_ClusterSizeMonitor_RequiredWorkers{service="trino"})
      - type: prometheus
        metricType: AverageValue
        metadata:
          serverAddress: http://prometheus.example.com
          threshold: "1"
          query: 4 * max(trino_execution_name_QueryManager_RunningQueries{service="trino"} > bool 0)
additionalConfigProperties:
  - query-manager.required-workers=4
  - query-manager.required-workers-max-wait=15m
```

The second query returns `4` while `RunningQueries` is above 0, and `0` otherwise. **Documented:** the metric counts queries that are executing or queued:

1. A query needs 4 workers, so the first trigger reports 4. KEDA starts the first pod, and then HPA asks for `ceil(4 / 1) = 4`.
2. When 4 workers are active, the first metric returns to 0. The second query returns 4 for a query that is executing or queued, which can keep the minimum running. In the code, it returns 4 only once a query is `RUNNING`, so a gap is possible. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).
3. With several triggers, HPA uses the largest suggested count.

This only maintains a **minimum**. It doesn't decide whether 4 workers are enough, and it doesn't choose an idle worker to remove. In the code, query states can create a gap between the two signals, and missing metrics need their own safe behavior. Add a measured signal, such as CPU use, if the cluster needs to grow above 4 workers. Also check `QUEUED` queries, because they might not have reached the worker check.

To test this, start with 0 workers and run one long query through planning, starting, running and finishing. Then test two overlapping queries, a Prometheus outage and scale-in. Wake-up fails if the total wait is longer than `15m`. **Rule of thumb:** use a minimum above zero if you can't tolerate these gaps or the cold start.

### Example 4: `TASK` memory reservations

> [!info] Illustrative calculation
> This was built from `admin/fault-tolerant-execution.md`. The labelled code example also uses `MemoryManagerConfig.java`, `ExponentialGrowthPartitionMemoryEstimator.java` and `BinPackingNodeAllocatorService.java` in Trino 484. It assumes a 70 GB Trino memory pool on every worker. It ignores speculative tasks, learned estimates and reported usage above a task's request.

A worker can reserve memory for `floor(70 / 5) = 14` starting tasks. With 8 workers, the cluster can reserve memory for `8 × 14 = 112` tasks. These are memory reservations, not CPU capacity. Actual memory use, CPU and scheduling can reduce the number.

**Memory failure, as documented.** Suppose the first attempt fails because it goes over the memory available on its node:

| Attempt | Rule | Memory request |
|---|---|---|
| 1 | Default | 5 GB |
| 2 to 5 | Full node | 70 GB, the whole pool |

From the second attempt on, the task needs a worker to itself. That takes the memory of 14 starting tasks.

**Code behaviour, not the documented rule.** This is what the code does when a task keeps failing with a memory error or a crash-like error. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). The documentation doesn't cover crash-like errors. Assume that the task's peak never exceeds its request:

| Attempt | Calculation | Memory request |
|---|---|---|
| 1 | Default | 5 GB |
| 2 | `5 × 3` | 15 GB |
| 3 | `15 × 3` | 45 GB |
| 4 | `min(45 × 3, 70)` | 70 GB |
| 5, the last attempt | As much as possible, limited by the pool | 70 GB |

In this code example, the last two attempts need a worker to themselves. Four Spot losses that produce crash-like errors can therefore make a **small task need a whole worker**. If the task really needs 80 GB, none of these attempts can succeed. Reduce its input or memory use, or use workers with larger pools.

### Example 5: size a `TASK` exchange

> [!info] Illustrative calculation
> This was built from exchange settings and upload code in Trino 484. It assumes 1,000 GiB of compressed exchange output that consumers read once, 400 producer tasks, 50 equally sized partitions, 10 workers and 1.0 GiB/s of usable network throughput per worker. Table traffic and repeated work are excluded. These are not benchmarks or AWS limits.

**Network.** Writing and reading once moves `1,000 + 1,000 = 2,000 GiB`. The workers can move `10 × 1.0 = 10 GiB/s`:

`2,000 / 10 = 200 s`

This is a **best-case transfer time**, not the query's run time. If 15% of both the writes and reads are repeated, traffic becomes `2,000 × 1.15 = 2,300 GiB`, so the best-case time is 230 s. The real split between uploads and downloads, peaks, instance limits and table traffic can make it longer. If two consumers each read the full output, that alone changes the original traffic to `1,000 + 2,000 = 3,000 GiB`, before retries.

**Data objects.** Each task can write one file per partition, so there are about `400 × 50 = 20,000` data objects. Each is `1,000 GiB / 20,000 = 51.2 MiB`.

**Upload requests.** Trino's `MB` unit equals 1,048,576 bytes, the same as MiB in this calculation:

| | 5 MB parts (default) | 16 MB parts (test value) |
|---|---|---|
| Parts per file | `ceil(51.2 / 5) = 11` | `ceil(51.2 / 16) = 4` |
| Multipart requests per file | `11 parts + start + complete = 13` | `4 parts + start + complete = 6` |
| Data uploads | `20,000 × 13 = 260,000` | `20,000 × 6 = 120,000` |
| Empty completion objects | 400 | 400 |
| **Total upload-related requests** | **260,400** | **120,400** |
| Maximum sink buffer memory per task | `50 × 2 × 5 = 500 MB` | `50 × 2 × 16 = 1,600 MB` |

With the default part size, uploads spread evenly over 10 minutes average `260,400 / 600 = 434` requests per second. Real requests come in bursts, and the count above leaves out reads, lists, deletes and retries. You also can't compare an average across many prefixes directly with AWS's rate for one partitioned prefix.

Larger parts cut upload requests by `(260,400 - 120,400) / 260,400 ≈ 54%` but can use over **three times the sink buffer memory**. They may also prevent more tasks from fitting on each worker. Change the part size only if measurements show that uploads or requests are the problem.

**Cost formula:** `upload and list requests × request price + GET requests × GET price + average stored GB × storage price per GB-month × fraction of a month`. Get current prices for your Region, and add KMS or other service charges if they apply. Don't forget abandoned data. Compare the total with the cost of On-Demand workers and repeated Spot work.

### Example 6: Helm values for a Spot `TASK` cluster

> [!info] Illustrative Helm values
> These were built from chart 1.45.0's exchange and worker templates, Trino 484's FTE configuration and AWS guidance on Spot termination. **The exchange credentials rely on code behaviour:** there are no static keys, so it uses the pod's AWS role. The documentation says keys are required. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). The bucket names, Region and worker count are placeholders. Merge this with the security, resources and identity settings from [[04 - Deploying Trino on EKS]].

```yaml
# helm-values
server:
  workers: 8
  exchangeManager:
    name: filesystem
    baseDir:
      - s3://example-trino-exchange-a/cluster-batch/
      - s3://example-trino-exchange-b/cluster-batch/
additionalConfigProperties:
  - retry-policy=TASK
  - retry-policy.allowed=TASK,NONE
additionalExchangeManagerProperties:
  - exchange.s3.region=us-east-1
worker:
  gracefulShutdown:
    enabled: false
  terminationGracePeriodSeconds: 30
  nodeSelector:
    workload: trino-batch-spot
  tolerations:
    - key: workload
      operator: Equal
      value: trino-batch-spot
      effect: NoSchedule
coordinator:
  deployment:
    strategy:
      type: Recreate
  nodeSelector:
    workload: trino-coordinator
```

A **toleration** lets a pod use Kubernetes nodes with a matching taint (a rule that keeps other pods away). The example assumes that the two labels and the worker taint are already set. The coordinator label must match **only On-Demand nodes**. The label name alone doesn't make a node On-Demand.

The chart writes the base locations to `exchange-manager.properties` on both roles. It only writes that file when `server.exchangeManager` is set. **The additional exchange properties don't create it on their own.**

> [!warning] Don't copy the Helm example from Trino's query resiliency page
> It isn't valid for this chart, so rendering can fail or the settings can be wrong. Example 6 uses the structure from the chart's templates.
>
> - The page writes `name=filesystem` and `base-directories=...` as text. The chart needs a YAML map with `name` and `baseDir`.
> - It also puts settings under the additional property values as `key=value` text. The chart expects **lists**.
> - It puts AWS keys directly in Helm values. Don't do that.
>
> See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Recommended starting points

| Area | Starting point | Basis |
|---|---|---|
| Interactive cluster | On-Demand workers with a suitable minimum count. Keep `retry-policy=NONE` unless testing shows a benefit from `QUERY`. | **Rule of thumb:** this avoids retry overhead for latency-sensitive work. Compare slow-query times and failure costs. |
| Many short queries | Test `QUERY` if occasional worker loss is a problem and its write limits are acceptable. | **Documented** use case. Test large outputs and the 32 MB buffer. |
| Long batch queries | Use a separate `TASK` cluster with S3 exchange storage. | **Documented** use case. Test normal run time as well as recovery. |
| Coordinator | One On-Demand coordinator on a protected node, with `Recreate` for in-place updates. | **Rule of thumb:** all active queries depend on it. Test planned and unplanned restarts. |
| Autoscaling | Keep a minimum that supports your workload, and scale in slowly. | **Rule of thumb:** many queries can't quickly use new workers. Measure startup and removal times. |
| HPA metric | Start with CPU if it matches the workload. Leave memory out unless tests show that it is useful. | **Rule of thumb:** JVM memory may stay high. Replay busy and idle periods. |
| Scale to zero | Use it only if you can accept a cold start and all query states are handled. | **Rule of thumb:** `RequiredWorkers` doesn't show running work. Test the complete query lifecycle. |
| Planned worker removal | On non-`TASK` clusters, enable graceful shutdown and calculate the full pod time. | **Documented** shutdown behavior. The exact task time is a **Rule of thumb**, based on your own work and node limits. |
| Spot | Use only for work that can tolerate interruption, with short pod termination. Use a separate `TASK` batch cluster for long queries. | **Documented by AWS:** Spot needs fault-tolerant workloads, and EKS managed nodes recommend 30 seconds or less. Testing `TASK` on Spot is a **Rule of thumb**. |
| Trino version upgrade | Create a second cluster, or schedule an outage. Don't use a mixed-version rollout. | **Verified in code:** workers on another version become `INVALID`. |
| `TASK` tuning | Keep the defaults at first. Change one setting at a time based on task evidence. | **Documented:** the defaults should work for most deployments. Testing one change at a time is a **Rule of thumb**, because settings affect each other. |
| Exchange cleanup | Use one lifecycle action to expire old objects and another to abort unfinished uploads. Set times longer than any query could run. | **Documented** cleanup actions. The exact time is a **Rule of thumb**. Test it with abandoned data. |

Before enabling autoscaling, record these measurements for your own cluster:

- The time from a scaling decision to a new Kubernetes node, a Ready pod and an `ACTIVE` worker.
- The time from requesting shutdown to the coordinator seeing it, the last task finishing, and the pod and node disappearing.
- The most workers that can be terminating together, and whether replacement capacity is available.
- Results with and without retries, including the S3 and repeated-work costs.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| HPA doesn't scale workers | Missing resource requests, Metrics Server problems, or the metric is inside the tolerance | Check HPA conditions and metrics. Set requests for every relevant container. |
| Many workers leave at once | Default HPA scale-in or direct replica changes | Limit scale-in, increase stabilization and check the minimum. A PDB won't prevent this. |
| KEDA wakes the cluster but removes workers during a query | `RequiredWorkers` was the only trigger | Add tested signals for running work, or keep a minimum. Review stabilization. `RunningQueries` can also miss some active queries: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| KEDA requests too many workers | A worker-count metric is using `Value` | Test `AverageValue` with a target of 1, and check the maximum. |
| More pods exist, but Trino has the same number of workers | No Kubernetes node, failed startup, failed registration or an `INVALID` version | Check the pod, node and coordinator logs before adding more pods. |
| Rendering says the termination period is too short | It is less than twice the Trino grace period | Use the full formula, not just the chart's minimum. |
| `Shutdown requested` doesn't appear during scale-in | The hook didn't run, or the request was rejected | Check hook events, HTTP setup, the shutdown user and the worker rules. Trino may still be `ACTIVE`. |
| A worker stays in `Terminating` | Long tasks, slow consumers, grace periods or a stuck hook | Check its state, tasks, hook events and remaining pod and node time. Don't force deletion unless you accept the lost work. |
| A worker is killed before its tasks finish | The pod or node time limit is too short | Compare every limit with Example 1. Fix the path that removes the node. |
| Pods are Ready, but queries report `Insufficient active worker nodes` or `NO_NODES_AVAILABLE` | Versions differ, workers haven't joined, or no workers match | Check the coordinator for `Node version mismatch`. Complete a compatible rollout, or restore one working set. |
| Clients see missing queries during a coordinator rollout | The coordinator restarted, or two coordinators received requests | Submit safe queries again. Use `Recreate` for planned updates, or move clients to another cluster. |
| A `QUERY` query asks for an exchange manager | Its output exceeded the deduplication buffer | Configure and test an exchange manager, or reduce the output. Only increase the buffer for a small measured need. |
| `TASK` queries fail because the exchange manager is missing | `server.exchangeManager` wasn't set, or configuration is missing on a role | Check the rendered files and startup logs on both roles. |
| Writes fail with a message about retries or fault-tolerant execution | The connector, table or exact operation doesn't support retries. This can happen even if the connector's page says writes are supported. | Use a supported operation or a separate cluster with `NONE`. Don't turn off safety checks without testing. |
| The exchange returns `503 Slow Down` | S3 is adjusting to a burst, or uploads and reads send too many requests | Check the request rates and object sizes. Reduce small files, or test more buckets. Don't rely only on more retries. |
| `MAX_OUTPUT_PARTITION_COUNT_EXCEEDED` | The exchange was asked for more partitions than its limit | Remove a partition increase above 50. Review the plan before changing exchange limits. |
| `Max row size ... exceeded` | One exchanged page is larger than `exchange.max-page-storage-size` | Find the large values first. Raise the limit only if needed, after testing memory. |
| `AccessDenied` when a task finishes its exchange output | Permissions or a policy that needs encryption headers on the `committed` object | Check the denied request. Use a compatible bucket policy and test the full write. |
| Tasks reserve a whole worker after interruptions | Crash-like errors increased the memory estimate | Check the error codes and estimates. After a memory failure, the documentation says that a full-node request is expected. Otherwise, reduce interruptions, or test turning off this increase. |
| Tasks wait while CPUs are idle | Memory reservations are too large, or placement needs a certain worker | Check waiting reasons, memory requests and worker sizes. Test a lower starting request if peaks support it. |
| `Cannot allocate enough memory for task` | A task's peak is about as large as Trino's greatest possible request | Reduce task input, skew or operator memory, or use larger pools. More retries won't help. |
| `EXCHANGE_DATA_UNRECOVERABLE` | Stored exchange data is missing, possibly because it was deleted or expired | Check storage logs and lifecycle rules. Trino doesn't recreate that producer output. |
| Exchange data keeps growing | Abandoned objects or uploads, retained versions, or missing cleanup | Check running queries **before deleting anything**. Then fix both lifecycle actions and version cleanup. |

## Debugging

### Scaling

1. Find the limit: Trino queue, workers, CPU, memory, S3, the source or the coordinator.
2. Compare the HPA or KEDA decision with the Deployment, pods, Kubernetes nodes and `system.runtime.nodes`. Note when each one changed.
3. For HPA, check the current metrics, target, desired count, minimum, conditions and recent recommendations.
4. For KEDA, check each trigger's exact value, its `ScaledObject` conditions and the HPA it creates. Compare them at zero and above zero.
5. If a new worker isn't helping, check its state, whether it joined before the stage was scheduled, and whether the query still has work to assign.

These read-only commands are examples to adapt. They assume a namespace named `trino` and a worker Deployment named `trino-worker`:

```text
kubectl -n trino get hpa,scaledobject,deployment,pods -o wide
kubectl -n trino describe hpa <hpa_name>
kubectl -n trino describe scaledobject trino-worker
kubectl -n trino get events --sort-by=.lastTimestamp
```

### Shutdown and upgrades

1. Record the pod's deletion time, termination time and hook events.
2. Look for `Shutdown requested`, `active tasks to finish`, `All active tasks are finished` and `Waiting for a grace period`. These messages show which step it reached.
3. Find the tasks that are still running. Check whether their consumers or clients are slow.
4. Find out what caused the removal: HPA, a rollout, a drain, Karpenter, the node group or Spot. Each has different limits.
5. During a version change, compare images with the coordinator's `Node version mismatch` warnings. Rejected workers may not appear in the system table.

```sql
SELECT node_id, node_version, coordinator, state
FROM system.runtime.nodes
ORDER BY coordinator DESC, node_id;
```

### Retries and the exchange

1. Confirm the **server's** retry policy and exchange configuration in its startup logs. Then check any session override.
2. Save the first error code before later retries hide the cause. Separate user, connector, memory, worker, S3 and coordinator failures.
3. For `TASK`, group attempts by task. Compare peak memory, requested memory, input, output, worker and run time.
4. If tasks are waiting, check the node allocator. It reports `PendingStandardNoneMatching` when no node matches and `PendingStandardNotEnoughResources` when memory isn't available. It has similar counts for speculative tasks.
5. Match S3 logs or metrics to the same time: 403 errors, throttling, latency, bytes, requests and leftover objects.
6. Compare the total work, including failed attempts, with a run that had no failures. A successful query can still be too expensive.

The `BinPackingNodeAllocatorService` metrics are available through JMX (Java Management Extensions, a standard way to read Java metrics). File 14 covers metric names, collection and alerts: [[14 - Monitoring and Troubleshooting]].

### Where documentation and code differ in 484

The rest of this file follows the documentation. Facts about the Helm chart come from its templates and values at tag `trino-1.45.0`. Documentation paths are under `docs/src/main/sphinx/`. Code paths are under `core/trino-main/src/main/java/io/trino/` unless they start with `plugin/` or `charts/`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Connectors that support retryable writes | `installation/query-resiliency.md` lists 6 and says all others support reads only. `admin/fault-tolerant-execution.md` lists 11, and each of those connectors' own pages in `connector/` says writes are supported. Hive's page excludes transactional tables. | The code supports retryable inserts for the longer list, **with limits for each operation** (`plugin/trino-base-jdbc/src/main/java/io/trino/plugin/jdbc/DefaultJdbcMetadata.java` and the connectors' metadata classes). | Use the connector's own page, then test each operation. Don't rely on the six-connector list. |
| MySQL `MERGE` with retries | Reads and writes are supported with any retry policy, and `MERGE` is supported if non-transactional merge is on (`connector/mysql.md`, `connector/non-transactional-merge.fragment`). | It rejects `MERGE` whenever retries are on (`plugin/trino-mysql/src/main/java/io/trino/plugin/mysql/MySqlClient.java`). | MySQL `MERGE` fails. Run it with `retry-policy=NONE`, for example on another cluster. |
| PostgreSQL `MERGE` with retries | Reads and writes are supported with any retry policy, but `MERGE` needs the non-transactional setting (`connector/postgresql.md`, `connector/non-transactional-merge.fragment`). | It rejects non-transactional `MERGE` with retries. It allows transactional `MERGE` if the table has a primary key. (`DefaultJdbcMetadata.java` and `BaseJdbcClient.java` in `plugin/trino-base-jdbc/src/main/java/io/trino/plugin/jdbc/`, and `plugin/trino-postgresql/src/main/java/io/trino/plugin/postgresql/PostgreSqlClient.java`) | `MERGE` with the documented setting fails when retries are on. Test it without that setting, or run it without retries. |
| Non-transactional inserts with retries | The connector pages support writes with any retry policy. They also describe the non-transactional option, without saying that the two can't be used together. (`connector/non-transactional-insert.fragment`) | The shared JDBC code rejects the combination (`plugin/trino-base-jdbc/src/main/java/io/trino/plugin/jdbc/DefaultJdbcMetadata.java`). | These inserts fail. Turn off non-transactional inserts when you use retries. |
| Lakehouse writes with retries | It isn't on either list. `installation/query-resiliency.md` says unlisted connectors support reads only. | It passes the retry mode to the connector for the table's format (`plugin/trino-lakehouse/src/main/java/io/trino/plugin/lakehouse/LakehouseMetadata.java`). | Some writes may work, but they aren't documented. Test them, or use the connector for that table format. |
| Defaults changed by fault-tolerant execution | `task.concurrency` is `8` in fault-tolerant execution mode, without naming a policy (`admin/properties-task.md`). `admin/fault-tolerant-execution.md` says `TASK` changes some defaults. Its exchange manager section gives `LZ4` for the exchange codec, but `admin/properties-exchange.md` gives `NONE`. This file uses `LZ4`, from the page about this mode. | `8` and `LZ4` apply only with `retry-policy=TASK` (`server/ServerMainModule.java`). | With `QUERY` retries, the code keeps the normal defaults. Set the values you need. |
| Normal `task.concurrency` default | The node's physical CPU count, from 2 to 32 (`admin/properties-task.md`) | It also rounds up to a power of two, and a CPU limit can lower it (`execution/TaskManagerConfig.java`, `util/MachineInfo.java`). | See [[03 - Hardware and Sizing on AWS]] for the details and examples. |
| Memory for a retry after a memory failure | The task asks for the full node (`admin/fault-tolerant-execution.md`). | It multiplies the larger of the last request and peak use by `3.0`. It asks for as much memory as possible on the last attempt. It also considers estimates from other tasks and limits the request to the largest pool. (`execution/scheduler/faulttolerant/ExponentialGrowthPartitionMemoryEstimator.java`, `memory/MemoryManagerConfig.java`) | A large task can fail more than once before it gets a full node. Set the starting memory from measured peaks. |
| Adaptive join reordering | On by default (`optimizer/adaptive-plan-optimizations.md`) | Off by default (`execution/QueryManagerConfig.java`) | Joins aren't reordered at run time unless you turn it on. Set it explicitly if you rely on it. |
| Exchange encryption property | `fault-tolerant-execution.exchange-encryption-enabled` (`admin/fault-tolerant-execution.md`) | The current name is `external-exchange-encryption-enabled`. The documented name still works as an older name. (`FeaturesConfig.java`) | Both work in 484. Set only one, keep encryption on, and check the name again before each upgrade. |
| Exchange credentials for AWS S3 | The access key and secret key are required (`admin/fault-tolerant-execution.md`). | They are optional. Without them or an IAM role, it uses the AWS SDK default credentials provider. It rejects static keys combined with an IAM role. (`S3FileSystemExchangeStorage.java` in `plugin/trino-exchange-filesystem/src/main/java/io/trino/plugin/exchange/filesystem/s3/`) | Static keys add a secret that can leak. Test Pod Identity or IRSA instead. |
| `exchange.s3.max-error-retries` | The most times a request is retried, `10` by default (`admin/fault-tolerant-execution.md`) | It sets the AWS client's **maximum attempts**, which include the first try (`S3FileSystemExchangeStorage.java` in the same folder). | `10` allows at most 9 retries. For 10 retries, you would need `11`. |
| Helm values for the exchange | The example uses `key=value` text where YAML maps and lists are needed, and calls the location setting `base-directories` (`installation/query-resiliency.md`). | Chart 1.45.0 needs `server.exchangeManager` as a map with `name` and `baseDir`, and the additional properties as lists (`charts/trino/templates/configmap-coordinator.yaml`, `charts/trino/templates/configmap-worker.yaml`). | The documented example can stop the chart from rendering or produce the wrong configuration. Use the structure in Example 6. |
| `RunningQueries` metric | Active queries that are executing or queued (`admin/jmx.md`) | It counts only the `RUNNING` state. `QueuedQueries` is separate, and the two together still miss states such as `PLANNING` and `STARTING`. (`dispatcher/DispatchManager.java`) | A value of 0 doesn't mean that the cluster is idle. Scaling on it can remove workers that a query still needs. Test every query state, or keep a minimum number of workers. |
| Worker shutdown states | Only `SHUTTING_DOWN` is described (`admin/graceful-shutdown.md`). | Workers also support the reversible `DRAINING` and `DRAINED` states (`server/NodeStateManager.java`). | Tools that use these two states depend on code that isn't covered on that page. Test them after each upgrade. |

## Checklist

**Scaling**

- [ ] I measured the time from a scaling decision to an `ACTIVE` worker.
- [ ] CPU requests are set on all relevant worker containers, including sidecars.
- [ ] The minimum worker count can support the workload while some workers are terminating.
- [ ] HPA scale-in is limited, or KEDA passes suitable limits to its HPA.
- [ ] KEDA doesn't use `RequiredWorkers` as its only signal for running work.
- [ ] I tested missing metrics, scaling to zero and every relevant query state.

**Shutdown**

- [ ] The pod time covers the hook, **two** grace periods, tasks, stopping and a margin.
- [ ] The node tool allows at least as much time as the pod needs.
- [ ] I tested shutdown permission with the production authentication and TLS settings.
- [ ] I tested both a busy worker and an idle one through the production removal path.
- [ ] Spot plans assume that workers can disappear without finishing their tasks.

**Upgrades**

- [ ] I won't use a mixed-version rolling update to avoid downtime.
- [ ] The coordinator strategy is deliberate, and users know that a restart loses queries.
- [ ] There is enough capacity for terminating and new workers.
- [ ] Rollback uses a known set of chart, values and image, and takes data changes into account.
- [ ] After an upgrade, I check worker versions and states **in Trino**, then run real queries.

**Fault tolerance**

- [ ] Clusters use a retry mode that suits their workload, and I tested the trade-offs.
- [ ] I tested each write operation and table type with that retry mode.
- [ ] Under `TASK`, I sized memory requests, worker pools and the task killer together.
- [ ] S3 exchange access, encryption, network, request load and cleanup work on both roles.
- [ ] Exchange expiration is longer than any query, including its waits and retries.
- [ ] I tested losing workers **and** losing the coordinator. I know that only the first might be recoverable.

## Sources

Unless a link is given, paths are in the Trino repository at tag `484` or in the charts repository at tag `trino-1.45.0`. The relevant parts were read on 2026-12-01.

**Trino documentation**, under `docs/src/main/sphinx/`:

- `admin/graceful-shutdown.md`, `admin/fault-tolerant-execution.md` and `installation/query-resiliency.md`.
- `admin/properties-query-management.md`, `admin/properties-task.md`, `admin/properties-exchange.md`, `connector/non-transactional-insert.fragment`, `connector/non-transactional-merge.fragment`, `admin/jmx.md`, `admin/openmetrics.md`, `optimizer/adaptive-plan-optimizations.md` and `security/built-in-system-access-control.md`.
- The fault-tolerant execution section in `connector/` for `bigquery.md`, `delta-lake.md`, `hive.md`, `iceberg.md`, `mariadb.md`, `mongodb.md`, `mysql.md`, `oracle.md`, `postgresql.md`, `redshift.md` and `sqlserver.md`.

**Trino source code**, under `core/trino-main/src/main/java/io/trino/` unless stated:

- Node states and shutdown: `node/RemoteNodeState.java`, `node/CoordinatorNodeManager.java`, `node/NodeState.java`, `server/NodeStateManager.java`, `server/ServerInfoResource.java`, `server/ServerConfig.java`, `execution/SqlTaskManager.java`, `execution/TaskManagerConfig.java` and `execution/QueryTracker.java`.
- Scaling signals: `execution/ClusterSizeMonitor.java` and `dispatcher/DispatchManager.java`.
- Retry modes: `execution/SqlQueryExecution.java`, `execution/scheduler/PipelinedQueryScheduler.java`, `execution/scheduler/ErrorCodes.java`, `exchange/ExchangeManagerRegistry.java` and `execution/QueryManagerConfig.java`.
- `TASK` scheduling, under `execution/scheduler/faulttolerant/`: `EventDrivenFaultTolerantQueryScheduler.java`, `BinPackingNodeAllocatorService.java`, `ExponentialGrowthPartitionMemoryEstimator.java`, `EventDrivenTaskSourceFactory.java`, `ArbitraryDistributionSplitAssigner.java`, `HashDistributionSplitAssigner.java`, `FaultTolerantPartitioningSchemeFactory.java`, `TaskExecutionClass.java` and `ExchangeFailureClassifier.java`.
- Memory, planning and defaults: `memory/MemoryManagerConfig.java`, `memory/ClusterMemoryManager.java`, `memory/TotalReservationOnBlockedNodesQueryLowMemoryKiller.java`, `server/ServerMainModule.java`, `FeaturesConfig.java`, `execution/scheduler/NodeSchedulerConfig.java`, `sql/planner/LogicalPlanner.java`, `sql/planner/optimizations/DeterminePartitionCount.java`, `sql/planner/iterative/rule/AddDynamicFilterSource.java` and `operator/output/SkewedPartitionRebalancer.java`.
- Container health check: `core/docker/bin/health-check`.
- Exchange, under `plugin/trino-exchange-filesystem/src/main/java/io/trino/plugin/exchange/filesystem/`: `FileSystemExchangeConfig.java`, `FileSystemExchangeManager.java`, `FileSystemExchange.java`, `FileSystemExchangeSink.java`, `s3/ExchangeS3Config.java` and `s3/S3FileSystemExchangeStorage.java`.
- Connectors, under `plugin/`: `DefaultJdbcMetadata.java` and `BaseJdbcClient.java` in `trino-base-jdbc`, the JDBC client classes named in [Connector support](#connector-support), and the metadata classes for Hive, Iceberg, Delta Lake, MongoDB, BigQuery, Cassandra, Ignite, Kafka, Google Sheets and Lakehouse.

**Chart source**, under `charts/trino/`: `values.yaml`, `Chart.yaml`, `templates/autoscaler.yaml`, `templates/keda-scaledobject.yaml`, `templates/deployment-worker.yaml`, `templates/deployment-coordinator.yaml`, `templates/configmap-worker.yaml`, `templates/configmap-coordinator.yaml`, `templates/service-coordinator.yaml`, `templates/poddisruptionbudget-worker.yaml`, `templates/_helpers.tpl` and `tests/worker_graceful_shutdown_test.yaml`.

**Airlift 451**, the version used by Trino 484: [LifeCycleManager.java](https://raw.githubusercontent.com/airlift/airlift/451/bootstrap/src/main/java/io/airlift/bootstrap/LifeCycleManager.java), read 2026-12-01.

**Kubernetes documentation**, read 2026-12-01 from the page source on the website repository's `main` branch. Check the version for your cluster:

- [Pod termination](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/pods/pod-termination.md) and [container lifecycle hooks](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/containers/container-lifecycle-hooks.md).
- [Deployments](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/controllers/deployment.md) and [ReplicaSets](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/controllers/replicaset.md).
- [Horizontal Pod Autoscaling](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale.md) and [disruptions](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/pods/disruptions.md).

**AWS, Karpenter and KEDA documentation**, read 2026-12-01:

- AWS: [Spot interruption notices](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-instance-termination-notices.html), [rebalance recommendations](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/rebalance-recommendations.html) and [EKS managed node groups](https://docs.aws.amazon.com/eks/latest/userguide/managed-node-groups.html).
- AWS: [S3 performance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), [incomplete multipart uploads](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html) and [S3 gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html).
- [Karpenter disruption](https://karpenter.sh/docs/concepts/disruption/), labeled v1.15. Check the documentation for your Karpenter version.
- [KEDA ScaledObject specification](https://keda.sh/docs/latest/reference/scaledobject-spec/), v2.21. Check the documentation for your KEDA version.

## Self-check questions

1. Why can `RequiredWorkers` wake a cluster but not protect a running query from scale-in?
2. A worker has a 120-second Trino grace period. Why isn't a 240-second pod termination time enough?
3. Why can new workers be Ready in Kubernetes but unable to run queries during a version upgrade?
4. Why should a planned coordinator update use `Recreate`? What problem doesn't it solve?
5. Does a 15-second graceful shutdown fit safely inside a 2-minute Spot interruption notice? Why?
6. How do `QUERY` and `TASK` retries differ, and what happens to both if the coordinator fails?
7. Under `TASK`, which normal memory limits aren't enforced? Why might a Spot interruption reduce the number of tasks that can run?
8. The MySQL connector page says that writes are supported with any retry policy. Why should you still test each kind of write? How should you check any connector?

> [!success]- Answers
> 1. It counts worker requirements only for queries that are still waiting. Once enough workers join, it can return to 0 while the query is running.
> 2. Trino always waits two grace periods, which already takes 240 seconds. The pod also needs time for the hook, tasks and stopping the server.
> 3. Readiness only checks the local server. Workers whose version differs from the coordinator's are `INVALID`, so Trino doesn't use them.
> 4. It avoids running the old and new coordinators at the same time during an update. It still causes downtime and loses running queries.
> 5. No. The two waits use 30 seconds, and stopping services can use another 30. That leaves no more than 60 seconds before eviction delays, tasks and other work. The notice is best effort, and EKS recommends 30 seconds or less for pod termination. A 15-second wait may also be too short for the coordinator.
> 6. `QUERY` repeats the distributed stages. `TASK` can repeat individual tasks using stored exchange data. Neither can recover a query if its coordinator fails.
> 7. `query.max-memory`, `query.max-total-memory` and `query.max-memory-per-node`. In the code, some worker-loss errors triple a retry's memory request by default. The documentation doesn't cover these errors. Retries can therefore need more memory, so fewer tasks may fit on each worker.
> 8. The code is stricter than the page. Inserts can be retried when non-transactional inserts are off, but MySQL rejects `MERGE` with retries. Check the connector's documentation and the code for the exact operation, and then test it on a representative table.

**Next:** [[06 - Query Optimization]]
