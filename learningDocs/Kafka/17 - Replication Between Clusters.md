#kafka #connect #operations

# Replication Between Clusters

> [!abstract] What you will learn
> - What MirrorMaker 2 is, and what its three connectors (source, checkpoint, heartbeat) each do, with the internal topics each one creates and on which cluster.
> - How replication policies name remote topics, why `DefaultReplicationPolicy` prevents loops and `IdentityReplicationPolicy` cannot, and where each fits.
> - Exactly what is and is not replicated (data, topic configurations, ACLs, partitions, consumer offsets), with every sync setting's default.
> - How offset translation works, how accurate it is, and what a consumer sees after a failover: duplicates by design, and the cases that leave gaps.
> - Exactly-once replication and its conditions, dedicated mode versus a Connect cluster, and the Strimzi 1.3.1 `KafkaMirrorMaker2` resource.
> - Active-passive and active-active designs, and a failover and a failback step by step with what can go wrong at each step.
> - How to measure replication lag and the data-loss window, and how Amazon MSK Replicator and Confluent Cluster Linking differ at a high level.

## Summary

A Kafka cluster replicates partitions between its own brokers ([[01 - How Kafka Works]]). That protects against a broker or an availability zone failing, but not against losing the whole cluster, its region, or its data through a mistake. For that you keep a second cluster and copy data to it. Apache Kafka's tool for this is MirrorMaker 2 (MM2). The docs: "MirrorMaker is built on top of the Kafka Connect framework" and it "uses Connectors to consume from source clusters and produce to target clusters" (`docs/operations/geo-replication-(cross-cluster-data-mirroring).md`, called "the geo-replication page" below).

MM2 is three Connect source connectors ([[08 - Connect Architecture]]). `MirrorSourceConnector` copies records, creates the remote topics and keeps their partitions, configurations and ACLs (access control lists, the broker's permission rules) in step. `MirrorCheckpointConnector` translates consumer group offsets from the source cluster into offsets that are valid on the target cluster. `MirrorHeartbeatConnector` writes a small record every second so you can see that a replication flow is alive. Replication is asynchronous: a record acknowledged by the source cluster may not have reached the target yet. The records not yet copied when a source cluster dies are the data you lose in an unplanned failover.

Offsets are not preserved. The same record usually has a different offset on the target, so consumers cannot reuse their source offsets. MM2 records pairs of matching offsets ("offset syncs") and translates committed group offsets with them. The translation is deliberately conservative: it never points past the true position, so a consumer that fails over reads some records again. It does not skip records, except in the specific cases listed in this file.

By default MM2 renames topics: `orders` from cluster `primary` becomes `primary.orders` on the target. That lets it detect and stop replication loops, which is what makes two-way (active-active) replication safe. `IdentityReplicationPolicy` keeps the original names, which makes failover simpler for one-way (active-passive) replication, but then MM2 cannot detect loops at all.

On Strimzi you run MM2 with a `KafkaMirrorMaker2` resource. It is a Connect cluster that keeps its state on the target cluster and runs the source and checkpoint connectors for each mirror. In Strimzi 1.3.1 (`kafka.strimzi.io/v1`) the heartbeat connector is no longer part of that resource.

Failover is easy to start and hard to do cleanly; failback is harder. The Strimzi docs' advice for active-passive is to treat the failed cluster as lost, rebuild it empty, and mirror back from the cluster that took over. Alternatives exist: Amazon MSK Replicator if both ends are MSK (or the target is), and Confluent Cluster Linking if the target runs Confluent Server or Confluent Cloud. Both are outlined at the end; the vendors in general are compared in [[19 - Security, Monitoring and the Wider Family]].

## Terms this file adds

Connect terms (worker, connector, task, source offset, internal topics, Connect leader, rebalance) keep the meanings in the glossary of [[08 - Connect Architecture]]; Kafka terms (broker, topic, partition, offset, consumer group, group coordinator) keep the meanings in [[01 - How Kafka Works]]. Consumer offsets, commits and `auto.offset.reset` are explained in [[03 - Consumers and Groups]].

| Term | Meaning in this file |
|---|---|
| MirrorMaker 2 (MM2) | Kafka's cross-cluster replication tool: three Connect source connectors plus an optional launcher for "dedicated mode". The older MirrorMaker 1 was removed in Kafka 4.0 (`docs/getting-started/upgrade.md`). |
| Cluster alias | A short name you give each cluster in MM2's configuration, for example `primary` and `dr`. It appears in remote topic names and internal topic names, so choose it once and never change it. |
| Source cluster, target cluster | The cluster MM2 reads from and the cluster it writes to, for one replication flow. |
| Replication flow | One direction of replication, written `{source}->{target}`, for example `primary->dr`. Two-way replication is two flows. |
| Remote topic | A topic on the target cluster that holds data replicated from a source topic. With the default policy it is named `<source alias>.<topic>`. |
| Replication policy | The class that decides remote topic names and internal topic names (`replication.policy.class`). |
| Offset sync | A record pairing an offset on a source partition with the matching offset on the target partition. Written to the offset-syncs topic. |
| Checkpoint | A record giving a consumer group's committed offset on the source, translated to the target. Written to the checkpoints topic. |
| Heartbeat | A record with a timestamp written every second by the heartbeat connector, replicated like any data, to show that a flow is alive. |
| Offset translation | Turning a group's source offset into a target offset using offset syncs. |
| Active-passive | One cluster serves all clients; the other only receives replicated data and waits. |
| Active-active | Both clusters serve clients and replicate to each other. |
| Failover, failback | Moving clients to the other cluster; moving them back afterwards. |
| RPO, RTO | Recovery point objective: how much recent data you may lose, as a time window. Recovery time objective: how long the switch may take. |
| Dedicated mode | Running MM2 with `bin/connect-mirror-maker.sh`, which starts its own Connect workers from one MM2 properties file, instead of running the connectors on a Connect cluster you manage. |

## MirrorMaker 2 in one picture

```mermaid
flowchart LR
  subgraph P["Source cluster (alias primary)"]
    PT["orders"]
    PG["__consumer_offsets: group billing"]
    OS["mm2-offset-syncs.dr.internal (default location)"]
  end
  subgraph M["Connect cluster running MM2 (state on the target)"]
    SC["MirrorSourceConnector primary->dr"]
    CC["MirrorCheckpointConnector primary->dr"]
  end
  subgraph D["Target cluster (alias dr)"]
    RT["primary.orders"]
    CP["primary.checkpoints.internal"]
    DG["__consumer_offsets: group billing (only if sync.group.offsets.enabled)"]
    CI["Connect internal topics: config, offset, status"]
  end
  PT -- "consume" --> SC
  SC -- "produce same partition, key, value, headers, timestamp" --> RT
  SC -- "offset syncs" --> OS
  PG -- "read committed offsets" --> CC
  OS -- "read syncs" --> CC
  CC -- "checkpoints" --> CP
  CC -. "write translated offsets when the group is empty on dr" .-> DG
  M -- "state" --> CI
```

Three things to take from the picture. First, every arrow that carries data starts at a consumer on one cluster and ends at a producer on another: MM2 is an ordinary Kafka client, so it is bound by client settings, quotas and ACLs on both sides. Second, by default MM2 writes to the source cluster too (the offset-syncs topic), so it needs write access there; `offset-syncs.topic.location=target` removes that. Third, consumer groups are not "moved". MM2 only publishes translated positions; your consumers decide when to use them.

## The three connectors

| Connector | What it does | Tasks | Reads | Writes |
|---|---|---|---|---|
| `MirrorSourceConnector` | Copies records from the source topics that pass the topic filter to remote topics. Creates remote topics and partitions, syncs topic configurations and topic ACLs, and emits offset syncs. | Up to `tasks.max`; the source topic partitions are spread round-robin over the tasks, so at most one task per partition (`MirrorSourceConnector.taskConfigs`). | Source topics (a plain consumer with manual assignment, no consumer group), source topic metadata, configurations and ACLs. | Remote topics on the target; the offset-syncs topic (on the source by default). |
| `MirrorCheckpointConnector` | Lists the source cluster's consumer groups that pass the group filter and have committed offsets for at least one replicated topic, translates their offsets, writes checkpoints, and optionally commits the translated offsets on the target. | Up to `tasks.max`; groups are divided between tasks (`MirrorCheckpointConnector.taskConfigs`). | Source group offsets (Admin API), the offset-syncs topic, its own checkpoints topic at start. | The checkpoints topic on the target; `__consumer_offsets` on the target if `sync.group.offsets.enabled=true`. |
| `MirrorHeartbeatConnector` | Emits one heartbeat record per `emit.heartbeats.interval.seconds` (default 1). | Always one. | Nothing. | The `heartbeats` topic on the cluster that is the target of its own configuration. |

Sources: the classes named, and `MirrorMaker.CONNECTOR_CLASSES`. The heartbeat direction needs care. In dedicated mode, the comment in `MirrorMakerConfig.clusterPairs` explains that a flow A->B with heartbeats needs two herders: "B->A for the MirrorHeartbeatConnector (emits heartbeats into A for monitoring replication health)" and "A->B for the MirrorSourceConnector (actual replication flow)". The heartbeats written into A are then replicated to B as `A.heartbeats`, so their arrival time on B measures the whole flow. Strimzi's docs say the same of their setup: "it produces heartbeat records to the source Kafka cluster" (`con-config-mirrormaker2-connectors.adoc`).

All three connectors pass record bytes through unchanged. Dedicated mode defaults the key, value and header converters to `ByteArrayConverter` (`MirrorMakerConfig.workerConfig`), and Strimzi sets the same three defaults for `KafkaMirrorMaker2` workers (`KafkaMirrorMaker2Configuration.java`). Records keep their partition number, key, value, headers and timestamp (`MirrorSourceTask.convertRecord`). Headers matter for schema IDs carried in headers ([[16 - Schemas and Schema Registry]]); MM2 copies them.

## Internal topics and where they live

| Topic | Created by | On which cluster | Partitions | Default name and replication factor |
|---|---|---|---|---|
| Offset-syncs | `MirrorSourceConnector` (the checkpoint connector reads it) | Source by default; target if `offset-syncs.topic.location=target` | 1, compacted | `mm2-offset-syncs.<other cluster alias>.internal`: on the source it carries the target alias, on the target the source alias (`MirrorSourceConfig.offsetSyncsTopic`). RF `offset-syncs.topic.replication.factor`, default 3. |
| Checkpoints | `MirrorCheckpointConnector` | Target | 1, compacted | `<source alias>.checkpoints.internal`. RF `checkpoints.topic.replication.factor`, default 3. |
| Heartbeats | `MirrorHeartbeatConnector` | The heartbeat connector's own target | 1, compacted | `heartbeats`, replicated onward as `<alias>.heartbeats`. RF `heartbeats.topic.replication.factor`, default 3. |
| Connect config, offset, status | The Connect workers ([[08 - Connect Architecture]]) | The Connect cluster's Kafka cluster: always the target for `KafkaMirrorMaker2` and for dedicated mode | 1, 25, 5 | Strimzi: required `spec.target.configStorageTopic` and friends. Dedicated mode: `mm2-configs.<source>.internal`, `mm2-offsets.<source>.internal`, `mm2-status.<source>.internal`, worker group `<source>-mm2` (`MirrorMakerConfig.workerConfig`). |

Sources: `MirrorUtils.createSinglePartitionCompactedTopic`, `ReplicationPolicy.java`, `DefaultReplicationPolicy.java`, the three `*Config.java` classes; Strimzi `con-config-mirrormaker2-sync.adoc` for the topic formats.

Where MM2 keeps its own position matters for failures. The source task does not commit to a consumer group. Its position on each source partition is a Connect source offset, keyed by cluster alias, topic and partition, in the Connect offset topic on the target (`MirrorSourceTask.loadOffset`, `MirrorUtils.wrapPartition`). So `kafka-consumer-groups.sh` on the source shows no group for MM2, and lag must be measured another way ([Lag and the data-loss window](#lag-and-the-data-loss-window)). A task with no stored offset for a partition does not seek; its consumer starts from `auto.offset.reset`, which MM2 sets to `earliest` unless you override it (`MirrorConnectorConfig.sourceConsumerConfig`). A new flow therefore copies everything still retained on the source.

> [!warning] Internal topics are replicated unless their names are excluded
> The default topic filter copies every topic except those matching `topics.exclude` (default `mm2.*\.internal, .*\.replica, __.*`) and those the policy calls internal: names starting with `__` or `.`, and MM2's own `mm2...internal` and `...checkpoints.internal` topics (`ReplicationPolicy.isInternalTopic`). A Connect cluster's internal topics named like `data-connect-offsets` ([[08 - Connect Architecture]]), a `KafkaMirrorMaker2` cluster's own internal topics in an active-active setup, and Schema Registry's `_schemas` (one underscore) all pass that filter. Strimzi's example names its MM2 internal topics `__my-mirror-maker-2-config` and so on, with the comment "internal topics should be prefixed with __ to be excluded from mirroring by default" (`packaging/examples/mirror-maker/kafka-mirror-maker-2.yaml`). Prefer an explicit `topicsPattern` over `.*`.

## Replication policies and topic naming

The replication policy decides the remote topic name and, when reading a topic name, which cluster it came from. MM2 uses that second ability to stop loops: before replicating a topic it asks the policy where the topic came from and, recursively, where that came from; if the answer is the target cluster, the topic is a cycle and is skipped (`MirrorSourceConnector.isCycle`, `shouldReplicateTopic`).

| | `DefaultReplicationPolicy` (default) | `IdentityReplicationPolicy` |
|---|---|---|
| Remote name of `orders` from `primary` | `primary.orders` (separator from `replication.policy.separator`, default `.`) | `orders` |
| Heartbeats topic | `primary.heartbeats` | `primary.heartbeats` too: the identity policy defers to the default one for names ending in `heartbeats` (`IdentityReplicationPolicy.formatRemoteTopic`) |
| Loop detection | Yes: `primary.orders` is never sent back to `primary` | None. The class comment: "MirrorMaker is not able to prevent cycles when using this replication policy, so take care that your replication topology is acyclic" |
| Several sources into one target | Topics stay separate per source | Same-named topics from different sources merge into one topic |
| Consumers after failover | Must read a different topic name (`primary.orders` plus the new local `orders`), for example by a pattern subscription | Read the same name |
| Fits | Active-active, aggregation, anything with more than one direction (Strimzi: "recommended for bidirectional replication") | One-way replication: active-passive, migration, rebuilding a cluster (Strimzi: "suitable for unidirectional replication, migration, or failover scenarios", `con-config-mirrormaker2-topic-names.adoc`) |

The geo-replication page explains why topics are renamed by default: so "that events ... from different clusters are not written to the same topic-partition". Its active-active example adds that flows defined in the same configuration need no extra `topics.exclude` to avoid loops. That is true only with a policy that renames.

> [!danger] Identity naming plus two-way replication is an endless loop
> With `IdentityReplicationPolicy` on both `primary->dr` and `dr->primary`, a record produced to `orders` on `primary` is copied to `orders` on `dr`, then copied back to `orders` on `primary`, and so on: every record multiplies forever and both clusters fill up. `isCycle` cannot help because the identity policy cannot tell a remote topic from a local one by its name. Never enable both directions for the same topics with this policy. For failback, stop the forward flow before starting the reverse one (see [Failback](#failback-step-by-step)).

Three naming details that cause surprises:

- **Every MM2 connector must agree.** Strimzi: "Configure the following properties with the same values in both the `MirrorSourceConnector` and `MirrorCheckpointConnector`: `replication.policy.class`, `replication.policy.separator`, `offset-syncs.topic.location`, and `topic.filter.class`. If these properties do not match, replication or offset synchronization can fail" (`con-config-mirrormaker2-connectors.adoc`).
- **Dots in your own topic names.** The default policy reads everything before the first separator as a cluster alias (`DefaultReplicationPolicy.topicSource`). A local topic named `dr.audit` on `primary` therefore looks like a topic that came from `dr`, and the `primary->dr` flow skips it as a cycle without an error. **Rule of thumb**: no local topic name should start with any cluster alias followed by the separator. Check by listing the remote topics on the target after the first refresh.
- **The separator also changes internal topic names** unless `replication.policy.internal.topic.separator.enabled=false` (default `true`), which keeps `.` for internal topics only (`DefaultReplicationPolicy.configure`).

## What is replicated, and what is not

Every periodic job below runs inside the connector on its own timer. A change on the source reaches the target only at the next run, so each interval is also a window in which the two clusters differ.

| Item | Replicated? | Setting and default | Details from the code |
|---|---|---|---|
| Records | Yes | `topics` (`.*`), `topics.exclude` (`mm2.*\.internal, .*\.replica, __.*`) | Same partition number, key, value, headers, timestamp. Offsets differ. |
| New topics | Yes, after detection | `refresh.topics.enabled` (`true`), `refresh.topics.interval.seconds` (600) | Created with the source's partition count and `replication.factor` (default 2) and the filtered source configuration (`createNewTopics`). Topics that appear on the source are found up to 10 minutes later. Records already in them are still copied, because a new partition starts from `earliest`. |
| New partitions | Yes, same timer | as above | Target partitions are increased to match (`createNewPartitions`). Never decreased. |
| Topic deletion | No | none | The refresh logs deleted partitions but never deletes remote topics (`refreshTopicPartitions`). |
| Records deleted by retention or `DeleteRecords` | No | none | The target applies its own retention. |
| Topic configurations | Yes | `sync.topic.configs.enabled` (`true`), `sync.topic.configs.interval.seconds` (600), `config.properties.exclude`, `use.defaults.from` (`target`) | Read-only, sensitive and static broker settings are skipped. Excluded by default: `follower.replication.throttled.replicas`, `leader.replication.throttled.replicas`, `message.timestamp.difference.max.ms`, `log.message.timestamp.before.max.ms`, `log.message.timestamp.after.max.ms`, `message.timestamp.type`, `unclean.leader.election.enable`, `min.insync.replicas` (`DefaultConfigPropertyFilter`). Properties at their default on the source are deleted on the target, so the target's own default applies (`incrementalAlterConfigs`). |
| Replication factor | No | `replication.factor` (2) for new remote topics | Set once at creation. Strimzi's example uses `-1`, the broker default. |
| Topic ACLs | Yes | `sync.topic.acls.enabled` (`true`), `sync.topic.acls.interval.seconds` (600) | Only `LITERAL` topic ACLs; `PREFIXED` and other resource types are skipped. `ALLOW WRITE` is not copied. `ALLOW ALL` is copied as `ALLOW READ`. Copied to the remote topic name. Never deleted on the target (`syncTopicAcls`, `targetAclBinding`, `shouldReplicateAcl`). If the source has no authorizer, the sync logs once and does nothing. |
| Group, transactional ID and cluster ACLs | No | none | Strimzi: "Additional ACL rules may still be required ... for example, ACLs for other resource types such as consumer groups or transactional IDs" (`con-config-mirrormaker2-sync-acls.adoc`). |
| Consumer group offsets, as checkpoints | Yes | `emit.checkpoints.enabled` (`true`), `emit.checkpoints.interval.seconds` (60), `groups` (`.*`), `groups.exclude` (`console-consumer-.*, connect-.*, __.*`), `refresh.groups.interval.seconds` (600) | Only groups that have offsets for at least one topic passing the topic filter. Only classic and new-protocol consumer groups are listed (`ListGroupsOptions.forConsumerGroups`); share groups are not. |
| Consumer group offsets, committed on the target | Only if enabled | `sync.group.offsets.enabled` (`false`), `sync.group.offsets.interval.seconds` (60) | Written only while the group has no active members on the target, and only forward (`MirrorCheckpointTask.syncGroupOffset`). |
| Transactions | Not as transactions | `consumer.isolation.level` on the source consumer | MM2 copies committed records only if its source consumer reads `read_committed`; the docs recommend it. Target transactions exist only with exactly-once enabled. |
| Schema Registry data | Only as an ordinary topic | | See [[16 - Schemas and Schema Registry]]: the target needs the same schema IDs. |

Defaults from `MirrorSourceConfig.java`, `MirrorCheckpointConfig.java`, `MirrorHeartbeatConfig.java`, `MirrorConnectorConfig.java`, `DefaultTopicFilter.java`, `DefaultGroupFilter.java` and `DefaultConfigPropertyFilter.java`; these classes generate the MirrorMaker configuration reference (`docs/configuration/mirrormaker-configs.md`).

> [!warning] Sink connector groups are excluded by default
> `groups.exclude` defaults to `console-consumer-.*, connect-.*, __.*`. Every sink connector's consumer group is `connect-<connector name>` ([[08 - Connect Architecture]]), so the S3 sink's position is not checkpointed unless you change the exclusion. A sink started on the target with no translated offsets begins at `auto.offset.reset=earliest`, which Connect sets for sink consumers, and rewrites the whole retained topic. Worked example 4 shows the effect on S3.

> [!warning] ACL sync grants read access that Strimzi's page says it does not copy
> Strimzi's ACL page says "The `ALLOW ALL` topic ACL is not copied". In the 4.3.2 code an `ALLOW ALL` topic ACL on the source becomes an `ALLOW READ` ACL for the same principal on the remote topic (`MirrorSourceConnector.targetAclBinding`). Principals with broad rights on `primary` can therefore read the replicated data on `dr`. Review what ACL sync will create before enabling it, or manage target ACLs yourself. See [Where documentation and code differ](#where-documentation-and-code-differ).

> [!warning] The topic exclusion default in the docs is out of date
> The geo-replication page gives `topics.exclude = .*[\-\.]internal, .*\.replica, __.*`. The 4.3.2 code default is `mm2.*\.internal, .*\.replica, __.*`, after KIP-1074 (`upgrade.md`). Topics such as `payments-internal` or `audit.internal` were excluded under the old rule and are replicated now. If you relied on that, set `topics.exclude` explicitly. See [Where documentation and code differ](#where-documentation-and-code-differ).

## Offset translation

### Why offsets differ

A remote partition gets the same records in the same order, but rarely the same offsets: replication may have started after the source's oldest records were deleted, transaction markers on the source are not copied, aborted records are skipped with `read_committed`, compaction removes records on each side independently, and a restarted task can write a few records twice. Translation exists because of this. With `IdentityReplicationPolicy` the topic names match, but offsets still do not.

### How offset syncs are written

For each replicated record, after the target acknowledges it, the source task compares the source (upstream) and target (downstream) offsets with the last sync it emitted for that partition (`OffsetSyncWriter.PartitionState.update`). It queues a new offset sync immediately when:

- it has not emitted one for this partition since the task started,
- the target offset has moved `offset.lag.max` (default 100) or more past the last sync,
- the source offsets are not consecutive (records were skipped: aborted transactions, compaction, deletions), or
- the target offset went backwards (the remote topic was truncated or recreated).

Otherwise the newest pair is held back and sent at the task's next offset commit (`MirrorSourceTask.commit`, every `offset.flush.interval.ms`), "to ensure that low-volume topics aren't left with persistent lag at the end of the topic" (code comment). At most 10 syncs are in flight at once; more wait (`MAX_OUTSTANDING_OFFSET_SYNCS`). Offset syncs go to partition 0 of the single-partition offset-syncs topic.

### How translation works

The checkpoint task reads the offset-syncs topic into memory. For each partition it keeps 64 syncs, spaced roughly exponentially back from the newest, so recent positions are translated precisely and older ones coarsely (`OffsetSyncStore`, class comment). To translate a group's committed source offset `g` it takes the newest sync `(u, d)` with `u ≤ g` and returns (`OffsetSyncStore.translateDownstream`):

- `d` if `g = u`,
- `d + 1` if `g > u`. The code comment: "we cannot estimate how many offsets from the upstream topic will be written vs dropped. If we overestimate, then we may skip the correct offset and have data loss."
- no checkpoint at all if every remembered sync is newer than `g` ("Offset is too far in the past to translate accurately"), or if the store has not finished its first read of the offset-syncs topic.

```mermaid
flowchart LR
  subgraph S["Source partition orders-0"]
    S1["offset 5200 (sync)"] --> S2["5201 ... 5249"] --> S3["5250: group billing committed here"]
  end
  subgraph T["Target partition primary.orders-0"]
    T1["offset 4980 (same record as 5200)"] --> T2["4981 ... 5029"] --> T3["5030: true equivalent"]
  end
  S1 -. "offset sync (5200, 4980)" .-> T1
  S3 -. "translated to 4980 + 1 = 4981" .-> T2
```

Checkpoints are emitted every `emit.checkpoints.interval.seconds` and are kept monotonic: a new checkpoint that would move the target position backwards is dropped unless the source group itself rewound (`MirrorCheckpointTask.checkpointIsMoreRecent`).

### How accurate is it?

The translated position is never ahead of the true one. It is behind by:

| Cause | Size | Source |
|---|---|---|
| Distance from the last usable sync | For a group near the end of the partition, under about `offset.lag.max` records (default 100), plus whatever arrived since the held-back sync was last flushed. For a group far behind the end, much more, because older syncs are spaced exponentially. | `OffsetSyncWriter`, `OffsetSyncStore` |
| Checkpoint age | The group keeps consuming on the source for up to `emit.checkpoints.interval.seconds` (60 s) after the checkpoint was computed. | `MirrorCheckpointConfig` |
| Target commit age (if syncing to `__consumer_offsets`) | Up to another `sync.group.offsets.interval.seconds` (60 s). | `MirrorCheckpointConfig` |
| The source group's own commit interval | The consumer's uncommitted progress is invisible to MM2 ([[03 - Consumers and Groups]]). | |

AWS describes its own replicator in the same terms, which is a useful cross-check of the idea: translation "errs on the side of at-least-once delivery, meaning consumers may re-read a small number of messages after failover" ([MSK Replicator offset sync](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-bidirectional-offset-sync.html), read 2026-12-10).

### What a consumer sees after failover

| Situation | What the consumer sees |
|---|---|
| Group checkpointed, failover planned (producers stopped, MM2 caught up) | Some duplicates: the records between the translated and the true position. No gaps. |
| Group checkpointed, source lost suddenly | Duplicates as above, and the records MM2 had not copied are missing from the target entirely: they are data loss, not a consumer skip. |
| Group too far behind (no usable sync) or never checkpointed | No translated offset. The consumer starts from its own `auto.offset.reset`: `earliest` gives many duplicates; `latest` skips everything up to the end: a gap. |
| Group was active on the target when MM2 tried to commit | Nothing committed; MM2 logs `Unable to sync offsets for consumer group ... This is likely caused by consumers currently using this group in the target cluster.` |
| Group excluded by `groups.exclude` (for example `connect-*`) | As "never checkpointed". |
| Remote topic recreated or truncated on the target | Syncs restart and older checkpoints are invalid; verify positions by hand. |

> [!tip] Make consumers idempotent before you need failover
> Every failover with MM2 produces duplicates. Design consumers and sinks so that reprocessing a few minutes of records is harmless ([[10 - Connect Delivery Guarantees]]), and set `auto.offset.reset` deliberately on every consumer that might start on the target without a translated offset.

### Using checkpoints without automatic sync

With `sync.group.offsets.enabled=false` (the default), checkpoints only sit in `<source>.checkpoints.internal`. You apply them yourself during failover: Java clients can call `RemoteClusterUtils.translateOffsets(properties, remoteClusterAlias, consumerGroupId, timeout)`, which reads the checkpoints topic and returns target offsets (`connect/mirror-client`, `RemoteClusterUtils.java`; Strimzi `con-config-mirrormaker2-sync.adoc` mentions it), and then commit them with `kafka-consumer-groups.sh --reset-offsets` or the Admin API while the group is stopped. Enabling the sync does the commit for you, continuously, for every group that is empty on the target.

## Exactly-once replication

`MirrorSourceConnector` supports Connect's exactly-once source mode ([[10 - Connect Delivery Guarantees]]). With it, the replicated records and the MM2 source offsets for them are written in one transaction on the target, so a restarted task neither loses nor duplicates records in the remote topic.

Conditions, from the geo-replication page, the Connect user guide and the code:

1. The workers have `exactly.once.source.support=enabled`, with the two-step `preparing` then `enabled` roll on an existing cluster. On a Strimzi Connect cluster this is the procedure in [[10 - Connect Delivery Guarantees]] worked example 3. In dedicated mode the docs say exactly-once is "supported for dedicated MirrorMaker clusters as of version 3.5.0", set per target cluster (`us-east.exactly.once.source.support = enabled`), and also needs `dedicated.mode.enable.internal.rest = true` and a REST `listeners` address, which "it is highly recommended to secure".
2. The source consumer reads `read_committed`. The connector reports exactly-once support only then (`MirrorSourceConnector.exactlyOnceSupport`); with `exactly.once.support=required` and another isolation level, validation fails with "MirrorSourceConnector can only provide exactly-once guarantees when its source consumer is configured with isolation.level set to 'read_committed'; otherwise, records from aborted and uncommitted transactions will be replicated". The docs recommend `read_committed` for MM2 in any case.
3. Readers of the remote topics use `isolation.level=read_committed`, or they also see aborted target transactions.

What it does not cover: offset syncs and checkpoints are written by separate, non-transactional producers, so translation stays approximate; it does nothing for records not yet replicated when the source dies; and it adds the costs listed in [[10 - Connect Delivery Guarantees]]. For a disaster recovery copy, duplicates in the remote topic matter less than the data-loss window, so **Rule of thumb**: enable it when consumers of the remote topics cannot tolerate duplicates from MM2 restarts, and measure the throughput change first.

## Dedicated mode or a Connect cluster

| | Dedicated mode (`connect-mirror-maker.sh mm2.properties`) | Connectors on a Connect cluster (Strimzi `KafkaMirrorMaker2`, or `KafkaConnect` plus `KafkaConnector`) |
|---|---|---|
| Configuration | One properties file with `clusters`, `{alias}.bootstrap.servers`, `{source}->{target}.enabled` and per-flow overrides | One connector configuration per connector and flow; Strimzi generates them from the resource |
| Workers | One herder (a Connect worker group) per enabled source->target pair, with state on the target cluster | One Connect cluster with state on its own Kafka cluster (the target) |
| Defaults it fills in | Group ID `<source>-mm2`, internal topics `mm2-*.<source>.internal`, byte-array converters (`MirrorMakerConfig.workerConfig`) | Whatever you or Strimzi set |
| REST API | None for users; an internal REST server only with `dedicated.mode.enable.internal.rest=true` (default `false`), "that allows multi-node clusters to operate correctly" (`MirrorMakerConfig`) | Full Connect REST API, offsets API, Strimzi status |
| Config changes | Restart the processes: "To make configuration changes take effect, the MirrorMaker process(es) must be restarted" | Update the connector; Strimzi reconciles |
| Pitfall the docs name | Processes share configuration through the target cluster, so two processes with different settings for the same flow "would be racy"; keep one shared configuration | Strimzi requires each Connect cluster on the same target to have its own group ID and internal topics (`con-config-mm2-multiple-instances.adoc`) |
| On EKS with Strimzi | Not managed by the operator | The supported path |

The geo-replication page recommends running MM2 next to the target cluster, "consume from remote, produce to local", because "Kafka producers typically struggle more with unreliable or high-latency network connections than Kafka consumers". In dedicated mode `--clusters <alias>` limits a process to flows that write to nearby clusters. With `KafkaMirrorMaker2`, deploy the resource in the target's Kubernetes cluster.

## MirrorMaker 2 on Strimzi: the KafkaMirrorMaker2 resource

Strimzi 1.3.1 serves `KafkaMirrorMaker2` only as `kafka.strimzi.io/v1` (`packaging/install/cluster-operator/048-Crd-kafkamirrormaker2.yaml`). The `v1` shape differs from older examples you will find: the `connectCluster`, `clusters`, `sourceCluster`, `targetCluster` and `heartbeatConnector` fields are gone, replaced by `spec.target` and `spec.mirrors[].source` (`CHANGELOG.md`).

| Field | Required | What it does |
|---|---|---|
| `replicas` | yes | Number of Connect worker pods. |
| `target.alias`, `target.bootstrapServers` | yes | The target cluster. "The target Kafka cluster is used by the underlying Kafka Connect framework for its internal topics" (CRD description). |
| `target.groupId`, `target.configStorageTopic`, `target.offsetStorageTopic`, `target.statusStorageTopic` | yes | The Connect cluster's identity on the target ([[08 - Connect Architecture]]). Unique per Connect cluster on that Kafka cluster. |
| `target.tls`, `target.authentication`, `target.config` | no | TLS trust, client authentication (`tls`, `scram-sha-256`, `scram-sha-512`, `plain`, `custom`), and worker settings. The worker settings rules are those of `KafkaConnect` ([[11 - Running Connect]]); forbidden prefixes include `group.id`, the storage topics, `ssl.`, `sasl.`, `security.`, `listeners`, `plugin.path`, `rest.` and `bootstrap.servers` (`KafkaMirrorMaker2ClusterSpec.FORBIDDEN_PREFIXES`). |
| `mirrors[].source.alias`, `.bootstrapServers`, `.tls`, `.authentication`, `.config` | alias and bootstrap yes | The source cluster. `config` here is passed to the connectors with the prefix `source.cluster.`. |
| `mirrors[].sourceConnector`, `.checkpointConnector` | source connector in practice | Each has `tasksMax`, `config`, `state`, `autoRestart`, `version`, `listOffsets`, `alterOffsets`, like a `KafkaConnector` ([[11 - Running Connect]]). `config` cannot set `name`, `connector.class`, `tasks.max` or `connector.plugin.version`. Omit `checkpointConnector` to run without offset translation. |
| `mirrors[].topicsPattern`, `.topicsExcludePattern`, `.groupsPattern`, `.groupsExcludePattern` | no | Written into the connector configurations as `topics`, `topics.exclude`, `groups`, `groups.exclude` (`KafkaMirrorMaker2Connectors.prepareMirrorMaker2ConnectorConfig`). Unset means the Kafka defaults above. |
| `version`, `resources`, `jvmOptions`, `rack`, `logging`, `metricsConfig`, `template` and others | no | As for `KafkaConnect`. |

What the operator does with it:

- It runs a Connect cluster named `<name>-mirrormaker2` (pods, headless service, `<name>-mirrormaker2-api` REST service, ConfigMap, network policy, PodDisruptionBudget) (`ref-list-of-mirrormaker2-resources.adoc`).
- It creates one connector per mirror and type, named `<source alias>-><target alias>.MirrorSourceConnector` and `<source alias>-><target alias>.MirrorCheckpointConnector` (`KafkaMirrorMaker2Connectors.generateConnectorDefinitions`). These are not separate `KafkaConnector` resources you can edit.
- It defaults the three converters to `ByteArrayConverter` (`KafkaMirrorMaker2Configuration.java`).
- It does not run a heartbeat connector. Strimzi: "`MirrorHeartbeatConnector` is not configurable through the `KafkaMirrorMaker2` custom resource. To run a `MirrorHeartbeatConnector`, use a separate `KafkaConnect` and `KafkaConnector` custom resource" (`con-config-mirrormaker2-connectors.adoc`). Without it there are no `heartbeats` topics, and you rely on metrics for liveness.
- Offsets of the MM2 connectors are listed or changed with the annotations `strimzi.io/connector-offsets` and `strimzi.io/mirrormaker-connector=<connector name>` (`con-config-mirrormaker2-sync.adoc`).

Client settings go into the connector `config` (Strimzi `con-config-mirrormaker2-producers-consumers.adoc`): `producer.override.*` for the producer that writes replicated records to the target (it is the Connect task's producer), `producer.*` for the offset-syncs producer, `consumer.*` for the source consumer, and on the checkpoint connector `consumer.*` for the offset-syncs reader. Strimzi warns: "Producer and consumer configuration options depend on the MirrorMaker 2 implementation, and may be subject to change."

The ACLs MM2 needs are listed in `proc-config-mirrormaker2-securing-connection.adoc`. In short: on the source, `Read` and `DescribeConfigs` on every mirrored topic, `Describe` on the cluster and on every checkpointed group, and `Create`, `DescribeConfigs`, `Read`, `Write` on the offset-syncs topic unless it lives on the target; on the target, the Connect group and internal topic ACLs, `Create`, `Alter`, `AlterConfigs`, `Write` on every remote topic, and access to the checkpoints topic and the synced groups. ACL sync reads the source's ACLs (an Admin `describeAcls` call, which needs the cluster `Describe` already in that list) and creates ACLs on the target. Strimzi notes that ACL sync "is not compatible with the User Operator. If you use the User Operator, set `sync.topic.acls.enabled` to `false`" (`con-config-mirrormaker2-sync-acls.adoc`).

## Designs

### Active-passive

```mermaid
flowchart LR
  subgraph R1["Region 1"]
    APP["Producers and consumers"] --> P["Cluster primary"]
  end
  subgraph R2["Region 2"]
    MM["KafkaMirrorMaker2 (near the target)"] --> D["Cluster dr: remote topics, checkpoints"]
    IDLE["Standby consumers and connectors: stopped"]
  end
  P -- "consume over the WAN" --> MM
```

All clients use `primary`. One flow, `primary->dr`. The DR (disaster recovery) cluster holds copies and translated offsets, and nothing writes to the remote topics except MM2. Strimzi notes: "Write operations on target topics are not prevented, but they can cause conflicts and should be avoided" (`con-overview-mirrormaker2.adoc`).

| Choice | `DefaultReplicationPolicy` | `IdentityReplicationPolicy` |
|---|---|---|
| Names on `dr` | `primary.orders` | `orders` |
| After failover, producers write to | A new local `orders` on `dr` (which MM2 does not create; create it with matching settings) | The same `orders`, which now mixes replicated and new records |
| After failover, consumers read | `primary.orders` to finish, plus `orders`: a pattern subscription such as `.*orders` or a code change | `orders`, unchanged |
| Translated offsets refer to | `primary.orders` | `orders` |
| Failback | Two topics per stream to reconcile | Reverse the flow on a cleaned cluster with the same policy |
| Risk | Client changes at the worst moment | A loop if someone enables the reverse flow while the forward one runs |

**Rule of thumb**: for pure disaster recovery to a passive cluster that nobody writes to, the identity policy makes failover a bootstrap-address change, which is easier to rehearse. For anything with two directions, use the default policy. Write the choice down: changing the policy later means new remote topics and a full re-copy.

### Active-active

```mermaid
flowchart LR
  subgraph A["Cluster east"]
    AO["orders (local writes)"]
    AW["west.orders (from west)"]
  end
  subgraph B["Cluster west"]
    BO["orders (local writes)"]
    BE["east.orders (from east)"]
  end
  AO -- "east->west" --> BE
  BO -- "west->east" --> AW
```

Both clusters take writes for their local clients. Each needs its own `KafkaMirrorMaker2` next to it, reading from the other: "A MirrorMaker 2 cluster is required at each target destination" (`con-overview-mirrormaker2.adoc`). The default policy keeps the streams apart and stops `east.orders` from going back to `east`. Consumers that need the global view subscribe to both `orders` and `<other>.orders`; Strimzi: "Consumers can subscribe to both source and remote topics within the same cluster".

What active-active does not give you:

- **No global order.** Records for one key produced in both regions land in two topics with no order between them. Route each key's writes to one home region if order matters.
- **No shared consumer progress.** Strimzi: "As consumer groups are active in both clusters, consumer offsets for replicated topics are not synchronized back to the source cluster." Each region's group processes its own copy; a group that switches region relies on checkpoints and gets duplicates.
- **Twice the replication traffic and twice the MM2 to run.** Cross-region transfer is billed per GB on AWS; size it with the formulas in [[05 - Hardware and Sizing on AWS]].

### Other topologies

The geo-replication page lists aggregation (`A->K, B->K, C->K`), fan-out (`K->A, K->B, K->C`) and forwarding (`A->B, B->C`). With the default policy, multi-hop names stack: `A.orders` on `B`, forwarded by a `B->C` flow, becomes `B.A.orders` on `C`. A topic is never sent back to a cluster named in it: with `A->B` and `B->A`, the topic `B.orders` on `A` is skipped by the `A->B` flow (`isCycle`). `MirrorClient.replicationHops` and the `heartbeats` topics let tools compute how far a cluster is from another.

## Failover, step by step

Two kinds of failover differ in what you can still do on the source.

### Planned failover (source healthy: migration, region drill)

| Step | Action | What can go wrong |
|---|---|---|
| 1 | Check that MM2 is healthy: connectors and tasks `RUNNING`, replication latency low, checkpoints recent for every group you care about. | A group is not checkpointed (excluded, too far behind, never committed). Fix before starting. |
| 2 | Stop producers on `primary` (or make the topics read-only with ACLs). | Some producer was forgotten; its later writes stay on `primary`. |
| 3 | Wait until MM2 has copied everything: the source consumer's `records-lag` is 0 on every partition, and `record-age-ms` stops growing. | Waiting on a metric that only updates when records flow: confirm with end offsets on both sides (Debugging). |
| 4 | Stop consumers on `primary`, all members of each group together, and let them commit. | Members stopped one by one rebalance and commit at different points. Strimzi: "switch all members of a consumer group together as soon as possible". |
| 5 | Wait one checkpoint interval and one sync interval (60 s + 60 s by default), then confirm the translated offsets: the groups on `dr` (if syncing) or the output of `RemoteClusterUtils.translateOffsets`. | The group was active on `dr` and MM2 could not commit; or offsets were committed to `primary.orders` but the consumers will read `orders` (naming mismatch). |
| 6 | Stop the checkpoint connector (`state: stopped`), so it cannot move offsets after consumers start. | Left running, it only commits for empty groups and only forward, but a consumer that restarts on `dr` could get a newer offset mid-incident. |
| 7 | Start consumers on `dr`, then producers on `dr`. With the default policy, producers write to `orders` and consumers read `primary.orders` and `orders`. | Producers start before consumers have caught up on remote topics: order between old and new records for a key is lost if they are in different topics. |
| 8 | Stop the `primary->dr` source connector. | Left running against a `primary` that someone writes to again, it copies those writes into `dr` behind your new data. |

### Unplanned failover (source lost)

| Step | Action | What can go wrong |
|---|---|---|
| 1 | Declare the failover and record the time. Freeze `primary` access if it is only partly down, so clients do not split between clusters. | A partly working `primary` keeps taking writes from some clients: split brain. |
| 2 | Record the replication state from `dr`'s side: the last replicated record time per topic (heartbeats or the newest timestamp in each remote partition) and the last checkpoint per group. This is your actual data loss. | Nobody captures it, so nobody knows which records to recover later. |
| 3 | Stop the `primary->dr` connectors, or they keep failing and restarting. | `autoRestart` loops fill logs; harmless but noisy. |
| 4 | Apply the translated offsets to the groups on `dr` (already done if `sync.group.offsets.enabled=true`). | Groups without checkpoints start at `auto.offset.reset`. |
| 5 | Start consumers, connectors and producers on `dr`. For sink connectors, see worked example 4. | Sinks rewrite data; downstream systems see duplicates. |
| 6 | Keep a record of what was lost: records on `primary` after the last replicated offset of each partition. If `primary`'s disks survive, they can be read later. | Treating the old cluster as reusable as-is (see failback). |

What the failed cluster still holds after an unplanned failover is the core problem of failback: its partitions contain records that never reached `dr`, and its consumer groups point at positions that `dr` has moved past.

## Failback, step by step

Strimzi's guidance for active-passive is explicit: "It is technically possible to reverse roles in MirrorMaker 2 by swapping the source and target clusters ... However, this approach risks data duplication, as records mirrored to the passive cluster may be mirrored back to the original active cluster ... For a simpler and more reliable failback process, rebuild the original active cluster in a clean state and mirror data from the disaster recovery cluster" (`con-mm2-recovery.adoc`). The steps below follow that page.

| Step | Action (Strimzi `con-mm2-recovery.adoc`) | What can go wrong |
|---|---|---|
| 1 | Remove the old `primary->dr` `KafkaMirrorMaker2`. | Left in place, it resumes when `primary` returns and copies stale or divergent data into `dr`. |
| 2 | Decide what to do with records only `primary` has (from step 6 above). Export them if they matter, for example with a consumer reading from the last replicated offsets. | They are dropped silently when the cluster is rebuilt. |
| 3 | Rebuild `primary` empty, with the original topic and user configuration. | Old data left on disk, or an old cluster ID, mixes with the new copy. |
| 4 | Deploy a new `dr->primary` mirror, with `IdentityReplicationPolicy` "to prevent automatic renaming of topics". It copies everything from `dr` (the new source task starts at `earliest`). | With the default policy you get `dr.orders` on `primary`. With identity, never also run `primary->dr`: loop. |
| 5 | Wait until `primary` has all data and the checkpoints for every group are current. | Retention on `dr` shorter than the outage: older records cannot be copied back. |
| 6 | Optional: move clients back to `primary` using the planned failover procedure, now in the `dr->primary` direction. | The same duplicate window as any failover. |
| 7 | Once clients are back, remove `dr->primary` and recreate `primary->dr`. If `dr` used the default policy before, its old `primary.orders` topics are now stale history; delete or keep them deliberately. | Recreating `primary->dr` with the identity policy while `dr` still has the `orders` topics written during the outage merges old and new data into them. Clean `dr` first, as in step 3. |

> [!question] Verify against current documentation
> Kafka's docs do not describe a failback procedure. Translating a group's offsets from a remote topic (`primary.orders` on `dr`) back to its original topic on `primary` needs offset syncs for that topic in the reverse flow, and the reverse flow never replicates `primary.orders` back to `primary` (it is a cycle). Reading the 4.3.2 code (`MirrorCheckpointTask.renameTopicPartition`, `OffsetSyncStore.translateDownstream`), the reverse checkpoint connector therefore has nothing to translate such groups with. Treat consumer positions on failback as a manual reset, and test the exact sequence in a staging pair of clusters before relying on it.

## Lag and the data-loss window

### What to measure

MM2 does not commit to a consumer group on the source, so the usual group lag tools show nothing for it. Use these instead:

| Signal | Where | What it tells you |
|---|---|---|
| `replication-latency-ms` (and `-min`, `-max`, `-avg`) | `kafka.connect.mirror:type=MirrorSourceConnector`, per target topic and partition | "time it takes records to propagate source->target": target acknowledgement time minus the record's timestamp (`MirrorSourceTask.commitRecord`). |
| `record-age-ms` (and variants) | same | "age of records when they are replicated": poll time minus record timestamp. Rises when MM2 falls behind. |
| `record-rate`, `byte-rate`, `record-count`, `byte-count` | same | Throughput per partition. |
| `checkpoint-latency-ms` | `kafka.connect.mirror:type=MirrorCheckpointConnector`, per group, topic, partition | "time it takes to replicate consumer offsets". |
| `records-lag`, `records-lag-max` | `kafka.consumer:type=consumer-fetch-manager-metrics` for the source consumer (client ID ends with `replication-consumer`) | Records between MM2's position and the end of each source partition: the backlog in records. |
| Connect task metrics | `kafka.connect:type=source-task-metrics` and worker metrics ([[08 - Connect Architecture]], [[15 - Connect Troubleshooting]]) | Failed or restarting tasks, rebalances. |
| `<source>.heartbeats` on the target | A consumer reading the newest record's timestamp | End-to-end freshness of the flow, even with no business traffic. Needs a heartbeat connector; not part of `KafkaMirrorMaker2`. |

Metric names from the geo-replication page and `MirrorSourceLegacyMetrics.java`. The page notes: "These metrics do not differentiate between created-at and log-append timestamps." If producers set their own record timestamps (CreateTime, [[02 - Producers]]), age and latency include whatever skew those timestamps carry. In 4.3.2 the source connector also offers a new metric naming, enabled by `metric.names.formats` (default `legacy`; the setting is marked deprecated and says the legacy names go away in Kafka 5.0). Strimzi's example Prometheus rules map the legacy names to `kafka_connect_mirror_mirrorsourceconnector_*` and export the consumer's per-partition `-lag` metrics (`packaging/examples/metrics/kafka-mirror-maker-2-metrics.yaml`).

### The data-loss window

In an unplanned failover you lose, per partition, the records the source acknowledged that MM2 had not yet written to the target. As a time window:

```text
RPO (data-loss window) at failure time ≈ age of the oldest record not yet on the target
                                     ≈ record-age-ms (current backlog) + replication time in flight
```

As a record count, it is the source consumer's `records-lag` at that moment, plus records in flight in MM2's producer. Neither is a constant: the window is small while MM2 keeps up and grows with every MM2 outage. Things that grow it, with their size:

| Cause | Window it adds | Source |
|---|---|---|
| MM2 worker pod restart (non-leader) | Up to `scheduled.rebalance.max.delay.ms` (default 300000 ms) plus detection, while its tasks are unassigned | [[08 - Connect Architecture]] |
| New topic on the source | Records in it are copied after the next refresh, up to `refresh.topics.interval.seconds` (600 s) later; if the source dies before that, the whole topic is missing | `MirrorSourceConfig` |
| New consumer group | No checkpoint until the next group refresh, up to `refresh.groups.interval.seconds` (600 s) | `MirrorCheckpointConfig` |
| Network throughput between regions below the produce rate | Lag grows without bound until traffic falls | Rule of thumb; size with [[05 - Hardware and Sizing on AWS]] |
| Source retention shorter than an MM2 outage | Records deleted before MM2 reads them are lost even without a disaster; the source consumer resets to `earliest` and skips them | `MirrorConnectorConfig.sourceConsumerConfig` |

> [!tip] Alert on the window, not on throughput
> **Rule of thumb**: alert when `replication-latency-ms-max` or `record-age-ms-max` on any partition exceeds your RPO divided by two, and when any MM2 task is not `RUNNING` for longer than a few minutes. The first catches a slow flow, the second a stopped one, which the latency metrics only reveal once records arrive again. Test the alert by pausing the source connector in staging and timing how long it takes to fire.

## Alternatives at a glance

Both alternatives below come from their vendors' official pages, read 2026-12-10; [[19 - Security, Monitoring and the Wider Family]] compares the vendors more generally.

| | MirrorMaker 2 (this file) | Amazon MSK Replicator | Confluent Cluster Linking |
|---|---|---|---|
| What runs it | Connect workers you operate (Strimzi on EKS) | A managed AWS feature; "MSK Replicator automatically scales the underlying resources" | Built into Confluent Server and Confluent Cloud brokers: "Cluster Linking does not require running Connect to move messages between clusters" |
| Clusters supported | Any Kafka clusters | Between MSK clusters "in the same AWS account", same or different Region; also "from self-managed Apache Kafka clusters ... to Amazon MSK Provisioned clusters" | "The source cluster can be Kafka, Confluent Server, or Confluent Cloud. The destination cluster must be Confluent Server"; the version table lists Kafka 3.8 or later as a source |
| Offsets on the target | Different; translated by checkpoints | Different; "MSK Replicator automatically translates the offsets" | Preserved: "Mirror topics maintain globally consistent offsets", "migration and failover without offset translation" |
| Topic naming | Policy class (prefix or identity) | "Prefixed (default) or Identical topic name replication"; identical names avoid loops using a record header `__mskmr` | Mirror topics are "exact mirrors" of the source topics; a link can add a `cluster.link.prefix`, which then rules out the reverse APIs used for failover |
| Metadata | Topic configs, literal topic ACLs, group offsets | "topic configuration, Access Control Lists (ACLs), and consumer group offsets"; only literal topic ACLs; "does not replicate write ACLs"; IAM policies not replicated | Topic configurations, consumer offsets and ACLs ("Cluster Linking syncs access control lists (ACLs) between clusters") |
| Starting point for new topics | `earliest` | "By default ... from the latest offset"; "Any messages produced to the source topic before the topic has been created on the target cluster will not be replicated", unless configured to start from earliest | Not checked for this file |
| Failback of offsets | Not automatic (see above) | Only with two replicators, identical names and "enhanced offset syncing"; legacy mode has "No failback support" | Not checked for this file |
| Transactions | Copies committed records with `read_committed`; exactly-once on the target is optional | Not checked for this file | "Cluster Linking doesn't support mirroring topics that contain messages produced using the Kafka transactions feature" |
| Licence or cost model | Apache License 2.0, you pay for the compute | AWS pricing | "Confluent Server includes Cluster Linking at no licensing cost beyond the Enterprise license subscription" |

Pages: [MSK Replicator overview](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator.html), [How replication works](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-how-replication-works.html), [Topic naming](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-topic-naming.html), [Metadata and ACL replication](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-metadata-acl.html), [Consumer group offset synchronization](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-bidirectional-offset-sync.html), [Cluster Linking for Confluent Platform](https://docs.confluent.io/platform/current/multi-dc-deployments/cluster-linking/index.html), all read 2026-12-10.

For a team running Apache Kafka on Strimzi: Cluster Linking needs Confluent Server as the destination, and MSK Replicator needs MSK as the target. Either means moving the DR side to that vendor. MM2 is the option that keeps both sides on open-source Kafka.

## Worked examples

### 1. Active-passive disaster recovery on Strimzi

> [!info] Illustrative. Built from the `KafkaMirrorMaker2` CRD (`048-Crd-kafkamirrormaker2.yaml`) and the Strimzi pages `con-config-mirrormaker2.adoc`, `con-config-mirrormaker2-sync.adoc`, `con-config-mirrormaker2-topic-names.adoc` and `proc-config-mirrormaker2-securing-connection.adoc`, with defaults from the 4.3.2 MM2 config classes. The DR cluster `events-dr` runs in namespace `kafka` of the EKS cluster in the second region; `primary` is reached through its external listener. Secret names are placeholders.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaMirrorMaker2
metadata:
  name: primary-to-dr
  namespace: kafka
spec:
  version: 4.3.2
  replicas: 3
  target:
    alias: dr
    bootstrapServers: events-dr-kafka-bootstrap:9093
    groupId: mm2-primary-to-dr
    configStorageTopic: __mm2-primary-to-dr-configs
    offsetStorageTopic: __mm2-primary-to-dr-offsets
    statusStorageTopic: __mm2-primary-to-dr-status
    tls:
      trustedCertificates:
        - secretName: events-dr-cluster-ca-cert
          certificate: ca.crt
    authentication:
      type: tls
      certificateAndKey:
        secretName: mm2-dr-user
        certificate: user.crt
        key: user.key
    config:
      config.storage.replication.factor: 3
      offset.storage.replication.factor: 3
      status.storage.replication.factor: 3
      scheduled.rebalance.max.delay.ms: 60000
  mirrors:
    - source:
        alias: primary
        bootstrapServers: kafka-bootstrap.primary.example.com:9094
        tls:
          trustedCertificates:
            - secretName: primary-cluster-ca-cert
              certificate: ca.crt
        authentication:
          type: scram-sha-512
          username: mm2-primary
          passwordSecret:
            secretName: mm2-primary-user
            password: password
      sourceConnector:
        tasksMax: 12
        autoRestart:
          enabled: true
        config:
          replication.policy.class: org.apache.kafka.connect.mirror.IdentityReplicationPolicy
          replication.factor: 3
          offset-syncs.topic.location: target
          offset-syncs.topic.replication.factor: 3
          sync.topic.acls.enabled: "false"
          consumer.isolation.level: read_committed
          refresh.topics.interval.seconds: 60
      checkpointConnector:
        tasksMax: 2
        autoRestart:
          enabled: true
        config:
          replication.policy.class: org.apache.kafka.connect.mirror.IdentityReplicationPolicy
          offset-syncs.topic.location: target
          checkpoints.topic.replication.factor: 3
          sync.group.offsets.enabled: "true"
          emit.checkpoints.interval.seconds: 30
          sync.group.offsets.interval.seconds: 30
          refresh.groups.interval.seconds: 120
      topicsPattern: "orders|payments|customers"
      groupsPattern: ".*"
      groupsExcludePattern: "console-consumer-.*|__.*"
```

Why each choice:

- **Identity policy on both connectors**: one-way DR, so failover is a bootstrap change for clients. Both connectors carry the same `replication.policy.class` and `offset-syncs.topic.location`, as Strimzi requires. There is no `dr->primary` mirror, so no loop.
- **Internal topics prefixed with `__`**: never replicated by any default filter, and clearly not business topics.
- **`replication.factor: 3`** for remote topics instead of the default 2, to match the source's durability ([[04 - Storage and Retention]]).
- **`offset-syncs.topic.location: target`**: MM2 needs only read access on `primary` ("allows the `MirrorSourceConnector` to run when it has read-only access to the source cluster", `con-config-mirrormaker2-sync.adoc`). The topic is `mm2-offset-syncs.primary.internal` on `dr`.
- **`sync.topic.acls.enabled: "false"`**: the User Operator manages ACLs on `dr`.
- **`consumer.isolation.level: read_committed`**: aborted transactions are not copied (geo-replication page recommendation).
- **Shorter refresh and checkpoint intervals**: new topics are found within 60 s instead of 600 s, and translated offsets are at most about a minute old. **Rule of thumb**; each refresh lists topics, groups and offsets on both clusters, so watch admin request rates on the brokers after lowering them.
- **`groupsExcludePattern` without `connect-.*`**: sink connector groups are checkpointed too (worked example 4).
- **`scheduled.rebalance.max.delay.ms: 60000`**: shortens the replication stall after an MM2 pod restart ([[08 - Connect Architecture]], worked example 2), which shrinks the data-loss window (worked example 2 below).
- **`tasksMax: 12`**: the three topics have 12 partitions each, 36 in all; 12 tasks take three partitions each, four per worker pod.

### 2. How big is the data-loss window?

> [!info] Illustrative. Built from the MM2 metrics on the geo-replication page and the rebalance delay in [[08 - Connect Architecture]]. The rates are invented placeholders.

`orders` receives 4,000 records per second on `primary`. MM2 normally runs with `replication-latency-ms-avg` around 800 ms.

- Steady state: the window is about 0.8 s, so about 4,000 × 0.8 = 3,200 records would be lost if `primary` vanished now.
- An MM2 worker pod (not the Connect leader) is OOM-killed (killed for exceeding its memory limit). With the default delay its source tasks stay unassigned for about 10 s + 300 s = 310 s ([[08 - Connect Architecture]]). If `primary` is lost at the end of that, the window is about 310 s: 4,000 × 310 = 1,240,000 records.
- With `scheduled.rebalance.max.delay.ms: 60000` the same incident gives about 10 + 60 = 70 s: 280,000 records.
- After the pod returns, MM2 must also catch up. If it can copy 10,000 records per second on that partition set, the backlog of 1,240,000 records shrinks by 10,000 − 4,000 = 6,000 per second, so it takes 1,240,000 / 6,000 ≈ 207 s, during which the window shrinks back to normal.

The window is therefore not one number. Report it as "normally under X, at worst Y during an MM2 restart", and choose the delay setting with that in mind.

### 3. What a consumer re-reads after failover

> [!info] Illustrative. Built from `OffsetSyncWriter` and `OffsetSyncStore.translateDownstream` in 4.3.2 and the default intervals in `MirrorCheckpointConfig`. Offsets are invented to show the arithmetic.

Partition `orders-0`. The newest offset sync is (source 5,200, target 4,980). Group `billing` has committed source offset 5,250, meaning it has processed up to 5,249. Between 5,200 and 5,250 no source records were skipped, so the true target equivalent of 5,250 is 4,980 + 50 = 5,030.

- Translation: 5,250 > 5,200, so the result is 4,980 + 1 = 4,981.
- After failover `billing` starts at target offset 4,981 and re-reads 5,030 − 4,981 = 49 records it had already processed.
- The checkpoint was computed when `billing` was at 5,250. If `billing` kept consuming on `primary` for another 30 s at 500 records per second before it was stopped, and no newer checkpoint was taken, it re-reads another 30 × 500 = 15,000 records. The checkpoint interval, not `offset.lag.max`, dominates. Stopping consumers before taking the final checkpoints (planned failover step 4) removes that part.

### 4. Failing over an S3 sink

> [!info] Illustrative. Built from the default `groups.exclude` in `DefaultGroupFilter`, the sink consumer defaults in [[08 - Connect Architecture]] and the Confluent S3 sink's object naming in [[13 - The S3 Sink in Depth]].

A Connect cluster on `primary` runs the sink `orders-to-s3` (group `connect-orders-to-s3`) writing to `s3://lake.example.com/topics/orders/...`. A standby Connect cluster in the DR region has the same connector definition, stopped.

With MM2's defaults:

- `connect-orders-to-s3` matches `connect-.*`, so it is never checkpointed. Started on `dr`, the sink has no offsets and begins at `earliest`: every record still retained on `dr` is written to S3 again.
- With the default policy the sink must read `primary.orders` (a different topic), and object keys contain the topic: `<topics.dir>/primary.orders/...`. The objects land in a different prefix, and downstream tables that read `topics/orders/` miss them.
- Even with identity naming, object keys contain the Kafka partition and start offset ([[13 - The S3 Sink in Depth]]). Target offsets differ from source offsets, so the rewritten objects have new names next to the old ones instead of replacing them. The Confluent sink's "same keys on retry" property only holds within one cluster.

With worked example 1's settings, the group is checkpointed and synced while the DR sink is stopped, so the sink resumes near the right position. Expect duplicates in S3 equal to the translation gap (example 3) and plan for downstream deduplication by a record key or event ID. Test the whole sequence, including the S3 prefixes, in a drill.

### 5. The same flow in dedicated mode

> [!info] Illustrative. Built from the examples on the geo-replication page and `MirrorMakerConfig.java`. Host names are placeholders. Strimzi users do not need this; it shows what the operator replaces.

```properties
clusters = primary, dr
primary.bootstrap.servers = kafka-primary-1.example.com:9093,kafka-primary-2.example.com:9093
dr.bootstrap.servers = kafka-dr-1.example.com:9093,kafka-dr-2.example.com:9093
primary->dr.enabled = true
primary->dr.topics = orders|payments|customers
replication.policy.class = org.apache.kafka.connect.mirror.IdentityReplicationPolicy
replication.factor = 3
offset-syncs.topic.location = target
sync.group.offsets.enabled = true
tasks.max = 12
primary.consumer.isolation.level = read_committed
dedicated.mode.enable.internal.rest = true
listeners = http://0.0.0.0:8080
```

Started with `bin/connect-mirror-maker.sh mm2.properties --clusters dr` on hosts in the DR region. Without `--clusters dr`, each process would also run the `dr->primary` herder that exists only to emit heartbeats into `primary` (`MirrorMakerConfig.clusterPairs`), and store that herder's state on `primary`. The internal REST server is enabled because the process runs on several hosts; secure it as the docs ask.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Where MM2 runs | n/a | A `KafkaMirrorMaker2` in the target's region and EKS cluster | **Documented**: "consume from remote, produce to local" (geo-replication page); "A MirrorMaker 2 cluster is required at each target destination" (Strimzi) | Never for production | Producing across a WAN increases latency and failures |
| `replication.policy.class` | `DefaultReplicationPolicy` | Default for active-active or more than one direction; `IdentityReplicationPolicy` for one-way DR or migration | **Documented**: Strimzi topic naming page; loop warning in `IdentityReplicationPolicy` | Only before the first copy; changing it means new remote topics | Identity with two directions loops |
| `topics` / `topicsPattern` | `.*` | An explicit list or pattern of business topics | **Rule of thumb**: avoids copying Connect, MM2 and registry topics by accident | When topics are added | Missing a new topic silently; review on every topic creation |
| Connect internal topic names for MM2 | none (required on Strimzi) | Prefixed with `__` | **Documented** in the Strimzi example YAML | n/a | Without the prefix, the other direction may replicate them |
| `replication.factor` | 2 | 3, or `-1` for the broker default | Default from `MirrorSourceConfig`; 3 is the **Rule of thumb** from [[04 - Storage and Retention]] | n/a | RF 2 with `min.insync.replicas=2` blocks writes during any broker restart |
| `offset-syncs.topic.location` | `source` | `target`, set on both connectors | **Documented**: Strimzi example and sync page | Keep `source` only if you want the syncs to survive loss of the target | Mismatch between the two connectors breaks translation |
| `consumer.isolation.level` (source consumer) | `read_uncommitted` | `read_committed` | **Documented**: geo-replication page | Never, if any source producer uses transactions | Aborted records copied as if valid |
| `emit.checkpoints.interval.seconds` | 60 | 30 to 60 | Default **Documented**; lower value is **Rule of thumb** (worked example 3) | Lower when re-reading a minute of data is costly | More admin calls on the source per group |
| `sync.group.offsets.enabled` | `false` | `true` for DR | Default from `MirrorCheckpointConfig`; Strimzi sync page | Keep `false` if failover tooling applies checkpoints itself | Offsets committed only for groups empty on the target |
| `groups.exclude` | `console-consumer-.*, connect-.*, __.*` | Drop `connect-.*` if sink connectors must fail over | **Rule of thumb** from worked example 4 | Keep the default if sinks are rebuilt from scratch on failover | Sinks restart from `earliest` and rewrite data |
| `refresh.topics.interval.seconds` / `refresh.groups.interval.seconds` | 600 / 600 | 60 to 120 | Defaults **Documented**; Strimzi: lower group refresh "can have a negative impact on performance" | Raise with thousands of topics or groups | New topics or groups unprotected until found |
| `sync.topic.acls.enabled` | `true` | `false` with the User Operator; otherwise review | **Documented**: Strimzi ACL page | Enable only after reviewing the copied rules | Conflicts with the User Operator; `ALLOW ALL` becomes `READ` |
| `tasksMax` (source connector) | 1 | Enough for the partitions and workers, for example partitions / 3 | **Documented**: docs recommend at least 2; maximum is one task per partition (Strimzi tasks page) | Raise when `record-age-ms` grows under load | Too many tasks for few workers wastes memory ([[11 - Running Connect]]) |
| `scheduled.rebalance.max.delay.ms` (MM2 workers) | 300000 | 60000 | **Rule of thumb** from [[08 - Connect Architecture]]; directly sets the worst-case data-loss window | Raise if pods often take longer to return | Lower means more task moves during rolls |
| Exactly-once (`exactly.once.source.support`) | `disabled` | Off for DR unless consumers of remote topics cannot handle MM2 duplicates | **Documented** conditions in [[10 - Connect Delivery Guarantees]] | When duplicates in remote topics matter | Transaction overhead; readers must use `read_committed` |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Both clusters fill up; topic sizes grow without new producers | Identity policy with flows in both directions: replication loop | Stop one flow immediately. Clean the duplicated data. Use the default policy for two-way replication. |
| A source topic never appears on the target, no error | Not matched by `topics`; excluded; looks internal (`__`, `.`); or its name starts with the target alias and the separator, so it is treated as a cycle | Check the filter and the name rules in [Replication policies and topic naming](#replication-policies-and-topic-naming). |
| A new topic appears on the target only after several minutes | `refresh.topics.interval.seconds` (600 s) | Lower it, or create topics on both sides through the same automation. |
| Remote topics have replication factor 2 | `replication.factor` default 2 | Set it to 3 or `-1`; fix existing topics with a reassignment ([[07 - Operations and Upgrades]]). |
| Connect or MM2 internal topics appear as remote topics | Default topic filter matched them | Exclude them, or prefix internal topic names with `__`. |
| Consumers fail over and start from the beginning | Group not checkpointed (`groups.exclude`, no offsets for replicated topics), too far behind for translation, or checkpoints applied to the wrong topic name | Check `<source>.checkpoints.internal` for the group (Debugging); align naming; set `auto.offset.reset` deliberately. |
| Log: `Unable to sync offsets for consumer group ... consumers currently using this group in the target cluster` | Consumers with the same group ID run on the target | Expected in active-active; for DR, stop the standby consumers until failover. |
| Translated offsets missing for all groups after an MM2 restart | The checkpoint task has not finished reading the offset-syncs topic; or it reloaded only the newest syncs because the checkpoints topic could not be read | Wait for the initial read; check access to both internal topics. |
| Many duplicates after failover | Consumers kept running after the last checkpoint; long checkpoint interval; groups far behind the end | Planned failover order (stop consumers, wait two intervals); shorter intervals. |
| Target transactions show aborted data to consumers | Source consumer `read_uncommitted`, or target readers `read_uncommitted` with exactly-once on | Set `consumer.isolation.level=read_committed` on MM2 and on readers. |
| Topic ACLs keep reappearing on the target, or the User Operator removes them | ACL sync fights the User Operator | `sync.topic.acls.enabled: "false"`. |
| Log: `No ACL authorizer is configured on the source Kafka cluster, so no topic ACL syncing will take place.` | Source has no authorizer | Disable ACL sync, as the message says. |
| `TopicAuthorizationException ... occurred while trying to create topics` or similar | MM2 principal lacks ACLs on one side | Compare with the Strimzi ACL example; remember the offset-syncs topic location. |
| Replication latency climbs steadily during peak hours | Cross-region bandwidth, too few tasks, or producer batching too small | Raise `tasksMax`; tune `producer.override.batch.size` and `linger.ms` ([[02 - Producers]]); check network limits ([[05 - Hardware and Sizing on AWS]]). |
| Replication stalls for about 5 minutes after an MM2 pod restart | Default `scheduled.rebalance.max.delay.ms` | Lower it ([[08 - Connect Architecture]]). |
| Records missing on the target with no outage | Source retention deleted them before MM2 read them | Longer source retention than the longest MM2 outage you tolerate; alert on lag. |

## Debugging

### Evidence to collect first

1. The `KafkaMirrorMaker2` status: `conditions` and the connector and task states it reports, and the MM2 connectors' REST status from the `<name>-mirrormaker2-api` service on port 8083 (`GET /connectors/<source>-><target>.MirrorSourceConnector/status`, with the connector name URL-encoded).
2. The replication metrics per partition: `replication-latency-ms-max`, `record-age-ms-max`, and the source consumer's `records-lag-max`.
3. End offsets on both sides for a few partitions: `kafka-get-offsets.sh --bootstrap-server <primary> --topic orders` and the same for the remote topic on `dr`. The difference is not the lag (offsets differ), but a target end offset that does not move while the source moves means replication has stopped.
4. The newest checkpoints for one group: `kafka-console-consumer.sh --bootstrap-server <dr> --topic primary.checkpoints.internal --from-beginning --formatter org.apache.kafka.connect.mirror.formatters.CheckpointFormatter`. `OffsetSyncFormatter` and `HeartbeatFormatter` decode the other internal topics (`connect/mirror/.../formatters/`).
5. The groups on the target: `kafka-consumer-groups.sh --bootstrap-server <dr> --describe --group billing`, to see whether offsets were synced and whether the group has members.
6. MM2 worker logs around the incident (next table), and Kubernetes events for the MM2 pods.
7. The two connector configurations as Strimzi generated them, to confirm that policy, separator, offset-syncs location and filters match.

These commands are examples to read, not to run against a live system from this page. On Strimzi, Kafka tools run inside a broker pod.

### Log lines that map to this file

| Log text (4.3.2) | Logged by | Meaning |
|---|---|---|
| `Created remote topic <topic> with <n> partitions.` | `MirrorSourceConnector` | A new remote topic was created. |
| `Found <n> new topic-partitions on <source>. Found <n> deleted topic-partitions on <source>. Found <n> topic-partitions missing on <target>.` | `MirrorSourceConnector` | A refresh found changes; task reconfiguration follows. |
| `Could not create topic <topic>.` | `MirrorSourceConnector` | Topic creation on the target failed; the exception follows. |
| `<Exception> occurred while trying to <action>` | `MirrorUtils.adminCall` | An authorization error (topic, cluster or group) on an admin call. |
| `Starting with <n> previously uncommitted partitions.` | `MirrorSourceTask` | Partitions with no stored MM2 offset start from `auto.offset.reset` (default `earliest`). |
| `Failure during poll.` | `MirrorSourceTask` | A Kafka error while reading the source; WARN level is retried, ERROR level fails the task. |
| `Failure sending offset sync.` | `OffsetSyncWriter` | Offset syncs are not being written; translation will go stale. |
| `Found <n> consumer groups for <flow>. <n> are new. <n> were removed. Previously had <n>.` | `MirrorCheckpointConnector` | Group refresh changed the checkpointed set. |
| `Unable to sync offsets for consumer group <group>. This is likely caused by consumers currently using this group in the target cluster.` | `MirrorCheckpointTask` | Group offsets not committed on the target because the group is active there. |
| `No ACL authorizer is configured on the source Kafka cluster, so no topic ACL syncing will take place.` | `MirrorSourceConnector` | ACL sync does nothing. |
| `Using source cluster alias ...` | `IdentityReplicationPolicy` | The identity policy is active. |

### Metrics that map to this file

| Group | Metric | Use |
|---|---|---|
| `kafka.connect.mirror:type=MirrorSourceConnector` (tags `source`, `target`, `topic`, `partition`) | `replication-latency-ms`, `record-age-ms` and their `-min`, `-max`, `-avg` | The data-loss window. |
| same | `record-rate`, `byte-rate`, `record-count`, `byte-count` | Throughput per partition; compare with the source produce rate. |
| `kafka.connect.mirror:type=MirrorCheckpointConnector` (tags `source`, `target`, `group`, `topic`, `partition`) | `checkpoint-latency-ms` | Freshness of translated offsets. |
| `kafka.consumer:type=consumer-fetch-manager-metrics` (MM2 source consumer) | `records-lag`, `records-lag-max` | Backlog in records. |
| `kafka.connect:type=connect-worker-metrics` and task metrics | Running, failed and paused task counts | Whether replication runs at all ([[08 - Connect Architecture]]). |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Default `topics.exclude` | "`topics.exclude = .*[\-\.]internal, .*\.replica, __.*`" (`docs/operations/geo-replication-(cross-cluster-data-mirroring).md`, "Configuring Replication Flows") | `TOPICS_EXCLUDE_DEFAULT = "mm2.*\\.internal, .*\\.replica, __.*"` (`connect/mirror/src/main/java/org/apache/kafka/connect/mirror/DefaultTopicFilter.java`); `upgrade.md` mentions the KIP-1074 change | Topics ending in `.internal` or `-internal` are now replicated by default. Set `topics.exclude` explicitly if they must stay local. |
| MirrorSourceConnector MBean name | "`kafka.connect.mirror:type=MirrorSourceConnector,target=([-.w]+),topic=([-.w]+),partition=([0-9]+)`" (geo-replication page, "Monitoring Geo-Replication") | Tags are `source`, `target`, `topic`, `partition` (`MirrorSourceLegacyMetrics.PARTITION_TAGS`); `upgrade.md` says the source alias is now always added | Metric selectors and Prometheus rules must include the `source` tag. Strimzi's example rule already does. |
| Which ACLs are replicated | "Replicates ACLs" (geo-replication page, overview) | Only `LITERAL` topic ACLs, never `ALLOW WRITE`, never deleted (`MirrorSourceConnector.syncTopicAcls`, `shouldReplicateAcl`) | Group, transactional ID and cluster ACLs must be created on the target yourself. |
| `ALLOW ALL` topic ACLs | "The `ALLOW ALL` topic ACL is not copied" (Strimzi `documentation/modules/configuring/con-config-mirrormaker2-sync-acls.adoc`) | Copied as `ALLOW READ` for the same principal and host (`MirrorSourceConnector.targetAclBinding`, `downgradeAllowAllACL`) | Principals with `ALL` on the source get read access to remote topics. Review before enabling ACL sync. |

## Checklist

- [ ] The RPO and RTO are written down, and the data-loss window is measured against the RPO, including the worst case during an MM2 pod restart.
- [ ] MM2 runs in the target's region as a `KafkaMirrorMaker2` with `kafka.strimzi.io/v1`, with internal topic names starting `__` and a unique `groupId`.
- [ ] The replication policy is chosen deliberately: default for two-way, identity only for one-way, and no flow pair uses identity in both directions.
- [ ] Policy class, separator, offset-syncs location and topic filter are identical on the source and checkpoint connectors.
- [ ] Topics are selected by an explicit pattern; Connect, MM2 and registry topics are not replicated by accident.
- [ ] Remote topics get replication factor 3 (or the broker default), and topic configs excluded from sync (`min.insync.replicas` and others) are set on the target.
- [ ] The source consumer uses `read_committed`.
- [ ] Every consumer group that must fail over is checkpointed (including `connect-*` sink groups if sinks fail over), and its `auto.offset.reset` is set deliberately.
- [ ] Group offset sync is enabled, or the failover runbook applies checkpoints with `RemoteClusterUtils`.
- [ ] ACLs on the target cover groups and transactional IDs; ACL sync is off where the User Operator manages ACLs.
- [ ] Schema Registry data is available on the target with the same IDs ([[16 - Schemas and Schema Registry]]).
- [ ] Alerts exist for replication latency above half the RPO and for MM2 tasks not running.
- [ ] Failover and failback runbooks exist, follow the step tables above, and have been rehearsed in a drill, including S3 and other sink outputs.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1.

Kafka documentation:

- `docs/operations/geo-replication-(cross-cluster-data-mirroring).md`: replication flows, configuration syntax, exactly-once, naming, configuration conflicts, "consume from remote, produce to local", active-passive and active-active examples, monitoring.
- `docs/configuration/mirrormaker-configs.md`: configuration reference (generated from the MM2 config classes).
- `docs/operations/datacenters.md`: one cluster per data centre and mirroring between them.
- `docs/kafka-connect/user-guide.md`: exactly-once source support.
- `docs/getting-started/upgrade.md`: MirrorMaker 1 removal, removed MM2 settings, KIP-1074.

Kafka code (under `connect/mirror/src/main/java/org/apache/kafka/connect/mirror/` unless noted):

- `MirrorSourceConnector.java`, `MirrorSourceTask.java`, `MirrorSourceConfig.java`: replication, topic creation, config and ACL sync, cycle detection, exactly-once support.
- `MirrorCheckpointConnector.java`, `MirrorCheckpointTask.java`, `MirrorCheckpointConfig.java`, `CheckpointStore.java`: group discovery, checkpoints, group offset sync.
- `OffsetSyncWriter.java`, `OffsetSyncStore.java`, `OffsetSync.java`: offset syncs and translation.
- `MirrorHeartbeatConnector.java`, `MirrorHeartbeatTask.java`, `MirrorHeartbeatConfig.java`: heartbeats.
- `MirrorConnectorConfig.java`, `MirrorMakerConfig.java`, `MirrorMaker.java`, `MirrorUtils.java`: common settings, client prefixes, dedicated mode defaults, internal topic creation.
- `DefaultTopicFilter.java`, `DefaultGroupFilter.java`, `DefaultConfigPropertyFilter.java`: filters and their defaults.
- `MirrorSourceLegacyMetrics.java`, `MirrorCheckpointLegacyMetrics.java`: metric names.
- `formatters/`: checkpoint, offset-sync and heartbeat formatters.
- `connect/mirror-client/src/main/java/org/apache/kafka/connect/mirror/`: `ReplicationPolicy.java`, `DefaultReplicationPolicy.java`, `IdentityReplicationPolicy.java`, `MirrorClient.java`, `RemoteClusterUtils.java`, `MirrorClientConfig.java`.
- `clients/src/main/java/org/apache/kafka/clients/admin/ListGroupsOptions.java`: which groups are listed.
- Tests: `connect/mirror/src/test/java/org/apache/kafka/connect/mirror/integration/MirrorConnectorsIntegrationBaseTest.java` (failover and failback with `RemoteClusterUtils`).

Strimzi:

- `packaging/install/cluster-operator/048-Crd-kafkamirrormaker2.yaml`: resource fields (`v1` only).
- `documentation/modules/overview/con-overview-mirrormaker2.adoc`: active-active, active-passive, naming.
- `documentation/modules/configuring/con-config-mirrormaker2.adoc`, `con-config-mirrormaker2-topic-names.adoc`, `con-config-mirrormaker2-sync.adoc`, `con-config-mirrormaker2-sync-acls.adoc`, `con-config-mirrormaker2-connect-workers.adoc`, `con-config-mm2-multiple-instances.adoc`, `con-mm2-recovery.adoc`, `con-config-mirrormaker2-connectors.adoc`, `con-config-mirrormaker2-tasks-max.adoc`, `con-config-mirrormaker2-producers-consumers.adoc`, `proc-config-mirrormaker2-securing-connection.adoc`, `ref-list-of-mirrormaker2-resources.adoc`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaMirrorMaker2Connectors.java`, `KafkaMirrorMaker2Configuration.java`; `api/src/main/java/io/strimzi/api/kafka/model/mirrormaker2/KafkaMirrorMaker2ClusterSpec.java`: generated connectors, defaults, forbidden settings.
- `packaging/examples/mirror-maker/kafka-mirror-maker-2.yaml`, `packaging/examples/metrics/kafka-mirror-maker-2-metrics.yaml`: example resource and metrics rules.
- `CHANGELOG.md`: `v1` API changes, heartbeat connector removal.

Vendor pages, all read 2026-12-10:

- AWS: [MSK Replicator](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator.html), [How replication works](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-how-replication-works.html), [Topic naming](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-topic-naming.html), [Metadata and ACL replication](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-metadata-acl.html), [Consumer group offset synchronization](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator-bidirectional-offset-sync.html).
- Confluent: [Cluster Linking for Confluent Platform](https://docs.confluent.io/platform/current/multi-dc-deployments/cluster-linking/index.html).

## Self-check questions

1. Which MM2 connector writes the offset-syncs topic, which reads it, and on which cluster does the topic live by default?
2. Why does `DefaultReplicationPolicy` prevent replication loops, and why can `IdentityReplicationPolicy` not?
3. A topic created on the source 2 minutes before the source region is lost has no remote topic on the target. Why, with default settings?
4. A group's committed offset on the source is 10,050 and the newest offset sync for that partition is (10,000, 9,700). What target offset does MM2 translate to, and does the consumer see duplicates or a gap?
5. Your S3 sink connector fails over to the DR cluster and rewrites every retained record. Name two default settings that cause this.
6. Why is the data-loss window much larger right after an MM2 worker pod restart than in steady state?
7. In Strimzi 1.3.1, how do you run MM2's heartbeat connector?
8. What does Strimzi recommend instead of reversing MM2 directly for failback in an active-passive setup?

> [!success]- Answers
> 1. `MirrorSourceConnector` writes it, `MirrorCheckpointConnector` reads it. By default it lives on the source cluster as `mm2-offset-syncs.<target alias>.internal`; with `offset-syncs.topic.location=target` it lives on the target as `mm2-offset-syncs.<source alias>.internal`.
> 2. The default policy puts the source alias in the remote topic name, so MM2 can read where a topic came from and skip any topic whose origin is the target (`isCycle`). The identity policy keeps names unchanged, so a replicated topic is indistinguishable from a local one, and MM2 cannot detect the cycle.
> 3. New topics are found by a periodic refresh, `refresh.topics.interval.seconds`, default 600 seconds. A topic created less than 10 minutes before may not have been noticed, so nothing of it was copied.
> 4. 9,700 + 1 = 9,701, because the group is past the sync point and MM2 never estimates further than one past the sync. If no records were skipped, the true equivalent is 9,750, so the consumer re-reads 49 records: duplicates, no gap.
> 5. `groups.exclude` defaults to excluding `connect-.*`, so the sink's group `connect-<name>` is not checkpointed; and `sync.group.offsets.enabled` defaults to `false`, so even checkpointed groups are not committed on the target. With no offsets, Connect's sink consumer starts at `earliest`. (Also: with the default policy the topic name, and so the S3 prefix, changes.)
> 6. A non-leader worker's tasks stay unassigned for `scheduled.rebalance.max.delay.ms` (default 5 minutes) plus detection time, during which nothing is copied while the source keeps accepting writes. All of that backlog would be lost if the source died then.
> 7. Not through `KafkaMirrorMaker2`: Strimzi removed the heartbeat connector from the `v1` resource. Run it with a separate `KafkaConnect` and `KafkaConnector`, typically a Connect cluster that stores its state in the source cluster, since it produces heartbeats there.
> 8. Treat the failed cluster as lost, rebuild it in a clean state, mirror data back from the DR cluster with `IdentityReplicationPolicy`, and only then, optionally, move clients back.

**Next:** [[18 - Stream Processing]]
