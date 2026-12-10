#kafka #operations #kubernetes

# Operations and Upgrades

> [!abstract] What you will learn
> - What a broker does when it is restarted, and how the Strimzi Cluster Operator decides that restarting a broker or controller is safe.
> - How Kafka version and metadata version upgrades work in Strimzi 1.3.1, which Kafka versions it supports, and which steps cannot be undone.
> - What an EKS node drain, managed node group update or Auto Mode node replacement does to Kafka pods, and how PodDisruptionBudgets and the Strimzi Drain Cleaner interact with it.
> - How partition reassignment moves data, and how `KafkaRebalance` drives Cruise Control 3.1.0: modes, goals, approval and tuning.
> - How to scale brokers up and down, add partitions, set quotas, and what Strimzi cannot do yet (controller scaling).
> - What happens in the common disaster scenarios, from one lost broker to a deleted namespace.
> - Where the Strimzi and Kafka docs disagree with the code on these operations.

## Summary

A Kafka cluster on Strimzi is never static. Pods restart because you changed a setting, because certificates were renewed, because the operator was upgraded, or because EKS replaced the node under them. Brokers join and leave. Data moves between brokers. This file is about those changes over time. The resources themselves (`Kafka`, `KafkaNodePool`, `KafkaTopic`, `KafkaUser`) are described in [[06 - Kafka on Kubernetes with Strimzi]]; this file uses them.

Five ideas carry most of the weight:

1. **A restart is cheap if it is controlled.** A broker that shuts down cleanly hands its partition leaderships to other replicas first. Strimzi's rolling restart adds two checks on top: it never restarts a broker if that would push any partition below `min.insync.replicas`, and it never restarts a controller if the remaining controllers would lose their majority.
2. **Upgrades have two steps, and only the second is risky.** Changing the Kafka version swaps binaries with a rolling restart and can be reversed. Raising the metadata version changes the format of the cluster's metadata. From 4.2 to 4.3 that change cannot be undone. Strimzi raises the metadata version automatically unless you pin it.
3. **Kubernetes does not know what "in sync" means.** A PodDisruptionBudget (PDB) counts Ready pods. A Kafka broker pod is Ready as soon as the broker process is running, long before its replicas have caught up. The Strimzi Drain Cleaner closes that gap by turning evictions into operator-driven rolling restarts.
4. **Adding brokers does nothing until you move data.** New brokers only get partitions of new topics. Cruise Control, driven through `KafkaRebalance` resources, plans and executes the moves.
5. **Some operations are still manual or impossible.** Strimzi 1.3.1 uses a static controller quorum, so controller pools cannot be scaled. Partitions can be added but never removed.

## The operations at a glance

| Operation | What drives it | Data moves? | Undo | Section |
|---|---|---|---|---|
| Config change needing restart | You edit `Kafka` or `KafkaNodePool` | No | Edit back (another roll) | [Rolling restarts](#rolling-restarts) |
| Certificate renewal | Cluster Operator, on a schedule | No | Not needed | [What triggers a roll](#what-triggers-a-roll) |
| Strimzi operator upgrade | You replace the operator | No | Downgrade the operator | [Upgrading the Strimzi operator](#upgrading-the-strimzi-operator) |
| Kafka version change | `spec.kafka.version` | No | Yes, while the metadata version allows | [Kafka version and metadata version](#kafka-version-and-metadata-version) |
| Metadata version change | `spec.kafka.metadataVersion`, or automatic | No | Only if no metadata changes lie between the versions | [Rolling back](#rolling-back-what-can-be-undone) |
| EKS node drain or node replacement | EKS, Karpenter, or you | No (pod moves, its EBS volume follows) | Not needed | [Node drains and EKS upgrades](#node-drains-and-eks-upgrades) |
| Partition reassignment | `kafka-reassign-partitions.sh` or Cruise Control | Yes | Reassign back (moves data again) | [Partition reassignment](#partition-reassignment) |
| Rebalance | `KafkaRebalance` + Cruise Control | Yes | Stop mid-way; no rollback | [Cruise Control and KafkaRebalance](#cruise-control-and-kafkarebalance) |
| Broker scale up or down | `KafkaNodePool.spec.replicas` | Yes, if you rebalance | Scale back | [Scaling brokers](#scaling-brokers) |
| Add partitions | `KafkaTopic.spec.partitions` | No, but key mapping changes | Never | [Adding partitions](#adding-partitions) |

## Rolling restarts

A rolling restart restarts the nodes of a cluster one at a time, so that the cluster keeps serving throughout. Everything else in this file relies on it.

### What a broker does when it stops

When Kubernetes deletes a broker pod, it sends the Kafka process a termination signal (SIGTERM). The broker then runs a controlled shutdown, which the docs describe as two optimizations (`docs/operations/basic-kafka-operations.md`, "Graceful shutdown"):

1. "It will sync all its logs to disk to avoid needing to do any log recovery when it restarts". Log recovery means re-reading and checking the tail of each log segment on start-up, which takes time on a broker with many partitions.
2. "It will migrate any partitions the server is the leader for to other replicas prior to shutting down. This will make the leadership transfer faster and minimize the time each partition is unavailable to a few milliseconds."

The docs say the leadership migration "requires using a special setting", `controlled.shutdown.enable=true`. In 4.3.2 that setting already defaults to `true` (`server-common/src/main/java/org/apache/kafka/server/config/ServerConfigs.java` line 102), so you do not need to set it. In KRaft mode the broker asks the active controller for permission to shut down and waits up to 5 minutes for it (`core/src/main/scala/kafka/server/BrokerServer.scala` lines 779-794; the 5-minute default is in `KafkaBroker.scala` line 102).

Kubernetes does not wait 5 minutes. It waits for the pod's termination grace period and then kills the process (SIGKILL). In Strimzi that period is `template.pod.terminationGracePeriodSeconds`, default 30 seconds (`api/src/main/java/io/strimzi/api/kafka/model/common/template/PodTemplate.java` line 50). The Strimzi docs: "You might need to increase the grace period for very large Kafka clusters, so that the Kafka brokers have enough time to transfer their work to another broker before they are terminated" (CRD field description in `045-Crd-kafkanodepool.yaml`). A broker killed before it finishes skips the clean shutdown, so on restart it runs log recovery, which delays its return.

The docs add one limit: "controlled shutdown will only succeed if _all_ the partitions hosted on the broker have replicas (i.e. the replication factor is greater than 1 _and_ at least one of these replicas is alive)". A partition with replication factor (RF) 1 on the restarting broker is simply offline until the broker returns.

After the restart the broker is a follower for all its partitions. With `auto.leader.rebalance.enable=true` (the default) the controller moves leadership back to preferred leaders after its next check, every `leader.imbalance.check.interval.seconds` (default 300) ([[01 - How Kafka Works]]). Producers and consumers see a short burst of `NOT_LEADER_OR_FOLLOWER` errors and metadata refreshes each time leadership moves, which client retries absorb ([[02 - Producers]], [[03 - Consumers and Groups]]).

### What triggers a roll

The Cluster Operator restarts Kafka pods for its own reasons as well as yours. Each restart is recorded as a Kubernetes Event with a reason. The reasons in 1.3.1 (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/RestartReason.java`) include:

| Reason (event message) | Typical cause |
|---|---|
| Pod has old revision | You changed something in the pod spec, for example image, Kafka version, resources, or JVM options |
| Pod needs to be restarted, because reconfiguration cannot be done dynamically | A Kafka setting changed that the broker cannot apply while running |
| CA certificate renewed / CA cert has old generation | Strimzi renewed its cluster or clients CA (certificate authority) |
| Kafka broker TLS certificates updated | Broker certificates changed, for example after a new listener address |
| Pod was manually annotated to be rolled | Someone, or the Drain Cleaner, set `strimzi.io/manual-rolling-update="true"` |
| File system needs to be resized | A volume was grown |
| Pod is stuck / Pod is unresponsive / forcibly restarted due to an error | The operator decided a restart might fix a broken pod (see below) |

Not every config change rolls a pod. The operator first works out whether the change can be applied dynamically through the Kafka Admin API, and only restarts if it cannot (`KafkaRoller.java`, `maybeDynamicUpdateBrokerConfig`).

You can list these events with the command in the docs (`documentation/modules/deploying/proc-operator-restart-events.adoc`), shown here as an example only:

```bash
kubectl -n kafka get events --field-selector reportingController=strimzi.io/cluster-operator
```

Maintenance time windows (`Kafka.spec.maintenanceTimeWindows`, cron expressions in UTC) delay only the rolls caused by automatic certificate renewal. The docs are explicit that "User-driven restarts are not restricted by maintenance time windows" (`documentation/modules/configuring/con-maintenance-time-window-definition.adoc`). A change you apply to the `Kafka` resource at 14:00 on a Monday rolls the cluster at 14:00 on a Monday.

### How Strimzi decides a restart is safe

The component that restarts Kafka pods is the KafkaRoller (`cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/resource/KafkaRoller.java`). The docs describe its outcome: the operator ensures "that the number of in sync replicas for topics are at or above the configured `min.insync.replicas`" (`documentation/assemblies/deploying/assembly-drain-cleaner.adoc`). The code shows how.

**Order.** The roller handles controllers first, then brokers (`rollingRestart`, line 224). Within each group, pods that are not Ready go first: "otherwise repeated reconciliations might each restart a pod only for it not to become ready and thus drive the cluster to a worse state" (code comment). Among controllers, the active controller is deferred until every other pod has been checked (`deferController`, line 925), so the quorum elects a new leader only once.

**One at a time.** Pods are restarted one by one. After each restart the roller waits for the pod to become Ready, for up to the operator's operation timeout (`STRIMZI_OPERATION_TIMEOUT_MS`, default 300000 ms, `documentation/modules/operators/con-configuring-cluster-operator.adoc`).

**The controller check.** Before restarting a controller, the roller asks the quorum for each voter's last caught-up time (the Admin API's DescribeMetadataQuorum). A controller counts as caught up if its last caught-up time is within `controller.quorum.fetch.timeout.ms` (default 2000 ms) of the leader's. The restart goes ahead only if, without the one being restarted, at least (N + 2) / 2 controllers (integer division) are caught up (`KafkaQuorumCheck.java` lines 82-137). With 3 controllers that is 2 of the other 2; with 5 it is 3 of the other 4. With 1 controller the roller restarts it anyway and logs a warning that this "may result in data loss".

**The broker check.** Before restarting a broker, the roller describes every topic, including internal ones, and reads each topic's effective `min.insync.replicas`. It refuses the restart if any partition with a replica on that broker would fall below that minimum (`KafkaAvailability.java`, `wouldAffectAvailability`, lines 99-150):

| Partition state | Broker to restart is... | Decision |
|---|---|---|
| ISR size is greater than `min.insync.replicas` | anywhere | Safe |
| ISR size equals `min.insync.replicas` | in the ISR | **Blocked**: restarting it would drop the ISR below the minimum and stall `acks=all` producers |
| ISR size is below `min.insync.replicas` already | holds any replica | **Blocked**: the partition is already under-replicated |
| Replica count is at or below `min.insync.replicas` (for example RF 2 with min ISR 2, or RF 1) | anywhere | **Allowed**: the code skips these partitions because they can never survive a restart |

> [!warning] Topics with RF at or below min.insync.replicas are not protected
> The availability check skips partitions whose replica count is not greater than `min.insync.replicas`. Such partitions block `acks=all` producers (or go offline, for RF 1) during every rolling restart, node drain or upgrade. The docs only say topics need RF 3 and `min.insync.replicas=2` for this to work. See [Where documentation and code differ](#where-documentation-and-code-differ).

**When the check fails.** A blocked restart is retried with a back-off: 10 attempts with delays starting at 250 ms and doubling, about 2 minutes of waiting in total, plus up to 60 seconds per check (`KafkaReconciler.java` line 482; `BackOff.java`; `canRoll`, `KafkaRoller.java` line 781). If the partition is still under-replicated, the roller gives up for this reconciliation, the `Kafka` resource reports the error, and the next periodic reconciliation (every 120000 ms by default, `STRIMZI_FULL_RECONCILIATION_INTERVAL_MS`) tries again. In other words, Strimzi prefers a stalled roll to an unsafe one.

**Broken pods.** Pods in `CrashLoopBackOff`, `ImagePullBackOff`, `ContainerCreating` or `InvalidImageName` are "stuck" (`isPodStuck`, line 515). A stuck pod is restarted at once if its spec is out of date, because a restart might help. If it is stuck and up to date (for example Pending because no node can host it), the roller stops with a fatal error rather than take down another pod. Even a forced restart still runs the availability checks first (line 472). A broker that is not Ready because it is still running log recovery is never force-restarted; the roller reports how many logs and segments are left (line 413).

```mermaid
flowchart TD
  A["Next pod in order: unready controllers, ready controllers, unready brokers, ready brokers"] --> B{"Needs restart or reconfiguration?"}
  B -- "No" --> W["Wait until Ready, move on"]
  B -- "Dynamic config only" --> D["Apply through Admin API, no restart"]
  B -- "Restart" --> C{"Active controller and other pods still to check?"}
  C -- "Yes" --> R["Defer: retry after back-off"]
  C -- "No" --> Q{"Controller: quorum keeps a caught-up majority without it?"}
  Q -- "No" --> R
  Q -- "Yes" --> I{"Broker: every partition it hosts stays at or above min.insync.replicas?"}
  I -- "No" --> R
  I -- "Yes" --> S["Delete pod, wait for Ready (up to 5 min)"]
  R --> X{"Back-off exhausted?"}
  X -- "No" --> B
  X -- "Yes" --> F["Give up this reconciliation; retry on the next one"]
```

**What the checks do not cover.** They look at ISR and quorum state only. They do not wait for consumer groups to settle, for Connect workers to rebalance ([[08 - Connect Architecture]]), or for leadership to move back to preferred leaders. A roll of a 9-node cluster therefore causes nine rounds of client metadata refreshes and leader moves.

### Rolling pods by hand

To restart a pod through the operator, rather than deleting it yourself, annotate it. The docs recommend annotating pods rather than the `StrimziPodSet`, because an annotation on the pod set "can be overwritten without triggering the requested rolling update" (`documentation/modules/managing/proc-manual-rolling-update-strimzipodset.adoc`). Example only; with node pools the pod name is `<cluster>-<pool>-<node id>`:

```bash
kubectl annotate pod my-cluster-brokers-3 strimzi.io/manual-rolling-update="true"
```

The next reconciliation restarts the pod with all the checks above and removes the annotation. Deleting a Kafka pod with `kubectl delete pod` skips every check: the deletion goes straight through, and no PodDisruptionBudget applies to direct deletion (Kubernetes docs, "Disruptions", read 2026-12-10: "deleting deployments or pods bypasses Pod Disruption Budgets").

To stop the operator from touching a cluster at all, for example during an investigation, set `strimzi.io/pause-reconciliation="true"` on the `Kafka` resource ([[06 - Kafka on Kubernetes with Strimzi]]). Remember to remove it: a paused cluster also misses certificate renewals.

## Upgrades

Three layers are upgraded separately, in this order: Kubernetes (EKS), the Strimzi operator, then Kafka. The Strimzi docs list the required sequence: make sure the Kubernetes version is supported (1.32 and later for Strimzi 1.3.1, `documentation/shared/attributes.adoc`), upgrade the Cluster Operator, then "Update the Kafka `version` and `metadataVersion`" (`documentation/modules/upgrading/con-upgrade-sequence.adoc`). Kafka Connect and MirrorMaker 2 clusters are upgraded after the brokers ([[11 - Running Connect]], [[17 - Replication Between Clusters]]).

### Supported Kafka versions in Strimzi 1.3.1

From `kafka-versions.yaml` in the Strimzi 1.3.1 source:

| Kafka version | Metadata version Strimzi uses by default | Supported by 1.3.1 | Default |
|---|---|---|---|
| 4.2.0, 4.2.1, 4.2.2 | `4.2-IV1` | yes | no |
| 4.3.0, 4.3.1 | `4.3-IV0` | yes | no |
| 4.3.2 | `4.3-IV0` | yes | **yes** |
| 4.1.x and older | various | no | no |

So a Strimzi 1.3.1 cluster runs Kafka 4.2.x or 4.3.x. If you upgrade the operator while the cluster runs a Kafka version the new operator does not support, the `Kafka` resource reports an "unsupported Kafka version" error and you must change `spec.kafka.version` to a supported version (`documentation/assemblies/upgrading/assembly-upgrade-cluster-operator.adoc`). **Rule of thumb:** before an operator upgrade, move Kafka to a version that both the old and the new operator support, so that the operator upgrade and the Kafka upgrade are two separate events you can watch one at a time. Check both operators' `kafka-versions.yaml` to test it.

### Upgrading the Strimzi operator

Upgrade the operator with the same method you installed it with. Two details from the docs matter on EKS:

- With Helm, "The `helm upgrade` command does not upgrade the" custom resource definitions (CRDs). "Install the new CRDs manually after upgrading the Cluster Operator."
- "The availability of Kafka clusters managed by the Cluster Operator is not affected by the upgrade operation", but the new operator brings new container images (the tag combines the Strimzi and Kafka versions, for example `quay.io/strimzi/kafka:1.3.1-kafka-4.3.2`), so every Kafka pod is rolled with the checks above. "Wait for the rolling updates to complete" (`documentation/modules/upgrading/proc-upgrade-cluster-operator.adoc`).

Check the result in the `Kafka` status: `operatorLastSuccessfulVersion` is the operator version that last reconciled the cluster, `kafkaVersion` the running Kafka version, and `kafkaMetadataVersion` the metadata version (`documentation/modules/upgrading/con-upgrade-status.adoc`).

### Kafka version and metadata version

Two numbers describe a Kafka cluster's version:

- **Kafka version** (`spec.kafka.version`): which broker and controller binaries run. Changing it rolls every pod onto a new image.
- **Metadata version** (`spec.kafka.metadataVersion`, Kafka's `metadata.version` feature): which features and record formats the cluster's metadata log may use. All nodes must understand it. It is a cluster-wide setting stored in the metadata log, changed through the Admin API, not by restarting.

Kafka's own upgrade procedure for 4.3 has the same two steps: "Upgrade the brokers one at a time", verify, then "finalize the upgrade" by raising the metadata version (`docs/getting-started/upgrade.md`, "Upgrading to 4.3.0"). Until you finalize, you can still go back to the old binaries.

The Strimzi procedure (`documentation/modules/upgrading/proc-upgrade-kafka-kraft.adoc`):

1. Check that `metadataVersion`, if set, is supported by the target Kafka version.
2. Change `spec.kafka.version`, and "leave the `metadataVersion` at the default for the _current_ Kafka version". The operator rolls all pods onto the new binaries. "Leaving the `metadataVersion` unchanged at the current setting ensures that the Kafka brokers and controllers can continue to communicate with each other throughout the upgrade."
3. Upgrade Connect and MirrorMaker 2 if needed.
4. Raise `metadataVersion`. "Exercise caution when changing the `metadataVersion`, as downgrading may not be possible."

The important detail is what happens when `metadataVersion` is not set. The docs: "If `metadataVersion` is not configured, Strimzi automatically updates it to the current default after the update to the Kafka version." The code confirms it. While pods run mixed versions, the operator keeps the current metadata version (`KRaftVersionChangeCreator.java`, `metadataVersionAtUpgrade`). On the next reconciliation after every pod runs the new version, there is no version change in progress, and with no `metadataVersion` set the operator uses "the default for the Kafka version" (`metadataVersionWithoutKafkaVersionChange`, lines 208-221). It then raises the metadata version through the Admin API (`KRaftMetadataManager.java`).

So without a pinned `metadataVersion`, changing `spec.kafka.version` from 4.2.2 to 4.3.2 finalizes the upgrade a few minutes after the roll, with no pause for you to verify. **Rule of thumb:** always set `metadataVersion` explicitly in production, so that finalizing is a separate, deliberate change after a soak period. Test it in a non-production cluster: upgrade the version without touching `metadataVersion` and confirm `status.kafkaMetadataVersion` does not change.

If you set a `metadataVersion` newer than the running Kafka version supports, the operator logs a warning and keeps the current one (lines 210-219). If changing the metadata version fails, the operator does not fail the reconciliation; it adds a `MetadataUpdateFailed` warning condition to the `Kafka` status and keeps the old value (`KRaftMetadataManager.java`). Always read the status after changing it.

### Metadata version is not the only feature

Kafka 4.x tracks several feature versions besides `metadata.version`: `kraft.version`, `transaction.version`, `group.version`, `eligible.leader.replicas.version`, `share.version` and `streams.version` (`server-common/src/main/java/org/apache/kafka/server/common/Feature.java`). The Kafka upgrade docs finalize with `kafka-features.sh upgrade --release-version 4.3`. In the code, `--release-version` raises `metadata.version` **and** every production feature to that release's default (`tools/src/main/java/org/apache/kafka/tools/FeatureCommand.java` lines 305-320).

Strimzi only ever updates `metadata.version` (`KRaftMetadataManager.java`, `updateVersion`). A brand-new Strimzi cluster is formatted with all features at the release defaults (`kafka-storage.sh format ... -r="$METADATA_VERSION"`, `docker-images/kafka-based/kafka/scripts/kafka_run.sh` line 62). But a cluster that started on an older release and was upgraded through Strimzi keeps its other features at their old levels. For example, `eligible.leader.replicas.version` (ELR, [[04 - Storage and Retention]]) is on by default only for new clusters from 4.1 (`upgrade.md`, "Upgrading to 4.1.0").

> [!warning] Do not run Kafka's finalize command on a Strimzi cluster without checking
> `--release-version` also raises `kraft.version` to 1, which converts a static controller quorum to a dynamic one. Strimzi 1.3.1 runs static quorums only and writes `controller.quorum.voters` itself. Use `kafka-features.sh describe` to see the current levels, raise individual features with `--feature <name>=<level>` only after reading that feature's docs, and leave `kraft.version` alone. See [Where documentation and code differ](#where-documentation-and-code-differ).

> [!question] Verify against current documentation
> The Strimzi 1.3.1 docs do not say whether it is safe to raise `transaction.version`, `group.version` or `eligible.leader.replicas.version` by hand on an upgraded Strimzi cluster, or whether a future Strimzi release will manage them. Check the Strimzi release notes before changing them. [[03 - Consumers and Groups]] explains what stays switched off while `group.version` and `share.version` are still 0.

### Rolling back: what can be undone

Kafka marks each metadata version with a flag that says whether it changed the metadata format. "Given your current and target versions, a downgrade is only possible if there are no metadata changes in the versions between" (`upgrade.md`). For the versions Strimzi 1.3.1 supports (`server-common/src/main/java/org/apache/kafka/server/common/MetadataVersion.java` lines 94-133):

| Metadata version | Feature level | Changed metadata format? |
|---|---|---|
| `4.1-IV1` | 27 | no |
| `4.2-IV0` | 28 | no |
| `4.2-IV1` | 29 | no |
| `4.3-IV0` | 30 | **yes** ("Enables support for cordoned log dirs") |

The controller enforces this: a downgrade across a version with metadata changes is refused with "Refusing to perform the requested downgrade because it might delete metadata information", and an unsafe downgrade is refused with "Unsafe metadata downgrade is not supported in this version" (`metadata/src/main/java/org/apache/kafka/controller/FeatureControlManager.java` lines 399-412). Strimzi only ever requests a safe downgrade (`KRaftMetadataManager.java` line 146).

What that means in practice:

| You are on | You want | Possible? |
|---|---|---|
| Kafka 4.3.2, metadata `4.2-IV1` (not finalized) | Kafka 4.2.2 | Yes: change `spec.kafka.version` back; the roll swaps binaries |
| Kafka 4.3.2, metadata `4.3-IV0` (finalized) | Kafka 4.2.x | **No.** `4.3-IV0` cannot be lowered to `4.2-IV1` |
| Kafka 4.3.2, metadata `4.3-IV0` | Kafka 4.3.0 | Yes: same metadata version |
| Kafka 4.2.2, metadata `4.2-IV1` | Kafka 4.2.0 | Yes |
| Strimzi 1.3.1 | an older Strimzi | Yes, if the older operator supports your Kafka version: "Always downgrade Kafka before the Cluster Operator" (`documentation/assemblies/upgrading/assembly-downgrade.adoc`) |

The Strimzi downgrade procedure is the upgrade in reverse: first lower `metadataVersion` to a value both versions support and wait for `status.kafkaMetadataVersion` to change, then lower `spec.kafka.version` (`documentation/modules/upgrading/proc-downgrade-kafka-kraft.adoc`). "If the cluster is already using the latest metadata version for the current release, you cannot downgrade."

Some features also limit downgrades in their own way. For example, once consumer groups use the new consumer group protocol, "the cluster can only be downgraded to version 3.4.1 or newer" (`upgrade.md`, "Upgrading to 4.0.1"). That does not matter within Strimzi 1.3.1's range, but it shows why the finalize step deserves a pause.

### Clients

Since Kafka 3.0, brokers and clients can be upgraded "independently and in any order" (`documentation/modules/upgrading/con-upgrade-strategies-for-upgrading-clients.adoc`). The hard floor for 4.x brokers is client version 2.1, including Connect and Streams ([[01 - How Kafka Works]]). Clients negotiate protocol versions per request, so an older client simply does not use newer features.

## Node drains and EKS upgrades

EKS replaces worker nodes far more often than Kafka is upgraded: on every Kubernetes minor upgrade, every AMI (Amazon Machine Image) update, and, with Karpenter or EKS Auto Mode, on its own schedule. Each replacement drains the node, which evicts the Kafka pods on it.

### Evictions and PodDisruptionBudgets

A drain does not delete pods directly. It calls the Kubernetes Eviction API for each pod. An eviction is refused if it would break a PodDisruptionBudget (PDB), a resource that says how many pods of a group must stay available. The Kubernetes docs (read 2026-12-10): "When you run `kubectl drain`, the tool tries to evict all of the Pods on the Node". PDBs constrain voluntary disruptions such as drains, but "Involuntary disruptions cannot be prevented by PDBs; however they do count against the budget", and direct pod deletion bypasses them.

Strimzi creates one PDB per component. For Kafka: "A single `PodDisruptionBudget` applies to all associated node pool pods managed by the `Kafka` resource", controllers and brokers together, and "By default, only one pod can be unavailable at a time" (`documentation/api/io.strimzi.api.kafka.model.common.template.PodDisruptionBudgetTemplate.adoc`). Because Strimzi's own pod controller cannot use `maxUnavailable`, the operator writes `minAvailable = number of Kafka pods - maxUnavailable` (`PodDisruptionBudgetUtils.java` line 90, called with `nodes().size()` in `KafkaCluster.java` line 1801). You set `maxUnavailable` in `Kafka.spec.kafka.template.podDisruptionBudget`.

### Why the PDB is not enough on its own

The PDB counts pods that are Ready. A Strimzi broker pod's readiness probe passes when "broker state is 3 (RUNNING)"; a controller pod's passes when it is listening on its controller port 9090 (`docker-images/kafka-based/kafka/scripts/kafka_readiness.sh`). A broker reaches RUNNING once it has started and joined the cluster. Its partition replicas may still be far behind and outside the ISR.

So consider a plain drain of two nodes in a row, with the default PDB:

1. Broker 3's node is drained. Broker 3 is evicted and recreated on a new node. Its replicas fall out of the ISR.
2. Broker 3 becomes Ready a minute later, while it is still copying data. The PDB again has every pod Ready.
3. The drain of the next node evicts broker 4. Every partition with replicas on both 3 and 4 now has an ISR of 1. With `min.insync.replicas=2`, `acks=all` producers to those partitions fail until broker 3 catches up.

No data is lost, but the cluster is less available than the PDB suggests. This is exactly the check the KafkaRoller adds, and the reason for the Drain Cleaner.

### The Strimzi Drain Cleaner

The Strimzi Drain Cleaner is a separate component (image `quay.io/strimzi/drain-cleaner:1.6.1` in the 1.3.1 install files, `packaging/install/drain-cleaner/kubernetes/060-Deployment.yaml`). It registers an admission webhook for pod evictions. When something tries to evict a Kafka pod, it "adds a rolling update annotation to the pods to be drained. This informs the Cluster Operator to perform a rolling update of an evicted pod" (`documentation/assemblies/deploying/assembly-drain-cleaner.adoc`). The KafkaRoller then restarts the pod with its ISR and quorum checks, and because the node is cordoned, the new pod lands on another node.

It has two modes (`documentation/modules/drain-cleaner/proc-drain-cleaner-deploying.adoc`):

| Mode | Setting | Eviction request | PDB needed |
|---|---|---|---|
| Default | `STRIMZI_DENY_EVICTION=true` | Denied; the operator moves the pod instead | No specific PDB. The docs: "better compatibility with various cluster autoscaling tools" |
| Legacy | `STRIMZI_DENY_EVICTION=false` | Allowed, but the PDB must block it | `maxUnavailable: 0` on the Kafka PDB so that Kubernetes never evicts Kafka pods itself |

Without the Drain Cleaner, the documented alternative is to set `maxUnavailable: 0`, watch which pods the drain is stuck on, and annotate them by hand (`documentation/modules/upgrading/con-upgrade-cluster.adoc`).

The drain itself waits while this happens. With the default mode, each eviction attempt is denied until the operator has restarted the pod elsewhere. How long that takes depends on reconciliation timing (up to 2 minutes by default before the operator notices the annotation) and on how fast the previously restarted broker catches up.

### EKS managed node group updates

From the EKS User Guide, "Understand each phase of node updates" (read 2026-12-10):

- The default update strategy launches new nodes first, "in the same Availability Zone as those that are being upgraded". That matters for Kafka because an EBS volume can only attach to an instance "in the same Availability Zone as the volume" (Amazon EBS User Guide, "Attach an Amazon EBS volume", read 2026-12-10). A broker pod with an EBS-backed volume can only be rescheduled in its own zone.
- It updates up to `maxUnavailable` nodes in parallel (default one node).
- For each old node it cordons the node and drains the pods. "If the Pods don't leave the node within 15 minutes and there's no force flag, the upgrade phase fails with a `PodEvictionFailure` error." The force flag deletes the pods instead, bypassing PDBs and the Drain Cleaner.
- "It waits 60 seconds after evicting every Pod" before terminating the node.

Two consequences:

1. If one node hosts several Kafka pods, or a broker takes long to catch up, the 15-minute limit can be reached and the node group update fails with `PodEvictionFailure`. **Rule of thumb:** run at most one Kafka pod per node (pod anti-affinity, [[06 - Kafka on Kubernetes with Strimzi]]) and keep `maxUnavailable` at 1 for node groups that host Kafka. Test by timing a single broker's catch-up after a restart under normal load; it must be well under 15 minutes.
2. Never retry a failed update with the force flag on a node group that hosts Kafka. It deletes pods without any availability check.

Upgrading the EKS control plane itself does not touch pods: "Running applications aren't affected" (EKS User Guide, "Update existing cluster to new Kubernetes version", read 2026-12-10). The control plane can be upgraded one minor version at a time, and can be rolled back to the previous minor version within 7 days. Nodes follow afterwards, which is when Kafka pods move.

### Karpenter and EKS Auto Mode

Karpenter, and EKS Auto Mode which is built on it, replace nodes on their own initiative: when a node is "drifted" (its configuration or AMI is out of date), when it can be consolidated to save cost, and when it expires. The EKS docs for Auto Mode (read 2026-12-10) list the defaults: it "Consolidates underutilized instances", "Terminates instances after 14 days (`expireAfter: 336h`)", "Sets a single disruption budget of 10% of nodes", and "Allows Nodes to be replaced due to drift when a new Auto Mode AMI is released, which occurs roughly once per week". "Amazon EKS Auto Mode limits each node's lifetime to 21 days." When no `terminationGracePeriod` is set on the NodePool, Auto Mode applies 24 hours.

The Karpenter disruption docs (karpenter.sh, v1.15, read 2026-12-10) say the termination controller evicts pods "through the Kubernetes Eviction API, which respects PDBs". But a `terminationGracePeriod` overrides them: pods with blocking PDBs or the `karpenter.sh/do-not-disrupt` annotation are deleted "before the Node's terminationGracePeriod has elapsed", and remaining pods are force-deleted when it ends.

For Kafka this means:

- Expect Kafka pods to move at least every few weeks on Auto Mode, and often weekly. Each move is a broker restart. The Drain Cleaner keeps each one safe, but only within the grace period.
- If a Kafka pod's eviction stays blocked for the whole grace period (for example because the cluster is under-replicated for a day), Karpenter deletes it anyway, with no ISR check.
- **Rule of thumb:** put Kafka on a dedicated NodePool with consolidation limited to empty nodes (`consolidationPolicy: WhenEmpty`, which "Consolidates only empty nodes, so running workloads are never disrupted") and a disruption budget of one node at a time. Watch the restart events to confirm how often brokers actually move.

```mermaid
sequenceDiagram
  participant E as "EKS or Karpenter"
  participant API as "Kubernetes API"
  participant DC as "Drain Cleaner webhook"
  participant CO as "Cluster Operator"
  participant B as "Broker pod"
  E->>API: "cordon node, evict broker pod"
  API->>DC: "eviction request"
  DC->>API: "annotate pod strimzi.io/manual-rolling-update"
  DC-->>API: "deny eviction (default mode)"
  API-->>E: "eviction refused, retry later"
  CO->>API: "next reconciliation sees annotation"
  CO->>CO: "ISR and quorum checks"
  CO->>API: "delete pod"
  API->>B: "SIGTERM, controlled shutdown"
  API->>B: "recreate pod on another node in the same AZ"
  E->>API: "retry eviction: no Kafka pod left, drain completes"
```

## Partition reassignment

Partition reassignment changes which brokers hold a partition's replicas. It is how data moves onto new brokers, off brokers being removed, and how the replication factor changes.

How it works (`docs/operations/basic-kafka-operations.md`, "Expanding your cluster"): "Kafka will add the new server as a follower of the partition it is migrating and allow it to fully replicate the existing data in that partition. When the new server has fully replicated the contents of this partition and joined the in-sync replica one of the existing replicas will delete their partition's data." During the move the partition temporarily has more replicas than its RF, and the new replica's fetches add read load on the leader and network traffic between zones ([[05 - Hardware and Sizing on AWS]]).

The plain Kafka tool is `kafka-reassign-partitions.sh` with three modes: `--generate` proposes a plan for given topics and brokers, `--execute` starts a plan from a JSON file, and `--verify` reports progress. The tool "does not have the capability to automatically study the data distribution", which is why Cruise Control exists. Save the "Current partition replica assignment" it prints: it is your rollback plan.

### Throttling

Reassignment can saturate disks and networks. Kafka throttles it with dynamic broker settings that `kafka-reassign-partitions.sh --throttle` sets for you (`basic-kafka-operations.md`, "Limiting bandwidth usage during data migration"):

```properties
leader.replication.throttled.rate=50000000
follower.replication.throttled.rate=50000000
replica.alter.log.dirs.io.max.bytes.per.second=100000000
```

plus per-topic `leader.replication.throttled.replicas` and `follower.replication.throttled.replicas` lists. Two documented cautions:

- "The throttle should be removed in a timely manner once reassignment completes (by running `bin/kafka-reassign-partitions.sh --verify`)", or normal replication stays throttled.
- If `max(BytesInPerSec) > throttle`, replication may never catch up. Watch `kafka.server:type=FetcherLagMetrics,name=ConsumerLag,clientId=...,topic=...,partition=...`: "The lag should constantly decrease during replication."

### Cordoning and decommissioning

Kafka 4.3 adds cordoning: setting `cordoned.log.dirs` on a broker stops the controller from placing new replicas there. The decommissioning procedure is: cordon the broker, reassign every partition off it, shut it down, then `kafka-cluster.sh unregister` it (`basic-kafka-operations.md`, "Decommissioning brokers"). Strimzi does the cordoning for you during an auto-rebalanced scale-down on Kafka 4.3 or later, by writing `cordoned.log.dirs=*` into the config of brokers that are blocked from removal (`KafkaBrokerConfigurationBuilder.java` lines 846-858).

```properties
cordoned.log.dirs=*
```

On Strimzi, reassign with Cruise Control instead of the plain tool where you can. The Strimzi docs: "Cruise Control is recommended for automated partition reassignments and cluster rebalancing" (`documentation/modules/configuring/proc-scaling-down-a-kafka-cluster.adoc`).

## Cruise Control and KafkaRebalance

Cruise Control is an open-source service, originally from LinkedIn, that models the load on each broker and computes partition moves to balance it. Strimzi 1.3.1 bundles Cruise Control 3.1.0 (`docker-images/artifacts/kafka-thirdparty-libs/4.3.2/pom.xml` line 24). You enable it with `Kafka.spec.cruiseControl`, which deploys one Cruise Control pod per Kafka cluster, and you drive it with `KafkaRebalance` resources ([[06 - Kafka on Kubernetes with Strimzi]] covers the resource fields).

### What it does in Strimzi

The Strimzi docs (`documentation/modules/cruise-control/con-cruise-control-overview.adoc`) name four parts: the Load Monitor collects metrics into a workload model, the Analyzer "generates optimization proposals", the Anomaly Detector "identifies and reports irregularities", and the Executor "applies approved optimization proposals". Metrics come from a metrics reporter in every broker, through the topic `strimzi.cruisecontrol.metrics`, into two more topics Cruise Control creates. "These topics are required for Cruise Control to work properly and must not be deleted or changed."

What Strimzi does not use: "Cruise Control self-healing is not supported." The `self.healing.` settings are among the prefixes Strimzi forbids. Cruise Control never moves data on its own in Strimzi; every move starts from a `KafkaRebalance` or an auto-rebalance you configured.

A fresh Cruise Control has no load model yet. Proposals fail until it has collected enough metric windows. The Cruise Control troubleshooting page says that after a cold start you should "give the CC instance some time (e.g. 5 - 10 minutes)" (`cruise-control/docs/wiki/Troubleshooting.md`, `NotEnoughValidWindowsException`). Strimzi sets 5-minute partition metric windows by default (`CruiseControlConfiguration.java`, `PARTITION_METRICS_WINDOW_MS_CONFIG_KEY` 300000).

### Goals

A goal is one optimization objective, such as "replicas of a partition sit on different racks" or "no broker exceeds its disk capacity". Hard goals must be met for a proposal to exist; soft goals are met as far as possible, in priority order. "The classification of hard and soft goals is fixed in Cruise Control code and cannot be changed" (`con-cruise-control-overview.adoc`). There are three lists in `Kafka.spec.cruiseControl.config`: `goals` (supported), `default.goals` (used when a `KafkaRebalance` names none), and `hard.goals`. A `KafkaRebalance` can name its own `spec.goals`; with `skipHardGoalCheck: true` they need not include every hard goal.

What Strimzi 1.3.1 actually configures when you set nothing (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/cruisecontrol/CruiseControlConfiguration.java` lines 29-128):

| Goal, in priority order | In default goals | Hard |
|---|---|---|
| `RackAwareGoal` | yes | yes |
| `RackAwareDistributionGoal` | yes | no |
| `MinTopicLeadersPerBrokerGoal` | yes | no |
| `ReplicaCapacityGoal` | yes | yes |
| `DiskCapacityGoal` | yes | yes |
| `NetworkInboundCapacityGoal` | only if inbound network capacity is set for every broker | same condition |
| `NetworkOutboundCapacityGoal` | only if outbound network capacity is set for every broker | same condition |
| `CpuCapacityGoal` | yes | yes |
| `ReplicaDistributionGoal` | yes | no |
| `PotentialNwOutGoal` | only if outbound network capacity is set | no |
| `DiskUsageDistributionGoal` | yes | no |
| `NetworkInboundUsageDistributionGoal` | only if inbound network capacity is set | no |
| `NetworkOutboundUsageDistributionGoal` | only if outbound network capacity is set | no |
| `CpuUsageDistributionGoal` | yes | no |
| `TopicReplicaDistributionGoal` | yes | no |
| `LeaderReplicaDistributionGoal` | yes | no |
| `LeaderBytesInDistributionGoal` | only if inbound capacity is set and equal on all brokers | no |

This differs from the goal list in the Strimzi docs, which shows network goals as hard and enabled by default. The practical consequence: **unless you set `brokerCapacity.inboundNetwork` and `outboundNetwork`, rebalances ignore network load.** On EKS the network is often the first limit ([[05 - Hardware and Sizing on AWS]]), so set them from your instance type's baseline bandwidth. Disk and CPU capacity are generated by Strimzi from the volume sizes and the node pool's CPU requests or limits ("Disk and CPU capacity limits are automatically generated by Strimzi", `CruiseControlSpec.adoc`). The docs advise setting CPU requests equal to limits so that the CPU goals see the capacity the broker really has.

### Modes

`KafkaRebalance.spec.mode` (CRD `049-Crd-kafkarebalance.yaml`):

| Mode | Use | `spec.brokers` / volumes |
|---|---|---|
| `full` (default) | Balance load across all brokers | not used |
| `add-brokers` | After scaling up: move replicas onto the new brokers only | new broker IDs, required |
| `remove-brokers` | Before scaling down: move all replicas off the listed brokers | broker IDs to remove, required |
| `remove-disks` | Move replicas off listed JBOD volumes on the same broker | `moveReplicasOffVolumes` |

`spec.rebalanceDisk: true` switches to intra-broker balancing between JBOD disks of each broker; "Cruise Control does not perform inter-broker and intra-broker balancing at the same time" (`con-rebalance-performance.adoc`). `spec.excludedTopics` takes a regular expression of topics to leave alone; their load still counts.

### The proposal and approval cycle

A `KafkaRebalance` moves through states recorded in its status (`api/src/main/java/io/strimzi/api/kafka/model/rebalance/KafkaRebalanceState.java`). You move it on with the `strimzi.io/rebalance` annotation, whose values are `approve`, `stop` and `refresh` (`KafkaRebalanceAnnotation.java`).

```mermaid
stateDiagram-v2
  [*] --> New
  New --> PendingProposal: "proposal requested"
  New --> ProposalReady: "proposal returned at once"
  New --> NotReady: "invalid resource"
  PendingProposal --> ProposalReady: "Cruise Control has a proposal"
  PendingProposal --> NotReady: "Cruise Control error"
  ProposalReady --> Rebalancing: "annotate approve (or auto-approval)"
  ProposalReady --> PendingProposal: "annotate refresh"
  Rebalancing --> Ready: "all moves done"
  Rebalancing --> Stopped: "annotate stop"
  Stopped --> PendingProposal: "annotate refresh"
  NotReady --> PendingProposal: "fix, then annotate refresh"
  Ready --> PendingProposal: "annotate refresh to reuse"
```

What each step means:

- **Proposal.** The status `optimizationResult` summarizes the plan: `numReplicaMovements` and `dataToMoveMB` (moves between brokers, "Relatively high" impact), `numLeaderMovements` ("Relatively low"), intra-broker movements, `monitoredPartitionsPercentage`, and balancedness scores before and after. A ConfigMap with the same name holds per-broker before and after load (`con-cruise-control-overview.adoc`).
- **Approval.** "When you approve a proposal, Cruise Control re-evaluates the cluster state and may recompute the optimization before executing the rebalance." The moves executed can differ from the summary, so refresh a proposal that is more than a few minutes old before approving. Annotation `strimzi.io/rebalance-auto-approval: "true"` on the resource skips the manual step.
- **Execution.** Moves run in batches. Progress is in a ConfigMap referenced by `status.progress.rebalanceProgressConfigMap`, with `estimatedTimeToCompletionInMinutes` and `completedByteMovementPercentage` (`proc-tracking-cluster-rebalance.adoc`).
- **Stop.** `stop` "instructs Cruise Control to finish the current batch of partition reassignments and then stop". Completed moves stay. "The performance of the Kafka cluster in the intermediate (stopped) state might be worse than in the initial state." There is no rollback; generate a new proposal.

### Rebalance tuning

Each setting exists on Cruise Control (`Kafka.spec.cruiseControl.config`) and per rebalance (`KafkaRebalance.spec`). Defaults from `con-rebalance-performance.adoc`, confirmed in `cruise-control/src/main/java/com/linkedin/kafka/cruisecontrol/config/constants/ExecutorConfig.java`:

| Cruise Control property | `KafkaRebalance` field | Default | When to change | Risk |
|---|---|---|---|---|
| `num.concurrent.partition.movements.per.broker` | `concurrentPartitionMovementsPerBroker` | 5 | Lower on a busy cluster; raise for a quiet maintenance window | Higher means more disk, network and leader load per broker |
| `num.concurrent.intra.broker.partition.movements` | `concurrentIntraBrokerPartitionMovements` | 2 | JBOD disk moves only | Disk contention on the broker |
| `num.concurrent.leader.movements` | `concurrentLeaderMovements` | 1000 | Lower if leader moves cause client error bursts | Slower leader balancing |
| `default.replication.throttle` | `replicationThrottle` | none (no limit) | Set it on clusters with steady production traffic | Too low and moves never finish, see [Throttling](#throttling) |
| `default.replica.movement.strategies` | `replicaMovementStrategies` | `BaseReplicaMovementStrategy` | `PrioritizeSmallReplicaMovementStrategy` finishes many small moves first | Strategy changes order only, not total work |

Cruise Control also has a concurrency adjuster that lowers concurrency when broker metrics degrade. In 3.1.0 it is off by default (`concurrency.adjuster.inter.broker.replica.enabled` and `concurrency.adjuster.leadership.enabled`, both false, `cruise-control/docs/wiki/User Guide/Configurations.md`).

```properties
num.concurrent.partition.movements.per.broker=5
num.concurrent.leader.movements=1000
concurrency.adjuster.inter.broker.replica.enabled=false
```

### Auto-rebalancing on scale

With `Kafka.spec.cruiseControl.autoRebalance`, scaling an existing node pool's `spec.replicas` triggers a rebalance automatically: "After adding brokers, topic partitions are redistributed across the new brokers. Before removing brokers, partitions are moved off the brokers being removed" (`documentation/modules/cruise-control/proc-automating-rebalances.adoc`). Each mode, `add-brokers` and `remove-brokers`, can reference a template `KafkaRebalance` with the annotation `strimzi.io/rebalance-template: "true"`. The operator creates a resource named `<cluster_name>-auto-rebalancing-<mode>` and reports progress in `Kafka` `status.autoRebalance`. "Auto-rebalancing is not triggered when creating a new `KafkaNodePool` resource or deleting an existing one." There is no review step: the operator creates the auto-rebalancing resource with `strimzi.io/rebalance-auto-approval: "true"` (`KafkaAutoRebalancingReconciler.java` line 429), so the template's settings are what protect the cluster.

### Changing a topic's replication factor

Changing `KafkaTopic.spec.replicas` is done by the Topic Operator through Cruise Control, so it needs Cruise Control deployed (`documentation/modules/cruise-control/proc-cruise-control-topic-replication.adoc`). Without Cruise Control, the plain Kafka method is a reassignment that lists the extra replicas (`basic-kafka-operations.md`, "Increasing replication factor").

## Scaling brokers

Scaling is done per node pool. In Strimzi 1.3.1, "scale up is only possible for broker-only node pools" and the same holds for scale down (`documentation/modules/configuring/proc-scaling-up-node-pools.adoc`, `proc-scaling-down-node-pools.adoc`).

**Scale up.** Raise `KafkaNodePool.spec.replicas`. New pods get the lowest free node ID unless you assign IDs with annotations. New brokers start empty: "new brokers are used to host only the partitions of newly created topics" (`con-cruise-control-overview.adoc`). Run an `add-brokers` rebalance, or let auto-rebalancing do it.

**Scale down.** Move data off first. Strimzi checks that a broker holds no partition replicas before removing it; "If replicas are found, the scale-down is not done in order to prevent potential data loss" (`documentation/modules/configuring/con-skipping-scale-down-checks.adoc`). The annotation `strimzi.io/skip-broker-scaledown-check="true"` disables the check. Its documented impact: "the presence of topics on the broker being scaled down will likely cause a reconciliation failure". By default the pod with the highest node ID in the pool is removed.

**Controllers.** "Strimzi uses static controller quorums for all deployments", so it does not support adding or removing controller node pools, scaling a pool with the controller role, adding or removing the controller role, or renaming a controller pool (`documentation/assemblies/deploying/assembly-kraft-mode.adoc`). Pick the controller count (3 or 5, [[01 - How Kafka Works]]) and storage at creation time.

## Adding partitions

Partitions can be added, never removed: "Kafka does not currently support reducing the number of partitions for a topic". On Strimzi you raise `KafkaTopic.spec.partitions`. The Kafka docs list the side effects (`basic-kafka-operations.md`, "Modifying topics"):

- **Key mapping changes.** With the default partitioner, "messages with the same key may be routed to different partitions after the expansion, potentially affecting message ordering guarantees for existing keys. Kafka will not attempt to automatically redistribute existing data." For a sink connector writing to S3 per key, or a compacted topic, records for one key are now split across two partitions ([[13 - The S3 Sink in Depth]], [[04 - Storage and Retention]]).
- **Missed data.** Consumers with `auto.offset.reset=latest` "might miss messages produced to the new partitions during the window between partition creation and consumer discovery" ([[03 - Consumers and Groups]]).
- **Delay.** New partitions become visible to clients only after their metadata refresh (`metadata.max.age.ms`).
- **Never on internal topics.** Do not add partitions to `__consumer_offsets`, `__transaction_state`, `__share_group_state` or `__cluster_metadata`. This also applies to Connect's internal topics, whose partition counts are fixed at creation ([[08 - Connect Architecture]]).

New partitions are placed by the controller and do not move existing data, so adding partitions does not by itself rebalance load. **Rule of thumb:** size partition counts at topic creation ([[05 - Hardware and Sizing on AWS]]) and treat later increases as a change for keyed topics that needs the consuming teams' agreement.

## Quotas

Quotas stop one client from taking over a broker. Kafka has two kinds of client quota (`docs/design/design.md`, "Quotas"): network bandwidth quotas, byte-rate thresholds per group of clients, and request rate quotas, "the percentage of time a client can utilize on request handler I/O threads and network threads". They apply to a user, a client ID, or both, and "This quota is defined on a per-broker basis." A client over its quota is not rejected; the broker computes a delay, returns it, and mutes the connection until the delay is over. On the client this shows as latency, with `throttle-time` in the per-client quota metrics `kafka.server:type={Produce|Fetch},user=...,client-id=...` (`docs/operations/monitoring.md`).

Quota overrides "are written to the metadata log" and take effect without restarts. In Strimzi you set them per user in `KafkaUser.spec.quotas` ([[19 - Security, Monitoring and the Wider Family]]) and cluster-wide in `Kafka.spec.kafka.quotas`, with one of two plugins (`documentation/modules/managing/con-choosing-a-quota-plugin.adoc`):

| Plugin | Limits | Use when |
|---|---|---|
| `kafka` (default) | `producerByteRate`, `consumerByteRate` per user per broker, `requestPercentage`, `controllerMutationRate` | You want per-client fairness and a cap on topic create and delete rates |
| `strimzi` | `producerByteRate`, `consumerByteRate` as a total across all clients, `minAvailableBytesPerVolume` or `minAvailableRatioPerVolume`, `excludedPrincipals` | You want to protect the cluster as a whole, especially from full disks |

The `strimzi` plugin's volume limit is the interesting one for operations: it "protects broker disk capacity by throttling producers when available storage drops below the configured byte threshold on any volume". A full EBS volume takes a broker offline; a throttled producer only slows down ([[04 - Storage and Retention]]). Exclude Connect, MirrorMaker 2 and Cruise Control principals with `excludedPrincipals` if they must not be throttled.

## Disaster scenarios

| Scenario | What happens | Recovery | Data loss? |
|---|---|---|---|
| One broker pod crashes | Controller fences it after `broker.session.timeout.ms` (9 s), new leaders are elected ([[01 - How Kafka Works]]). Kubernetes restarts the pod on the same node, or the operator's roller handles it | Automatic. The broker re-syncs and rejoins the ISRs | No, with RF 3 and `min.insync.replicas=2` |
| One worker node lost | Its pods are rescheduled. EBS volumes reattach only in the same zone, so the zone needs spare capacity | Automatic if a node in the zone is free; otherwise pods stay Pending until one is | No |
| One availability zone lost | With rack awareness, each partition loses one replica ([[06 - Kafka on Kubernetes with Strimzi]]). Brokers and controllers in that zone cannot move: their EBS volumes are in it | Wait for the zone, or replace those brokers with new ones elsewhere and reassign | No, if every partition has replicas in three zones and the controllers are spread across zones |
| One broker's EBS volume lost | The broker starts empty and re-replicates everything from leaders | Delete the PVC and pod and let Strimzi recreate them; watch replication traffic | No, with RF 3 |
| Controller majority lost | No metadata changes: no leader elections, no ISR changes, no topic changes ([[01 - How Kafka Works]]) | Restore the controllers. Never format a controller's metadata disk until a majority has the committed data (`hardware-and-os.md`, "Replace KRaft Controller Disk") | Not if controllers come back with their disks |
| Namespace deleted | Pods, PVCs and Strimzi resources are gone. PVs survive only with reclaim policy `Retain` | Strimzi's documented procedure: recreate PVCs bound to the old PVs, redeploy the operator, recreate `KafkaTopic` and `KafkaUser` resources, deploy the `Kafka` resource paused, restore its `status.clusterId` from `meta.properties` on a volume, then unpause (`documentation/modules/managing/proc-cluster-recovery-volume.adoc`) | No, if volumes were retained |
| EKS cluster lost, EBS volumes intact | Same as above, on a new cluster with PVs created by hand for the old volumes | Same procedure (`con-cluster-recovery-scenarios.adoc`) | No, if volumes survive |
| Region lost, or volumes lost | The cluster is gone | Fail over to a replica cluster ([[17 - Replication Between Clusters]]) | Whatever had not been replicated yet |

Two details from the recovery procedure that are easy to miss: "If the User Operator is enabled and Kafka users are not recreated, users are deleted from the Kafka cluster immediately after recovery", and `KafkaTopic` resources must be recreated "with the same configurations, or the Topic Operator will try to update them in Kafka". Keep the Kafka, topic and user resources in Git ([[06 - Kafka on Kubernetes with Strimzi]]).

**Rule of thumb:** use a StorageClass with `reclaimPolicy: Retain` for Kafka volumes. It turns a deleted namespace from a data loss into a recovery exercise. The price is that deleting a cluster on purpose leaves volumes to delete by hand.

## Worked examples

### 1. What the PodDisruptionBudget allows

> [!info] Illustrative. Built from `PodDisruptionBudgetUtils.java` (minAvailable = pods - maxUnavailable) and the PDB template reference. The cluster is the 3-controller, 6-broker layout used elsewhere in this series.

The `Kafka` resource has two node pools: `controllers` (3 pods) and `brokers` (6 pods). Strimzi creates one PDB for all 9 pods.

| `maxUnavailable` | minAvailable = 9 - maxUnavailable | Ready pods now | Ready pods after one eviction | Eviction allowed? |
|---|---|---|---|---|
| 1 (default) | 8 | 9 | 8 | yes |
| 1 (default) | 8 | 8 (one broker still starting) | 7 | **no**: the drain waits |
| 0 | 9 | 9 | 8 | **no**: every eviction waits (legacy Drain Cleaner mode) |

Two lessons. First, a controller eviction and a broker eviction share the same budget, so a drain can never take a controller and a broker at once. Second, with the default budget, once the restarted broker reports Ready the next eviction is allowed, whether or not its replicas have caught up. That is the gap the Drain Cleaner closes.

The legacy-mode setting, checked against `040-Crd-kafka.yaml`:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    version: 4.3.2
    metadataVersion: "4.3-IV0"
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
    template:
      podDisruptionBudget:
        maxUnavailable: 0
      pod:
        terminationGracePeriodSeconds: 120
```

`terminationGracePeriodSeconds: 120` is the value from the Strimzi docs example. **Rule of thumb:** measure how long a clean shutdown takes on your largest broker (time from SIGTERM to process exit in the broker log during a manual roll) and set the grace period to at least twice that.

### 2. Upgrading Kafka 4.2.2 to 4.3.2 with a pinned metadata version

> [!info] Illustrative. Built from `proc-upgrade-kafka-kraft.adoc`, `KRaftVersionChangeCreator.java` and `MetadataVersion.java`. Only the fields that change are shown with their neighbours; the rest of the `Kafka` resource stays as it is.

Starting point, with the metadata version pinned:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    version: 4.2.2
    metadataVersion: "4.2-IV1"
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
```

**Phase 1: binaries.** Change only `version` to `4.3.2`. The operator rolls the 3 controllers, then the 6 brokers, one at a time, each after the ISR and quorum checks. Then check:

| Status field | Expected after phase 1 |
|---|---|
| `status.kafkaVersion` | `4.3.2` |
| `status.kafkaMetadataVersion` | `4.2-IV1` |
| `status.operatorLastSuccessfulVersion` | `1.3.1` |

Rollback at this point: set `version` back to `4.2.2`. Another roll, no metadata change.

**Soak.** Run for as long as your change policy requires. Watch under-replicated partitions, request latency and client errors ([[19 - Security, Monitoring and the Wider Family]]).

**Phase 2: finalize.** Change `metadataVersion` to `"4.3-IV0"`. No pods restart; the operator calls the Admin API. After this, going back to 4.2.x is impossible, because `4.3-IV0` has the metadata-change flag set.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    version: 4.3.2
    metadataVersion: "4.3-IV0"
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
```

How long phase 1 takes, as a rough estimate: 9 pods × (shutdown up to the grace period + start + catch-up). With 30 s shutdown, 60 s start and 90 s catch-up, that is 9 × 180 s = 1,620 s, about 27 minutes, plus waits if a check blocks. Measure catch-up on your own cluster; it grows with partitions per broker and with traffic during the restart.

The value must be quoted: "The value of `metadataVersion` must be a string to prevent it from being interpreted as a floating point number." Unquoted, `4.3` would become the number 4.3.

### 3. How long will a rebalance take?

> [!info] Illustrative. Arithmetic built from the proposal fields in `con-cruise-control-overview.adoc` and the throttle semantics in `basic-kafka-operations.md`. The numbers are placeholders.

A `full` proposal reports `dataToMoveMB: 600000` (600 GB) and `numReplicaMovements: 400`. You set `replicationThrottle: 50000000` (50 MB/s). The Kafka throttle settings are per broker, so the bound depends on how many brokers receive data at the same time.

- If all moves land on one new broker (an `add-brokers` rebalance onto a single broker): 600,000 MB ÷ 50 MB/s = 12,000 s ≈ 3.3 hours at best.
- If moves are spread evenly over 6 receiving brokers: 600,000 ÷ (6 × 50) = 2,000 s ≈ 33 minutes at best.

Check the ceiling against producer traffic: the docs warn that replication cannot progress if `max(BytesInPerSec) > throttle`. If one broker takes 40 MB/s of producer traffic and catches up its normal follower replication through the same path, a 50 MB/s throttle leaves very little for moves. Also check the cross-zone cost: with rack awareness, most moved bytes cross zones ([[05 - Hardware and Sizing on AWS]]). The `estimatedTimeToCompletionInMinutes` field in the progress ConfigMap gives Cruise Control's own estimate once execution starts.

### 4. Scaling up with auto-rebalancing

> [!info] Illustrative. Built from `proc-automating-rebalances.adoc` and the Strimzi example files in `packaging/examples/cruise-control/`. Fields checked against `040-Crd-kafka.yaml`, `045-Crd-kafkanodepool.yaml` and `049-Crd-kafkarebalance.yaml`. Network capacities are placeholders; set them from your instance type's documented baseline bandwidth.

A rebalance template:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaRebalance
metadata:
  name: scaling-template
  annotations:
    strimzi.io/rebalance-template: "true"
spec:
  concurrentPartitionMovementsPerBroker: 3
  replicationThrottle: 50000000
  replicaMovementStrategies:
    - PrioritizeSmallReplicaMovementStrategy
```

Cruise Control with network capacity set, so that the network goals are active, and auto-rebalancing in both directions:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    version: 4.3.2
    metadataVersion: "4.3-IV0"
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
  cruiseControl:
    brokerCapacity:
      inboundNetwork: 100MiB/s
      outboundNetwork: 100MiB/s
    autoRebalance:
      - mode: add-brokers
        template:
          name: scaling-template
      - mode: remove-brokers
        template:
          name: scaling-template
```

Then raise the broker pool from 6 to 7:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: brokers
  labels:
    strimzi.io/cluster: my-cluster
spec:
  replicas: 7
  roles:
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 1000Gi
```

What follows: a new broker pod starts with the lowest free node ID, the operator creates `my-cluster-auto-rebalancing-add-brokers` from the template, `Kafka` `status.autoRebalance.state` shows `RebalanceOnScaleUp`, and returns to `Idle` when done. Without auto-rebalancing you would instead create a `KafkaRebalance` with `mode: add-brokers` and `brokers: [<new id>]` and approve it.

To scale back down to 6, lower `replicas`. The operator first runs the `remove-brokers` rebalance, cordons the broker being removed on Kafka 4.3 (`cordoned.log.dirs=*`), and removes the pod only when it holds no replicas.

### 5. Will the roller restart broker 4 now?

> [!info] Illustrative. Applies the rules in `KafkaAvailability.wouldAffectAvailability` to four partitions.

Broker 4 needs a restart. The partitions it hosts:

| Partition | Replicas | ISR | `min.insync.replicas` | Rule | Result |
|---|---|---|---|---|---|
| `orders-0` | 1, 4, 6 | 1, 4, 6 | 2 | ISR 3 > 2 | safe |
| `orders-1` | 2, 4, 5 | 2, 4 | 2 | ISR = min and broker 4 is in it | **blocks** |
| `audit-0` | 3, 4 | 3, 4 | 2 | replicas (2) ≤ min (2): skipped | allowed, but `acks=all` writes to `audit-0` fail while broker 4 is down |
| `scratch-0` | 4 | 4 | 1 | replicas (1) ≤ min (1): skipped | allowed, `scratch-0` is offline while broker 4 is down |

Broker 4 is not restarted because of `orders-1`. The roller retries for about 2 minutes, then reports the failure; the next reconciliation tries again. Fix: find out why broker 5 is out of the ISR for `orders-1` (slow disk, network, or still catching up from its own restart). `audit-0` and `scratch-0` show the cost of topics with too few replicas: the safety check does not protect them.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| `spec.kafka.metadataVersion` | unset: follows the Kafka version automatically | Always set, quoted | **Documented** behaviour (`proc-upgrade-kafka-kraft.adoc`), confirmed in code; pinning is a **Rule of thumb** so finalizing is deliberate | Raise after each upgrade's soak period | Unset: an upgrade finalizes itself and can no longer be rolled back |
| Topic RF and `min.insync.replicas` | broker defaults (RF 1, min ISR 1) | RF 3, `min.insync.replicas=2` | **Documented**: Strimzi requires it for rolls, drains and upgrades without downtime | Never lower for data you care about | RF ≤ min ISR topics are skipped by the roller's safety check |
| Strimzi Drain Cleaner | not installed | Install, default (deny) mode | **Documented**: Strimzi recommends it for Kubernetes upgrades (`con-upgrade-cluster.adoc`) | Legacy mode only if a tool requires evictions to succeed | Without it, the PDB lets a drain evict a broker whose peer is still catching up |
| PDB `maxUnavailable` | 1 | 1 with the default Drain Cleaner mode; 0 with legacy mode or without the Drain Cleaner | **Documented** (`proc-drain-cleaner-deploying.adoc`) | — | 0 without the Drain Cleaner blocks every drain until someone acts |
| `template.pod.terminationGracePeriodSeconds` | 30 | 120 for large brokers, then measure | **Documented** example value; size it by **Rule of thumb** (twice the measured clean shutdown time) | Raise if brokers run log recovery after planned restarts | Too short: unclean shutdowns and slow restarts. Too long: slower drains |
| Kafka pods per node | no limit | One per node (anti-affinity) | **Rule of thumb**: keeps each drain to one Kafka restart; test by draining one node and timing it | — | Several Kafka pods on one node can exceed the 15-minute managed node group drain limit |
| Managed node group `maxUnavailable` | 1 node | 1 for Kafka node groups | **Documented** default (EKS User Guide) | — | Higher drains several Kafka nodes at once; the Drain Cleaner still serializes, but the 15-minute limit applies per node |
| Karpenter or Auto Mode NodePool for Kafka | Auto Mode: consolidate when underutilized, 14-day expiry, 10% budget | Dedicated NodePool, `WhenEmpty`, budget of one node | **Rule of thumb** from the documented defaults; test by counting broker restart events per week | — | Frequent broker moves; forced deletion after the termination grace period |
| `cruiseControl.brokerCapacity` network | not set: network goals removed | Set inbound and outbound to the instance baseline | Code behaviour (`CruiseControlConfiguration.java`) | Overrides per broker if instance types differ | Unset: proposals can overload brokers' network |
| `replicationThrottle` on rebalances | none | Set on clusters with steady traffic, above the peak per-broker producer rate | **Documented** safety rule (`max(BytesInPerSec) > throttle` stalls) | Raise in maintenance windows | Too low: moves never complete |
| Auto-approval of rebalances | off for `KafkaRebalance` you create; always on for auto-rebalancing, which sets the annotation itself (`KafkaAutoRebalancingReconciler.java` line 429) | Approve `full` rebalances by hand; test scaling templates in non-production before enabling `autoRebalance` | **Rule of thumb**: a reviewed proposal costs minutes, a bad one hours of data movement | — | Unreviewed data movement during peak traffic |
| PV reclaim policy | StorageClass default (often `Delete`) | `Retain` for Kafka volumes | **Documented** recovery prerequisite (`con-cluster-recovery-scenarios.adoc`) | — | Volumes must be deleted by hand when a cluster is retired |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `Kafka` status shows a roll error; a pod "cannot be updated right now" | The ISR check blocks: some partition on that broker is at or below `min.insync.replicas` | Find the under-replicated partitions (`kafka-topics.sh --describe --under-min-isr-partitions`), fix the lagging broker. The roll resumes on the next reconciliation |
| Roll stops with "Pod is unschedulable or is not starting" | A restarted pod cannot be scheduled: no node in its EBS volume's zone has room, or anti-affinity forbids every node | Add a node in that zone. The Strimzi docs suggest a spare worker node when using anti-affinity |
| Restarted broker stays not Ready for a long time | Log recovery after an unclean shutdown; the roller reports logs and segments left | Wait. Next time raise `terminationGracePeriodSeconds` |
| Managed node group update fails with `PodEvictionFailure` | Kafka pods did not leave within 15 minutes: PDB at 0 without the Drain Cleaner, a roll blocked by the ISR check, or several Kafka pods on the node | Fix the cause and retry without force. Never use the force flag on Kafka nodes |
| `acks=all` producers fail during node maintenance | Drains without the Drain Cleaner evicted a second broker while the first was catching up; or a topic has RF ≤ `min.insync.replicas` | Install the Drain Cleaner; fix the topic's RF |
| After a Kafka upgrade, `status.kafkaMetadataVersion` changed by itself | `metadataVersion` was not set | Expected behaviour. Pin it from now on. A 4.3 metadata version cannot go back to 4.2 |
| `MetadataUpdateFailed` warning in `Kafka` status | The requested metadata version change was refused, typically a downgrade across a metadata change | Read the operator log. A downgrade across `4.3-IV0` is not possible; stay on 4.3 |
| "unsupported Kafka version" after an operator upgrade | The new operator does not support the running Kafka version | Set `spec.kafka.version` to a supported version |
| `KafkaRebalance` stuck in `PendingProposal` or `NotReady` with `NotEnoughValidWindowsException` | Cruise Control has not collected enough metrics yet, or the metrics reporter cannot write its topic | Wait 5 to 10 minutes after a cold start; check the `strimzi.cruisecontrol.*` topics are healthy; then `refresh` |
| Proposal fails with an `OptimizationFailureException` about capacity | A hard goal cannot be met, for example insufficient CPU or disk across the cluster | Add brokers, or adjust capacities; `skipHardGoalCheck` with explicit goals only when you accept the trade-off |
| Rebalance runs for hours and replication lag grows | Throttle below producer rate, or concurrency too high for the disks | Raise the throttle or lower concurrency; `stop` and re-plan if needed |
| Scale-down does nothing; broker pod stays | Strimzi's scale-down check found replicas on the broker | Run a `remove-brokers` rebalance first, or enable auto-rebalancing |
| Consumers see keys in new partitions after a partition increase | Default partitioner remapped keys | Expected. Plan partition counts up front; coordinate increases with consumers |
| Brokers move every few days on Auto Mode | Drift, consolidation and expiry defaults | Dedicated NodePool with `WhenEmpty` and a one-node budget |

## Debugging

### Evidence to collect first

All commands are examples to read, not to run against a live cluster from this page.

1. **Operator view.** `Kafka` status conditions and versions, and the restart events: `kubectl get events --field-selector reportingController=strimzi.io/cluster-operator`. The Cluster Operator log shows the roller's decisions ("Rolling Pod ... due to ...", "cannot be updated right now", "will be force-rolled").
2. **Replication state.** `kafka-topics.sh --describe --under-replicated-partitions` and `--under-min-isr-partitions`, run inside a broker pod.
3. **Quorum state.** `kafka-metadata-quorum.sh describe --replication`: the roller's controller check uses the same `LastCaughtUpTimestamp` values.
4. **Feature levels.** `kafka-features.sh --bootstrap-server <host:9092> describe` shows `metadata.version` and every other feature's finalized level.
5. **Kubernetes view.** `kubectl get pdb`, node cordons, pending pods and their events, the Drain Cleaner log ("will be annotated for restart"), and for managed node groups the update's error code.
6. **Rebalance view.** `KafkaRebalance` status and its two ConfigMaps (broker load and progress).

### Metrics that matter for operations

Names from `docs/operations/monitoring.md`, checked in the 4.3.2 code. How Strimzi exposes them is in [[19 - Security, Monitoring and the Wider Family]].

| What | Metric | Healthy value |
|---|---|---|
| Partitions being reassigned | `kafka.server:type=ReplicaManager,name=ReassigningPartitions` | 0 outside rebalances |
| Reassignment traffic | `kafka.server:type=BrokerTopicMetrics,name=ReassignmentBytesInPerSec`, `ReassignmentBytesOutPerSec` | 0 outside rebalances; within your throttle during them |
| Follower progress during moves | `kafka.server:type=FetcherLagMetrics,name=ConsumerLag,clientId=...,topic=...,partition=...` | Decreasing |
| Restart impact | `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `IsrShrinksPerSec` ([[01 - How Kafka Works]]) | Spikes during a roll that return to 0 before the next pod |
| Leader balance after rolls | `kafka.controller:type=KafkaController,name=PreferredReplicaImbalanceCount` | Back near 0 within a few leader-imbalance checks |
| Quota throttling | `kafka.server:type={Produce|Fetch},user=...,client-id=...` attribute `throttle-time` | 0 for clients that should not be throttled |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Rolling restarts and min ISR | Drain Cleaner page: the operator "ensures that the number of in sync replicas for topics are at or above the configured `min.insync.replicas`" (`documentation/assemblies/deploying/assembly-drain-cleaner.adoc`); the requirement is stated as RF ≥ 3 and min ISR = RF − 1 | Partitions whose replica count is ≤ `min.insync.replicas` are skipped and do not block the restart (`cluster-operator/.../operator/resource/KafkaAvailability.java` lines 114-120) | Topics with RF 1, or RF equal to min ISR, lose availability on every roll, drain and upgrade. Audit RF against min ISR |
| Cruise Control default and hard goals | Goal list: `MinTopicLeadersPerBrokerGoal`, network and CPU capacity goals are hard; intra-broker goals listed; capacity goals "are enabled by default" with network default 10000KiB/s (`con-cruise-control-overview.adoc`; `api/...CruiseControlSpec.adoc`) | Hard goals are RackAware, ReplicaCapacity, DiskCapacity, NetworkInbound/OutboundCapacity, CpuCapacity; `MinTopicLeadersPerBrokerGoal` is soft; `RackAwareDistributionGoal` is added; network goals, `PotentialNwOutGoal` and `LeaderBytesInDistributionGoal` are removed unless network capacity is set for every broker (`cluster-operator/.../model/cruisecontrol/CruiseControlConfiguration.java` lines 29-174; `CapacityConfiguration.java` line 219) | Without `brokerCapacity` network values, rebalances ignore network load. Set them |
| Excluded topics field | "If you specified a regular expression in the `spec.excludedTopicsRegex` property" (`con-cruise-control-overview.adoc`, proposal summary table) | The `KafkaRebalance` field is `spec.excludedTopics` (`packaging/install/cluster-operator/049-Crd-kafkarebalance.yaml`) | Use `excludedTopics`; the documented name does not exist |
| Scaling down after a manual reassignment | "edit the `Kafka.spec.kafka.replicas` property of your `Kafka` resource" (`documentation/modules/configuring/proc-scaling-down-a-kafka-cluster.adoc`) | The v1 `Kafka` CRD has no `spec.kafka.replicas`; replicas are set on `KafkaNodePool.spec.replicas` (`packaging/install/cluster-operator/040-Crd-kafka.yaml`, `045-Crd-kafkanodepool.yaml`) | Scale the node pool, not the `Kafka` resource |
| Pod names in manual roll docs | Pods are named `<cluster_name>-kafka-<index_number>` (`documentation/modules/managing/proc-manual-rolling-update-pods.adoc`) | With node pools pods are `<cluster>-<pool>-<node id>`, as other pages show (`proc-scaling-up-node-pools.adoc`) | Find pod names with `kubectl get pods`; do not build them from the old pattern |
| Finalizing an upgrade | Kafka: finalize with `kafka-features.sh upgrade --release-version 4.3` (`docs/getting-started/upgrade.md`) | `--release-version` raises `metadata.version` and every production feature, including `kraft.version` (`tools/src/main/java/org/apache/kafka/tools/FeatureCommand.java` lines 305-320). Strimzi raises only `metadata.version` (`cluster-operator/.../assembly/KRaftMetadataManager.java` lines 140-150) | Upgraded Strimzi clusters keep older levels of other features. Do not run `--release-version` on a Strimzi cluster: it would also change `kraft.version` |
| Static to dynamic quorum | Strimzi: "Migration between static and dynamic controller quorums is not currently supported by Apache Kafka" (`documentation/assemblies/deploying/assembly-kraft-mode.adoc`) | Kafka 4.3.2 docs: "Apache Kafka 4.1 added support for upgrading a cluster from a static controller configuration to a dynamic controller configuration" (`docs/operations/kraft.md`). Strimzi 1.3.1 still writes `controller.quorum.voters` (`KafkaBrokerConfigurationBuilder.java` line 272) | Kafka can do it; Strimzi 1.3.1 does not. Controller pools stay fixed on Strimzi |
| Controlled shutdown setting | Controlled leadership migration "requires using a special setting": `controlled.shutdown.enable=true` (`docs/operations/basic-kafka-operations.md`, "Graceful shutdown") | Default is `true` (`server-common/.../config/ServerConfigs.java` line 102) | Nothing to set; do not set it to false |

## Checklist

- [ ] Every production topic has RF 3 and `min.insync.replicas=2`; no topic has RF ≤ `min.insync.replicas` unless losing availability on every roll is acceptable.
- [ ] `spec.kafka.metadataVersion` is set explicitly and quoted.
- [ ] Each Kafka upgrade is two changes: `version` first, `metadataVersion` after a soak period, with `status.kafkaVersion` and `status.kafkaMetadataVersion` checked after each.
- [ ] Before an operator upgrade, the running Kafka version is supported by both the old and the new operator.
- [ ] Helm upgrades are followed by applying the new CRDs.
- [ ] Nobody runs `kafka-features.sh upgrade --release-version` on a Strimzi cluster.
- [ ] The Strimzi Drain Cleaner is installed, and the PDB setting matches its mode.
- [ ] Kafka pods run one per node, and each zone has spare capacity for a rescheduled Kafka pod.
- [ ] Kafka node groups use `maxUnavailable: 1`; nobody uses the force flag on them.
- [ ] Karpenter or Auto Mode NodePools for Kafka limit consolidation and disruption.
- [ ] `terminationGracePeriodSeconds` is sized from a measured clean shutdown.
- [ ] Cruise Control has `brokerCapacity` network values; proposals are reviewed and refreshed before approval.
- [ ] Rebalances on busy clusters set a `replicationThrottle` above the peak per-broker producer rate.
- [ ] Partition increases on keyed topics are agreed with the consuming teams first.
- [ ] Kafka volumes use `reclaimPolicy: Retain`, and `Kafka`, `KafkaNodePool`, `KafkaTopic` and `KafkaUser` resources live in Git.
- [ ] Restart events from the Cluster Operator are collected and reviewed.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1. Cruise Control paths are in the GitHub repository `linkedin/cruise-control` at tag 3.1.0.

Kafka documentation:

- `docs/getting-started/upgrade.md`: upgrade procedure, metadata downgrade rule, notable changes 4.0 to 4.3.2.
- `docs/operations/basic-kafka-operations.md`: graceful shutdown, leadership balancing, modifying topics, expanding the cluster, decommissioning, increasing RF, throttling.
- `docs/operations/kraft.md`: static and dynamic quorums, `kraft.version` upgrade.
- `docs/operations/hardware-and-os.md`: replacing a controller disk.
- `docs/operations/monitoring.md`: reassignment and quota metrics.
- `docs/design/design.md`: quotas.

Kafka code: `server-common/.../common/MetadataVersion.java`, `Feature.java`, `KRaftVersion.java`; `metadata/.../controller/FeatureControlManager.java`; `tools/.../tools/FeatureCommand.java`; `core/src/main/scala/kafka/server/BrokerServer.scala`, `KafkaBroker.scala`, `ReplicaManager.scala`; `server-common/.../config/ServerConfigs.java`; `storage/.../log/metrics/BrokerTopicMetrics.java`.

Strimzi documentation (`documentation/`): `assemblies/upgrading/*`, `modules/upgrading/*`, `assemblies/deploying/assembly-drain-cleaner.adoc`, `assemblies/deploying/assembly-rolling-updates.adoc`, `assemblies/deploying/assembly-kraft-mode.adoc`, `modules/drain-cleaner/*`, `modules/managing/*` (manual rolls, recovery, quotas), `modules/cruise-control/*`, `modules/configuring/` (maintenance windows, termination grace period, node pool scaling, scale-down checks), `modules/deploying/proc-operator-restart-events.adoc`, `modules/operators/con-configuring-cluster-operator.adoc`, `api/...PodDisruptionBudgetTemplate.adoc`, `api/...CruiseControlSpec.adoc`, `shared/attributes.adoc`.

Strimzi code and packaging: `kafka-versions.yaml`; `cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/resource/KafkaRoller.java`, `KafkaAvailability.java`, `KafkaQuorumCheck.java`; `.../operator/assembly/KRaftVersionChangeCreator.java`, `KRaftMetadataManager.java`, `KafkaReconciler.java`; `.../model/PodDisruptionBudgetUtils.java`, `KafkaCluster.java`, `KafkaBrokerConfigurationBuilder.java`, `RestartReason.java`, `cruisecontrol/CruiseControlConfiguration.java`, `cruisecontrol/CapacityConfiguration.java`; `operator-common/.../BackOff.java`; `api/.../rebalance/KafkaRebalanceState.java`, `KafkaRebalanceAnnotation.java`; `api/.../template/PodTemplate.java`; `docker-images/kafka-based/kafka/scripts/kafka_readiness.sh`, `kafka_run.sh`; `docker-images/artifacts/kafka-thirdparty-libs/4.3.2/pom.xml`; `packaging/install/cluster-operator/040-Crd-kafka.yaml`, `045-Crd-kafkanodepool.yaml`, `049-Crd-kafkarebalance.yaml`; `packaging/install/drain-cleaner/kubernetes/060-Deployment.yaml`; `packaging/examples/cruise-control/`.

Cruise Control 3.1.0: `docs/wiki/User Guide/Configurations.md`, `docs/wiki/Troubleshooting.md`, `cruise-control/src/main/java/com/linkedin/kafka/cruisecontrol/config/constants/ExecutorConfig.java`.

Other official pages, read 2026-12-10:

- Amazon EKS User Guide, "Understand each phase of node updates": https://docs.aws.amazon.com/eks/latest/userguide/managed-node-update-behavior.html
- Amazon EKS User Guide, "Update existing cluster to new Kubernetes version": https://docs.aws.amazon.com/eks/latest/userguide/update-cluster.html
- Amazon EKS User Guide, "Create a Node Pool for EKS Auto Mode": https://docs.aws.amazon.com/eks/latest/userguide/create-node-pool.html
- Amazon EBS User Guide, "Attach an Amazon EBS volume to an Amazon EC2 instance": https://docs.aws.amazon.com/ebs/latest/userguide/ebs-attaching-volume.html
- Karpenter documentation (v1.15), "Disruption": https://karpenter.sh/docs/concepts/disruption/
- Kubernetes documentation, "Disruptions": https://kubernetes.io/docs/concepts/workloads/pods/disruptions/

## Self-check questions

1. A broker hosts a partition with RF 3, `min.insync.replicas=2` and ISR {2, 4}. Will Strimzi restart broker 4? What if the same partition had RF 2 and `min.insync.replicas=2`?
2. You change `spec.kafka.version` from 4.2.2 to 4.3.2 on a cluster with no `metadataVersion` set. What happens to the metadata version, and can you still go back to 4.2.2 next week?
3. Why can a plain `kubectl drain` with Strimzi's default PodDisruptionBudget still leave partitions below `min.insync.replicas`?
4. In its default mode, what does the Strimzi Drain Cleaner do with an eviction request for a broker pod, and who actually restarts the pod?
5. An EKS managed node group update fails with `PodEvictionFailure` on a Kafka node. Name two likely causes and the one fix you should not use.
6. A `full` rebalance proposal looks good, but you approve it an hour later. Why might the executed moves differ from the summary, and what should you have done?
7. Why might a Cruise Control rebalance on a default Strimzi setup overload a broker's network, and how do you prevent it?
8. Why should you not run `kafka-features.sh upgrade --release-version 4.3` on a Strimzi-managed cluster?

> [!success]- Answers
> 1. No. The ISR size (2) equals `min.insync.replicas` and broker 4 is in the ISR, so restarting it would drop the ISR to 1 and stall `acks=all` producers; the roller retries and then gives up until the next reconciliation. With RF 2 and `min.insync.replicas=2` the replica count is not greater than the minimum, so the check skips the partition and the restart goes ahead, and `acks=all` writes to it fail while broker 4 is down.
> 2. Strimzi keeps `4.2-IV1` while pods run mixed versions, then on the next reconciliation after the roll sets the default for 4.3.2, `4.3-IV0`. Because `4.3-IV0` changed the metadata format, Kafka refuses the downgrade to `4.2-IV1`, so you cannot go back to 4.2.2.
> 3. The PDB counts Ready pods. A broker pod is Ready when the broker process is running, before its replicas have rejoined the ISRs. The drain may then evict the next broker while the first is still catching up.
> 4. It annotates the pod with `strimzi.io/manual-rolling-update="true"` and denies the eviction. The Cluster Operator sees the annotation on its next reconciliation and restarts the pod through the KafkaRoller, with the ISR and quorum checks; the new pod lands on another node because the old one is cordoned.
> 5. Causes: a PDB with `maxUnavailable: 0` and no Drain Cleaner; a restart blocked by the ISR check because the cluster is under-replicated; several Kafka pods on the node, or a slow catch-up, taking longer than 15 minutes. Do not retry with the force flag: it deletes pods without any availability check.
> 6. On approval Cruise Control re-evaluates the current cluster state and may recompute the optimization, so after an hour the load and the moves can be different. Refresh the proposal (`strimzi.io/rebalance=refresh`), review it, then approve.
> 7. Unless `brokerCapacity.inboundNetwork` and `outboundNetwork` are set for every broker, Strimzi removes the network capacity and distribution goals from the default and hard goals, so proposals ignore network load. Set the capacities from the instance type's baseline bandwidth.
> 8. It raises every production feature to the 4.3 defaults, including `kraft.version` 1, which turns the static controller quorum dynamic. Strimzi 1.3.1 only supports static quorums and manages only `metadata.version` itself; use `spec.kafka.metadataVersion` instead.

**Next:** [[08 - Connect Architecture]]
