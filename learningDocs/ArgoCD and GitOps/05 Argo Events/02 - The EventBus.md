#argocd #events #scaling #troubleshooting

# The EventBus

> [!abstract] What you will learn
> - What the EventBus does between EventSources and Sensors, and why each namespace needs one.
> - The four implementations at v1.9.11: native NATS JetStream, existing ("exotic") JetStream, Kafka, and NATS Streaming (STAN), with the exact deprecation status of STAN in the docs and the code.
> - How events are laid out on each bus (subjects, streams, topics, consumer groups) and what that means for delivery guarantees, duplicates and ordering.
> - What the controller deploys for a native bus: StatefulSet, Services, ConfigMap, Secrets, PVCs, and the TLS and password setup.
> - Why `streamConfig` changes do not apply to a running bus, why `replicas: 2` is rejected, and why deleting an EventBus deletes its data.
> - How the bus also carries leader election for EventSources and Sensors.
> - How to choose, size and debug a bus.

## The problem

In [[01 - Event-Driven Architecture with Argo Events]] the EventSource accepted a push from `git.example.com` and answered 200 before any Workflow existed. Something has to hold that event until the Sensor takes it, survive a Sensor restart, and let one event reach several Sensors. Connecting EventSources to Sensors directly would couple their lifecycles: a Sensor that is redeploying would lose events, and an EventSource would have to know every consumer.

The EventBus is that something. The concepts page says it "acts as the transport layer of Argo-Events by connecting the EventSources and Sensors. EventSources publish the events while the Sensors subscribe to the events to execute triggers." The EventBus doc adds the rule that shapes every installation: "EventBus is namespaced; an EventBus object is required in a namespace to make EventSource and Sensor work."

Ravi has to choose an implementation, size it, secure it, and know what each choice means for lost or duplicated CI runs.

## Four implementations

`EventBusSpec` (`pkg/apis/events/v1alpha1/eventbus_types.go`) has four mutually exclusive fields, and `ValidateEventBus` (`pkg/reconciler/eventbus/validate.go`) requires one of them: "either \"nats\", \"jetstream\", \"jetstreamExotic\", or \"kafka\" needs to be specified".

| Spec field | What it is | Who runs the broker | Bus status `config` |
|---|---|---|---|
| `jetstream` | NATS JetStream, the persistence layer of the NATS messaging server | The Argo Events controller, as a StatefulSet in the namespace | `jetstream` |
| `jetstreamExotic` | An existing JetStream server or cluster | You | `jetstream` (copied from the spec) |
| `kafka` | Apache Kafka, a distributed, partitioned commit log | You | `kafka` (copied from the spec, topic defaulted) |
| `nats.native` / `nats.exotic` | NATS Streaming (STAN), the older streaming layer for NATS | The controller (`native`) or you (`exotic`) | `nats` |

The controller's `getInstaller` (`pkg/reconciler/eventbus/installer/installer.go`) picks one installer per field. Only `jetstream` and `nats.native` deploy anything. The three "exotic" installers (`exotic_jetstream.go`, `exotic_nats.go`, `kafka.go`) only copy the connection settings into `status.config` and mark the bus `Deployed` with reason `Skipped` and message "Skip deployment because of using exotic config."

### The status of NATS Streaming (STAN) at v1.9.11

The question "is STAN deprecated?" has three different answers depending on where you look, so here they are side by side.

| Where | What it says or does at v1.9.11 |
|---|---|
| `docs/concepts/eventbus.md` | "There are three implementations of the EventBus: NATS (deprecated), Jetstream, and Kafka." |
| `docs/eventbus/jetstream.md` | JetStream comes "with improvements from the original NATS Streaming (which will eventually be deprecated)". |
| `docs/eventbus/stan.md` | Documents native and exotic STAN with no deprecation notice. |
| `docs/installation.md`, `docs/quick_start.md`, `docs/tutorials/01-introduction.md` | Still deploy `examples/eventbus/native.yaml`, which is a STAN bus (`spec.nats.native` with `auth: token`). |
| Code | Fully supported: `NewNATSInstaller`, the STAN drivers in `pkg/eventbus/stan`, the `nats-streaming` entry `0.22.1` in the default `argo-events-controller-config`, and the `github.com/nats-io/stan.go` dependency in `go.mod`. No Go code marks it deprecated, logs a warning, or rejects it in validation. |
| Upstream NATS project | The `nats-streaming-server` README says: "The NATS Streaming Server is being deprecated. Critical bug fixes and security fixes will be applied until June of 2023. NATS enabled applications requiring persistence should use JetStream." (read 2026-11-30) |

So at the pinned tag STAN is deprecated in Argo Events' concepts documentation and end-of-life upstream, yet still the default in the getting-started material and still working in code. For anything new, use JetStream or Kafka. For an existing STAN bus, plan a migration ([[07 - Argo Events HA, DR and Operations]]); the admission webhook refuses to change a bus's implementation in place ("Can not change event bus implementation", `pkg/webhook/validator/eventbus.go`), so migration means a new EventBus.

> [!warning] Copying the quick start gives you the deprecated bus
> `kubectl apply -f .../examples/eventbus/native.yaml` from the installation and quick-start pages creates a NATS Streaming bus. Replace it with a `jetstream` EventBus before you build anything on it.

## NATS JetStream (native)

```mermaid
flowchart LR
    subgraph NS["Namespace argo-events"]
        ES1["EventSource git-push"] -->|"publish default.git-push.push, Nats-Msg-Id = event id"| STREAM
        ES2["EventSource nightly"] -->|"publish default.nightly.at-two"| STREAM
        subgraph JS["StatefulSet eventbus-default-js (3 pods)"]
            STREAM["Stream default, subjects default.*.*, file storage"]
            KV["Key-value bucket per Sensor"]
        end
        STREAM -->|"durable pull consumer per sensor, trigger and dependency"| S1["Sensor ci-on-push"]
        S1 <-->|"dependency state"| KV
    end
```

A minimal JetStream bus from `docs/eventbus/jetstream.md`:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: EventBus
metadata:
  name: default
spec:
  jetstream:
    version: 2.10.29
```

The doc says this "brings up a Jetstream StatefulSet with 3 replicas in the namespace"; the default comes from `JetStreamBus.GetReplicas`, which returns 3 when `replicas` is unset.

### Versions come from the controller ConfigMap

`version` is not a free-form NATS version. `GetJetStreamVersion` (`pkg/reconciler/config.go`) looks it up in `eventBus.jetstream.versions` of `argo-events-controller-config` and fails with "unsupported version" if it is missing. Each entry names the NATS image, the config reloader image, the metrics exporter image and the start command. At v1.9.11 `install.yaml` lists `latest` (mapped to `nats:2.10.29`), `2.8.1`, `2.8.1-alpine`, `2.8.2`, `2.8.2-alpine`, `2.9.1`, `2.9.12`, `2.9.16` and `2.10.29`. The doc's own example says "Do NOT use \"latest\" but a specific version in your real deployment": `latest` is just a ConfigMap entry, and a future controller upgrade can point it at a different NATS image under the same name. To run a NATS release that is not listed, add an entry to the ConfigMap.

### What the controller deploys

`jetStreamInstaller.Install` (`pkg/reconciler/eventbus/installer/jetstream.go`) runs four steps, and each failure sets `Deployed` false with its own reason (`JetStreamAuthSecretsFailed`, `JetStreamConfigMapFailed`, `JetStreamServiceFailed`, `JetStreamStatefulSetFailed`):

| Object | Name for EventBus `default` | Contents |
|---|---|---|
| Secret | `eventbus-default-js-server` | Generated server `auth` config (a `js` account with one random user and password, a `sys` account), the at-rest `encryption` key, and two self-signed TLS key pairs with their CAs (client-facing and cluster-route), valid for 10 years |
| Secret | `eventbus-default-js-client-auth` | Key `client-auth` with `username: ...` and `password: ...` for EventSources and Sensors |
| ConfigMap | `eventbus-default-js-config` | `nats-js.conf`: client port 4222, monitor port 8222, `max_payload` (default `1MB`), `jetstream { key: "$JS_KEY", store_dir: "/data/jetstream/store", <settings> }`, cluster routes on port 6222 with TLS when replicas are 3 or more, `include ./auth.conf` |
| Service | `eventbus-default-js-svc` | Headless, ports `tcp-client` 4222, `cluster` 6222, `metrics` 7777, `monitor` 8222, publishing not-ready addresses |
| StatefulSet | `eventbus-default-js` | Parallel pod management, containers `main` (nats-server), `reloader`, `metrics`; termination grace 60 s; startup, liveness and readiness probes on `/healthz` |
| PVCs | `eventbus-default-js-vol-...` | Only if `persistence` is set: `volumeClaimTemplates` mounted at `/data/jetstream`, default size `20Gi`, default access mode `ReadWriteOnce`. Without `persistence` the data directory is an `emptyDir` |

The installer then writes `status.config.jetstream`: the URL `nats://eventbus-default-js-svc.<namespace>.svc:4222`, `accessSecret` pointing at the client-auth Secret, and `streamConfig` (see below). The credential Secrets are generated once; the installer recreates both only if either is missing.

### Security of the native bus

The JetStream doc says "TLS is turned on for all client-server communication as well as between Jetstream nodes. In addition, for client-server communication we by default use password authentication". The code confirms both, with one detail the doc does not mention:

- The server presents a certificate from the generated CA (`server-auth.conf` has a `tls {}` block), and cluster routes use their own certificates.
- Clients authenticate with the generated user and password. With an `accessSecret`, `GetAuth` (`pkg/eventbus/driver.go`) always chooses basic (user and password) authentication for JetStream.
- **Clients do not verify the server certificate.** `MakeConnection` (`pkg/eventbus/jetstream/base/jetstream.go`) uses the configured TLS settings if `status.config.jetstream.tls` is set, and otherwise `nats.Secure(&tls.Config{InsecureSkipVerify: true})`. A native bus never sets `tls` in its status, so the traffic is encrypted but the client does not check who it is talking to. The leader-election client does the same (`natsEventBusElector.RunOrDie` in `pkg/shared/leaderelection/leaderelection.go`). Inside the cluster, a NetworkPolicy that limits who can reach port 4222 matters more than the certificate ([[06 - Argo Events Security and Service Accounts]]).
- Stored messages are encrypted at rest with the generated key (`JS_KEY` from the server Secret), so a copied volume is not readable without that Secret.

Anyone who can read `eventbus-default-js-client-auth` can publish fake events to every Sensor in the namespace and read every event. Treat it like any other credential.

### Streams, subjects and consumers

The JetStream doc describes the layout: "we have one Stream called \"default\" with a single set of settings, but we have multiple subjects, each of which is named `default.<eventsourcename>.<eventname>`. Sensors subscribe to the subjects they need using durable consumers." The code adds the details:

- **Who creates the stream.** Not the controller. Every EventSource and Sensor client calls `Jetstream.Init`, which calls `CreateStream`. If a stream named `default` already exists it logs "No need to create Stream 'default' as it already exists" and does nothing; otherwise it creates it with subjects `default.*.*`, file storage, and the limits from `streamConfig`.
- **Publishing.** `JetstreamSourceConn.Publish` (`pkg/eventbus/jetstream/eventsource/source_conn.go`) publishes to `default.<eventSourceName>.<eventName>` with `nats.MsgId(<CloudEvent id>)` as a de-duplication key. JetStream drops a second message with the same ID inside the stream's `duplicates` window (default `300s`). The adaptor builds the CloudEvent once and retries the publish with the same ID, so its own retries do not create duplicates. A webhook sender's retry is a new HTTP request, a new CloudEvent and a new ID, so it is not de-duplicated by the bus.
- **Consuming.** For each trigger and each dependency of a Sensor, `JetstreamTriggerConn.Subscribe` (`pkg/eventbus/jetstream/sensor/trigger_conn.go`) creates a durable pull consumer named `group-<hash of sensor-trigger-dependency>` (`getDurableName`), with explicit acknowledgement and `DeliverNew`. A brand-new consumer starts with events published after it was created; an existing durable consumer resumes where it left off after a Sensor restart.
- **Acknowledging.** While a message is being processed the Sensor sends "in progress" every 500 ms, and it sends `AckSync` when processing of the message returns, whatever the trigger outcome. Retrying a failed trigger is therefore the Sensor's `retryStrategy`, not a redelivery from the bus ([[05 - Triggers and Trigger Conditions]]).
- **De-duplication in the Sensor.** The trigger connection remembers event IDs it processed and ignores repeats; `purgeOldMsgs` evicts IDs "older than 1 minute". The more-about-sensors doc speaks of a cache of "the last 5 minutes"; that matches the STAN implementation (`pkg/eventbus/stan/sensor/trigger_conn.go` evicts after 5 minutes), while the JetStream code keeps 1 minute.
- **Sensor state.** `SensorJetstream.Initialize` creates a JetStream key-value bucket named after the Sensor (`CreateKeyValue` with only `Bucket` set, so it takes the NATS defaults for everything else) and stores the Sensor's triggers, dependency definitions and partially satisfied dependencies there. That is how an `A && B` condition survives a Sensor restart ([[05 - Triggers and Trigger Conditions]]). When a Sensor's triggers or dependencies change, `purgeDependency` deletes the affected durable consumers and keys, so events published to them in between are not delivered.

> [!danger] One JetStream server must not serve several namespaces
> Subjects (`default.<eventSourceName>.<eventName>`), the stream name (`default`), durable consumer names (a hash of sensor, trigger and dependency names) and key-value bucket names (the Sensor name) contain no namespace. If two namespaces point `jetstreamExotic` at the same JetStream account, an EventSource `git-push` in one namespace feeds a Sensor that depends on `git-push`/`push` in the other, and two Sensors with the same name share one bucket. A native bus avoids this because each namespace gets its own servers. With an exotic server, give each namespace its own NATS account (credentials) so the names cannot collide.

### `streamConfig` and `settings`

Two different knobs, often confused:

| Field | Applies to | Where the default comes from | Format |
|---|---|---|---|
| `settings` | The NATS server's `jetstream {}` block | `eventBus.jetstream.settings` in the controller ConfigMap (`max_memory_store: -1`, `max_file_store: 1TB`) | NATS server config; the type comment says to set only `max_memory_store` or `max_file_store`, never `store_dir` |
| `streamConfig` | The `default` stream | `eventBus.jetstream.streamConfig` in the controller ConfigMap (`maxMsgs: 50000`, `maxAge: 168h`, `maxBytes: -1`, `replicas: 3`, `duplicates: 300s`, `retention: 0` (Limits), `discard: 0` (DiscardOld)) | YAML, merged over the defaults by `Install` |

A `settings` value replaces the ConfigMap default wholesale (`createConfigMap`), while `streamConfig` is merged key by key. With the defaults, the stream keeps at most 50 000 events for at most 7 days; when it is full, the oldest are discarded. An event that sits unconsumed longer than `maxAge`, for example because its Sensor was down for a week, is gone.

> [!warning] `streamConfig` is effectively immutable
> The merged `streamConfig` is used only when a client creates the stream, and `CreateStream` never updates an existing one. Changing `spec.jetstream.streamConfig` later changes `status.config`, but the running stream keeps its old limits. The admission webhook refuses the change outright ("\"spec.jetstream.streamConfig\" is immutable, can not be updated"). To change stream limits, change the stream with NATS tooling or create a new bus.

### Replicas: 1, or 3 and more

`ValidateEventBus` rejects `replicas: 2` and values of 0 or less: "a jetstream eventbus requires 1 replica or >= 3 replicas". With 3 or more replicas, `createConfigMap` uses the clustered config template with routes to every pod; with 1 it uses the single-server template. A NATS JetStream cluster needs a majority of servers to agree, which is why two servers would be no better than one.

> [!warning] A one-replica bus needs a one-replica stream
> The default `streamConfig` asks for `replicas: 3`. On a single-server bus the stream cannot be created with three replicas, so EventSources and Sensors fail at `Init` with an error from the NATS server. Set `streamConfig: "replicas: 1"` together with `replicas: 1`.

## Existing JetStream (`jetstreamExotic`)

For teams that already run NATS, `jetstreamExotic` points Argo Events at an existing server. The installer copies the spec into `status.config.jetstream` unchanged.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: EventBus
metadata:
  name: default
  namespace: argo-events
spec:
  jetstreamExotic:
    url: nats://nats.messaging.svc:4222
    accessSecret:
      name: argo-events-nats
      key: auth.yaml
    tls:
      caCertSecret:
        name: argo-events-nats-tls
        key: ca.crt
    streamConfig: |
      maxMsgs: 100000
      maxAge: 72h
      replicas: 3
      duplicates: 300s
```

Three code facts the doc gets wrong or leaves out:

- **The access Secret must hold YAML, not a bare password.** The doc says the Secret key "should contain the **NATS password or token** as a plain string". The code mounts the key as `/etc/eventbus/auth/auth.yaml` and reads it with Viper into `AuthCredential{Token, Username, Password}` (`GetAuth` in `pkg/eventbus/driver.go`), then always uses basic authentication for JetStream. A plain string is not a YAML map and fails with "failed to load auth.yaml". Put `username: ...` and `password: ...` into the key, exactly like the native bus's generated `client-auth` Secret. A token-only NATS server is not supported for JetStream by this code path.
- **TLS is verified only if you configure it.** Without `tls`, clients connect with TLS and `InsecureSkipVerify: true`; with `tls.caCertSecret`, they verify the server against that CA.
- **An empty `streamConfig` does not inherit the controller defaults.** The merge with `argo-events-controller-config` happens only in the native installer. With `jetstreamExotic` and no `streamConfig`, `CreateStream` reads an empty document, so `maxMsgs`, `maxAge`, `maxBytes` and `replicas` are sent as zero and the NATS server applies its own interpretation of zero. Always set `streamConfig` explicitly for an exotic bus.

## Kafka

The Kafka doc's advice: "We recommend using Kafka if you have a lot of events and want to horizontally scale your Sensors. If you are looking to get started quickly with Argo Events we recommend using Jetstream instead." Kafka is always exotic: you run the brokers.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: EventBus
metadata:
  name: default
  namespace: argo-events
spec:
  kafka:
    url: kafka-0.kafka.svc:9093,kafka-1.kafka.svc:9093,kafka-2.kafka.svc:9093
    topic: argo-events-ci
    tls:
      caCertSecret:
        name: kafka-ca
        key: ca.crt
    sasl:
      mechanism: SCRAM-SHA-512
      userSecret:
        name: kafka-argo-events
        key: user
      passwordSecret:
        name: kafka-argo-events
        key: password
    consumerGroup:
      rebalanceStrategy: sticky
      oldest: false
```

### Topics

`exoticKafkaInstaller.Install` defaults `topic` to `<namespace>-<eventbus name>`. Each Sensor also needs two topics of its own (`NewKafkaSensor` in `pkg/eventbus/kafka/sensor/kafka_sensor.go`):

| Topic | Name | Written by | Read by |
|---|---|---|---|
| Event | `<topic>` | EventSources, keyed by `<eventSourceName>.<eventName>` (`EventKey`) | Every Sensor on the bus |
| Trigger | `<topic>-<sensor>-trigger` | The Sensor, for triggers that need more than one event | The same Sensor |
| Action | `<topic>-<sensor>-action` | The Sensor, when a trigger is ready to fire | The same Sensor |

The doc warns that these topics "will not be created automatically unless the Kafka `auto.create.topics.enable` cluster configuration is set to true"; if a topic is missing, the EventSource fails to publish with "Topic does not exist ..." and the Sensor fails to consume.

### Delivery on Kafka

- **Producer.** Idempotent, `RequiredAcks = WaitForAll`, one in-flight request (`Kafka.Config` in `pkg/eventbus/kafka/base/kafka.go`). The default partitioner is random, "to distribute messages across partitions even when a key is set"; `partitioner: hash` keeps all events of one `<eventSourceName>.<eventName>` in one partition and therefore in order.
- **Sensor consumer.** Each Sensor is a consumer group, default name `<namespace>-<sensor name>`, reading with `ReadCommitted` isolation and manual offset commits. In `KafkaHandler.ConsumeClaim` it batches up to 100 messages or 1 second, writes the resulting trigger or action messages and the consumed offset in one Kafka transaction (transactional ID = pod hostname), and only then starts the trigger actions, asynchronously. An action whose pod dies after the commit is therefore not repeated. If the transaction fails, `handleTxnError` resets the consumer offset to the start of the batch and exits the process, so that batch is consumed again after the restart.
- **Scaling.** Sensors on a Kafka bus run without leader election (`SensorContext.Start` skips it), so every replica consumes its share of partitions. The event topic's partition count caps that parallelism. Active-passive EventSources on a Kafka bus use Kubernetes leader election (`NewElector` chooses it whenever the bus is Kafka), which needs a Role that can `get`, `create` and `update` `leases` ([[07 - Argo Events HA, DR and Operations]]).

> [!warning] `consumerGroup.groupName` applies to every Sensor on the bus
> The consumer group settings live on the EventBus, not the Sensor. If you set `consumerGroup.groupName`, `NewKafkaSensor` uses that one name for every Sensor that uses the bus, and they split the event topic's partitions between them instead of each seeing every event. Leave `groupName` unset so each Sensor gets `<namespace>-<sensor>`.

> [!info] Doc versus code: `startOldest`
> The Kafka doc calls the setting `consumerGroup.startOldest`. The field in `KafkaConsumerGroup` (`eventsource_types.go`) is `oldest` (JSON `oldest`), and `Kafka.Config` reads `ConsumerGroup.Oldest`. Because the CRD keeps unknown fields, `startOldest: true` is accepted and ignored.

The Kafka TLS and SASL Secrets referenced in the EventBus are mounted into every EventSource and Sensor pod of the namespace: `buildDeployment` adds the EventBus object to the objects it scans for Secret references when the bus is Kafka.

## NATS Streaming (STAN), for existing installations

The native STAN bus is a 3-replica StatefulSet (`replicas` below 3 are raised to 3, `buildStatefulSetSpec` in `installer/nats.go`) behind the Service `eventbus-<name>-stan-svc`, with cluster ID `eventbus-<name>`. `auth` may be `none` (the default) or `token`; the installer rejects other strategies ("Unsupported auth strategy"), and the admission webhook makes `auth` immutable. The channel limits default to `maxAge` 72h, `maxMsgs` 1 000 000, `maxBytes` 1GB, `maxSubs` 1000 and `maxPayload` 1MB (`const.go`).

Event layout differs from JetStream in a way that matters for scale: every EventSource in the namespace publishes to one subject, `eventbus-<namespace>` (the `EVENTBUS_SUBJECT` the controller sets). Every Sensor subscribes to that subject with a durable queue subscription (`STANTriggerConn.Subscribe`: manual acks, `AckWait` 1 second, starting with new messages only) and discards events it does not depend on, so each Sensor reads every event of the namespace. The more-about-sensors doc lists two STAN limits: the same `eventSourceName` and `eventName` pair cannot be referenced twice in one Sensor, and delivery order is not guaranteed.

## The bus as a leader-election service

The bus also decides which replica of an active-passive EventSource or of a Sensor is active. `leaderelection.NewElector` chooses:

| Bus | Elector | Identity |
|---|---|---|
| Kafka, or annotation `events.argoproj.io/leader-election: k8s` | Kubernetes Lease named `eventsource-<name>` or `sensor-<name>` | Pod name |
| NATS (STAN) or JetStream | `graft`, a Raft-style election over NATS, cluster name `<namespace>-eventsource-<name>` or `<namespace>-sensor-<name>`, sized by `spec.replicas` | Pod |

A bus outage therefore affects more than event delivery: with a NATS-based elector, a replica that loses leadership exits ("leader lost"), and a closed elector connection is fatal ("Leader elector connection was CLOSED"). [[07 - Argo Events HA, DR and Operations]] covers what that means for availability.

## Choosing a bus

| Situation | Choose | Why |
|---|---|---|
| New installation, moderate volume, one team per namespace | Native `jetstream`, 3 replicas, `persistence` | Managed by the controller, durable, de-duplicated publishing, Sensor state survives restarts |
| Development cluster | Native `jetstream` with `replicas: 1` and `streamConfig: "replicas: 1"` | Small; the same code path as production |
| An existing, operated NATS platform | `jetstreamExotic` with an account per namespace, TLS with a CA, explicit `streamConfig` | Reuses the platform; avoid cross-namespace name collisions |
| High volume, Sensors must scale out, Kafka already operated | `kafka` with pre-created topics and enough partitions | Active-active Sensors, transactions |
| Existing STAN bus | Keep running only while you migrate to JetStream | Deprecated in the docs, end-of-life upstream |

## Example

Ravi's production bus for the `argo-events` namespace: three servers spread across nodes, persistent volumes, a pinned NATS version, events kept for three days, and larger payloads allowed for big Git push events.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: EventBus
metadata:
  name: default
  namespace: argo-events
spec:
  jetstream:
    version: 2.10.29
    replicas: 3
    persistence:
      storageClassName: standard
      accessMode: ReadWriteOnce
      volumeSize: 20Gi
    maxPayload: 4MB
    streamConfig: |
      maxAge: 72h
      maxMsgs: 200000
    settings: |
      max_memory_store: 256MB
      max_file_store: 15GB
    containerTemplate:
      resources:
        requests:
          cpu: 100m
          memory: 512Mi
        limits:
          memory: 1Gi
    affinity:
      podAntiAffinity:
        requiredDuringSchedulingIgnoredDuringExecution:
          - labelSelector:
              matchLabels:
                controller: eventbus-controller
                eventbus-name: default
            topologyKey: kubernetes.io/hostname
```

Notes on the choices:

- `maxPayload: 4MB` because the webhook EventSource accepts bodies up to `maxPayloadSize` (1 MiB by default) and the CloudEvent built around the body (headers, metadata, attributes) is larger than the body. A bus limit equal to the webhook limit makes the largest accepted requests fail at publish ([[03 - EventSources and Webhook Authentication]]).
- `streamConfig` sets only what differs; `replicas: 3`, `duplicates: 300s`, Limits retention and DiscardOld come from the controller defaults by merge. Decide these before the first EventSource starts, because the first client creates the stream and later changes do not apply.
- `settings` replaces the ConfigMap default entirely, so it must contain everything wanted in the `jetstream {}` block; `max_file_store` stays below the volume size.
- The anti-affinity labels are the ones the installer puts on bus pods (`controller: eventbus-controller`, `eventbus-name: <name>`), as in `docs/eventbus/antiaffinity.md`.

> [!info] Built from
> `argo-events` `docs/eventbus/jetstream.md`, `docs/eventbus/kafka.md`, `docs/eventbus/antiaffinity.md`, `docs/dr_ha_recommendations.md` and the `JetStreamBus`, `KafkaBus` and `TLSConfig` types at v1.9.11, checked against `api/jsonschema/schema.json` at v1.9.11.

## Under the hood

From an EventBus object to a published and consumed event, in the order the code runs at v1.9.11.

```mermaid
sequenceDiagram
    participant R as eventBusReconciler
    participant I as jetStreamInstaller
    participant API as Kubernetes API
    participant ES as EventSource pod
    participant N as JetStream
    participant S as Sensor pod
    R->>R: add finalizer, InitConditions, ValidateEventBus
    R->>I: Install
    I->>I: merge controller streamConfig with spec.streamConfig
    I->>API: Secrets, ConfigMap, headless Service, StatefulSet
    I-->>R: BusConfig (url, accessSecret, streamConfig)
    R->>API: status.config, Deployed and Configured true
    ES->>N: Init: StreamInfo(default), AddStream if missing
    ES->>N: Publish default.src.evt with MsgId
    S->>N: Init: stream, key-value bucket for the Sensor
    S->>N: PullSubscribe durable group-hash, DeliverNew
    N-->>S: Fetch(1) every second
    S->>N: InProgress every 500 ms, then AckSync
```

1. **`pkg/reconciler/eventbus/controller.go`, `reconcile`.** On deletion, if the finalizer `eventbus-controller` is present, calls `installer.Uninstall`; otherwise adds the finalizer, initialises the conditions, runs `ValidateEventBus` (failure: `Configured` false with reason `InvalidSpec`), and calls `installer.Install`, which stores the returned `BusConfig` in `status.config`.
2. **`installer.Uninstall`** (`installer.go`). Counts EventSources and Sensors in the namespace whose `eventBusName` (or the default `default`) points at this bus and refuses with "can not delete an EventBus with N EventSources connected" (or Sensors). Only when nothing uses it does it call the implementation's `Uninstall`, which for JetStream and STAN deletes the PVCs created by the StatefulSet ("StatefulSet doesn't clean up PVC, needs to do it separately"). Deleting a native EventBus therefore deletes its stored events.
3. **`jetStreamInstaller.Install`** (`jetstream.go`). Merges the ConfigMap's `streamConfig` with the spec's using Viper, creates or reuses the Secrets (`createSecrets`), renders `nats-js.conf` (`createConfigMap`, cluster template only when replicas are greater than 2), creates the Service and the StatefulSet (`createService`, `createStatefulSet`; each updated only when the `resource-spec-hash` annotation changes), marks `Deployed` with reason `Succeeded`, and returns the URL, the client Secret selector and the merged stream config.
4. **`eventbus.GetEventSourceDriver` and `GetSensorDriver`** (`pkg/eventbus/driver.go`). Read `status.config` (passed into the pods as `EVENTBUS_CONFIG`), load credentials with `GetAuth` from `/etc/eventbus/auth/auth.yaml` (and exit the process if that file changes: "Eventbus auth config file changed, exiting.."), and build the STAN, JetStream or Kafka driver.
5. **`Jetstream.MakeConnection` and `CreateStream`** (`pkg/eventbus/jetstream/base/jetstream.go`). Connect with `nats.NoReconnect()` (the EventSource's 5-second daemon reconnects instead), TLS from config or with verification disabled, basic auth; create stream `default` with subjects `default.*.*` and file storage only if it does not exist, retrying `AddStream` with the default backoff.
6. **`JetstreamSourceConn.Publish`.** Subject `default.<source>.<event>`, `MsgId` set to the CloudEvent ID.
7. **`SensorJetstream.Initialize` and `Connect`** (`pkg/eventbus/jetstream/sensor/sensor_jetstream.go`). Create or open the key-value bucket named after the Sensor, compare the stored trigger and dependency definitions with the current spec, purge consumers and keys for changed ones, and create one `JetstreamTriggerConn` per trigger.
8. **`JetstreamTriggerConn.Subscribe`, `pullSubscribe`, `processMsg`.** One pull subscription per dependency subject; `Fetch(1)` with a 1-second wait in a loop; for each message, keep it alive with `InProgress`, skip it if its ID was seen in the last minute, map source and subject to dependency names, process each dependency, then `AckSync`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| EventBus `Configured` false, "a jetstream eventbus requires 1 replica or >= 3 replicas" | `replicas: 2` or less than 1 | Use 1 or 3 and more |
| EventBus `Deployed` false, message with "unsupported version" | `version` not listed in `argo-events-controller-config` | Use a listed version or add an entry to the ConfigMap |
| EventSources and Sensors of a one-replica bus crash at start with a stream creation error | Default `streamConfig` asks for 3 stream replicas | Add `streamConfig: "replicas: 1"` (before the stream exists) |
| A `streamConfig` change has no effect | The stream already exists; `CreateStream` never updates it | Edit the stream with NATS tooling, or create a new bus |
| `kubectl delete eventbus default` hangs; controller log "can not delete an EventBus with N EventSources connected" | EventSources or Sensors still reference it | Delete or repoint them first, knowing the PVCs are deleted afterwards |
| Events lost after bus pods were rescheduled | No `persistence`; data was in `emptyDir` | Set `persistence` (it is part of the StatefulSet spec, so plan it up front) |
| Old events never reach a newly created Sensor | New durable consumers use `DeliverNew` | Expected; replay needs a separate mechanism |
| Events older than 7 days vanish | Default `maxAge: 168h` and `maxMsgs: 50000` with DiscardOld | Size the stream for the longest Sensor outage you must survive |
| Large webhook bodies get HTTP 500 "failed to record event" | Envelope exceeds the bus `maxPayload` (default 1MB) | Raise `maxPayload` above the EventSource's `maxPayloadSize` plus headers |
| Exotic JetStream: pods fail with "failed to load auth.yaml" | The access Secret holds a bare password | Store `username:` and `password:` as YAML in the key |
| Sensors in one namespace fire on events from another | Two namespaces share one exotic JetStream account | One NATS account per namespace, or native buses |
| Kafka: EventSource logs "Topic does not exist" | Topics not created and auto-creation disabled | Create the event, trigger and action topics |
| Kafka: each Sensor sees only some events | `consumerGroup.groupName` set on the bus, so all Sensors share one group | Remove `groupName` |
| Kafka: `startOldest: true` has no effect | The field is `oldest` | Rename it |
| Every EventSource and Sensor pod restarts at once | The bus credential Secret changed; clients exit on change of `auth.yaml` | Expected; rotate credentials in a quiet period |

## Debugging

- **Bus status.** `kubectl -n argo-events get eventbus default -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason} {.message}{"\n"}{end}'` and the finalised connection settings with `-o jsonpath='{.status.config}'`, as the STAN doc suggests (`kubectl get eventbus default -o json | jq '.status.config'`).
- **Bus pods.** `kubectl -n argo-events get pods -l controller=eventbus-controller,eventbus-name=default`; NATS server logs are in container `main`. Start arguments such as `-D` (debug) or `-DV` (debug and trace) go in `spec.jetstream.startArgs`, as the type comment notes.
- **Client side.** EventSource and Sensor logs show "NATS auth strategy: Basic", "Connected to NATS Jetstream server.", "No need to create Stream 'default' as it already exists" or "Will use this stream config", "Created Jetstream stream", "Subscribing to subject ... with durable name ...", and fetch errors throttled to one every 10 seconds ("failed to fetch messages for subscription"). On Kafka: "Published message to kafka" with topic, key, partition and offset; "Consuming" with topics and group; "Transaction error".
- **Inspect the stream.** From a pod that can reach the bus with the client credentials, the NATS CLI (`nats stream info default`, `nats consumer ls default`) shows message counts, limits and each Sensor consumer's pending and redelivered counts. The NATS CLI is a NATS tool, not part of Argo Events.
- **Metrics.** Bus pods expose NATS server metrics through the `metrics` container on port 7777 (`prometheus-nats-exporter`); the metrics doc gives a Prometheus scrape configuration keyed on `controller=eventbus-controller`. On the client side, a growing `argo_events_events_sent_failed_total` is the first sign of a bus problem.

## When to use which bus setting

| Decision | Default | Change it when |
|---|---|---|
| `replicas` | 3 | Only to 1 for development; never 2 |
| `persistence` | None (`emptyDir`) | Always in production |
| `version` | (required) | Pin a listed version; never `latest` in production |
| `streamConfig.maxAge` / `maxMsgs` | 168h / 50 000 | To cover your longest expected Sensor outage and peak volume |
| `streamConfig.replicas` | 3 | Set 1 with a one-server bus |
| `maxPayload` | 1MB | Raise above the largest event your EventSources accept |
| `jetstreamExotic` | Not used | A NATS platform team already runs JetStream; use an account per namespace |
| `kafka` | Not used | High volume and active-active Sensors, with Kafka already operated |
| `nats` (STAN) | Not used | Never for new buses |

## Sources

- `argo-events` `docs/concepts/eventbus.md`, `docs/eventbus/eventbus.md`, `docs/eventbus/jetstream.md`, `docs/eventbus/stan.md`, `docs/eventbus/kafka.md`, `docs/eventbus/antiaffinity.md` at v1.9.11
- `argo-events` `docs/sensors/more-about-sensors-and-triggers.md`, `docs/eventsources/ha.md`, `docs/dr_ha_recommendations.md`, `docs/metrics.md`, `docs/installation.md`, `docs/quick_start.md`, `docs/tutorials/01-introduction.md` at v1.9.11
- `argo-events` `examples/eventbus/native.yaml`, `manifests/install.yaml` (`argo-events-controller-config`), `go.mod` at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/eventbus_types.go`, `jetstream_eventbus.go`, `kafka_eventbus.go`, `nats_eventbus.go`, `persistence_strategy.go`, `tls.go`, `sasl.go`, `eventsource_types.go` (`KafkaConsumerGroup`), `const.go` at v1.9.11
- `argo-events` `pkg/reconciler/config.go` (`GetJetStreamVersion`, `LoadConfig`) at v1.9.11
- `argo-events` `pkg/reconciler/eventbus/controller.go`, `validate.go` (`ValidateEventBus`) at v1.9.11
- `argo-events` `pkg/reconciler/eventbus/installer/installer.go` (`getInstaller`, `Uninstall`, `linkedEventSources`, `linkedSensors`), `jetstream.go` (`Install`, `createSecrets`, `createConfigMap`, `buildStatefulSetSpec`, `uninstallPVCs`), `exotic_jetstream.go`, `exotic_nats.go`, `kafka.go`, `nats.go`, `assets/jetstream/*.conf` at v1.9.11
- `argo-events` `pkg/reconciler/eventsource/resource.go` (`buildDeployment`) at v1.9.11
- `argo-events` `pkg/eventbus/driver.go` (`GetEventSourceDriver`, `GetSensorDriver`, `GetAuth`), `pkg/eventbus/common/structs.go` at v1.9.11
- `argo-events` `pkg/eventbus/jetstream/base/jetstream.go` (`MakeConnection`, `CreateStream`), `jetstream/eventsource/source_conn.go` (`Publish`), `jetstream/sensor/sensor_jetstream.go` (`Initialize`, `purgeDependency`, `getDurableName`), `jetstream/sensor/trigger_conn.go` (`Subscribe`, `pullSubscribe`, `processMsg`, `purgeOldMsgs`) at v1.9.11
- `argo-events` `pkg/eventbus/kafka/base/kafka.go` (`Config`), `kafka/base/utils.go` (`EventKey`), `kafka/eventsource/source_conn.go`, `kafka/sensor/kafka_sensor.go`, `kafka/sensor/kafka_handler.go` (`ConsumeClaim`) at v1.9.11
- `argo-events` `pkg/eventbus/stan/sensor/trigger_conn.go`, `stan/eventsource/source_conn.go` at v1.9.11
- `argo-events` `pkg/shared/leaderelection/leaderelection.go` (`NewElector`, `natsEventBusElector.RunOrDie`), `pkg/sensors/listener.go` (`SensorContext.Start`) at v1.9.11
- `argo-events` `pkg/webhook/validator/eventbus.go` at v1.9.11
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the examples)
- NATS Streaming Server README, deprecation notice: https://github.com/nats-io/nats-streaming-server/blob/main/README.md (read 2026-11-30)
- NATS JetStream concepts: https://docs.nats.io/nats-concepts/jetstream

## Key takeaways

- Every namespace that runs EventSources and Sensors needs an EventBus; they find it by name (`default` unless `eventBusName` says otherwise) in their own namespace.
- Use JetStream. STAN is labelled deprecated in the concepts doc and is end-of-life upstream, yet the quick start still deploys it and the code still supports it fully.
- A native JetStream bus is a 1- or 3-plus-replica StatefulSet with generated passwords, TLS (not verified by clients unless you configure `tls`), encryption at rest, and an `emptyDir` unless you set `persistence`.
- Events live in one stream `default` on subjects `default.<eventSourceName>.<eventName>`; Sensors read through durable consumers per trigger and dependency and acknowledge after processing whatever the outcome.
- Publishing is de-duplicated per CloudEvent ID inside a 300 s window; sender retries are new events. Sensors also drop repeats they saw in the last minute.
- The first client creates the stream, and `streamConfig` never updates it afterwards. Decide limits up front.
- Kafka buses scale Sensors out but need pre-created topics per Sensor; put consumer group names on Sensors, never on the bus.
- Deleting an EventBus is blocked while anything uses it, and then deletes its PVCs.

## Common misconceptions

- **"STAN is removed in v1.9."** It is still in the code and in the quick start. It is deprecated in the docs and unsupported upstream.
- **"The bus guarantees exactly-once triggers."** Publishing is de-duplicated per event ID, and Sensors cache recent IDs, but retries by senders produce new events, and Sensors acknowledge after processing whether or not the trigger succeeded.
- **"Changing `streamConfig` resizes the stream."** It changes the status, not the stream.
- **"Native JetStream TLS means clients verify the server."** They skip verification unless `tls` is configured.
- **"One big JetStream for the whole cluster is simplest."** Names on the bus carry no namespace; shared accounts mix events between namespaces.
- **"`replicas: 2` gives me some redundancy."** It is rejected; consensus needs 1 or at least 3.
- **"Deleting the EventBus is harmless, it will be recreated by Argo CD."** The recreated bus has new PVCs and new credentials; stored events are gone.

## Self-check questions

1. What happens, step by step, the first time an EventSource starts against a brand-new native JetStream bus?
2. A webhook sender retries a push three times because of a timeout. How many events does the stream hold, and how many Workflows might run?
3. Why does the admission webhook mark `streamConfig` immutable, and what would happen without the webhook if you changed it?
4. Two namespaces share one `jetstreamExotic` server with the same credentials, and both have an EventSource called `git-push` with an event `push`. What does a Sensor in either namespace receive?
5. What exactly must the `accessSecret` key contain for `jetstreamExotic`, and why does the doc's advice fail?
6. On a Kafka bus, why can Sensor replicas all be active while JetStream Sensors use leader election?
7. Ravi deletes an EventBus that two Sensors still reference. What does he observe, and what happens once he deletes the Sensors?

> [!success]- Answers
> 1. The controller has already created Secrets, ConfigMap, Service and StatefulSet and written `status.config`. The EventSource pod reads the config and the client credentials, connects with TLS (no verification) and basic auth, calls `StreamInfo("default")`, finds no stream, and creates it with subjects `default.*.*`, file storage and the merged `streamConfig`. Then it starts its listeners and publishes to `default.<name>.<event>`.
> 2. Each retry is a separate HTTP request, so the EventSource builds a new CloudEvent with a new random ID each time. The bus de-duplicates only identical message IDs, so the stream can hold up to four events (if each request reached the bus), and the Sensor can trigger up to four Workflows. Idempotent triggers, or a Sensor-side filter on a delivery ID header, are the defence.
> 3. Because the stream is created once by the first client and `CreateStream` never updates an existing stream. Without the webhook the change would be stored and copied into `status.config`, but the running stream would keep its old limits, which silently misleads operators.
> 4. Both namespaces publish to the same subject `default.git-push.push` in the same stream, so a Sensor depending on `git-push`/`push` in either namespace receives the pushes of both. Durable consumer names and key-value buckets can collide too if Sensor, trigger and dependency names match.
> 5. A YAML document with `username:` and `password:` keys, because the key is mounted as `auth.yaml` and parsed into `AuthCredential` with basic auth always selected for JetStream. A bare password string is not a map, so loading fails with "failed to load auth.yaml".
> 6. On Kafka, each Sensor is a consumer group and Kafka assigns partitions to replicas, with transactions recording progress, so replicas share the work safely. The JetStream implementation keeps per-Sensor state and uses one set of durable consumers per trigger and dependency, so only one replica may process; `SensorContext.Start` runs an elector unless the bus is Kafka.
> 7. The EventBus gets a deletion timestamp but stays, because `Uninstall` refuses ("can not delete an EventBus with 2 Sensors connected") and the finalizer is not removed; the controller logs the error on every retry. Once the Sensors are gone, the next reconcile runs the JetStream `Uninstall`, which deletes the PVCs, removes the finalizer, and the owned StatefulSet, Services, ConfigMap and Secrets are garbage-collected. All stored events and Sensor state are lost.

## Exercises

1. Read `CreateStream` in `pkg/eventbus/jetstream/base/jetstream.go` at v1.9.11 and list every stream property Argo Events sets and every one it leaves to NATS defaults. Which of the defaults would you want to control?
2. Read `processMsg` in `pkg/eventbus/jetstream/sensor/trigger_conn.go`. Predict what happens to a message whose processing takes three minutes, and to one whose trigger fails.
3. Design the buses for a cluster with five teams, a shared NATS platform run by a messaging team, and one team that expects 2 000 events per second. Write down which teams get native JetStream, which get exotic accounts, and whether anyone needs Kafka.
4. Write a migration plan from the quick start's STAN bus to JetStream for a namespace with three EventSources and four Sensors, given that the implementation cannot be changed in place and an EventBus cannot be deleted while it is referenced. Where can events be lost?
5. Compute the minimum `maxPayload` you would set for a webhook EventSource with `maxPayloadSize: 2097152`, and explain what overhead the CloudEvent and headers add.

## What changed in your mental model?

Before: the EventBus is an implementation detail, "some NATS" that the quick start creates. After: the bus defines the delivery semantics of the whole namespace: which events survive a Sensor outage (stream limits and persistence), which duplicates are possible (per-ID publish de-duplication, but not across sender retries), who can inject events (anyone with the client Secret), and even which replica is active (leader election). Its configuration is mostly fixed at creation time, its names are not namespaced, and the deprecated STAN bus is still what the getting-started guide hands you.

## Can you explain this to a teammate?

A teammate wants to point every namespace at the messaging team's big JetStream cluster with one shared credential "to save resources". In two minutes, explain what the subject and consumer naming means for that plan, what it would take to make it safe, and what they would lose and gain compared with a native bus per namespace.

## Red-team this design

> Ravi runs one native JetStream EventBus in `argo-events` with `replicas: 1` "to keep it cheap", no `persistence`, `version: latest`, and the default `streamConfig`. Later he raises `maxAge` to 30 days through `streamConfig` and adds `replicas: 3`. A second team in namespace `payments` is told to use the same bus by pointing a `jetstreamExotic` EventBus at `eventbus-default-js-svc.argo-events.svc` with a copy of the `client-auth` Secret. Webhook EventSources accept 1 MiB bodies.

What can go wrong?

> [!success]- Discussion
> - **One replica with the default stream config:** the stream needs three replicas, so the first client fails to create it. Even fixed, one server is a single point of failure.
> - **No persistence:** any reschedule of the bus pod loses every stored event and every Sensor's key-value state.
> - **`version: latest`:** a controller upgrade can change the NATS image behind the same name without any change in Git.
> - **Raising `maxAge` later:** once the stream exists, the change does nothing (and the admission webhook, if installed, rejects it). Whatever stream the first client manages to create keeps the limits it was created with, even after the bus grows to three servers, so decide replicas and retention before any EventSource starts.
> - **Sharing the bus with `payments`:** the copied credential gives `payments` the same NATS user, so events and Sensor state names from both namespaces share one stream and namespace-free subjects. Each team can read and inject the other's events. The `payments` clients also skip TLS verification unless `tls` is configured. Give `payments` its own bus.
> - **Payload sizes:** 1 MiB bodies plus headers exceed the default 1MB `max_payload`, so the largest accepted webhooks fail with HTTP 500 at publish time.

## Common interview and system-design question

*"How would you design the message transport for an event-driven automation platform on Kubernetes, and what guarantees would you offer?"* A strong answer picks a durable, replicated broker (JetStream with three servers or Kafka), explains at-least-once delivery from producers (retries with idempotency keys and a de-duplication window) and to consumers (durable consumers, acknowledgement after processing), and says plainly that exactly-once triggering needs idempotent actions. It covers retention sized to the longest consumer outage, payload limits aligned with ingress limits, per-tenant isolation (separate buses or accounts, because names may not be namespaced), credential and TLS verification, and the operational traps of immutable stream configuration and data loss on deletion. Mapping to Argo Events, the candidate notes that STAN is deprecated and that Kafka trades extra topics and operations for horizontally scalable consumers.

## What to build next

Read [[03 - EventSources and Webhook Authentication]] to put events onto the bus safely from the outside world, then [[04 - Sensors, Dependencies and Filters]] for what happens after the durable consumer delivers them.

**Next:** [[03 - EventSources and Webhook Authentication]]
