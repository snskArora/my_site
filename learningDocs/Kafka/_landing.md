#kafka

# Kafka

> [!abstract] What you will learn
> - How Kafka stores and replicates records, and how producers and consumers use it
> - How to size brokers and storage on AWS and run them on EKS with Strimzi
> - How to operate and upgrade a Strimzi cluster safely
> - How Kafka Connect works: workers, tasks, converters, transforms, offsets and delivery guarantees
> - How to run Connect on Strimzi, including the S3 sink, Debezium change data capture and other common connectors
> - How to work through a Connect incident in a safe order
> - How schemas, replication between clusters, stream processing, security and monitoring fit around the core
> - How to tell what you actually run, and how managed services and other distributions differ

This series is an informational, book-style set of notes on Apache Kafka. It has no hands-on labs: nothing here asks you to run anything, and the examples are there to be read. It is written for someone who is new to Kafka and works on a team that runs data platforms on AWS EKS (Elastic Kubernetes Service, the managed Kubernetes of AWS).

Kafka Connect, the framework that copies data between Kafka and other systems, is the centrepiece. Files 08 to 15 cover it, and they are marked ★ in the table below. The series is written for open-source Apache Kafka run with Strimzi, an open-source set of Kubernetes operators for Kafka. Amazon MSK and other distributions are compared in [[19 - Security, Monitoring and the Wider Family]].

## Versions

All versions below were checked on 2026-12-10.

| Component | Version | Note |
| --- | --- | --- |
| Apache Kafka | 4.3.2 | The default Kafka version in Strimzi 1.3.1 |
| Strimzi | 1.3.1 | The operator that runs Kafka and Connect on Kubernetes |
| Debezium | 3.7.1.Final | Change data capture connectors, see [[12 - Change Data Capture with Debezium]] |
| Confluent Schema Registry | 8.4.1 | See [[16 - Schemas and Schema Registry]] |
| Apicurio Registry | 3.4.0 | See [[16 - Schemas and Schema Registry]] |
| Cruise Control | 3.1.0 | Plans and runs partition moves between brokers, see [[07 - Operations and Upgrades]] |

Other connectors are pinned in the file that covers them. AWS and vendor facts are dated where they are used. A managed service or another distribution can run a different version and behave differently. [[19 - Security, Monitoring and the Wider Family]] explains how to tell what you run.

## How these notes treat the documentation and the code

The main text follows each project's official documentation. Source code is used only where the documentation says nothing. Where the documentation and the code differ, and the notes cover the difference, it is logged in the "Where documentation and code differ" section of the file it affects. Beside many of the risky differences there is also a warning in the main text. Do not read the absence of such a section as proof that docs and code agree: not every difference is logged.

The examples are illustrative. They are built from the documentation and the source, and nothing was run.

Advice is labelled in one of two ways:

- **Documented** means an official page or the source says it, and the note cites it. You can check it yourself.
- **Rule of thumb** means experience-based guidance that the docs do not state. The note says why it is reasonable and how to test it on your own system before you rely on it.

## Files

Files marked ★ are the Kafka Connect files, the centrepiece of the series.

| File | What it covers |
| --- | --- |
| [[01 - How Kafka Works]] | Topics, partitions, replicas, brokers, controllers and KRaft: the vocabulary the rest of the series reuses. |
| [[02 - Producers]] | How a producer batches, retries and sends records, and what the safe defaults are in Kafka 4.x. |
| [[03 - Consumers and Groups]] | How consumers track offsets, share partitions in groups and rebalance. |
| [[04 - Storage and Retention]] | How partitions are stored as segments, how retention and compaction work, and what durability costs. |
| [[05 - Hardware and Sizing on AWS]] | How to size brokers from AWS network, disk and instance limits, with the arithmetic shown. |
| [[06 - Kafka on Kubernetes with Strimzi]] | The Strimzi resources that describe a Kafka cluster and what you still have to provide on EKS. |
| [[07 - Operations and Upgrades]] | Rolling restarts, version upgrades, disruption budgets and moving data between brokers. |
| ★ [[08 - Connect Architecture]] | Workers, connectors, tasks, plugins, the three internal topics and rebalancing. |
| ★ [[09 - Connect Data Handling]] | Converters, transforms, bad-record handling, the dead letter queue and keeping secrets out of configurations. |
| ★ [[10 - Connect Delivery Guarantees]] | Offsets, at-least-once by default, exactly-once options and how to read or reset offsets. |
| ★ [[11 - Running Connect]] | The `KafkaConnect` and `KafkaConnector` resources, sizing workers, REST API and security layers on EKS. |
| ★ [[12 - Change Data Capture with Debezium]] | Turning database changes into Kafka events, and the PostgreSQL and MySQL pitfalls that cause most incidents. |
| ★ [[13 - The S3 Sink in Depth]] | The Confluent and Aiven S3 sinks, how each decides when an object is finished, and how they differ in guarantees and licence. |
| ★ [[14 - Other Common Connectors]] | JDBC, search, MongoDB, HTTP, S3 source and Iceberg connectors, compared by licence, guarantee and load. |
| ★ [[15 - Connect Troubleshooting]] | The start-here file for a Connect incident: what to look at first and what not to touch. |
| [[16 - Schemas and Schema Registry]] | What a schema registry does, and how Confluent Schema Registry and Apicurio Registry compare. |
| [[17 - Replication Between Clusters]] | MirrorMaker 2 on Strimzi, offset translation, failover and failback. |
| [[18 - Stream Processing]] | Kafka Streams from the operator's side, with ksqlDB and Flink covered briefly. |
| [[19 - Security, Monitoring and the Wider Family]] | TLS, authentication, ACLs and quotas, the metrics worth alerting on, and how MSK, Confluent and Redpanda compare. |

## Reading paths

**(a) Starting from zero**

1. [[01 - How Kafka Works]]
2. [[02 - Producers]]
3. [[03 - Consumers and Groups]]
4. [[04 - Storage and Retention]]
5. [[08 - Connect Architecture]]
6. [[06 - Kafka on Kubernetes with Strimzi]]

**(b) I run or support Kafka Connect**

1. [[01 - How Kafka Works]]
2. [[03 - Consumers and Groups]]
3. [[08 - Connect Architecture]]
4. [[09 - Connect Data Handling]]
5. [[10 - Connect Delivery Guarantees]]
6. [[11 - Running Connect]]
7. [[15 - Connect Troubleshooting]]

**(c) S3 sink work**

1. [[08 - Connect Architecture]]
2. [[10 - Connect Delivery Guarantees]]
3. [[13 - The S3 Sink in Depth]]
4. [[09 - Connect Data Handling]]
5. [[11 - Running Connect]]
6. [[15 - Connect Troubleshooting]]

**(d) Change data capture**

1. [[08 - Connect Architecture]]
2. [[12 - Change Data Capture with Debezium]]
3. [[09 - Connect Data Handling]]
4. [[10 - Connect Delivery Guarantees]]
5. [[16 - Schemas and Schema Registry]]
6. [[15 - Connect Troubleshooting]]

**(e) A Connect incident**

1. [[15 - Connect Troubleshooting]]
2. [[08 - Connect Architecture]]
3. [[10 - Connect Delivery Guarantees]]
4. [[11 - Running Connect]]
5. [[12 - Change Data Capture with Debezium]] or [[13 - The S3 Sink in Depth]], depending on the connector

**(f) Sizing and running brokers on EKS**

1. [[01 - How Kafka Works]]
2. [[04 - Storage and Retention]]
3. [[05 - Hardware and Sizing on AWS]]
4. [[06 - Kafka on Kubernetes with Strimzi]]
5. [[07 - Operations and Upgrades]]

**(g) A security review**

1. [[19 - Security, Monitoring and the Wider Family]]
2. [[06 - Kafka on Kubernetes with Strimzi]]
3. [[11 - Running Connect]]
4. [[09 - Connect Data Handling]]
5. [[16 - Schemas and Schema Registry]]

**(h) Disaster recovery**

1. [[04 - Storage and Retention]]
2. [[07 - Operations and Upgrades]]
3. [[17 - Replication Between Clusters]]
4. [[10 - Connect Delivery Guarantees]]
5. [[19 - Security, Monitoring and the Wider Family]]

## Ready to move on

You are ready to move on from the series when you can do these things.

- [ ] Explain what a topic, a partition, a leader, the in-sync replica set and the high watermark are, and why a record is committed only when every in-sync replica has it.
- [ ] Say what the safe producer defaults in Kafka 4.x are, and how a consumer group's committed offsets decide whether a crash loses or repeats records.
- [ ] Do the sizing arithmetic for a broker from write rate, replication factor, retention and the baseline limits of an AWS instance and volume.
- [ ] Read a Strimzi `Kafka` and `KafkaNodePool` resource, and name what Strimzi owns and what you still have to provide on EKS.
- [ ] Describe the two upgrade steps, and say why raising the metadata version is the risky one.
- [ ] Describe how a Connect cluster is built: workers, connectors, tasks, the three internal topics, and what `scheduled.rebalance.max.delay.ms` does after a pod restart.
- [ ] Follow a record through a source task and a sink task, naming where converters, transforms and the dead letter queue apply.
- [ ] Explain why Connect is at-least-once by default, and how to read and change connector offsets.
- [ ] Tell which S3 sink a connector class is, and explain how each one decides when an object is finished.
- [ ] Name the PostgreSQL and MySQL conditions that cause most Debezium incidents.
- [ ] Start a Connect incident by saving evidence first, and name the actions you must not take as a first move.
- [ ] Explain what MirrorMaker 2 does and does not preserve when you fail over.

**Next:** [[01 - How Kafka Works]]
