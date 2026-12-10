#kafka #connect #kubernetes

# Running Connect

> [!abstract] What you will learn
> - What the Strimzi `KafkaConnect` and `KafkaConnector` resources contain in the `kafka.strimzi.io/v1` API, what the Cluster Operator builds from them, and which worker settings Strimzi writes, forbids or defaults.
> - What the `strimzi.io/use-connector-resources` annotation changes, including the fact that the operator deletes every connector that has no `KafkaConnector` resource.
> - The three ways to get plugins into worker pods (`spec.build`, image volumes, your own image) and how to choose.
> - How Strimzi rolls Connect pods, what that does to running tasks, and how auto-restart of failed connectors works.
> - How to size workers with worked arithmetic (heap, `tasks.max`, consumer and producer buffers), when to scale, what autoscaling can and cannot do, and when to run one Connect cluster or several.
> - The REST API (Connect's HTTP management interface): endpoints, listeners, what can and cannot be secured on Strimzi, and the client override policy.
> - What Connect itself needs for security: TLS (Transport Layer Security, encryption in transit) and authentication to Kafka, the ACLs (access control lists, the broker's permission rules) for workers, connectors and exactly-once, and AWS credentials for connectors such as the S3 sink through EKS Pod Identity or IRSA (IAM roles for service accounts).
> - How to upgrade Connect and its plugins, and where the docs and the code disagree.

## Summary

[[08 - Connect Architecture]] explains what a Connect cluster is. This file explains how to run one on Amazon EKS (Elastic Kubernetes Service, the managed Kubernetes of AWS, Amazon Web Services) with Strimzi 1.3.1 and Kafka 4.3.2.

On Strimzi a Connect cluster is one `KafkaConnect` resource. The Cluster Operator turns it into worker pods, a REST service on port 8083, a generated worker configuration file, certificates and a PodDisruptionBudget. You choose the image (with your plugins), the replica count, resources, the Kafka connection and security, and worker settings under `spec.config`. Strimzi owns the bootstrap address, group ID, internal topic names, `plugin.path`, the REST listener and all Kafka security settings, and silently drops those keys if you set them.

Connectors are best managed as `KafkaConnector` resources. You switch this on with the annotation `strimzi.io/use-connector-resources: "true"` on the `KafkaConnect`. From then on the operator treats the resources as the only truth: it creates and updates connectors through the REST API, reverts changes made directly through REST, and deletes any connector that has no matching resource. Turn the annotation on only after the resources exist.

Every change to the worker configuration, the image or the certificates restarts all worker pods, one at a time. Each restart stops that pod's tasks, and with Kafka's default `scheduled.rebalance.max.delay.ms` of five minutes those tasks may stay stopped for up to five minutes ([[08 - Connect Architecture]]). Strimzi does not wait for Connect rebalances; it waits only for each pod's `/health` check to pass.

Size workers from the tasks they must hold when one worker is gone. Memory is dominated by what each task buffers: consumer fetch buffers for sink tasks, `buffer.memory` (32 MiB) for source task producers, and above all the connector's own buffers, which for the S3 sink means open files waiting to be uploaded. Strimzi sets the heap to 75% of the container memory limit with no cap, so always set a memory limit. Run several Connect clusters when connectors need different plugins, different AWS permissions, different security principals, or must not share a blast radius.

Security has four separate layers: the connection to Kafka (TLS and SASL, the Simple Authentication and Security Layer for logins, set in `KafkaConnect`), Kafka ACLs (one principal for the worker and, on Strimzi, for every task client too), the REST API (unauthenticated HTTP on Strimzi, so restrict it with the annotation, the generated NetworkPolicy and Kubernetes RBAC, role-based access control), and the connector's access to the outside system. On EKS the S3 sink gets AWS credentials through the worker pod's service account, with EKS Pod Identity (AWS's recommendation) or IRSA. Both map the pod's service account to an IAM (AWS Identity and Access Management) role, so one service account per Connect cluster means one IAM role per Connect cluster.

## Versions and terms

| Item | Value | Source |
|---|---|---|
| Strimzi | 1.3.1, API `kafka.strimzi.io/v1` only | [[06 - Kafka on Kubernetes with Strimzi]] |
| Kafka and Connect | 4.3.2 (Strimzi 1.3.1 default) | `src/strimzi/documentation/shared/attributes.adoc` (`DefaultKafkaVersion: 4.3.2`) |
| Default Connect image | `quay.io/strimzi/kafka:1.3.1-kafka-4.3.2` | same file (`DockerKafkaConnect`) |
| Java for Connect | 17 or newer | [[08 - Connect Architecture]] |
| AWS and Kubernetes pages | read 2026-12-10 | linked where used |

This file uses the Kafka glossary of [[01 - How Kafka Works]] and the Connect glossary of [[08 - Connect Architecture]] (worker, connector, task, plugin, converter, internal topics, Connect leader, rebalance, scheduled rebalance delay, target state, sink consumer group) without redefining them. It adds these terms:

| Term | Meaning in this series |
|---|---|
| `KafkaConnect` | The Strimzi custom resource that describes one Connect cluster: image, replicas, Kafka connection, security, worker settings. |
| `KafkaConnector` | The Strimzi custom resource that describes one connector instance. Its `metadata.name` is the connector name. |
| Connector resources mode | A `KafkaConnect` with `strimzi.io/use-connector-resources: "true"`. Connectors are managed only through `KafkaConnector` resources. |
| Worker configuration | The properties file each worker starts with. On Strimzi it is generated from `KafkaConnect.spec` and stored in the ConfigMap `<name>-connect-config`. |
| Client override | A per-connector Kafka client setting with prefix `producer.override.`, `consumer.override.` or `admin.override.` in the connector configuration. |
| Override policy | The worker setting `connector.client.config.override.policy`, which decides which client overrides a connector may set. |
| Connect build | Strimzi's `spec.build`: the operator builds and pushes an image with the listed plugins. |
| Principal | The identity Kafka authorizes, for example the user name from a client certificate or a SCRAM login. |
| IAM role | An AWS Identity and Access Management identity with permissions that a workload can take on temporarily. |

## What Strimzi builds for a KafkaConnect

For a `KafkaConnect` named `data-connect` in namespace `kafka`, the Cluster Operator creates (`ref-config-list-of-kafka-connect-resources.adoc`):

| Object | Name | Purpose |
|---|---|---|
| `StrimziPodSet` | `data-connect-connect` | Manages the worker pods. You never edit it ([[06 - Kafka on Kubernetes with Strimzi]]). |
| Pods | `data-connect-connect-0`, `-1`, ... | One worker each. |
| Headless service | `data-connect-connect` | Stable DNS name per pod. The worker ID is the pod's DNS name, for example `data-connect-connect-0.data-connect-connect.kafka.svc:8083` (`kafka_connect_run.sh` sets `ADVERTISED_HOSTNAME`, the builder writes `rest.advertised.host.name`). |
| Service | `data-connect-connect-api` | The REST API on port 8083 for you and for the operator. |
| ConfigMap | `data-connect-connect-config` | The generated worker configuration, logging and metrics configuration. |
| Service account | `data-connect-connect` | The pods' Kubernetes identity. This is the account that EKS Pod Identity or IRSA maps to an IAM role. |
| Role and RoleBinding | `data-connect-connect-role` | Lets workers read their own certificate and credential Secrets. |
| ClusterRoleBinding | `strimzi-kafka-data-connect-connect-init` | Lets the init container read the node's zone label for `rack`. |
| PodDisruptionBudget | `data-connect-connect` | By default at most one worker pod may be evicted at a time (`PodDisruptionBudgetTemplate.adoc`). |
| NetworkPolicy | `data-connect-connect` | Only in connector resources mode: limits port 8083 to the Connect pods and the Cluster Operator (code, see [The REST API](#the-rest-api)). |
| Secret | `data-connect-connect-tls-trusted-certs` | The trusted CA (certificate authority) certificates from `spec.tls`. |
| Build pod and ConfigMap | `data-connect-connect-build`, `data-connect-connect-dockerfile` | Only with `spec.build`. |

Each pod runs `/opt/kafka/kafka_connect_run.sh`, which prints the configuration (masking `sasl.jaas.config`), computes the heap and starts `connect-distributed.sh` (`docker-images/kafka-based/kafka/scripts/kafka_connect_run.sh`). Liveness and readiness probes call `GET /health` on the REST port with a 60-second initial delay and a 5-second timeout by default (`KafkaConnectCluster.java` lines 123 and 572-573).

## The KafkaConnect resource

Fields of `KafkaConnect.spec` in 1.3.1 (`041-Crd-kafkaconnect.yaml`):

| Field | Required | What it does |
|---|---|---|
| `replicas` | yes | Number of worker pods. Has a Kubernetes scale subresource (see [Scaling](#scaling-workers-and-tasks)). |
| `bootstrapServers` | yes | Kafka bootstrap address, for a Strimzi cluster `<cluster>-kafka-bootstrap:<port>`. The Kafka cluster need not be managed by Strimzi (`con-config-kafka-connect.adoc`). |
| `groupId`, `configStorageTopic`, `offsetStorageTopic`, `statusStorageTopic` | yes | The Connect cluster's identity ([[08 - Connect Architecture]]). Unique per Connect cluster. |
| `version` | no | Kafka version of the workers. Defaults to 4.3.2. Selects the default image. |
| `image` | no | Your own image. Overrides `version`'s image. |
| `tls.trustedCertificates` | no | CA certificates to trust for TLS to Kafka. Each entry: `secretName` plus `certificate` or `pattern`. |
| `authentication` | no | `type`: `tls`, `scram-sha-256`, `scram-sha-512`, `plain` or `custom`. |
| `config` | no | Worker settings, minus forbidden keys. |
| `resources`, `jvmOptions` | no | CPU, memory, heap. See [Sizing](#sizing-workers). |
| `rack` | no | `topology-label` or `environment-variable`; sets `consumer.client.rack` so sink consumers can fetch from a replica in their own zone ([[05 - Hardware and Sizing on AWS]]). |
| `build` | no | Build an image with plugins. |
| `plugins` | no | Mount plugins from OCI (Open Container Initiative) images as Kubernetes image volumes. |
| `logging`, `metricsConfig`, `tracing`, `jmxOptions` | no | Observability ([[15 - Connect Troubleshooting]], [[19 - Security, Monitoring and the Wider Family]]). |
| `livenessProbe`, `readinessProbe` | no | Override the `/health` probe timings. |
| `template` | no | `podSet`, `pod`, `apiService`, `headlessService`, `connectContainer`, `initContainer`, `podDisruptionBudget`, `serviceAccount`, `clusterRoleBinding`, `buildPod`, `buildContainer`, `buildConfig`, `buildServiceAccount`, `jmxSecret`. |
| `clientRackInitImage` | no | Image for the rack init container. |

The status reports `url` (the REST service), `connectorPlugins` (what `GET /connector-plugins` returned, only in connector resources mode), `replicas`, `labelSelector` and `conditions`.

## Worker configuration

### What Strimzi writes for you

Strimzi generates the whole worker file (`KafkaConnectConfigurationBuilder.java`). This is its shape for `data-connect` with TLS, client-certificate authentication and rack awareness, reconstructed from that class; the secret names are illustrative.

```properties
bootstrap.servers=events-kafka-bootstrap:9093
group.id=data-connect-workers
config.storage.topic=data-connect-configs
status.storage.topic=data-connect-status
offset.storage.topic=data-connect-offsets
rest.advertised.host.name=${strimzienv:ADVERTISED_HOSTNAME}
rest.advertised.port=8083
plugin.path=/opt/kafka/plugins
ssl.truststore.certificates=${strimzisecrets:kafka/data-connect-connect-tls-trusted-certs:ca.crt}
ssl.truststore.type=PEM
producer.ssl.truststore.type=PEM
consumer.ssl.truststore.type=PEM
admin.ssl.truststore.type=PEM
ssl.keystore.certificate.chain=${strimzisecrets:kafka/data-connect:user.crt}
ssl.keystore.key=${strimzisecrets:kafka/data-connect:user.key}
ssl.keystore.type=PEM
consumer.client.rack=${strimzidir:/opt/kafka/init:rack.id}
config.providers=strimzienv,strimzifile,strimzidir,strimzisecrets
key.converter=org.apache.kafka.connect.json.JsonConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
security.protocol=SSL
producer.security.protocol=SSL
consumer.security.protocol=SSL
admin.security.protocol=SSL
```

What this tells you:

- **Every TLS and SASL (Simple Authentication and Security Layer) setting is written four times**: unprefixed for the worker's own clients, and with `producer.`, `consumer.` and `admin.` for the clients of every task (lines 77-80 and the `withTls` and `withAuthentication` methods). The Kafka docs explain why: task clients inherit only `bootstrap.servers` from the worker, so a secured cluster needs the settings "up to three times" (`user-guide.md`, "Running Kafka Connect"). The consequence: **all tasks authenticate as the Connect cluster's principal** unless a connector overrides it. ACLs follow from that ([Kafka ACLs Connect needs](#kafka-acls-connect-needs)).
- **Credentials are not copied into the file.** They are `${strimzisecrets:<namespace>/<secret>:<key>}` placeholders that the Strimzi Kubernetes Secret config provider resolves at start-up, using the worker's service account and the Role above.
- **Four config providers are always registered** (`strimzienv`, `strimzifile`, `strimzidir`, `strimzisecrets`); yours are appended if you set `config.providers` (line 239). Using them for connector secrets is in [[09 - Connect Data Handling]].
- **No REST listener is written.** Workers use Kafka's default, `http://:8083` (`RestServerConfig.LISTENERS_DEFAULT`), so the REST API is plain HTTP.
- **Converters default to JSON** if you do not set `key.converter` and `value.converter` (`KafkaConnectConfiguration.java`, `DEFAULTS`).

### Keys you cannot set

The code drops any `spec.config` key that starts with one of these prefixes, compared in lower case, unless it exactly matches an exception (`KafkaConnectSpec.java` lines 38-39, enforced by `AbstractConfiguration`):

| Forbidden prefix | Why |
|---|---|
| `bootstrap.servers` | From `spec.bootstrapServers`. |
| `group.id`, `config.storage.topic`, `offset.storage.topic`, `status.storage.topic` | From the required `spec` fields. |
| `ssl.`, `sasl.`, `security.` | From `spec.tls` and `spec.authentication`. |
| `listeners` (so also `listeners.https.*`), `rest.` | Strimzi owns the REST listener and advertised address. |
| `plugin.path` | Fixed at `/opt/kafka/plugins`. |
| `consumer.interceptor.classes`, `producer.interceptor.classes` | Owned by Strimzi (used by tracing). |
| `prometheus.metrics.reporter.` | From `metricsConfig`. |

Exceptions that pass: `ssl.endpoint.identification.algorithm`, `ssl.cipher.suites`, `ssl.protocol`, `ssl.enabled.protocols`, `rest.extension.classes`. A forbidden key does not fail the reconciliation; the operator logs `Configuration option "<key>" is forbidden and will be ignored`. Two consequences that matter:

- The prefix rule covers only unprefixed keys. `producer.ssl.*`, `consumer.sasl.*` and `admin.security.protocol` are not forbidden by prefix, but Strimzi writes them itself; do not fight it.
- `listeners`, `rest.` and `admin.listeners`-style HTTPS settings cannot be used on Strimzi, so the REST API cannot be switched to HTTPS through `spec.config` ([The REST API](#the-rest-api)).

> [!warning] Strimzi does not validate worker settings
> The API reference says: "The Cluster Operator does not validate keys or values in the `config` object provided. If an invalid configuration is provided, the Kafka Connect cluster might not start or might become unstable" (`KafkaConnectSpec.adoc`). The code agrees: only forbidden keys are filtered. Another Strimzi page says Strimzi "validates" these properties; it does not. A typo in a key is passed to Kafka, which ignores unknown keys; a bad value can stop every worker during the rolling restart that follows. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Settings you do set

Defaults are from the Kafka 4.3.2 configuration reference (generated from `WorkerConfig.java` and `DistributedConfig.java`).

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `config.storage.replication.factor`, `offset.storage.replication.factor`, `status.storage.replication.factor` | 3 | Only for test clusters with fewer than 3 brokers. Better: pre-create the topics ([[08 - Connect Architecture]]). | No effect once the topics exist (`con-config-kafka-connect-worker-settings.adoc`). |
| `scheduled.rebalance.max.delay.ms` | 300000 | Lower to just above the measured pod restart time, 60000 to 120000 on Kubernetes ([[08 - Connect Architecture]], **Rule of thumb**). | Too low: extra task moves during every rolling restart. |
| `connector.client.config.override.policy` | `All` | Set to `Allowlist` (Kafka 4.2+ recommendation) or `None` ([Client overrides](#client-overrides-and-the-override-policy)). | `All` lets anyone who can create a connector change any Kafka client setting of its tasks, including login modules. |
| `offset.flush.interval.ms` | 60000 | Lower for sinks or sources where re-delivery after a crash is expensive; [[10 - Connect Delivery Guarantees]]. | More frequent commits, more load on the offset topic and on sinks that flush on commit. |
| `task.shutdown.graceful.timeout.ms` | 5000 | Raise if tasks are cut off while flushing during pod restarts. "This is the total amount of time, not per task." | Must stay well inside the pod's termination grace period (30 s by default). |
| `plugin.discovery` | `hybrid_warn` | `service_load` after a `hybrid_fail` test ([[08 - Connect Architecture]]). | An incompatible plugin becomes unusable. |
| `exactly.once.source.support` | `disabled` | Only for source connectors that support exactly-once; follow [[10 - Connect Delivery Guarantees]]. | Needs extra ACLs and a two-step rollout for existing clusters. |
| `topic.creation.enable` | `true` | Set `false` if source connectors must never create topics. | With `true`, connectors that set `topic.creation.default.*` create topics with their own settings, bypassing `KafkaTopic` review. |
| `producer.*`, `consumer.*`, `admin.*` | Kafka client defaults, with Connect's own producer defaults ([[08 - Connect Architecture]]) | To tune all tasks at once, for example `consumer.max.poll.records`. | Applies to every connector in the cluster. Never set `consumer.group.id`: it would replace every sink connector's group. |

### Client overrides and the override policy

A task's Kafka client configuration is built in this order, later steps winning (`Worker.baseProducerConfigs` and `baseConsumerConfigs`, lines 837-941):

1. Connect's built-in defaults. For sink consumers: `group.id=connect-<connector>`, `enable.auto.commit=false`, `auto.offset.reset=earliest`. For source producers: `acks=all`, `enable.idempotence=false`, `max.in.flight.requests.per.connection=1`, effectively unlimited `delivery.timeout.ms` and `max.block.ms`.
2. Worker settings with prefix `producer.`, `consumer.` or `admin.`. On Strimzi this is where the security settings come from.
3. The connector's `producer.override.*`, `consumer.override.*` and `admin.override.*` settings, if the override policy allows them.

The policy is checked when the connector configuration is validated, so a rejected override makes the create or update request fail rather than being ignored. Policies (`WorkerConfig.java` line 160; `connector/policy/`):

| Policy | Allows | Use |
|---|---|---|
| `All` (default in 4.3.2) | Every client setting | Avoid. The docs: since Kafka 4.2.0 "it's recommended to set `connector.client.config.override.policy` to `Allowlist`, this will be the default from Kafka 5.0.0" (`user-guide.md`, "Security"). |
| `Allowlist` | Only the names in `connector.client.config.override.allowlist` (default empty list: nothing) | **Documented** recommendation. List the unprefixed client setting names you really need, for example `max.poll.records`. The list applies to producer, consumer and admin overrides alike. |
| `None` | Nothing | Strimzi's recommendation for locking the REST API down (`con-securing-kafka-connect-api.adoc`). |
| `Principal` | Only the client principal settings (`sasl.jaas.config`, `sasl.mechanism`, `security.protocol`) | Deprecated in 4.2, to be removed in 5.0 (`upgrade.md`). |

The docs add: "configurations that can load classes such as `sasl.jaas.config` or `sasl.login.class` should only be allowed if only trusted users can access the REST API as they, by design, enable executing code on the Connect worker" (`user-guide.md`, "Security").

**Rule of thumb**: on Strimzi use `Allowlist` with a short list of tuning settings (`max.poll.records`, `fetch.max.bytes`, `max.partition.fetch.bytes`, `batch.size`, `linger.ms`, `compression.type`, `isolation.level` for exactly-once sinks). Do not allow security settings; give connectors that need a different principal their own Connect cluster instead. Test by creating a connector with a setting outside the list and checking that `PUT /connector-plugins/{type}/config/validate` reports an error for it.

## The KafkaConnector resource

### Fields

`KafkaConnector.spec` in 1.3.1 (`047-Crd-kafkaconnector.yaml`):

| Field | What it does |
|---|---|
| `metadata.name` | The connector name. Also names the sink consumer group `connect-<name>` and the task IDs. |
| `metadata.labels["strimzi.io/cluster"]` | The `KafkaConnect` it belongs to. Must be in the same namespace. |
| `class` | `connector.class`. |
| `tasksMax` | `tasks.max`. Also the resource's scale subresource. |
| `version` | `connector.plugin.version`, for workers with several versions of a plugin (Kafka 4.1 and newer). |
| `config` | All other connector settings. `name`, `connector.class`, `tasks.max` and `connector.plugin.version` are not allowed here (`AbstractConnectorSpec.java` line 37); use the fields above. |
| `state` | `running` (default), `paused` or `stopped`. Since 1.2.0 a new connector is created directly in that state (CHANGELOG 1.2.0). |
| `autoRestart` | `enabled`, `maxRestarts`. See below. |
| `listOffsets`, `alterOffsets` | Read offsets into a ConfigMap, or write them from one, through the offsets REST API ([[10 - Connect Delivery Guarantees]]). |

The status carries the REST status output (`connectorStatus`), `tasksMax`, the `topics` the connector uses, `autoRestart` counters and `conditions`.

### What connector resources mode does

```mermaid
flowchart TD
  A["Reconciliation of KafkaConnect data-connect (on change, or every 120 s)"] --> B["GET /connectors on data-connect-connect-api:8083"]
  A --> C["List KafkaConnector resources labelled strimzi.io/cluster=data-connect"]
  B --> D{"Connector exists in Connect but has no KafkaConnector?"}
  C --> D
  D -- "yes" --> E["DELETE /connectors/{name}"]
  D -- "no" --> F{"Config in Connect equals resource config?"}
  F -- "no or missing" --> G["PUT /connectors/{name}/config or POST /connectors"]
  F -- "yes" --> H["Align state: pause, stop or resume"]
  G --> H
  H --> I["Restart annotations, offsets, auto-restart, status update"]
```

From `KafkaConnectAssemblyOperator.reconcileConnectors` (lines 310-357) and `AbstractConnectOperator.maybeCreateOrUpdateConnector` (lines 414-450):

- **Connectors created through REST are deleted.** Every reconciliation lists the connectors that exist in Connect and deletes those without a `KafkaConnector`; the log line is `deleting connector: <name>`. The docs say it plainly: "If you enable `KafkaConnector` resources before creating them, you delete all connectors" (`con-switching-api-to-kafka-connector.adoc`). Deletion does not remove source offsets or the sink consumer group ([[08 - Connect Architecture]]), so recreating the connector with the same name resumes from where it was.
- **Direct REST changes are reverted.** A `PUT .../config` that differs from the resource is overwritten at the next reconciliation, and a `PUT .../pause` on a connector whose resource says `running` is resumed. The docs: "manual changes made directly using the Kafka Connect REST API are reverted by the Cluster Operator" (`con-exposing-kafka-connect-api.adoc`). Read-only REST calls are fine.
- **Comparison is by exact configuration.** The operator compares the resource's settings (plus `name`, `connector.class`, `tasks.max`) with `GET /connectors/{name}/config`. Any difference, including a value Connect would normalise, triggers a `PUT`, which restarts the connector and, if task configurations change, all its tasks ([[08 - Connect Architecture]]). Keep values as strings exactly as you want them stored.
- **A failed connector cannot be paused.** With `state: paused` on a `FAILED` connector the reconciliation reports "cannot be paused since it is in failed state"; `stopped` works (CHANGELOG 1.1.0; `updateState`).
- **Timing.** Changes to a `KafkaConnector` are reconciled at once through a watch; periodic reconciliation (default every 120000 ms, `STRIMZI_FULL_RECONCILIATION_INTERVAL_MS`) catches drift. If the REST API is unreachable, connector statuses get the error and the next reconciliation retries.
- **Without the annotation**, a `KafkaConnector` is not applied; its status says the `KafkaConnect` "is not configured with annotation strimzi.io/use-connector-resources".
- **`replicas: 0`** stops nothing in Kafka but leaves no worker to run connectors; each `KafkaConnector` reports "has 0 replicas".
- **Pause reconciliation** with `strimzi.io/pause-reconciliation: "true"` on a `KafkaConnector` freezes it, for example during an investigation ([[06 - Kafka on Kubernetes with Strimzi]]).

To switch an existing cluster from REST to resources, in this order (`con-switching-api-to-kafka-connector.adoc`): create a `KafkaConnector` for every existing connector with identical name and configuration, then add the annotation. Switching back: remove the annotation first, otherwise REST changes are reverted.

### Restarting connectors and tasks

| Action | How | Source |
|---|---|---|
| Restart a connector | Annotate the `KafkaConnector` with `strimzi.io/restart: "true"`, or `"includeTasks,onlyFailed"` to restart only failed instances including tasks. Removed by the operator when Connect accepts it. | `proc-manual-restart-connector.adoc` |
| Restart one task | Annotate with `strimzi.io/restart-task: "<task id>"`. | `proc-manual-restart-connector-task.adoc` |
| Restart automatically | `spec.autoRestart`. | `AutoRestart.adoc` |

Auto-restart restarts a `FAILED` connector or any `FAILED` task by calling `POST /connectors/{name}/restart?includeTasks=true&onlyFailed=true` (`AbstractConnectOperator.autoRestartConnector`). Connect itself never restarts failed tasks ([[08 - Connect Architecture]]), so this is the only automatic recovery you get. The schedule (`AutoRestart.adoc`; `nextAutoRestartBackOffIntervalInMinutes`, line 694):

| Restart number n (0 = first) | Minimum minutes since previous restart: n × n + n, capped at 60 |
|---|---|
| 1st (n = 0) | 0, immediately at the first reconciliation that sees the failure |
| 2nd (n = 1) | 2 |
| 3rd (n = 2) | 6 |
| 4th (n = 3) | 12 |
| 5th (n = 4) | 20 |
| 6th, 7th, 8th | 30, 42, 56 |
| 9th and later | 60 |

Points from the code:

- The check runs only when the connector is reconciled, so the real gap is the interval above rounded up to the next reconciliation, which is at most 120 s later by default.
- The counter resets when the connector has not failed for longer than the current interval since the last restart: "if the connector has restarted 4 times, it must run without errors for 20 minutes before the restart count resets to 0".
- `maxRestarts` stops automatic restarts after that many; then you must restart by hand. Unset means forever.
- In the Java model `enabled` defaults to `true` once `autoRestart` is present (`AutoRestart.java` line 33); write `enabled: true` anyway for readability.

**Rule of thumb**: enable `autoRestart` on every production connector with `maxRestarts` between 5 and 10. Transient failures (a broker restart, a short S3 outage, a database failover) are fixed by the first restarts; a persistent error (bad credentials, a bad record with `errors.tolerance=none`) stops after the limit instead of restarting every hour forever, and the alert on failed tasks ([[15 - Connect Troubleshooting]]) gets a human involved. Test by revoking the connector's S3 permission in a test cluster and watching `status.autoRestart.count`.

## Getting plugins into the workers

The default Strimzi image contains Kafka's built-in plugins only (the file connectors, MirrorMaker 2, JSON, String and ByteArray converters, the built-in transforms). The S3 sink, Debezium, Avro and Protobuf converters and every other connector must be added. Strimzi documents three ways (`assembly-deploy-kafka-connect-with-plugins.adoc`):

| | `spec.build` | `spec.plugins` (image volumes) | Your own image (`spec.image`) |
|---|---|---|---|
| What you write | A list of plugin artifacts (URLs or Maven coordinates) and an output registry | A list of OCI images that contain plugin files | A Dockerfile `FROM quay.io/strimzi/kafka:1.3.1-kafka-4.3.2` that copies plugins into `/opt/kafka/plugins/` |
| Who builds | The Cluster Operator, in a build pod running Buildah | You, once per plugin version, in CI (continuous integration) | You, in CI |
| Where plugins land | `/opt/kafka/plugins/<plugin name>/...` | `/opt/kafka/plugins/<plugin name>/<hash of the image reference>/` (`KafkaConnectCluster.java` line 470) | Wherever you copy them under `/opt/kafka/plugins/` |
| Needs | A registry the cluster can push to and pull from; network access to the artifact URLs from the build pod | Kubernetes image volumes on the nodes (stable since Kubernetes 1.36; see below) | Nothing beyond your CI |
| Operator upgrade | Rebuilds automatically on the new base image | No rebuild; base image changes, plugin images stay | You must rebuild on the new base image (`proc-upgrade-kafka-kraft.adoc`) |
| Scanning and review | "Strimzi does not perform any security scanning of the downloaded artifacts" | Your registry's scanning | Your registry's scanning |
| Good for | Small teams without an image pipeline | Clusters that support image volumes, plugin images reused across Connect clusters | Teams with a CI pipeline and image scanning |

**Rule of thumb** for this reader: build your own image in CI, or use `spec.build` only with a `sha512sum` on every artifact and URLs you control. Reason: an image built in CI is scanned, signed and promoted like any other workload image, and a rebuild never happens as a side effect of an operator upgrade or a `force-rebuild` annotation. Test the choice by running `GET /connector-plugins?connectorsOnly=false` against a test worker and comparing the plugin list and versions with what you expect.

### spec.build in detail

```mermaid
flowchart LR
  A["KafkaConnect changed (plugins, base image) or annotation strimzi.io/force-rebuild=true"] --> B["Operator writes Dockerfile to ConfigMap data-connect-connect-dockerfile"]
  B --> C["Build pod data-connect-connect-build: buildah build, buildah push"]
  C --> D["Image pushed; pod reports image@sha256 digest"]
  D --> E["StrimziPodSet updated with the digest"]
  E --> F["Rolling restart of all workers, one at a time"]
```

How it works in 1.3.1:

- **Fields** (`041-Crd-kafkaconnect.yaml`): `build.output.type` (`docker`, or `imagestream` on OpenShift), `build.output.image` (full name with tag), `build.output.pushSecret` (a `kubernetes.io/dockerconfigjson` Secret), `build.output.additionalBuildOptions` and `additionalPushOptions` (a fixed list of Buildah flags), `build.plugins[]` and `build.resources`.
- **Artifact types**: `jar`, `tgz`, `zip`, `other` (all need `url`, optional `sha512sum`; `other` takes `fileName`) and `maven` (`repository`, `group`, `artifact`, `version`, optional `includeScope` and `mirrors`; no checksum). `insecure: true` turns off TLS verification for the download; never use it.
- **Each plugin gets its own directory** `/opt/kafka/plugins/<name>/`, so each `build.plugins` entry is one isolated plugin location ([[08 - Connect Architecture]]). Put a connector and the converters it needs in separate entries only if they do not need to see each other's classes; when in doubt follow the connector's packaging.
- **Builder**: Buildah, in pod `<name>-connect-build`, image `quay.io/strimzi/buildah` (`KafkaConnectBuild.java` lines 56 and 379-394). The `UseConnectBuildWithBuildah` feature gate became GA (generally available) in 1.3.0 with no option to disable it (CHANGELOG 1.3.0).
- **Digest pinning**: the build pod writes `<image>@<digest>` as its termination message and the operator deploys that digest, not the tag (`KafkaConnectBuild.java` line 391; `ConnectBuildOperator.kubernetesBuildWaitForFinish`). Re-tagging in the registry therefore does not change running pods.
- **When it rebuilds**: when the generated Dockerfile or the output image name changes (a hash of both is stored as an annotation), or when you annotate the `StrimziPodSet` with `strimzi.io/force-rebuild=true`. Otherwise "Build configuration did not change. Nothing new to build" (`ConnectBuildOperator.build`, lines 113-141). A forced rebuild downloads unversioned artifacts again, which is how an unpinned URL silently changes your plugin.
- **Timeout**: `STRIMZI_CONNECT_BUILD_TIMEOUT_MS`, default 300000 ms. "Consider increasing this value when using Strimzi to build container images containing many connectors or using a slow container registry" (`con-configuring-cluster-operator.adoc`).
- **Failure**: "If a plugin artifact URL or checksum is incorrect, the build fails and Kafka Connect is not updated" (`con-config-kafka-connect-build.adoc`). Running workers keep the old image.
- **Every build rolls every worker**: "Kafka Connect worker pods are restarted when a new image is built and deployed" (same page).
- **Each Connect cluster needs its own output image**: "Each Kafka Connect deployment must use a separate image, which can mean different tags at the most basic level" (`Build.adoc`).

On EKS with Amazon ECR (Elastic Container Registry, AWS's image registry) as the output, the build pod needs push credentials. `pushSecret` takes a Docker config Secret; ECR's own login tokens expire, so something must refresh that Secret.

> [!question] Verify against current documentation
> The Strimzi 1.3.1 docs do not describe pushing to Amazon ECR with an IAM role for the build service account (`template.buildServiceAccount`) instead of a `pushSecret`. Test it before relying on it.

### Image volumes

`spec.plugins` mounts each plugin from an OCI image as a read-only Kubernetes image volume (`proc-deploy-kafka-connect-using-image-volumes.adoc`). Each artifact has `type: image`, `reference` and `pullPolicy` (`Always`, `Never`, `IfNotPresent`; default `Always` for `:latest`, `IfNotPresent` otherwise). Strimzi's warning: "This feature requires that the Kubernetes Image Volume feature is enabled and supported by your Kubernetes cluster." The Kubernetes docs (read 2026-12-10, [Use an Image Volume With a Pod](https://kubernetes.io/docs/tasks/configure-pod-container/image-volumes/)) say the feature is "Stable since Kubernetes v1.36; enabled by default" and that "The container runtime needs to support the image volumes feature".

> [!question] Verify against current documentation
> Check the EKS Kubernetes version and node AMI (Amazon Machine Image) container runtime you run before using `spec.plugins`; this file did not verify EKS support for image volumes.

### Your own image

The Strimzi procedure (`proc-deploy-kafka-connect-new-image-from-base.adoc`):

```dockerfile
FROM quay.io/strimzi/kafka:1.3.1-kafka-4.3.2
USER root:root
COPY ./my-plugins/ /opt/kafka/plugins/
USER 1001
```

Set `spec.image` to the result and also `spec.version: 4.3.2`. The docs warn that without `spec.version`, "Strimzi defaults to Kafka 4.3.2, which may cause compatibility issues", and that a custom image must be rebuilt for each Strimzi or Kafka upgrade. Setting the image for all Connect clusters through the operator's `STRIMZI_KAFKA_CONNECT_IMAGES` variable is possible but couples clusters together.

Whatever the method: give every plugin its own directory, never put plugin JARs in `/opt/kafka/libs` ([[08 - Connect Architecture]]), build for every CPU architecture your nodes use (arm64 for Graviton, [[05 - Hardware and Sizing on AWS]]), and check each plugin's licence before shipping it. The Confluent S3 sink, for example, is under the Confluent Community License, not Apache 2.0 (`LICENSE` in `confluentinc/kafka-connect-storage-cloud` at tag v12.1.16, cloned 2026-12-10); [[13 - The S3 Sink in Depth]] and [[14 - Other Common Connectors]] give each connector's licence.

## How Strimzi rolls Connect pods

### What triggers a roll

The operator stores a hash of the generated worker configuration and of the TLS and authentication secrets as pod annotations (`KafkaConnectAssemblyOperator.java` lines 183-189). Any change to them changes the pod definition and rolls every pod. In practice:

| Change | Rolls all workers? |
|---|---|
| Any `spec.config` key, `spec.tls`, `spec.authentication`, `spec.rack` | Yes (the generated file changes) |
| `spec.image`, `spec.version`, `spec.build` result, `spec.plugins` | Yes |
| `spec.resources`, `spec.jvmOptions`, `spec.template.pod`, probes | Yes |
| Renewed cluster CA or user certificate | Yes (secret hash) |
| `spec.logging` | Not through the configuration hash: logging lives in the same ConfigMap but the hash covers only the worker properties. Kafka also lets you change levels at runtime with `PUT /admin/loggers/{name}`. |
| `spec.replicas` | No roll; pods are added or removed |
| A `KafkaConnector` change | No pod roll; only that connector restarts |
| Annotation `strimzi.io/manual-rolling-update="true"` on a pod or the `StrimziPodSet` | Yes, the annotated pods (`AbstractConnectOperator.manualRollingUpdate`) |

> [!info] Logging changes are applied without a restart
> **Documented:** Strimzi applies changes to inline logging dynamically, without restarting pods (`con-inline-logging-option.adoc`). The logging configuration is reloaded from its file about every 30 seconds. See [[15 - Connect Troubleshooting]] for changing log levels during an incident.

### How the roll proceeds

`KafkaConnectRoller` (cluster-operator `operator/assembly/KafkaConnectRoller.java`) is much simpler than the broker roller of [[07 - Operations and Upgrades]]:

1. Pods that do not exist or are not Ready go first, then Ready pods, in pod order.
2. For each pod: if its revision differs, delete it (log `Rolling pod <name>: Pod has old revision`).
3. Wait until the pod is Ready, up to the operation timeout (`STRIMZI_OPERATION_TIMEOUT_MS`, default 300000 ms), then move to the next pod.

There is no Connect-aware check. Ready means the `/health` probe returns 200, which in Kafka 4.3.2 happens once the worker has started its services, read the internal topics and completed one pass of its main loop (`RootResource.healthCheck`; `DistributedHerder.run`, lines 375-390). It does not mean that the worker has received tasks, that a rebalance has finished, or that a sink's consumer group has settled.

What each pod deletion does to tasks, combining this with [[08 - Connect Architecture]]:

1. Kubernetes sends SIGTERM. The worker stops its tasks (sinks flush and commit, sources commit offsets) within `task.shutdown.graceful.timeout.ms` (default 5000 ms, total for all tasks), and leaves the group. Kubernetes kills the process after `terminationGracePeriodSeconds`, default 30 ([[07 - Operations and Upgrades]]).
2. If the pod was not the Connect leader, its connectors and tasks are unassigned until the scheduled rebalance deadline, `scheduled.rebalance.max.delay.ms` after the departure (default 300000 ms). Sink tasks' partitions move to the connector's other tasks through the sink consumer group in the meantime; source tasks stop completely.
3. The new pod starts, scans plugins, joins the group as an empty member and, at the deadline, gets lost work back.
4. Strimzi moves to the next pod as soon as this one is Ready, usually long before a five-minute deadline. Later departures share the pending deadline.

So a full roll of a three-worker cluster with defaults stops each non-leader pod's source tasks for up to five minutes, and the whole roll triggers several rebalances and sink consumer group rebalances. Worked example 4 has the timeline. This is the main reason to set `scheduled.rebalance.max.delay.ms` deliberately on Kubernetes.

### Disruptions

- **PodDisruptionBudget.** One per Connect cluster, default `maxUnavailable: 1`, converted to `minAvailable = replicas - 1` (`PodDisruptionBudgetTemplate.adoc`). With `replicas: 1` that is `minAvailable: 0`, so a node drain evicts the only worker without waiting.
- **Node drains** go through evictions and respect the budget; the Strimzi Drain Cleaner, if installed, turns evictions of Strimzi pods into annotated rolls ([[07 - Operations and Upgrades]]).
- **Zones.** Spread workers across zones with `template.pod.topologySpreadConstraints` (worked example 1). The Connect assignor ignores zones ([[08 - Connect Architecture]]), so spreading pods is what limits the damage of a zone loss.
- **Spot capacity.** Connect workers hold no data, so they can run on interruptible capacity better than brokers, but each interruption is an unclean departure with up to `session.timeout.ms` plus the scheduled delay of idle source tasks. **Rule of thumb**: keep source connectors with strict freshness needs, such as Debezium, off spot nodes.

## Sizing workers

### Inputs

A worker's needs come almost entirely from the tasks it runs, not from the worker itself:

| Input | What drives it | Default and source |
|---|---|---|
| Sink task fetch buffers | Each sink task has its own consumer. A fetch response is limited by `fetch.max.bytes` and, per partition, `max.partition.fetch.bytes`; the consumer keeps fetched data until `poll()` hands it out. | `fetch.max.bytes` 52428800 (50 MiB), `max.partition.fetch.bytes` 1048576 (1 MiB), `max.poll.records` 500 (`ConsumerConfig.java` lines 94, 200, 225) |
| Source task producer buffer | Each source task has its own producer with up to `buffer.memory` of unsent records. | 33554432 (32 MiB) (`ProducerConfig.java` line 389; [[02 - Producers]]) |
| Connector buffers | Whatever the connector keeps in memory: open S3 files waiting for upload, Debezium's change queue, JDBC batches. Usually the largest term. | Connector-specific: [[12 - Change Data Capture with Debezium]], [[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]] |
| Records in flight in the framework | The batch from one `poll()` being converted and transformed, held as Connect objects. | Proportional to `max.poll.records` × record size |
| Worker base | Internal topic clients, REST server, loaded plugin classes. | Measure: heap after a full garbage collection with no connectors running |
| Threads | One thread per task and per connector instance ([[08 - Connect Architecture]]), plus client threads. | Each thread also has a native stack outside the heap |
| CPU | Converters (JSON and Avro parsing), transforms, compression, TLS, the connector's own work (S3 uploads, Parquet encoding). | Measure per connector type |
| Network | Kafka traffic of all tasks plus the outside system's traffic. | [[05 - Hardware and Sizing on AWS]] |

**`tasks.max`** sets parallelism. For sinks, useful tasks are at most the number of input partitions, and tasks share partitions evenly only if partitions are a multiple of tasks (idle sink tasks still cost a consumer and memory, [[08 - Connect Architecture]]). For sources it is the connector's choice: one task for Debezium, up to one per table for JDBC source. Derive it from throughput: tasks ≥ target MB/s ÷ measured MB/s per task (worked example 3).

### Heap on Strimzi

The heap is the memory area where the JVM (Java virtual machine) keeps Java objects; connector buffers live there. Strimzi sets the Connect heap like this (`con-common-configuration-properties.adoc`, "Default heap settings"; `KafkaConnectCluster.java` line 597; `docker-images/kafka-based/kafka/scripts/dynamic_resources.sh`):

| You set | Heap |
|---|---|
| `jvmOptions` `-Xmx` (and `-Xms`) | Exactly that. |
| A memory limit, no `-Xmx` | `-Xms` = `-Xmx` = 75% of the limit, no maximum. |
| Only a memory request, no limit, no `-Xmx` | See the warning: 75% of the node's memory. |
| Neither | `-Xms128M`, no maximum: "ideal for single node environments in test and development". |

> [!warning] A memory request without a limit gives a heap sized from the whole node
> The Strimzi docs say the default heap is a percentage "of the memory resource configuration". The code passes only the percentage to the container, and the start script asks the JVM for `-XX:MaxRAMPercentage=75`, which the JVM applies to the container's cgroup memory limit, or to the node's memory when there is no limit. On a 64 GiB node a worker with only a memory request starts with a 48 GiB heap and is OOM-killed (killed by the kernel for exceeding its memory limit) or starves its neighbours under load. Always set a memory limit or an explicit `-Xmx` for Connect. See [Where documentation and code differ](#where-documentation-and-code-differ).

With the 75% default, a quarter of the limit is left for everything outside the heap: loaded classes (plugins bring many), thread stacks, direct buffers used by network I/O and by some connectors (Parquet writers, compression libraries). Unlike brokers, Connect gets nothing from the page cache, so there is no reason for memory far above the JVM's needs ([[06 - Kafka on Kubernetes with Strimzi]] explains the broker case). **Rule of thumb**: keep the 75% default, set request equal to limit for memory, and raise the limit if the pod's working set stays above about 90% of the limit while the heap is not full. Test by watching the container's memory working set and the JVM's heap and non-heap metrics together during a load test.

CPU: a worker under-provisioned on CPU misses heartbeats and is thrown out of the group ([[08 - Connect Architecture]]). **Rule of thumb**: set a CPU request sized from a load test and no CPU limit, as for brokers ([[06 - Kafka on Kubernetes with Strimzi]]); alert on container CPU throttling if a limit is set.

### Size for one worker lost

After a worker disappears its tasks land on the others once the delay expires, and the assignor balances task counts, not load ([[08 - Connect Architecture]]). So each worker must fit its share of all tasks with one worker gone:

tasks per worker (worst case) = ceil(total tasks ÷ (workers − 1))

and memory per worker = base + the heaviest tasks that could land on it. Worked example 3 does the arithmetic.

## Scaling workers and tasks

| You want | Change | What happens |
|---|---|---|
| More throughput for one sink | `tasksMax` (if partitions allow), or more partitions first ([[07 - Operations and Upgrades]]) | The connector's tasks are reconfigured and all of them restart after a rebalance. |
| More capacity for all connectors | `spec.replicas` | New workers join; existing workers have tasks revoked and moved to them over two rebalances. Moved tasks restart ([[08 - Connect Architecture]], worked example 1 there). |
| Fewer workers | `spec.replicas` down | Removed pods leave cleanly; their tasks wait for the scheduled rebalance deadline (unless one was the leader), then spread over the rest. |
| Isolation | Another `KafkaConnect` | See [One Connect cluster or several](#one-connect-cluster-or-several). |

Adding workers never adds tasks. A connector with `tasks.max=4` uses at most four workers' worth of threads however many workers exist.

### Autoscaling

Both custom resources have a Kubernetes scale subresource (`041-Crd-kafkaconnect.yaml` and `047-Crd-kafkaconnector.yaml`, `subresources.scale`; CHANGELOG 0.19.0, "Add support for scale subresource to make scaling of following resources easier"):

| Resource | Scale path | Label selector for metrics |
|---|---|---|
| `KafkaConnect` | `.spec.replicas` | `.status.labelSelector` |
| `KafkaConnector` | `.spec.tasksMax` | none |

So a HorizontalPodAutoscaler, or KEDA (Kubernetes Event-driven Autoscaling, an add-on that scales on external metrics such as consumer lag), can target a `KafkaConnect` or a `KafkaConnector`. The Strimzi 1.3.1 docs describe no autoscaling procedure, and the mechanics make it costly:

- Every worker scale-out or scale-in is a rebalance that stops and restarts moved tasks, and scale-in leaves the removed workers' tasks unassigned for `scheduled.rebalance.max.delay.ms`.
- Scaling a `KafkaConnector`'s `tasksMax` restarts every task of that connector.
- Scaling workers on CPU does not help a connector that is limited by `tasks.max` or by partitions.
- Lag-driven scaling of a sink adds tasks only up to the partition count.

**Rule of thumb**: size statically for the peak with one worker lost, and scale by hand after a review. If you autoscale, scale workers only, with a long stabilisation window (tens of minutes) so that one scaling decision completes its two rebalances and the scheduled delay before the next. Test by scaling a test cluster up and down under load and measuring sink lag and source idle time during the change.

## One Connect cluster or several

A Connect cluster is a shared failure domain and a shared security identity. Everything in this table follows from facts earlier in this file and in [[08 - Connect Architecture]].

| Shared in one Connect cluster | Consequence | Split when |
|---|---|---|
| One image and plugin set | Every plugin upgrade rolls every worker and restarts every connector; plugins can conflict | Connectors need different plugin versions, or have different change cadences |
| One Kafka principal for workers and, by default, all task clients | ACLs are the union of all connectors' needs | Teams or data domains must not be able to read each other's topics |
| One service account, so one IAM role | Every connector can use every AWS permission of the cluster | Connectors write to buckets or services that need different AWS permissions |
| One REST API and one `KafkaConnect` namespace | Whoever can create a connector can point any connector at any topic the principal can read | Different teams manage connectors |
| Heaps and threads on the same pods | One connector's memory leak or OOM restarts the pod and every task on it | A connector is new, unstable or very large |
| Load balancing by task count | Heavy and light tasks mix unpredictably | Task weights differ by orders of magnitude |
| One rebalance group | Any connector change or failure rebalances the cluster (only affected tasks restart) | Rebalance churn from one group of connectors disturbs latency-sensitive ones |

Against that, each extra cluster costs at least one more set of pods (more if you want to survive a worker loss), three internal topics, a `KafkaUser`, an image, dashboards and alerts.

**Rule of thumb** for this reader: one Connect cluster per team or data domain, plus a separate cluster for each change data capture source with strict freshness needs (Debezium), and a separate cluster for any connector that needs its own AWS role or Kafka principal. Avoid one cluster per connector unless there are very few connectors. Re-check the split when a cluster's tasks per worker or plugin count keeps growing.

## The REST API

### Endpoints

From `user-guide.md` ("REST API") and the 4.3.2 code (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/rest/resources/`). Paths are relative to `http://data-connect-connect-api.kafka.svc:8083`.

| Group | Endpoint | Use |
|---|---|---|
| Cluster | `GET /` | Worker version, commit and Kafka cluster ID. |
| Cluster | `GET /health` | 200 healthy, 503 still starting, 500 unhealthy (herder thread not answering within 10 s, `RestServer.DEFAULT_HEALTH_CHECK_TIMEOUT_MS`). Used by Strimzi's probes. Not in the user guide's endpoint list; described in the generated OpenAPI file from the code's annotations. |
| Connectors | `GET /connectors` | Names. With `?expand=status` or `?expand=info`, all connectors' status or configuration in one call (code: `ConnectorsResource.listConnectors`). |
| Connectors | `POST /connectors` | Create, with optional `initial_state` `RUNNING`, `PAUSED` or `STOPPED`. |
| Connectors | `GET`, `PUT`, `PATCH /connectors/{name}/config` | Read, replace, patch (a `null` value removes a key). |
| Connectors | `GET /connectors/{name}`, `/status`, `/tasks`, `/tasks/{id}/status`, `/topics` | Inspect. `/tasks` returns the task configurations. |
| Lifecycle | `PUT /connectors/{name}/pause`, `/stop`, `/resume` | Target state ([[08 - Connect Architecture]]). |
| Lifecycle | `POST /connectors/{name}/restart?includeTasks=&onlyFailed=`, `POST /connectors/{name}/tasks/{id}/restart` | Restarts. HTTP 409 during a rebalance. |
| Lifecycle | `DELETE /connectors/{name}` | Delete; offsets stay. |
| Topics | `PUT /connectors/{name}/topics/reset` | Clear the active topics set. |
| Offsets | `GET`, `PATCH`, `DELETE /connectors/{name}/offsets` | List, alter, reset; alter and reset only when `STOPPED` ([[10 - Connect Delivery Guarantees]]). |
| Plugins | `GET /connector-plugins` | Connectors on the worker that answered. `?connectorsOnly=false` lists converters, transforms and other plugins too. |
| Plugins | `GET /connector-plugins/{type}/config`, `PUT /connector-plugins/{type}/config/validate` | Configuration definitions and validation, including override policy checks. |
| Admin | `GET /admin/loggers`, `GET`, `PUT /admin/loggers/{name}` | Runtime log levels. `?scope=cluster` applies a change to every worker through the config topic (code: `LoggingResource.setLevel`). |
| Internal | `POST /connectors/{name}/tasks`, `PUT /connectors/{name}/fence` | Worker-to-worker only, signed with the session key ([[08 - Connect Architecture]]). |

Two operational facts: `GET /connector-plugins` "only checks for connectors on the worker that handles the request" (`user-guide.md`), and the `-connect-api` service load-balances across workers, so consecutive calls may hit different workers during a rollout. Requests that change configuration are forwarded to the Connect leader.

### REST listeners and security options in Kafka

What plain Apache Kafka offers (`user-guide.md`; `RestServerConfig.java`):

| Setting | Default | What it does |
|---|---|---|
| `listeners` | `http://:8083` | HTTP and/or HTTPS listeners. HTTPS uses `ssl.*` or, if present, only `listeners.https.ssl.*`. |
| `listeners.https.ssl.client.auth` | none | `required` makes the REST API demand client certificates (mutual TLS). |
| `rest.advertised.host.name`, `rest.advertised.port`, `rest.advertised.listener` | unset | Address other workers use to reach this one. |
| `admin.listeners` | the regular listeners | Separate listeners for `/admin/loggers`; empty disables them. |
| `rest.extension.classes` | none | `ConnectRestExtension` plugins, for example Kafka's `BasicAuthSecurityRestExtension` (HTTP basic authentication through a JAAS (Java Authentication and Authorization Service) login module; its bundled `PropertyFileLoginModule` "is NOT intended to be used in production since the credentials are stored in PLAINTEXT"). |
| `access.control.allow.origin`, `access.control.allow.methods` | empty | Browser cross-origin rules. |
| `response.http.headers.config` | empty | Extra response headers. |

The docs on the risk: "By default, the REST API is unsecured and allows anyone that can access it to start and stop connectors. You should only directly expose the REST API to trusted users, otherwise it's easy to gain arbitrary code execution on Connect workers" (`user-guide.md`, "Security").

### What you can secure on Strimzi

Strimzi forbids `listeners` and `rest.` in `spec.config`, so on Strimzi the REST API is always plain HTTP on 8083 without authentication. Only `rest.extension.classes` passes, and an extension must not block `/health`, worker-to-worker requests, or the Cluster Operator's own calls (`con-config-kafka-connect-rest-extensions.adoc`); since the operator sends no credentials, an authenticating extension in connector resources mode is hard to get right. The controls that remain:

| Control | What it does | Source |
|---|---|---|
| Connector resources mode | Connectors are managed through `KafkaConnector` resources, so Kubernetes RBAC (role-based access control) decides who can create them. Direct REST changes are reverted, though not prevented. | `con-securing-kafka-connect-api.adoc` |
| Generated NetworkPolicy | In connector resources mode the operator creates a NetworkPolicy that admits port 8083 only from the Connect pods and the Cluster Operator; the metrics port, if enabled, is open to all. Without the annotation no NetworkPolicy is created. | `KafkaConnectCluster.generateNetworkPolicy`, lines 696-725 |
| Network plugin | A NetworkPolicy only has an effect if the cluster's network plugin enforces it ([[06 - Kafka on Kubernetes with Strimzi]]). | Kubernetes docs |
| Not exposing the service | The API service is cluster-internal; Strimzi documents exposing it through a LoadBalancer, NodePort or Ingress but warns "The connection is insecure, so allow external access advisedly" (`con-exposing-kafka-connect-api.adoc`). | |
| Override policy `None` or `Allowlist` | Limits what a connector can change in its Kafka clients. | `con-securing-kafka-connect-api.adoc`; `user-guide.md` |
| `org.apache.kafka.disallowed.login.modules` | Java system property (in `jvmOptions.javaSystemProperties`) that blocks dangerous JAAS login modules, for example `com.sun.security.auth.module.JndiLoginModule`. | `con-securing-kafka-connect-api.adoc` |

Why this matters even with secrets in config providers, in Strimzi's words: someone with REST access "can still obtain access to the customer database without the consent of the administrator" by repointing a connector, because "the login details and credentials for connecting to the customer database are intercepted, even though they are stored securely in the configuration provider" (`con-securing-kafka-connect-api.adoc`). Treat permission to create or edit connectors, through REST or through `KafkaConnector` resources, as equivalent to holding every credential the workers can resolve.

**Rule of thumb**: always run in connector resources mode, give `create`, `update` and `patch` on `kafkaconnectors` only to the deployment pipeline (for example Argo CD), never expose the `-connect-api` service outside the cluster, and confirm that your EKS network plugin enforces NetworkPolicies. Test by calling `GET /connectors` from a pod in another namespace; it should time out.

## Security for Connect

Broker-side security in general (SASL mechanisms, OAuth, ACL design, quotas) is in [[19 - Security, Monitoring and the Wider Family]]. This section covers what a Connect cluster needs.

### Connecting to Kafka

`spec.tls` and `spec.authentication` decide `security.protocol` (`KafkaConnectConfigurationBuilder`): TLS only gives `SSL`; SASL types without TLS give `SASL_PLAINTEXT`, with TLS `SASL_SSL`.

| `authentication.type` | Needs | Kafka listener in [[06 - Kafka on Kubernetes with Strimzi]] example |
|---|---|---|
| `tls` | `certificateAndKey` (Secret, certificate, unencrypted key in PKCS #8, a standard private key file format), and `spec.tls` | `tls` on 9093 |
| `scram-sha-512`, `scram-sha-256` | `username`, `passwordSecret` | `scram` on 9094 |
| `plain` | `username`, `passwordSecret` | none (avoid without TLS) |
| `custom` | `sasl: true` and `config` with only `sasl.` and `ssl.keystore.` keys, for OAuth or AWS IAM style logins | depends |

With Strimzi's User Operator, create a `KafkaUser` of the matching type; its Secret (same name as the user) holds `user.crt` and `user.key`, or `password` ([[06 - Kafka on Kubernetes with Strimzi]]). Trust the cluster CA from `<cluster>-cluster-ca-cert`, key `ca.crt`. Renewing either certificate rolls the workers (secret hash).

### Kafka ACLs Connect needs

ACLs (access control lists) apply only if the brokers enable authorization (`spec.kafka.authorization.type: simple`). The Kafka docs give three tables (`user-guide.md`, "ACL requirements"); on Strimzi all three apply to one principal, because every task client uses the worker's credentials unless overridden.

| Who | Operation | Resource | When |
|---|---|---|---|
| Worker | Read | Group: worker `group.id` | Always |
| Worker | Read, Write | Topic: config, offset and status topics | Always |
| Worker | Create | Topic: the three internal topics | Only if the worker creates them |
| Worker | Write, Describe | TransactionalId: `connect-cluster-${groupId}` | Exactly-once source `enabled` or `preparing` |
| Worker | IdempotentWrite | Cluster | Only for brokers older than 2.8 |
| Source connector | Write | Topic: destination topics | Always |
| Source connector | Create | Topic: destination topics | If `topic.creation.enable=true` and the topics do not exist |
| Source connector | Describe (docs), Read and Write (code) | Topic: the connector's offsets topic | Exactly-once source; see the warning |
| Source connector | Write, Describe | TransactionalId: `${groupId}-${connector}-${taskId}` per task, or prefix `${groupId}-${connector}` | Exactly-once source |
| Sink connector | Read | Group: `connect-${connector}` | Always |
| Sink connector | Read | Topic: topics in `topics` or matched by `topics.regex` | Always |
| Sink connector | Write | Topic: `errors.deadletterqueue.topic.name` | If a DLQ (dead letter queue) is set ([[09 - Connect Data Handling]]) |
| Any connector | as documented by the connector | Topics the connector uses itself, such as Debezium's schema history | [[12 - Change Data Capture with Debezium]] |

Additions from Strimzi and the code, labelled:

- **Describe** on every topic the cluster reads or writes. Strimzi's own example grants `Create`, `Describe`, `Read`, `Write` on the internal topics (`proc-config-kafka-connect-user-authorization.adoc`). Kafka implies Describe from Read or Write, so this is belt and braces.
- **DescribeConfigs** on the internal topics. **Rule of thumb**: without it the worker cannot run its cleanup-policy safety check and skips it with an INFO log ([[08 - Connect Architecture]]).
- **Prefix patterns.** A `prefix` ACL on `connect-` for sink groups is convenient but also matches the groups of every other Connect cluster's sinks. Prefer literal group names per connector, or a naming convention such as one connector-name prefix per Connect cluster.

> [!warning] Two names in the Kafka ACL tables are misspelt, and one exactly-once row understates what the code needs
> The sink table names `consumer.overrides.group.id`; the real prefix is `consumer.override.` (`ConnectorConfig.java` line 211). The source table names the worker property `offsets.storage.topic`; the worker property is `offset.storage.topic` (`offsets.storage.topic` is the connector-level one). For exactly-once source the table lists only Describe on the connector's offsets topic, but the code writes source offsets with the task's transactional producer and reads them with a consumer (`Worker.offsetStoreForExactlyOnceSourceTask`, lines 2255-2273), so a separate connector principal needs Read and Write there too. On Strimzi with one principal the worker's own Read and Write on the offset topic cover it. See [Where documentation and code differ](#where-documentation-and-code-differ) and [[10 - Connect Delivery Guarantees]].

Per-connector principals are possible with `producer.override.sasl.jaas.config` and similar, if the override policy allows them, but the docs warn that allowing such settings is only safe if the REST API is restricted to trusted users. **Rule of thumb**: on Strimzi, one principal per Connect cluster, and separate Connect clusters where you need separate principals.

### Secrets for connectors

Connector configurations are stored in plain text in the config topic ([[08 - Connect Architecture]]). Keep credentials out of them:

- Mount a Kubernetes Secret as an environment variable through `template.connectContainer.env[].valueFrom.secretKeyRef`, or as a volume, then reference it with Strimzi's `strimzienv` or `strimzifile` provider, or read a Secret directly with `strimzisecrets` after granting the worker's service account access to it. Details and the provider syntax are in [[09 - Connect Data Handling]].
- For AWS, give the worker an IAM role instead of keys (next section), so that nothing secret is in a connector configuration at all.

### AWS credentials on EKS

The Confluent S3 sink builds its S3 client with `s3.credentials.provider.class`, default `DefaultCredentialsProvider` of the AWS SDK (software development kit) for Java v2 (`S3SinkConnectorConfig.java` lines 119-121 at v12.1.16), and the plugin ships SDK version 2.28.23 including the `sts` module (`kafka-connect-s3/pom.xml`). The default chain finds EKS Pod Identity and IRSA credentials on its own. Other AWS connectors behave the same if they use the default chain; check each one.

Both mechanisms map an IAM role to a Kubernetes service account. On Strimzi that account is `<name>-connect`, shared by every worker pod, so **every connector in a Connect cluster gets the same AWS permissions**.

| | EKS Pod Identity | IRSA |
|---|---|---|
| AWS recommendation | "AWS recommends using EKS Pod Identities to grant access to AWS resources to your pods whenever possible" | Still supported |
| Set-up in the cluster | Pod Identity Agent (an EKS add-on DaemonSet; built into EKS Auto Mode) | An IAM OIDC (OpenID Connect) provider per cluster |
| Link role and account | A Pod Identity association (cluster, namespace, service account, role) in the EKS API; nothing in Kubernetes objects | Annotation `eks.amazonaws.com/role-arn` on the service account, set through `template.serviceAccount.metadata.annotations` |
| Role trust policy | Principal `pods.eks.amazonaws.com`, same for all clusters | The cluster's OIDC provider, with `sub` = `system:serviceaccount:<namespace>:<service account>` and `aud` = `sts.amazonaws.com` |
| What the pod gets | `AWS_CONTAINER_CREDENTIALS_FULL_URI` and `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`, plus a projected token; the node agent fetches credentials | `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE` from the EKS Pod Identity Webhook; the SDK calls STS (AWS Security Token Service) `AssumeRoleWithWebIdentity` |
| Minimum Java SDK | v2 2.21.30, v1 1.12.746 | v2 2.10.11, v1 1.12.782; the `sts` module must be on the classpath |
| Where it works | EKS on Linux EC2 nodes only; not Fargate, not Windows | EKS and other Kubernetes on AWS |
| Session tags | Yes: cluster, namespace, service account; usable for attribute-based access control | No |

Sources, read 2026-12-10: [Learn how EKS Pod Identity grants pods access to AWS services](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html), [Understand how EKS Pod Identity works](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-how-it-works.html), [Use pod identity with the AWS SDK](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-minimum-sdk.html), [IAM roles for service accounts](https://docs.aws.amazon.com/eks/latest/userguide/iam-roles-for-service-accounts.html), [Assign IAM roles to Kubernetes service accounts](https://docs.aws.amazon.com/eks/latest/userguide/associate-service-account-role.html), [Configure Pods to use a Kubernetes service account](https://docs.aws.amazon.com/eks/latest/userguide/pod-configuration.html), [Use IRSA with the AWS SDK](https://docs.aws.amazon.com/eks/latest/userguide/iam-roles-for-service-accounts-minimum-sdk.html), [Grant Kubernetes workloads access to AWS using Kubernetes Service Accounts](https://docs.aws.amazon.com/eks/latest/userguide/service-accounts.html).

Things that bite with Connect:

- **Only new pods get credentials.** Pod Identity adds its environment variables "When Amazon EKS starts a new pod"; the IRSA webhook also acts when pods are created. After creating an association or annotation, roll the workers (`strimzi.io/manual-rolling-update`).
- **The node role is still reachable** unless IMDS (the EC2 Instance Metadata Service) is restricted: "If IMDS is not restricted, the Pod's containers also have access to the Amazon EKS node IAM role" (Pod Identity page). Because the default chain stops at the first credentials it finds, a worker without working Pod Identity or IRSA may silently use the node role instead of failing.
- **Earlier credentials win.** "If your workloads currently use credentials that are earlier in the chain of credentials, those credentials will continue to be used" (pod-id-minimum-sdk page). Static keys in environment variables or in `aws.access.key.id` connector settings take precedence; remove them when migrating.
- **Different permissions per connector** need either separate Connect clusters (separate service accounts and roles), or role chaining in the connector: the S3 sink's `io.confluent.connect.s3.auth.AwsAssumeRoleCredentialsProvider` assumes another role with `s3.credentials.provider.sts.role.arn`, `s3.credentials.provider.sts.role.external.id` and `s3.credentials.provider.sts.role.session.name` (all three have no default), using the default chain for its base credentials when no static keys are given (`AwsAssumeRoleCredentialsProvider.java` lines 49-52 and 100-136). The worker's role then needs permission to assume each target role, and anyone who can create a connector can name any role the worker may assume.
- **Proxies.** With an HTTP proxy, add `169.254.170.23` (and `[fd00:ec2::23]` on IPv6) to `NO_PROXY` so the SDK can reach the Pod Identity Agent (Pod Identity page).

The S3 permissions themselves (which actions on which bucket paths, and KMS, the AWS Key Management Service, for encrypted buckets) are in [[13 - The S3 Sink in Depth]].

## Upgrades

| What | How | Effect on Connect |
|---|---|---|
| Strimzi operator | [[07 - Operations and Upgrades]] | New default images: workers roll; `spec.build` rebuilds on the new base image. Custom images do not change until you rebuild them. |
| Kafka version of Connect | Change `spec.version` (and `spec.image` or rebuild) after the brokers, as the Strimzi upgrade procedure lists (`proc-upgrade-kafka-kraft.adoc`) | All workers roll, one at a time. |
| Plugin versions | Change the artifact, image or `spec.plugins` reference | All workers roll; every connector restarts on the new code. Connector configuration may need changes. |
| Connector configuration | Change the `KafkaConnector` | Only that connector restarts. |

Points to check before each upgrade:

- **Plugin compatibility.** Plugins run against the worker's Kafka and Connect classes, not their own ([[08 - Connect Architecture]]). Check each plugin's supported Kafka versions, run a test cluster with the new image, and use `plugin.discovery=hybrid_fail` there to catch plugins that lack `ServiceLoader` manifests.
- **Kafka 5.0 is announced to change the override policy default** to `Allowlist` and remove `Principal` (`upgrade.md`). Set the policy explicitly now so that the change does not alter behaviour.
- **Mixed versions during a roll.** While pods roll, workers run different images. `GET /connector-plugins` can disagree between workers, and a connector placed on an old worker cannot use a plugin only the new image has. **Rule of thumb**: add new plugins in one release and start using them in the next.
- **Rebalance cost.** An upgrade is a rolling restart: plan for the task idle times of worked example 4, or lower `scheduled.rebalance.max.delay.ms` first (that change itself rolls the workers).
- **Brokers first, clients any order.** Connect is a Kafka client; since Kafka 3.0 clients and brokers can be upgraded in any order, and 4.x needs at least 2.1 on the other side ([[07 - Operations and Upgrades]]). Strimzi's sequence upgrades Connect after the brokers.

## Worked examples

### 1. A production-shaped Connect cluster on EKS

> [!info] Illustrative. Built from Strimzi's `con-config-kafka-connect.adoc`, `con-config-kafka-connect-securing-connections.adoc`, `proc-config-kafka-connect-user-authorization.adoc`, `con-config-kafka-connect-build.adoc`, the Kafka ACL tables in `user-guide.md`, and the Kafka cluster `events` of [[06 - Kafka on Kubernetes with Strimzi]] worked example 1. Checked against the 1.3.1 CRDs. Sizes come from worked example 3. Registry, URL, checksum and account values are placeholders.

Assumptions: namespace `kafka`; Kafka cluster `events` with the mutual-TLS listener `tls` on 9093 and `authorization: simple`; internal topics pre-created as in [[08 - Connect Architecture]] worked example 3; workers on general-purpose nodes in three zones; S3 access through EKS Pod Identity (so no service account annotation is needed); connectors `orders-to-s3`, `clicks-to-s3` (S3 sinks) and `pg-source` (Debezium, [[12 - Change Data Capture with Debezium]]).

The Kafka identity and ACLs:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: data-connect
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: tls
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: data-connect-
          patternType: prefix
        operations:
          - Read
          - Write
          - Describe
          - DescribeConfigs
      - resource:
          type: group
          name: data-connect-workers
          patternType: literal
        operations:
          - Read
      - resource:
          type: group
          name: connect-orders-to-s3
          patternType: literal
        operations:
          - Read
      - resource:
          type: group
          name: connect-clicks-to-s3
          patternType: literal
        operations:
          - Read
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Read
          - Describe
      - resource:
          type: topic
          name: clicks
          patternType: literal
        operations:
          - Read
          - Describe
      - resource:
          type: topic
          name: pg.
          patternType: prefix
        operations:
          - Write
          - Describe
```

The `data-connect-` prefix covers exactly the three internal topics because no other topic uses that prefix; that is a naming rule you must keep. `pg.` stands for the Debezium topic prefix; Debezium's own extra topics are in [[12 - Change Data Capture with Debezium]].

The Connect cluster:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnect
metadata:
  name: data-connect
  namespace: kafka
  annotations:
    strimzi.io/use-connector-resources: "true"
spec:
  version: 4.3.2
  replicas: 3
  bootstrapServers: events-kafka-bootstrap:9093
  groupId: data-connect-workers
  configStorageTopic: data-connect-configs
  offsetStorageTopic: data-connect-offsets
  statusStorageTopic: data-connect-status
  tls:
    trustedCertificates:
      - secretName: events-cluster-ca-cert
        certificate: ca.crt
  authentication:
    type: tls
    certificateAndKey:
      secretName: data-connect
      certificate: user.crt
      key: user.key
  rack:
    type: topology-label
    topologyKey: topology.kubernetes.io/zone
  resources:
    requests:
      cpu: "2"
      memory: 3Gi
    limits:
      memory: 3Gi
  jvmOptions:
    javaSystemProperties:
      - name: org.apache.kafka.disallowed.login.modules
        value: com.sun.security.auth.module.JndiLoginModule
  config:
    config.storage.replication.factor: 3
    offset.storage.replication.factor: 3
    status.storage.replication.factor: 3
    offset.storage.partitions: 25
    status.storage.partitions: 5
    scheduled.rebalance.max.delay.ms: 60000
    connector.client.config.override.policy: Allowlist
    connector.client.config.override.allowlist: max.poll.records,fetch.max.bytes,max.partition.fetch.bytes
    topic.creation.enable: false
    key.converter: org.apache.kafka.connect.json.JsonConverter
    value.converter: org.apache.kafka.connect.json.JsonConverter
  build:
    output:
      type: docker
      image: registry.example.com/data-platform/data-connect:2026-12-10.1
      pushSecret: registry-example-com-push
    plugins:
      - name: s3-sink
        artifacts:
          - type: zip
            url: https://artifacts.example.com/connect/kafka-connect-s3-12.1.16.zip
            sha512sum: REPLACE_WITH_SHA512_OF_THE_REVIEWED_ARTIFACT
      - name: debezium-postgres
        artifacts:
          - type: tgz
            url: https://artifacts.example.com/connect/debezium-connector-postgres-3.7.1.Final-plugin.tar.gz
            sha512sum: REPLACE_WITH_SHA512_OF_THE_REVIEWED_ARTIFACT
  template:
    pod:
      terminationGracePeriodSeconds: 60
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              strimzi.io/cluster: data-connect
              strimzi.io/kind: KafkaConnect
```

Choices worth noting:

- **`bootstrapServers` on 9093 plus `tls` and `authentication`** make every worker and task client use mutual TLS as user `data-connect` (`security.protocol=SSL`, written four times).
- **Memory request = limit = 3Gi, no `-Xmx`**: Strimzi derives a 2.25 GiB heap (75%), the figure worked example 3 asks for. No CPU limit.
- **`topic.creation.enable: false`**: source topics come from `KafkaTopic` resources only, which matches `auto.create.topics.enable: false` on the brokers in [[06 - Kafka on Kubernetes with Strimzi]].
- **`Allowlist`** with three consumer tuning settings. Connectors cannot change security settings.
- **`terminationGracePeriodSeconds: 60`** gives sinks time to flush on shutdown; pair it with a raised `task.shutdown.graceful.timeout.ms` if your sinks need more than 5 s. **Rule of thumb**, test by restarting a pod under load and checking for `Graceful stop of task ... failed` in the old pod's log.
- **Image tag per build**: each change gets a new tag, and Strimzi deploys the digest.

The EKS Pod Identity association is created outside Kubernetes, for example with this command (shown, not run; the role must trust `pods.eks.amazonaws.com`):

```bash
aws eks create-pod-identity-association --cluster-name data-eks --namespace kafka --service-account data-connect-connect --role-arn arn:aws:iam::111122223333:role/data-connect-s3
```

With IRSA instead, annotate the service account Strimzi creates, through the template (fragment of the same `KafkaConnect.spec`):

```yaml
# not-validated: fragment of KafkaConnect.spec.template; the full resource above was validated
serviceAccount:
  metadata:
    annotations:
      eks.amazonaws.com/role-arn: arn:aws:iam::111122223333:role/data-connect-s3
```

### 2. A connector as a resource

> [!info] Illustrative. Built from `snip-example-source-connector-config.adoc` and `AutoRestart.adoc` (Strimzi 1.3.1), and the S3 sink's `config/quickstart-s3.properties` and `S3SinkConnectorConfig.java` at tag v12.1.16 of `confluentinc/kafka-connect-storage-cloud`. S3 settings are explained in [[13 - The S3 Sink in Depth]]. Bucket and region are placeholders.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: orders-to-s3
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.confluent.connect.s3.S3SinkConnector
  tasksMax: 12
  autoRestart:
    enabled: true
    maxRestarts: 8
  config:
    topics: orders
    s3.bucket.name: example-com-orders-archive
    s3.region: eu-west-1
    storage.class: io.confluent.connect.s3.storage.S3Storage
    format.class: io.confluent.connect.s3.format.json.JsonFormat
    flush.size: "10000"
    consumer.override.max.poll.records: "1000"
```

What the operator does with it: creates `orders-to-s3` with `tasks.max=12`; the sink consumer group is `connect-orders-to-s3` (granted in example 1); `consumer.override.max.poll.records` is accepted because `max.poll.records` is on the allowlist, while `consumer.override.security.protocol` would be rejected at validation. With `maxRestarts: 8` the operator stops after the 8th automatic restart, roughly 56 minutes after the first failure if the connector keeps failing ([the schedule](#restarting-connectors-and-tasks)). Values are quoted strings so that the stored configuration compares equal on every reconciliation.

The same override settings in plain worker and connector properties, for readers running Connect without Strimzi:

```properties
connector.client.config.override.policy=Allowlist
connector.client.config.override.allowlist=max.poll.records,fetch.max.bytes,max.partition.fetch.bytes
consumer.override.max.poll.records=1000
```

The first two lines go in the worker file; the third in the connector configuration.

### 3. Sizing the workers

> [!info] Illustrative. Built from the client defaults in `ConsumerConfig.java` and `ProducerConfig.java` (Kafka 4.3.2), the S3 sink's `s3.part.size` default of 26214400 bytes (`S3SinkConnectorConfig.java` line 104, v12.1.16), Strimzi's 75% heap rule, and the assignment rules of [[08 - Connect Architecture]]. The per-task S3 buffer, the Debezium queue size, the record sizes, the worker base and the GC (garbage collection) headroom are stated assumptions, not measurements. Replace each with your own measurement.

Workload:

| Connector | Input | `tasks.max` | Tasks | Partitions per task |
|---|---|---|---|---|
| `orders-to-s3` | `orders`, 24 partitions | 12 | 12 | 2 |
| `clicks-to-s3` | `clicks`, 12 partitions | 6 | 6 | 2 |
| `pg-source` | one PostgreSQL database | 1 | 1 | n/a |
| Total | | | 19 | |

Step 1, choose `tasks.max` for `orders-to-s3` from throughput. Assumed target 60 MB/s, assumed measured rate per task 8 MB/s: 60 ÷ 8 = 7.5, so at least 8 tasks. 24 partitions ÷ 8 = 3 partitions per task works; the example uses 12 tasks (2 partitions each) to leave 50% headroom for catching up after an outage. Both values divide 24 evenly.

Step 2, memory per sink task. Assumptions: one open S3 file per partition, each buffering up to `s3.part.size` = 25 MiB; average record 1 KiB; Connect objects take about 3 times the serialized size (**Rule of thumb**, measure with a heap histogram).

| Term | Arithmetic | MiB |
|---|---|---|
| S3 buffers | 2 partitions × 25 MiB | 50.0 |
| Consumer fetch buffers | 2 partitions × `max.partition.fetch.bytes` 1 MiB × 2 (one fetch buffered, one in flight, **Rule of thumb**) | 4.0 |
| Records being converted | `max.poll.records` 500 × 1 KiB × 3 | 1.5 |
| Per sink task | | 55.5 |

Step 3, memory for the source task. `buffer.memory` 32 MiB plus an assumed 50 MiB for Debezium's internal queue ([[12 - Change Data Capture with Debezium]] gives the real settings): 82 MiB.

Step 4, worst case per worker with one worker lost. 19 tasks on 3 − 1 = 2 workers: ceil(19 ÷ 2) = 10 tasks. Heaviest mix: the source task plus 9 sink tasks.

| Term | Arithmetic | MiB |
|---|---|---|
| Tasks | 9 × 55.5 + 82 | 581.5 |
| Worker base (assumed, measure after a full GC with no connectors) | | 300.0 |
| Live data | | 881.5 |
| Heap with GC headroom (live data at most half the heap, **Rule of thumb** so the collector is not running constantly) | 881.5 × 2 | 1763 |

Step 5, container memory with Strimzi's default: heap = 0.75 × limit, so limit ≥ 1763 ÷ 0.75 = 2351 MiB. Round up to 3 GiB (3072 MiB): heap 2304 MiB (2.25 GiB), 768 MiB outside the heap for classes, threads and direct buffers. That is example 1's `memory: 3Gi`.

Step 6, normal operation check: with all 3 workers, ceil(19 ÷ 3) = 7 tasks each, live data ≈ 300 + 6 × 55.5 + 82 = 715 MiB, under a third of the heap. The headroom is what pays for surviving a worker loss.

Step 7, brokers. Each sink task is one consumer and each source task one producer, each with its own connections. 19 tasks plus the workers' own clients is small for six brokers, but count clients across all Connect clusters when you have many ([[05 - Hardware and Sizing on AWS]]).

What would change the answer most: a partitioner that keeps many files open per partition (each one more `s3.part.size`), a larger `flush.size` with large records, or Parquet output, which buffers more ([[13 - The S3 Sink in Depth]]). Measure the real heap per task under load before trusting step 2.

### 4. A rolling restart, second by second

> [!info] Illustrative. Built from `KafkaConnectRoller.java`, the probe defaults in `KafkaConnectCluster.java` (initial delay 60 s), `task.shutdown.graceful.timeout.ms` (5 s) and the departure rules of [[08 - Connect Architecture]]. Assumed: the worker process rejoins the group 30 s after its pod is deleted and passes readiness at 70 s; W1 is the Connect leader; Strimzi rolls W0, W1, W2 in that order after a `spec.config` change.

With `scheduled.rebalance.max.delay.ms=300000` (default):

| Time (s) | Event | Source tasks idle |
|---|---|---|
| 0 | W0 deleted; stops its tasks within 5 s and leaves. Leader W1 records W0's work as lost, deadline 300. | W0's |
| 30 | New W0 joins, empty. | W0's |
| 70 | W0 Ready; Strimzi deletes W1, the leader. A new leader (say W2) has no record of earlier assignments and treats all unassigned work, W0's lost tasks and W1's, as new: assigned at once, spread by load. | none after this rebalance |
| 100 | New W1 joins, empty; load balancing moves some tasks to it. | moved tasks briefly |
| 140 | W1 Ready; Strimzi deletes W2, now the leader. Again the new leader assigns at once. | briefly |
| 210 | W2 Ready; roll complete. | |

W0's source tasks were idle about 70 s here only because the leader left soon after. Had W0 been rolled last, after the leader, its tasks would have waited the full 300 s. With `scheduled.rebalance.max.delay.ms=60000`, no pod's tasks wait more than about 60 s whatever the order. The leader cannot be chosen, so plan for the worst case: delay plus 5 s per non-leader pod, and a rebalance for each pod.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Connector management | REST API | `strimzi.io/use-connector-resources: "true"`, connectors in Git | **Documented**: Strimzi recommends it for RBAC control of connectors (`con-securing-kafka-connect-api.adoc`) | Never in production | Turning it on before the resources exist deletes all connectors |
| `connector.client.config.override.policy` | `All` | `Allowlist` with a short tuning list | **Documented**: `user-guide.md` "Security", default from 5.0 | Add names only when a connector needs them | `All` lets connectors change client security settings |
| Memory | none set | Request = limit, sized from worked example 3; no `-Xmx` | Heap rule **Documented** (Strimzi heap table); request = limit is **Rule of thumb** from the request-only heap behaviour in the code | After measuring heap and working set under load | Request without limit: heap sized from the node |
| CPU | none set | Request from a load test, no limit | **Rule of thumb**: throttling causes missed heartbeats ([[08 - Connect Architecture]]) | If nodes are shared with sensitive workloads | No request: workers starved on busy nodes |
| `replicas` | required | At least 3, spread over zones | **Rule of thumb**: survives one worker loss with room, see worked example 3 | Grow with tasks per worker | 1 replica: every restart stops everything |
| `scheduled.rebalance.max.delay.ms` | 300000 | 60000 | **Rule of thumb** from [[08 - Connect Architecture]] and worked example 4 | Raise if pods need longer to come back | Long source idle time on every roll |
| `autoRestart` | off | `enabled: true`, `maxRestarts` 5 to 10 | **Documented** mechanism (`AutoRestart.adoc`); limit is **Rule of thumb** | If failures are always transient, raise the limit | Unlimited: hourly restarts hide a permanent failure |
| Plugins | none | Own image from CI, or `spec.build` with `sha512sum` on every artifact | **Documented**: Strimzi says it does not scan artifacts and recommends checksums | n/a | Unpinned URLs change plugins on a forced rebuild |
| `topic.creation.enable` | `true` | `false` when topics come from `KafkaTopic` | **Rule of thumb**: one review path for topics | If connectors must create topics | Connectors create topics with unreviewed settings |
| `tasks.max` (sinks) | 1 | Target MB/s ÷ measured MB/s per task, rounded up to a divisor of the partition count | **Rule of thumb**, worked example 3 | When lag grows or partitions change | More tasks than partitions: idle consumers |
| REST exposure | cluster-internal service | Keep internal; generated NetworkPolicy; RBAC on `kafkaconnectors` | **Documented** risk (`user-guide.md`, Strimzi securing page) | Never expose without an authenticating proxy | Anyone with network access controls connectors |
| AWS credentials | node role via IMDS if not blocked | EKS Pod Identity association on `<name>-connect`, IMDS restricted | **Documented**: AWS recommends Pod Identity | IRSA if Pod Identity is unavailable | Silent fallback to the node role |
| Number of Connect clusters | one | One per team or data domain; separate for CDC (change data capture) and for different AWS roles or principals | **Rule of thumb**, see the table above | When plugins, permissions or blast radius differ | One cluster: shared failures and permissions |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| All connectors disappeared right after a `KafkaConnect` change | `strimzi.io/use-connector-resources: "true"` added before `KafkaConnector` resources existed; the operator deleted every connector without a resource | Create `KafkaConnector` resources with the same names and configurations; offsets and sink groups survived the deletion, so they resume where they were |
| A connector created with `curl` vanishes within two minutes | Connector resources mode is on | Create it as a `KafkaConnector`, or remove the annotation (then REST is the only management path) |
| A REST change to a connector is undone | Same: resources mode reverts drift | Change the `KafkaConnector` instead |
| A `KafkaConnector` never becomes Ready; status says the `KafkaConnect` "is not configured with annotation" | Annotation missing | Add the annotation (after all resources exist) |
| A worker setting has no effect; operator log `Configuration option "<key>" is forbidden and will be ignored` | Key in the forbidden list (`ssl.`, `rest.`, `listeners`, `group.id`, ...) | Use the matching `spec` field; REST TLS is not available on Strimzi |
| All workers crash-loop after a `spec.config` change | Invalid worker value; Strimzi does not validate | Revert the change; the roll stops at the first pod that never becomes Ready, and the operator handles unready pods first in the next roll |
| Worker OOM-killed under load, or a heap far larger than expected in the start log (`Configuring Java heap: -Xms... -Xmx...`) | Memory request without limit (heap from node memory), or tasks buffering more than sized | Set request = limit; redo the sizing with measured per-task memory; split heavy connectors out |
| Pods restart every time anything changes, tasks idle for minutes each time | Every config, image and certificate change rolls all workers; default 5-minute scheduled delay | Batch changes; lower `scheduled.rebalance.max.delay.ms`; see worked example 4 |
| Build never finishes; `KafkaConnect` not Ready; operator log `Build failed with code ...` or a timeout | Wrong URL or checksum, registry unreachable or unauthorised, build slower than `STRIMZI_CONNECT_BUILD_TIMEOUT_MS` | Check the build pod's log; fix the artifact or `pushSecret`; raise the timeout |
| A plugin version changed without any change to the `KafkaConnect` | Unversioned artifact URL plus `strimzi.io/force-rebuild` or a rebuild after an operator upgrade | Use versioned URLs with `sha512sum`, or an own image |
| Connector creation fails with "The 'Allowlist' policy does not allow '...' to be overridden in the connector configuration." | Override not on the allowlist | Add the client setting name to `connector.client.config.override.allowlist`, if it is safe |
| Task fails with `TopicAuthorizationException` or `GroupAuthorizationException` | Missing ACL for the connector's topics or sink group, which on Strimzi belong to the Connect cluster's `KafkaUser` | Add the ACL from the tables above; for sinks the group is `connect-<connector>` |
| S3 sink fails with access denied although the role has the permission | Pod started before the Pod Identity association or IRSA annotation; or the SDK found other credentials earlier in the chain (static keys, node role) | Roll the workers; remove static keys; restrict IMDS; check which role is in use in CloudTrail |
| Failed connector restarts every hour forever | `autoRestart` without `maxRestarts` and a permanent error | Fix the cause; set `maxRestarts` |
| `KafkaConnector` with `state: paused` reports an error | Connector is `FAILED`; Connect cannot pause failed connectors | Use `state: stopped`, or restart it first |
| New workers stay idle after scale-out | Assignor backs off consecutive revoking rebalances ([[08 - Connect Architecture]]); or tasks fewer than workers | Wait for the backoff; raise `tasks.max` if partitions allow |
| A HorizontalPodAutoscaler keeps scaling the `KafkaConnect` up and down, lag gets worse | Each scale event rebalances and restarts tasks | Remove autoscaling, or use a long stabilisation window and scale only workers |
| `GET /connectors` works from any namespace | No connector resources mode (so no generated NetworkPolicy), or a network plugin that does not enforce NetworkPolicies | Enable resources mode; verify policy enforcement |

## Debugging

### Evidence to collect first

1. `KafkaConnect` and `KafkaConnector` status: `conditions`, `observedGeneration` against `metadata.generation`, `connectorStatus`, `autoRestart`.
2. Cluster Operator log lines for the resource, filtered by its name.
3. Worker pod events (restarts, OOM kills, probe failures) and the first lines of each worker log: the printed configuration and the `Configuring Java heap` line.
4. `GET /connectors?expand=status` from inside the cluster, to see every connector and task with its worker ID at once.
5. `GET /connector-plugins?connectorsOnly=false` on each worker (port-forward to each pod), when plugins are in question.
6. The `KafkaUser` ACLs and the Kafka authorizer log for denied operations ([[19 - Security, Monitoring and the Wider Family]]).
7. For AWS errors: the pod's environment (`AWS_CONTAINER_CREDENTIALS_FULL_URI` or `AWS_ROLE_ARN` present?) and CloudTrail for the role actually used.

Commands are for reading, not running against a live system from this page; for example `kubectl -n kafka get kafkaconnector orders-to-s3 -o yaml`.

### Log lines that map to this file

| Log text | Logged by | Meaning |
|---|---|---|
| `Configuration option "<key>" is forbidden and will be ignored` | Cluster Operator (`AbstractConfiguration`) | A `spec.config` key was dropped. |
| `deleting connector: <name>` | Cluster Operator (`KafkaConnectAssemblyOperator`) | Resources mode removed a connector without a `KafkaConnector`. |
| `creating/updating connector: <name>` | Cluster Operator | Normal reconciliation of a `KafkaConnector`. |
| `Rolling pod <pod>: <reasons>` | Cluster Operator (`KafkaConnectRoller`) | A worker pod is being restarted, with the reason. |
| `Build completed successfully. New image is <image@digest>.` / `Build failed with code <n>: <message>` | Cluster Operator (`ConnectBuildOperator`) | Result of a `spec.build` run. |
| `Auto restarting connector <name>` | Cluster Operator | `autoRestart` acted. |
| `Connector <name> cannot be paused since it is in the failed state` | Cluster Operator | Pause requested on a failed connector. |
| `Configuring Java heap: -Xms<n> -Xmx<n>` | Worker start script (`dynamic_resources.sh`) | The heap Strimzi computed. |
| `Setting up Allowlist policy for ConnectorClientConfigOverride. This will allow the following client configurations to be overridden. [...]` | Worker (`AllowlistConnectorClientConfigOverridePolicy`) | The allowlist in effect. |
| `Graceful stop of task <id> failed.` | Worker (`Worker`) | A task did not stop within `task.shutdown.graceful.timeout.ms`. |

### Metrics that map to this file

| Source | Metric | Use |
|---|---|---|
| Connect worker | `kafka.connect:type=connect-worker-metrics` `task-count`, `connector-count` per worker | Compare with the sizing assumption of tasks per worker. |
| Connect worker | `connector-failed-task-count`, `task-startup-failure-total` | Failures that `autoRestart` will act on. |
| Connect worker | `kafka.connect:type=connect-worker-rebalance-metrics` `completed-rebalances-total`, `rebalance-avg-time-ms` | Rebalances caused by rolls and scaling. |
| Kubernetes | Container memory working set against the limit; CPU throttling | Sizing check. |
| JVM | Heap used after GC | The live-data term of worked example 3. |

Names from `docs/operations/monitoring.md`; dashboards and alerts are in [[15 - Connect Troubleshooting]] and [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Default heap with only a memory request | Default heap is "based on a percentage of the memory resource configuration" when you "configure a memory resource limit (and request)" (Strimzi `documentation/modules/con-common-configuration-properties.adoc`, "Default heap settings for components") | `JvmOptionUtils.heapOptions` passes only `STRIMZI_DYNAMIC_HEAP_PERCENTAGE` when a request or a limit is set (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/JvmOptionUtils.java` lines 219-227); `docker-images/kafka-based/kafka/scripts/dynamic_resources.sh` runs `java -XX:MaxRAMPercentage=<n>`, which the JVM applies to the cgroup limit or, with no limit, to node memory | A request-only Connect pod gets 75% of the node's memory as heap and can be OOM-killed or starve the node. Always set a memory limit or `-Xmx`. |
| Strimzi validation of worker settings | "Strimzi validates and applies these properties during reconciliation" (`con-config-kafka-connect-worker-settings.adoc`) versus "The Cluster Operator does not validate keys or values in the `config` object provided" (`api/io.strimzi.api.kafka.model.connect.KafkaConnectSpec.adoc`) | Only forbidden keys are filtered (`KafkaConnectConfiguration.java`, `AbstractConfiguration.java` lines 94-127); no value checks in `KafkaConnectCluster` | Follow the reference page: nothing is validated. Test worker changes in a non-production cluster. |
| Forbidden worker settings | API reference lists `bootstrap.servers`, `consumer.interceptor.classes`, `listeners.`, `plugin.path`, `producer.interceptor.classes`, `rest.`, `sasl.`, `security.`, `ssl.`, with TLS version and cipher exceptions (`KafkaConnectSpec.adoc`) | Also forbids `group.id`, the three `*.storage.topic` keys and `prometheus.metrics.reporter.`; matches `listeners` without a dot; also allows `ssl.endpoint.identification.algorithm` and `rest.extension.classes` (`api/src/main/java/io/strimzi/api/kafka/model/connect/KafkaConnectSpec.java` lines 38-39) | Use the code's list, which the CRD description also shows. |
| Example REST request | Example JSON creates a connector with `"tasksMax": "4"` and `"type": "source"` in `config` (`con-exposing-kafka-connect-api.adoc`) | Connect reads `tasks.max` (`ConnectorConfig.java`); other keys are passed to the connector, which ignores keys it does not define | A connector created from that example runs one task. Use `tasks.max` in REST requests. |
| Sink group override name in the ACL table | "`consumer.overrides.group.id` if present in the Connector configuration" (`docs/kafka-connect/user-guide.md`, "ACL requirements") | The prefix is `consumer.override.` (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/ConnectorConfig.java` line 211) | Use `consumer.override.group.id` if you override the group, and grant Read on that group name. |
| Exactly-once source ACLs on the offsets topic | Describe on "the value of the `offsets.storage.topic` property in the worker's configuration" (`user-guide.md`, "ACL requirements") | The worker property is `offset.storage.topic` (`DistributedConfig.java`); the task's transactional producer writes and a consumer reads that topic (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java`, `offsetStoreForExactlyOnceSourceTask`, lines 2255-2273) | A per-connector principal needs Read and Write on the offsets topic, not only Describe. On Strimzi with one principal the worker's ACLs cover it. |
| Build plugin name pattern | Description: "The name has to follow the following pattern: `^[a-z][-_a-z0-9]*[a-z]$`" (`041-Crd-kafkaconnect.yaml`, `spec.build.plugins[].name`, also in the API reference) | The CRD enforces `^[a-z0-9][-_a-z0-9]*[a-z0-9]$` (same file, `pattern`) | Names may start or end with a digit despite the text. Harmless; stay with lower-case letters to be safe. |

## Checklist

- [ ] Every Connect cluster runs with `strimzi.io/use-connector-resources: "true"`, and every connector is a `KafkaConnector` in Git.
- [ ] `KafkaConnector` resources were created before the annotation was added.
- [ ] Only the deployment pipeline may create, update or patch `kafkaconnectors` and `kafkaconnects`.
- [ ] The `-connect-api` service is not exposed outside the cluster, and the network plugin enforces the generated NetworkPolicy.
- [ ] `connector.client.config.override.policy` is `Allowlist` (or `None`), and the allowlist has no security or class-loading settings.
- [ ] `org.apache.kafka.disallowed.login.modules` is set in `jvmOptions.javaSystemProperties`.
- [ ] Workers connect to Kafka with TLS and authentication; the `KafkaUser` has the worker, sink and source ACLs, and nothing more.
- [ ] Memory request equals limit on every `KafkaConnect`; heap in the start log matches the sizing.
- [ ] Workers are sized for the task load with one worker lost, with a written assumption for each per-task term.
- [ ] `tasks.max` for each sink divides its partition count and is no larger than it.
- [ ] `scheduled.rebalance.max.delay.ms` is set deliberately, and the rolling restart time of one pod has been measured.
- [ ] Workers are spread across zones with `topologySpreadConstraints`; source connectors with freshness needs are not on spot capacity.
- [ ] Plugins come from an own image or from `spec.build` with versioned URLs and `sha512sum`; each plugin has its own directory and an arm64 build if needed; licences are recorded.
- [ ] Every production connector has `autoRestart.enabled: true` with a `maxRestarts`.
- [ ] AWS access uses EKS Pod Identity (or IRSA) on the `<name>-connect` service account, IMDS is restricted, and no static AWS keys are in connector configurations or environment variables.
- [ ] Connectors that need different AWS permissions, Kafka principals or plugin versions run in separate Connect clusters.
- [ ] Upgrades are tested in a non-production Connect cluster with `plugin.discovery=hybrid_fail`.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2; Strimzi paths in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1.

Kafka documentation:

- `docs/kafka-connect/user-guide.md`: running distributed workers, client prefixes and overrides, REST API, exactly-once worker settings, Security and ACL requirements.
- `docs/configuration/kafka-connect-configs.md`: configuration reference (generated from `WorkerConfig.java`, `DistributedConfig.java`, `RestServerConfig.java`).
- `docs/getting-started/upgrade.md`: `Allowlist` policy and 5.0 default, client compatibility.
- `docs/operations/monitoring.md`: Connect metrics.

Kafka code:

- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/WorkerConfig.java` (override policy, task shutdown timeout, topic creation), `Worker.java` (task client configuration, exactly-once offset store), `ConnectorConfig.java` (override prefixes), `distributed/DistributedHerder.java` (readiness).
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/rest/RestServerConfig.java`, `RestServer.java`, `resources/*.java`: listeners and endpoints.
- `connect/runtime/src/main/java/org/apache/kafka/connect/connector/policy/*.java`: override policies.
- `connect/basic-auth-extension/.../BasicAuthSecurityRestExtension.java`: basic authentication extension.
- `clients/src/main/java/org/apache/kafka/clients/consumer/ConsumerConfig.java`, `producer/ProducerConfig.java`: buffer defaults.

Strimzi documentation (`documentation/`):

- `api/io.strimzi.api.kafka.model.connect.KafkaConnectSpec.adoc`, `api/io.strimzi.api.kafka.model.connect.build.Build.adoc`, `api/io.strimzi.api.kafka.model.connector.AutoRestart.adoc`, `api/io.strimzi.api.kafka.model.common.template.PodDisruptionBudgetTemplate.adoc`.
- `modules/configuring/con-config-kafka-connect.adoc`, `con-config-kafka-connect-worker-settings.adoc`, `con-config-kafka-connect-build.adoc`, `con-config-kafka-connector.adoc`, `con-config-kafka-connect-securing-connections.adoc`, `proc-config-kafka-connect-user-authorization.adoc`, `con-config-kafka-connect-rest-extensions.adoc`, `con-config-kafka-connect-multiple-instances.adoc`, `ref-config-list-of-kafka-connect-resources.adoc`, `proc-manual-restart-connector.adoc`, `proc-manual-restart-connector-task.adoc`, `proc-manual-stop-pause-connector.adoc`.
- `modules/deploying/con-switching-api-to-kafka-connector.adoc`, `con-exposing-kafka-connect-api.adoc`, `con-securing-kafka-connect-api.adoc`, `proc-deploy-kafka-connect-using-kafka-connect-build.adoc`, `proc-deploy-kafka-connect-using-image-volumes.adoc`, `proc-deploy-kafka-connect-new-image-from-base.adoc`.
- `modules/con-common-configuration-properties.adoc` (heap), `modules/operators/con-configuring-cluster-operator.adoc` (build timeout, reconciliation interval), `modules/upgrading/proc-upgrade-kafka-kraft.adoc`, `CHANGELOG.md`, `shared/attributes.adoc`.

Strimzi code:

- `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml`, `044-Crd-kafkauser.yaml`, `047-Crd-kafkaconnector.yaml`.
- `api/src/main/java/io/strimzi/api/kafka/model/connect/KafkaConnectSpec.java`, `connector/AbstractConnectorSpec.java`, `connector/AutoRestart.java`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaConnectCluster.java`, `KafkaConnectConfiguration.java`, `KafkaConnectConfigurationBuilder.java`, `KafkaConnectBuild.java`, `JvmOptionUtils.java`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/assembly/KafkaConnectAssemblyOperator.java`, `AbstractConnectOperator.java`, `KafkaConnectRoller.java`, `ConnectBuildOperator.java`; `ClusterOperatorConfig.java`.
- `docker-images/kafka-based/kafka/scripts/kafka_connect_run.sh`, `dynamic_resources.sh`.

Connector:

- `confluentinc/kafka-connect-storage-cloud` at tag v12.1.16 (cloned 2026-12-10 into the work folder): `LICENSE` (Confluent Community License), `kafka-connect-s3/pom.xml` (AWS SDK for Java v2 2.28.23 with `sts`), `S3SinkConnectorConfig.java`, `auth/AwsAssumeRoleCredentialsProvider.java`, `config/quickstart-s3.properties`.

AWS and Kubernetes pages, read 2026-12-10: the eight EKS user guide pages linked in [AWS credentials on EKS](#aws-credentials-on-eks), and [Kubernetes: Use an Image Volume With a Pod](https://kubernetes.io/docs/tasks/configure-pod-container/image-volumes/).

## Self-check questions

1. You add `strimzi.io/use-connector-resources: "true"` to a `KafkaConnect` that has five connectors created with `curl`. What happens at the next reconciliation, and what survives?
2. Which identity do a sink task's consumer and a source task's producer use to authenticate to Kafka on Strimzi, and what does that mean for ACLs?
3. A worker has `resources.requests.memory: 4Gi` and no limit, on a 32 GiB node. What heap does it get, and why?
4. Why can you not switch the Connect REST API to HTTPS through `spec.config` on Strimzi, and what protects it instead?
5. A cluster has 3 workers and 25 tasks. How many tasks must each worker be able to hold after one worker is lost?
6. A connector keeps failing every few minutes with `autoRestart.enabled: true` and no `maxRestarts`. How often will Strimzi restart it after the eighth restart, and when does the counter reset?
7. Two S3 sinks must write to buckets owned by different teams with different IAM permissions. What are your options on Strimzi with EKS Pod Identity?
8. What is the default `connector.client.config.override.policy` in Kafka 4.3.2, what do the docs recommend, and what changes in 5.0?

> [!success]- Answers
> 1. The operator lists the connectors in Connect, finds five without a `KafkaConnector`, and deletes all five through the REST API. Their source offsets in the offset topic and their sink consumer groups remain, so recreating them with the same names resumes from where they stopped. The docs' order is: create the resources first, then add the annotation.
> 2. The Connect cluster's own principal. Strimzi writes the security settings with `producer.`, `consumer.` and `admin.` prefixes from `spec.authentication`, so every task client inherits them. The cluster's `KafkaUser` must hold the worker ACLs plus every connector's topic and group ACLs, unless connectors override their principal, which needs an override policy that allows security settings.
> 3. About 24 GiB (75% of 32 GiB), minus whatever the JVM reports as unavailable. Strimzi passes only the percentage to the container, and the start script asks the JVM for `MaxRAMPercentage=75`, which the JVM applies to the cgroup limit or, with no limit, to the node's memory. Set a memory limit or `-Xmx`.
> 4. Strimzi forbids the `listeners` and `rest.` prefixes, because it owns the REST listener and its own calls use HTTP on 8083. Protection comes from connector resources mode (Kubernetes RBAC on `KafkaConnector` resources, REST drift reverted), the NetworkPolicy Strimzi generates in that mode, not exposing the service, and the override policy.
> 5. ceil(25 ÷ 2) = 13 tasks.
> 6. Every 60 minutes: the interval is n × n + n minutes capped at 60, and from n = 8 it is capped. The counter resets when the connector has run without failing for longer than the current interval since the last restart, so 60 minutes at that point.
> 7. Run two Connect clusters, each with its own service account and Pod Identity association to its own role; or keep one cluster and use the S3 sink's `AwsAssumeRoleCredentialsProvider` with `s3.credentials.provider.sts.role.arn` (plus external ID and session name) per connector, letting the worker's role assume each target role. The second option means anyone who can create a connector can use any role the worker may assume.
> 8. `All`. Since 4.2.0 the docs recommend `Allowlist` with an explicit `connector.client.config.override.allowlist`; from 5.0.0 `Allowlist` becomes the default and the `Principal` policy is removed.

**Next:** [[12 - Change Data Capture with Debezium]]
