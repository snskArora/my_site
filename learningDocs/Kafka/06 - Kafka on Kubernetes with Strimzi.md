#kafka #kubernetes

# Kafka on Kubernetes with Strimzi

> [!abstract] What you will learn
> - What Strimzi is, which operators it runs, and how a reconciliation turns custom resources into pods, services, volumes and Kafka configuration.
> - How to describe a cluster with the `Kafka` and `KafkaNodePool` resources in the `kafka.strimzi.io/v1` API, the only API version Strimzi 1.3.1 serves.
> - Which Kafka settings you may set, which Strimzi owns and silently drops, and what Strimzi generates for every node.
> - How listeners and external access work on Amazon EKS, including Network Load Balancers and the AWS controllers that create them.
> - How storage maps to EBS volumes through the EBS CSI driver, what you can change later, and what you cannot.
> - How to spread brokers and controllers across availability zones, set rack awareness and size pod resources and heap.
> - How `KafkaTopic` and `KafkaUser` work at a basic level, and where the operator's responsibility ends.

## Summary

Strimzi is an open-source set of Kubernetes operators for Apache Kafka. An operator is a program that runs inside the cluster, watches custom resources, and keeps the real state in line with what those resources declare. You describe a Kafka cluster in YAML. The Strimzi Cluster Operator creates the pods, services, persistent volume claims, certificates, configuration and disruption budgets, then keeps them correct and rolls pods safely when something changes. This loop of "compare desired with actual, then act" is called reconciliation.

In Strimzi 1.3.1 a Kafka cluster is a `Kafka` resource plus one or more `KafkaNodePool` resources. The `Kafka` resource holds cluster-wide settings: Kafka version, listeners, broker configuration, rack awareness, authorization and the Entity Operator. Each `KafkaNodePool` holds a group of nodes with the same roles, replica count, storage, resources and pod template. A production layout is one pool of three controllers and one or more pools of brokers, as [[01 - How Kafka Works]] recommends. Everything is KRaft: Strimzi dropped ZooKeeper support in 0.46.

Strimzi owns the parts of Kafka configuration that must match what it built: node IDs, roles, the controller quorum, listeners, security and log directories. It ignores those keys if you set them and logs a warning. You keep control of everything else, such as replication defaults, retention and thread pools, through `spec.kafka.config`.

On EKS three outside pieces matter. Storage needs the Amazon EBS CSI driver (or EKS Auto Mode) and a `StorageClass` you create. External access through `type: loadbalancer` listeners needs the AWS Load Balancer Controller (or EKS Auto Mode) to get Network Load Balancers rather than legacy Classic Load Balancers. Zone spreading needs your own `topologySpreadConstraints`, because since 0.49 Strimzi no longer adds zone anti-affinity when you enable rack awareness.

The Topic Operator and User Operator let you manage topics and users as `KafkaTopic` and `KafkaUser` resources. Changes flow one way, from the resource to Kafka. The operator does not rebalance partitions, create storage classes or load balancer controllers, take backups, or scale controllers. Those are your job, or the job of Cruise Control ([[07 - Operations and Upgrades]]).

## Versions and API used in this file

| Item | Value | Source |
|---|---|---|
| Strimzi | 1.3.1 | `src/strimzi/release.version` |
| Kafka versions supported | 4.2.0, 4.2.1, 4.2.2, 4.3.0, 4.3.1, 4.3.2 | `kafka-versions.yaml` (`supported: true`) |
| Default Kafka version | 4.3.2, metadata version `4.3-IV0` | `kafka-versions.yaml` |
| Custom resource API | `kafka.strimzi.io/v1` only, for every Strimzi CRD | `packaging/install/cluster-operator/040-049-Crd-*.yaml`: each lists one version, `v1`, `served: true`, `storage: true` |
| Kubernetes | 1.32 and later | `documentation/shared/attributes.adoc` (`KubernetesVersion`), CHANGELOG 1.3.0 |

A CRD (custom resource definition) is the schema that teaches the Kubernetes API server a new resource type. Strimzi 1.0.0 removed the `v1beta2` API (and `v1alpha1` for `KafkaTopic` and `KafkaUser`) and moved fully to `v1` (CHANGELOG 1.0.0). Old blog posts and Helm charts that use `apiVersion: kafka.strimzi.io/v1beta2` will be rejected by a 1.3.1 API server. In `v1`, `spec` is required on every resource, and `Kafka.spec.kafka` no longer has `replicas`, `storage` or `resources`: they live only in `KafkaNodePool` (checked against `040-Crd-kafka.yaml`).

## Strimzi vocabulary

These terms add to the glossary in [[01 - How Kafka Works]].

| Term | Meaning in this series |
|---|---|
| Custom resource (CR) | An object of a type defined by a CRD, such as a `Kafka` or a `KafkaTopic`. |
| Cluster Operator | The Strimzi deployment that watches `Kafka`, `KafkaNodePool`, `KafkaConnect`, `KafkaConnector`, `KafkaMirrorMaker2`, `KafkaBridge` and `KafkaRebalance` resources and builds everything for them. |
| Entity Operator | A deployment named `<cluster>-entity-operator` that the Cluster Operator creates when `spec.entityOperator` is set. It runs the Topic Operator and the User Operator. |
| Topic Operator | Reconciles `KafkaTopic` resources into Kafka topics. |
| User Operator | Reconciles `KafkaUser` resources into Kafka credentials, ACLs (access control lists, the rules saying who may do what) and quotas. |
| Reconciliation | One pass in which an operator compares a resource with the real state and fixes the difference. |
| Node pool | A `KafkaNodePool`: a set of Kafka nodes with the same roles, storage and pod settings. |
| `StrimziPodSet` | An internal resource the Cluster Operator uses instead of a StatefulSet to manage Kafka, Connect and MirrorMaker 2 pods. You must not create, edit or delete it (`con-pod-management.adoc`). |
| Cluster CA / clients CA | Two certificate authorities (CAs) Strimzi creates per cluster. The cluster CA signs broker and internal certificates; the clients CA signs `KafkaUser` certificates. |
| Listener type | How a Strimzi listener is exposed: `internal`, `cluster-ip`, `loadbalancer`, `nodeport`, `tlsroute`, `ingress` (deprecated) or `route` (OpenShift only). |

## The operators and how reconciliation works

```mermaid
flowchart LR
  subgraph you["What you apply"]
    K["Kafka"]
    NP["KafkaNodePool x N"]
    KT["KafkaTopic"]
    KU["KafkaUser"]
  end
  CO["Cluster Operator"]
  subgraph built["What Strimzi builds"]
    SPS["StrimziPodSet per pool"]
    PODS["Kafka pods"]
    PVC["PVCs on EBS"]
    SVC["Services and load balancers"]
    CERTS["CA and node certificates (Secrets)"]
    PDB["PodDisruptionBudget"]
    EO["Entity Operator"]
  end
  K --> CO
  NP --> CO
  CO --> SPS --> PODS
  CO --> PVC
  CO --> SVC
  CO --> CERTS
  CO --> PDB
  CO --> EO
  KT --> EO
  KU --> EO
  EO -- "Admin API: topics, users, ACLs, quotas" --> PODS
```

Facts about the Cluster Operator worth knowing on day one:

- **Scope.** It watches one namespace, several, or all, set by `STRIMZI_NAMESPACE`. "When not set, set to empty string, or set to `*`, the Cluster Operator operates in all namespaces" (`con-configuring-cluster-operator.adoc`). The docs warn that each watched namespace should contain only one instance of a component type, such as one Kafka cluster (`con-operators-namespaces.adoc`).
- **Topic and User Operators** "can only watch a single Kafka cluster in a namespace" (same page). Put `KafkaTopic` and `KafkaUser` resources in the namespace the Entity Operator watches, which by default is the Kafka cluster's own namespace. Since 1.0.1, watching a different namespace needs `STRIMZI_ENTITY_OPERATOR_WATCHED_NAMESPACE_ENABLED=true` on the Cluster Operator (CHANGELOG 1.0.1).
- **Timing.** Besides reacting to changes, it reconciles every resource periodically: `STRIMZI_FULL_RECONCILIATION_INTERVAL_MS`, default 120000 ms. Internal operations such as waiting for a load balancer address time out after `STRIMZI_OPERATION_TIMEOUT_MS`, default 300000 ms (`con-configuring-cluster-operator.adoc`; `ClusterOperatorConfig.java` line 139).
- **Pausing.** The annotation `strimzi.io/pause-reconciliation: "true"` on a resource makes the operator ignore changes to it until you remove the annotation (`proc-pausing-reconciliation.adoc`).
- **Availability.** One replica runs by default. Extra replicas use leader election and wait on standby (`con-overview-components-cluster-operator.adoc`). If the operator is down, Kafka keeps running, but nothing gets reconciled: no rolling restarts, no certificate renewal, and pods that are deleted may not come back, because `StrimziPodSet` pods are managed by the operator (`con-pod-management.adoc`).

Installing and upgrading the operator itself (YAML bundle or Helm, CRD updates) is in [[07 - Operations and Upgrades]].

## The Kafka resource

The `Kafka` resource describes cluster-wide settings. Its top-level `spec` fields in 1.3.1 (`040-Crd-kafka.yaml`):

| Field | Required | What it does |
|---|---|---|
| `spec.kafka` | yes | The Kafka nodes: version, listeners, config, rack, authorization, logging, metrics, templates. |
| `spec.entityOperator` | no | Deploys the Topic Operator (`topicOperator: {}`) and User Operator (`userOperator: {}`). Recommended. |
| `spec.clusterCa`, `spec.clientsCa` | no | CA settings. Defaults: certificates valid 365 days, renewed in the last 30 (`CertificateAuthority.java` lines 47-48). |
| `spec.cruiseControl` | no | Deploys Cruise Control. See [[07 - Operations and Upgrades]]. |
| `spec.kafkaExporter` | no | Deploys Kafka Exporter, which publishes consumer lag metrics ([[19 - Security, Monitoring and the Wider Family]]). |
| `spec.maintenanceTimeWindows` | no | Cron expressions that limit when automatic certificate-renewal restarts may happen. User-driven changes still roll at once (`con-maintenance-time-window-definition.adoc`). |

The `spec.kafka` fields you will use most:

| Field | Required | Notes |
|---|---|---|
| `version` | no | Kafka version. Defaults to the operator's default (4.3.2). Change it only through the upgrade procedure ([[07 - Operations and Upgrades]]). |
| `metadataVersion` | no | KRaft `metadata.version`. "If the property is not set, it defaults to the metadata version that corresponds to the `version` property" (CRD description). |
| `listeners` | yes | At least one listener. See [Listeners and external access on EKS](#listeners-and-external-access-on-eks). |
| `config` | no | Broker settings, minus the forbidden ones. See the next section. |
| `authorization` | no | `type: simple` (Kafka's built-in ACL authorizer) or `type: custom`, plus `superUsers`. Detail in [[19 - Security, Monitoring and the Wider Family]]. |
| `rack` | no | Rack awareness. See [Rack awareness and zones](#rack-awareness-and-zones). |
| `template` | no | Cluster-wide templates for pods, services, PVCs, the PodDisruptionBudget and more. Node pools can override pod-level parts. |
| `jvmOptions`, `livenessProbe`, `readinessProbe`, `logging`, `metricsConfig`, `tieredStorage`, `quotas` | no | Cluster-wide defaults; `jvmOptions` can be overridden per pool. |

The operator also adds warnings to the `Kafka` resource's `status.conditions` when it sees risky settings (`KafkaSpecChecker.java`):

| Condition reason | When it appears |
|---|---|
| `KafkaDefaultReplicationFactor` | `default.replication.factor` is not set ("It defaults to 1 which does not guarantee reliability and availability"). |
| `KafkaMinInsyncReplicas` | `min.insync.replicas` is not set. |
| `KafkaStorage` | A single broker or a single controller uses ephemeral storage; or a node pool storage change is not allowed (see storage below). |
| `KafkaKRaftControllerNodeCount` | Two controllers ("not advisable"), or an even number of controllers ("an odd number of nodes is recommended"). |
| `KafkaMetadataVersion` | The metadata version is older than the Kafka version, "which suggests that an upgrade is incomplete". |
| `DeprecatedObjects` | An `ingress` type listener is in use. |

## KafkaNodePool

A node pool is the only place that defines how many nodes exist, which roles they play and what disks they have. The `strimzi.io/cluster` label on the pool names the `Kafka` resource it belongs to, and a pool belongs to one cluster only (`con-config-node-pools.adoc`).

| Field | Required | Notes (`045-Crd-kafkanodepool.yaml`) |
|---|---|---|
| `replicas` | yes | Number of pods in the pool. |
| `roles` | yes | `controller`, `broker`, or both. |
| `storage` | yes | `ephemeral`, `persistent-claim` or `jbod`. See [Storage on EKS](#storage-on-eks). |
| `resources` | no | CPU and memory requests and limits. |
| `jvmOptions` | no | Heap and other JVM (Java virtual machine) options. |
| `template` | no | `podSet`, `pod`, `perPodService`, `perPodRoute`, `perPodIngress`, `persistentVolumeClaim`, `kafkaContainer`, `initContainer`. |

**Naming.** Pods are named `<cluster>-<pool>-<node id>` (`KafkaResources.java` line 98). PVCs (persistent volume claims, a pod's request for a volume) are named `data-<cluster>-<pool>-<id>` for `persistent-claim` storage and `data-<volume id>-<cluster>-<pool>-<id>` for JBOD volumes (`con-config-storage-kraft.adoc`).

**Node IDs.** By default IDs start at 0 and are assigned across the whole cluster, filling gaps, so they need not be sequential within a pool. Scale-up takes the lowest free ID; scale-down removes the highest ID in the pool. The annotations `strimzi.io/next-node-ids` and `strimzi.io/remove-node-ids` on a pool choose IDs explicitly, for example `[1000-1999]`. Kafka limits IDs to 0-999 unless you raise `reserved.broker-max.id` (`proc-managing-node-pools-ids.adoc`).

**Inheritance.** A property not set in the pool is taken from the `Kafka` resource; a property set in both uses the pool's value (`con-config-node-pools.adoc`). For templates the override happens per template section: if a pool sets anything under `template.pod`, the whole `pod` template from `Kafka.spec.kafka.template.pod` is ignored for that pool, including tolerations and affinity you set there (`ref-affinity.adoc`; `KafkaPool.processTemplate`, `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaPool.java` lines 204-227). Put all scheduling settings for a pool in one place.

**Scale-down safety.** Before removing a broker, Strimzi checks that it holds no partition replicas and refuses the scale-down if it does. The annotation `strimzi.io/skip-broker-scaledown-check: "true"` on the `Kafka` resource bypasses this, at the risk of failed reconciliations (`con-skipping-scale-down-checks.adoc`). Moving the replicas off first is a reassignment task for Cruise Control ([[07 - Operations and Upgrades]]).

### Controller pools and the static quorum

Strimzi 1.3.1 runs every cluster with a static controller quorum. The code writes a fixed `controller.quorum.voters` list into every node's configuration (`KafkaBrokerConfigurationBuilder.withKRaft`, lines 251-277). The Strimzi docs list what that rules out (`assembly-kraft-mode.adoc`, "Limitations with static controller quorums"):

- Adding or removing node pools with the controller role.
- Adding or removing the controller role on an existing pool.
- Scaling a pool that has the controller role.
- Renaming a pool with the controller role.
- Changing the storage type of a controller pool.

So decide the controller layout before the first deployment: three controllers in their own pool, one per zone. A workaround the docs give for changing roles is to add the broker role to controller nodes rather than the controller role to broker nodes, which avoids changing the quorum but moves more data (`assembly-kraft-mode.adoc`).

> [!warning] Do not switch a Strimzi cluster to a dynamic quorum by hand
> The Kafka 4.3.2 docs describe upgrading `kraft.version` to 1 and replacing `controller.quorum.voters` with `controller.quorum.bootstrap.servers` (`docs/operations/kraft.md`, lines 69-102). Strimzi generates `controller.quorum.voters` itself and forbids every `controller.` key you might set to change it. The Strimzi docs state that Strimzi uses static quorums for all deployments. See [Where documentation and code differ](#where-documentation-and-code-differ).

## Configuration: what you set and what Strimzi owns

You set broker configuration as key-value pairs under `spec.kafka.config`. Values may be strings, numbers or booleans (`KafkaClusterSpec.adoc`). Every change rolls or reconfigures brokers as needed; rolling restarts are covered in [[07 - Operations and Upgrades]].

### Keys you cannot set

Strimzi manages "security (encryption, authentication, and authorization), listener configuration, broker ID configuration, configuration of log data directories, inter-broker communication" (`KafkaClusterSpec.adoc`). The code drops any key that starts with one of these prefixes, compared in lower case, unless the key exactly matches an exception (`KafkaClusterSpec.java` lines 56-75; `AbstractConfiguration.filterForbidden`, lines 94-127):

| Forbidden prefix (code) | Why Strimzi owns it |
|---|---|
| `listeners`, `advertised.`, `listener.`, `inter.broker.listener.name`, `host.name`, `port` | Listeners and addresses are generated from `spec.kafka.listeners`. |
| `node.id`, `process.roles`, `controller.`, `broker.` | Identity, roles, quorum and rack come from node pools and `spec.kafka.rack`. |
| `log.dir`, `metadata.log.dir`, `cordoned.log.dirs` | Paths come from the storage definition. |
| `sasl.`, `ssl.`, `security.`, `password.`, `authorizer.`, `super.user` | Security comes from listener `authentication` and `spec.kafka.authorization`. |
| `cruise.control.metrics.topic`, `cruise.control.metrics.reporter.bootstrap.servers` | Set when Cruise Control is enabled. |
| `client.quota.callback.static.*` (several keys) | Set by `spec.kafka.quotas`. |
| `prometheus.metrics.reporter.` | Set by `metricsConfig`. |
| `zookeeper.connect` and other `zookeeper.*` keys | ZooKeeper is gone. |

Exceptions that pass through even though their prefix is forbidden:

| Exception | Group |
|---|---|
| `ssl.cipher.suites`, `ssl.protocol`, `ssl.enabled.protocols`, `ssl.secure.random.implementation` | TLS (Transport Layer Security) versions and ciphers |
| `broker.session.timeout.ms`, `broker.heartbeat.interval.ms`, `controller.socket.timeout.ms`, `controller.quorum.election.backoff.max.ms`, `controller.quorum.election.timeout.ms`, `controller.quorum.fetch.timeout.ms` | KRaft timing |
| `sasl.server.max.receive.size` | SASL (Simple Authentication and Security Layer) limit |
| `cruise.control.metrics.topic.num.partitions`, `.replication.factor`, `.retention.ms`, `.auto.create.retries`, `.auto.create.timeout.ms`, `.min.insync.replicas` | Cruise Control metrics topic |
| `listener.name.<name>-<port>.connections.max.reauth.ms`, `.max.connections`, `.max.connection.creation.rate` | Per listener |

A forbidden key does not fail the reconciliation. "If the `config` property contains an option that cannot be changed, it is disregarded, and a warning message is logged to the Cluster Operator log file" (`KafkaClusterSpec.adoc`). The log line reads `Configuration option "<key>" is forbidden and will be ignored` (`AbstractConfiguration.java` line 106). A value that is invalid for the Kafka version, by contrast, does fail the reconciliation with `InvalidResourceException` (`KafkaCluster.validateConfiguration`, lines 548-560).

> [!warning] Per-listener connection-per-IP limits are dropped
> The Strimzi docs list `max.connections.per.ip` and `max.connections.per.ip.overrides` as allowed per-listener options. The 1.3.1 code only allows `connections.max.reauth.ms`, `max.connections` and `max.connection.creation.rate` per listener, by exact match, so `listener.name.<name>-<port>.max.connections.per.ip` is ignored with a warning. Set the broker-wide `max.connections.per.ip` instead, or use the listener's `maxConnections` and `maxConnectionCreationRate` fields. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Values Strimzi applies even when you do not

- **`min.insync.replicas`.** "If you remove the `min.insync.replicas` property from `spec.kafka.config`, the Cluster Operator forces Kafka to fall back to the default value of `1`" (`con-config-kafka-broker-configuration.adoc`; `KafkaConfiguration.java` lines 46-49). Always set it explicitly.
- **Config providers.** Strimzi adds config providers named `strimzienv`, `strimzisecrets`, `strimzifile` and `strimzidir` and merges any you define (`KafkaBrokerConfigurationBuilder.printConfigProviders`, lines 657-669).
- **Metrics reporters.** When Cruise Control or a metrics exporter is enabled, Strimzi appends its reporters to `metric.reporters` instead of replacing yours (`printMetricReporters`, lines 742-780).

### What Strimzi generates for each node

Each node gets its own configuration. This excerpt shows the shape for a broker in pool `brokers` of cluster `events` in namespace `kafka`, with one internal TLS listener on port 9093 and rack awareness on. It is reconstructed from `KafkaBrokerConfigurationBuilder.java`; node IDs and host names are illustrative.

```properties
process.roles=broker
controller.listener.names=CONTROLPLANE-9090
controller.quorum.voters=0@events-controllers-0.events-kafka-brokers.kafka.svc:9090,1@events-controllers-1.events-kafka-brokers.kafka.svc:9090,2@events-controllers-2.events-kafka-brokers.kafka.svc:9090
listeners=REPLICATION-9091://0.0.0.0:9091,TLS-9093://0.0.0.0:9093
advertised.listeners=REPLICATION-9091://events-brokers-3.events-kafka-brokers.kafka.svc:9091,TLS-9093://events-brokers-3.events-kafka-brokers.kafka.svc:9093
inter.broker.listener.name=REPLICATION-9091
broker.rack=${strimzidir:/opt/kafka/init:rack.id}
log.dirs=/var/lib/kafka/data-0/kafka-log3
metadata.log.dir=/var/lib/kafka/data-0/kafka-log3
```

What this tells you:

- Port 9090 is the control-plane listener (controllers) and port 9091 the replication listener (brokers). Both are internal and secured by TLS with client certificates by default (`configureReplicationOrControlPlaneListener`). You cannot use 9090, 9091, 9404 (Prometheus) or 9999 (JMX) for your own listeners, nor anything below 9092 (`ListenersValidator.java` lines 28-29, 157-159; `GenericKafkaListener.adoc`).
- Advertised listeners for internal listeners are pod DNS names under the headless service `<cluster>-kafka-brokers`. This is the [[01 - How Kafka Works]] point about advertised listeners in practice: clients outside the Kubernetes network cannot resolve these names, which is why external listener types exist.
- `broker.rack` is read at start-up from a file the init container writes, which is why topology-label rack awareness needs an init container and node read access.

## Listeners and external access on EKS

Each entry in `spec.kafka.listeners` creates one Kafka listener on every broker, plus the Kubernetes objects to reach it. Fields (`040-Crd-kafka.yaml`):

| Field | Required | Notes |
|---|---|---|
| `name` | yes | Lower-case letters and digits, 1-11 characters (`GenericKafkaListener.java` line 40). Unique. |
| `port` | yes | 9092 or higher, not 9404 or 9999, unique. |
| `type` | yes | See the table below. |
| `tls` | yes | Turns on TLS encryption for the listener. |
| `authentication` | no | `tls` (mTLS, mutual TLS, where the client also presents a certificate; needs `tls: true`), `scram-sha-512` (username and password over SASL SCRAM, the Salted Challenge Response Authentication Mechanism) or `custom`. |
| `configuration` | no | Per-type options: `bootstrap`, `brokers`, `class`, `loadBalancerSourceRanges`, `externalTrafficPolicy`, `createBootstrapService`, `maxConnections`, `maxConnectionCreationRate`, `brokerCertChainAndKey`, `advertisedHostTemplate` and others. Each is validated against the listener type (`ListenersValidator.java`). |
| `networkPolicyPeers` | no | Who may connect, in `NetworkPolicy` `from` syntax. "If this field is empty or missing, all connections will be allowed for this listener" (CRD description). |

| Type | What Strimzi creates | Use on EKS |
|---|---|---|
| `internal` | Uses the headless broker service and pod DNS names; plus a `<cluster>-kafka-bootstrap` ClusterIP service. | Clients in the same EKS cluster. The default choice. |
| `cluster-ip` | One ClusterIP service per broker. | When the headless service cannot be used, for example behind a custom proxy or Gateway API setup. |
| `loadbalancer` | One `LoadBalancer` service per broker, plus a bootstrap `LoadBalancer` service. | Clients in other VPCs (virtual private clouds), peered networks or on premises. |
| `nodeport` | One `NodePort` service per broker plus a bootstrap one; advertises node addresses. | Rare on EKS. "TLS hostname verification is not currently supported" (`GenericKafkaListener.adoc`). |
| `tlsroute` | Gateway API `TLSRoute` resources attached to a `Gateway` via `parentRefs`. | When you already run a Gateway API implementation that supports `TLSRoute`. |
| `ingress` | Ingress resources for the Ingress NGINX controller. Deprecated in 0.51 (CHANGELOG). | Avoid. |
| `route` | OpenShift routes. | Not on EKS. |

### Internal clients

An internal client uses the bootstrap address `<cluster>-kafka-bootstrap.<namespace>.svc:<port>` and then connects to each broker's pod DNS name. Both addresses appear in the `Kafka` resource's `status.listeners[].bootstrapServers`, which is the place to read them rather than building them by hand (`GenericKafkaListener.adoc`). By default the names do not include the cluster DNS domain (usually `.cluster.local`); `configuration.useServiceDnsDomain: true` adds it (`con-configuration-points-listeners.adoc`).

### `loadbalancer` listeners on EKS

A `loadbalancer` listener creates N + 1 `Service` objects of type `LoadBalancer` for N brokers: one per broker and one bootstrap service (`GenericKafkaListener.adoc`). Something in the EKS cluster must turn those services into AWS load balancers, and which component does it decides what you get. Read 2026-12-10 from the AWS pages cited:

| Component | What it creates | How a service selects it |
|---|---|---|
| AWS cloud provider load balancer controller (built into Kubernetes) | "Classic Load Balancers by default, but can also create AWS Network Load Balancers". AWS says it "is only receiving critical bug fixes in the future". | Default when nothing else claims the service. |
| AWS Load Balancer Controller (LBC), recommended version 2.7.2 or later | Network Load Balancers (NLBs) only. Default scheme `internal`. Default target type `instance` unless annotated. | Annotation `service.beta.kubernetes.io/aws-load-balancer-type: "external"`, or `loadBalancerClass: service.k8s.aws/nlb`. |
| EKS Auto Mode | NLBs, no controller to install. | `loadBalancerClass: eks.amazonaws.com/nlb`, "automatically set as the cluster default". |

Sources: [EKS: Route TCP and UDP traffic with Network Load Balancers](https://docs.aws.amazon.com/eks/latest/userguide/network-load-balancing.html), [EKS Auto Mode: Use Service Annotations to configure Network Load Balancers](https://docs.aws.amazon.com/eks/latest/userguide/auto-configure-nlb.html), [AWS Load Balancer Controller: Network Load Balancer](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/service/nlb/), all read 2026-12-10.

You attach AWS settings to the services Strimzi creates in one of three ways:

| Where | Applies to | Field |
|---|---|---|
| `spec.kafka.template.externalBootstrapService.metadata.annotations` and `spec.kafka.template.perPodService.metadata.annotations` | All external listeners, all brokers | Annotations |
| `listeners[].configuration.bootstrap.annotations` and `listeners[].configuration.brokers[].annotations` | One listener; `brokers[]` entries are per node ID | Annotations |
| `listeners[].configuration.class` | One listener | Sets `spec.loadBalancerClass` on its services (CRD description) |

AWS annotations that matter for Kafka (EKS NLB page, read 2026-12-10):

| Annotation | Values | Notes |
|---|---|---|
| `service.beta.kubernetes.io/aws-load-balancer-type` | `external` | Makes the LBC, not the legacy controller, create the NLB. |
| `service.beta.kubernetes.io/aws-load-balancer-nlb-target-type` | `ip` or `instance` | `ip` sends traffic straight to pod IPs and needs the Amazon VPC CNI (the default EKS pod networking plugin). |
| `service.beta.kubernetes.io/aws-load-balancer-scheme` | `internal` (default) or `internet-facing` | Keep `internal` unless clients really are on the internet. |

Points that follow for Kafka:

- **Every broker is a load balancer.** Six brokers with one external listener means seven NLBs. Each NLB also adds security group rules; AWS warns that "Deployment of a service of type `LoadBalancer` can fail if Amazon EKS attempts to create rules that exceed the quota", and suggests IP targets to share rules (EKS NLB page). `configuration.createBootstrapService: false` drops the bootstrap service on `loadbalancer` listeners; clients then bootstrap from the broker addresses (`ListenersValidator.java` line 257; `KafkaListenersReconciler.java` lines 415, 462-464).
- **Strimzi waits for the addresses.** The operator waits until each service has a load balancer host name, then uses it as the broker's advertised address and adds it to the broker certificate (`KafkaListenersReconciler.loadBalancerServicesReady`, lines 405-500). If no controller ever fills in the address, the reconciliation fails after the operation timeout (300000 ms by default).
- **Do not edit the AWS annotations after creation.** AWS: "Do not edit the annotations after creating your service. If you need to modify it, delete the service object and create it again with the desired value" (EKS NLB page). With Strimzi, changing a template annotation edits every broker service at once. **Rule of thumb:** decide scheme and target type before the first deploy; to change them, add a new listener with a new name and port, move clients, then remove the old listener.
- **Restricting sources.** `configuration.loadBalancerSourceRanges` takes CIDR (Classless Inter-Domain Routing) blocks. Strimzi documents it as applied "if supported by the platform" (CRD description). EKS Auto Mode says to use `spec.loadBalancerSourceRanges` on the service rather than the old annotation (Auto Mode page), which is the field Strimzi sets.
- **PROXY protocol.** The LBC can turn on proxy protocol v2 to preserve client IPs (LBC NLB guide). Neither the Kafka 4.3.2 docs nor the Strimzi docs describe PROXY protocol support on Kafka listeners, so leave it off.
- **Cross-zone cost.** A load balancer and brokers in several zones mean client traffic may cross zones. The cost reasoning is in [[05 - Hardware and Sizing on AWS]].

> [!tip] Private DNS names under example.com
> If clients must use your own host names, for example `broker-3.kafka.example.com`, set `configuration.brokers[].advertisedHost` or `configuration.advertisedHostTemplate` (placeholders `{nodeId}` and `{nodePodName}`), and add the names to the certificate with `bootstrap.alternativeNames`. Creating the DNS records themselves is outside Strimzi; tools such as ExternalDNS read service annotations you add through the same `annotations` fields.

### TLS, authentication and authorization at a basic level

- With `tls: true`, brokers present certificates signed by the cluster CA unless you supply your own with `brokerCertChainAndKey`. Clients trust the public CA certificate from the Secret `<cluster>-cluster-ca-cert` (key `ca.crt`) (`proc-accessing-kafka-using-loadbalancers.adoc`; `KafkaResources.java` line 22).
- `authentication.type: tls` or `scram-sha-512` on a listener decides how clients prove who they are. A `KafkaUser` of the matching type creates the credentials.
- `spec.kafka.authorization.type: simple` turns on Kafka's ACL authorizer, which the User Operator needs to apply ACLs. Without it, a `KafkaUser` with ACLs stays not ready with "Simple authorization ACL rules are configured but not supported in the Kafka cluster configuration" (`proc-configuring-kafka-user.adoc`).
- Strimzi also creates a `NetworkPolicy` for the Kafka cluster (named `<cluster>-network-policy-kafka`) unless `STRIMZI_NETWORK_POLICY_GENERATION` is `false`; `networkPolicyPeers` narrows each listener (`KafkaResources.java` line 180; `con-configuring-cluster-operator.adoc`). A `NetworkPolicy` only takes effect if the cluster's network plugin enforces network policies.

SASL mechanisms, OAuth, certificate rotation, ACL design and super users are in [[19 - Security, Monitoring and the Wider Family]]. Connect workers' client settings are in [[11 - Running Connect]].

## Storage on EKS

### Storage types

| `storage.type` | What it is | Use |
|---|---|---|
| `ephemeral` | `emptyDir` volume, lost when the pod leaves its node. "Ephemeral storage is not suitable for Kafka topics with a replication factor of 1." | Throwaway test clusters only. |
| `persistent-claim` | One PVC per node. | Simple production pools. |
| `jbod` | A list of `persistent-claim` (or `ephemeral`) volumes, each with an `id`. "Recommended for Kafka in a production environment." | Production, and the only type that lets you add or remove volumes later. |

Source: `con-config-storage-kraft.adoc`. JBOD (just a bunch of disks) means the broker uses several independent disks as separate log directories; how Kafka handles a failed JBOD disk is in [[04 - Storage and Retention]].

Volume fields (`045-Crd-kafkanodepool.yaml`): `size`, `class` (storage class), `selector`, `deleteClaim` (default `false`), `kraftMetadata: shared` (put the KRaft metadata log on this volume; at most one), `volumeAttributesClass` (Kubernetes 1.34+ feature for changing volume performance settings), and `sizeLimit` for ephemeral volumes.

Strimzi docs: block storage is "strongly recommended", file storage such as NFS "is not guaranteed to work", Amazon EBS is named as the AWS choice, XFS and ext4 both work, and "Replicated storage is not required, as Kafka provides built-in data replication" (`con-considerations-for-data-storage.adoc`).

### What EKS must provide

Kubernetes does not create EBS volumes on its own. On EKS, read 2026-12-10:

- **EBS CSI driver.** The Amazon EBS CSI (Container Storage Interface, the plugin standard Kubernetes uses for storage drivers) driver "manages the lifecycle of Amazon EBS volumes as storage for the Kubernetes Volumes that you create". It needs IAM permissions; AWS suggests EKS Pod Identities, and IAM roles for service accounts also work. Without permissions, PVCs fail with `failed to provision volume with StorageClass` and `could not create volume in EC2: UnauthorizedOperation`. AWS recommends installing it as an EKS add-on (`aws-ebs-csi-driver`). Its provisioner name is `ebs.csi.aws.com` ([EKS: Use Kubernetes volume storage with Amazon EBS](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html)).
- **EKS Auto Mode** includes block storage, so the driver need not be installed, but its storage classes must use the provisioner `ebs.csi.eks.amazonaws.com`, and "EKS Auto Mode does not create a `StorageClass` for you" ([EKS: Create a storage class](https://docs.aws.amazon.com/eks/latest/userguide/create-storage-class.html)).
- **Fargate** cannot mount EBS volumes (ebs-csi page), so Kafka brokers and controllers must run on EC2 nodes.
- **Zones.** An EBS volume "stores your data in a single Availability Zone" by default, and "The volume and instance must be in the same Availability Zone" ([EBS: Amazon EBS volumes](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html)). Kubernetes enforces this: the scheduler places pods "that claim a given volume ... only ... into the same zone as that volume. Volumes cannot be attached across zones" ([Kubernetes: Well-Known Labels, Annotations and Taints](https://kubernetes.io/docs/reference/labels-annotations-taints/), `topology.kubernetes.io/zone`).
- **StorageClass parameters** for EBS include `type` (default `gp3`), `iops`, `throughput` (gp3 default 125 MiB/s), `encrypted` (default `false`), `kmsKeyId`, and `csi.storage.k8s.io/fstype` (default `ext4`) (create-storage-class page, parameters table). `volumeBindingMode: WaitForFirstConsumer` "Delays volume creation until a pod needs it", so the volume is created in the zone where the scheduler put the pod (same page).
- **Kubernetes defaults.** Volume expansion works only when the StorageClass has `allowVolumeExpansion: true`, and "You can only use the volume expansion feature to grow a Volume, not to shrink it". If no `reclaimPolicy` is set, dynamically created volumes get `Delete` ([Kubernetes: Storage Classes](https://kubernetes.io/docs/concepts/storage/storage-classes/)).

Choosing EBS volume types, IOPS (input/output operations per second) and throughput for a given load is in [[05 - Hardware and Sizing on AWS]].

### What you can change later

Strimzi compares the old and new storage of each pool. Allowed changes, quoted from the operator's own warning text: "changing the deleteClaim flag, changing the kraftMetadata flag (but only one volume can be marked to store the KRaft metadata log at a time), adding volumes to Jbod storage or removing volumes from Jbod storage, each volume in Jbod storage should have an unique ID, and increasing size of persistent claim volumes (depending on the volume type and used storage class)" (`KafkaPool.java` lines 163-168). `volumeAttributesClass` changes are also allowed (`StorageDiff.java` line 31).

Anything else, such as changing `class`, changing `type` from `persistent-claim` to `jbod`, or shrinking a volume, is not applied. The operator keeps the old storage, logs a warning and sets a `KafkaStorage` warning condition saying "all storage changes will be ignored" (`KafkaPool.java` lines 169-179). To change those you create a new pool with the new storage, move the data and delete the old pool, which is a broker-only operation because controller pools cannot be scaled ([[07 - Operations and Upgrades]]).

After a size increase, "the Cluster Operator restarts all pods that use the resized persistent volumes" (`con-config-storage-kraft.adoc`). Volume IDs in JBOD cannot be changed, and reusing an old ID needs the old PVC deleted first (same page).

### Keeping data when things are deleted

Two settings protect the disks:

| Setting | Default | Effect |
|---|---|---|
| Volume `deleteClaim` | `false` | When `false`, Strimzi leaves the PVC in place when a node or cluster is deleted. |
| StorageClass `reclaimPolicy` | `Delete` | When a PVC is deleted, `Delete` destroys the EBS volume; `Retain` keeps it for manual recovery. |

**Rule of thumb:** for production pools keep `deleteClaim: false` and use a StorageClass with `reclaimPolicy: Retain`, so that two separate mistakes are needed to lose a disk. Test it by deleting a PVC in a test cluster and checking that the EBS volume remains. Strimzi documents recovering a cluster from retained volumes in `proc-cluster-recovery-volume.adoc`.

### The KRaft metadata log

Every node keeps a copy of the metadata log on one of its volumes: the lowest volume ID unless one is marked `kraftMetadata: shared`. Controller-only nodes use their storage only for the metadata log, so JBOD with several volumes brings them nothing. Moving the metadata log to another volume triggers a rolling update; adding a volume with a lower ID moves it too if `kraftMetadata` is not set (`con-config-storage-kraft-metadata.adoc`). **Rule of thumb:** mark volume 0 with `kraftMetadata: shared` from the start, as the official example `packaging/examples/kafka/kafka-persistent.yaml` does, so adding JBOD volumes later never moves it.

## Rack awareness and zones

Rack awareness has two halves, and Strimzi does only the first for you.

**1. Labelling each broker with its zone.** With

```yaml
# not-validated: fragment of Kafka.spec.kafka, validated in full in Worked example 1
rack:
  type: topology-label
  topologyKey: topology.kubernetes.io/zone
```

Strimzi sets `broker.rack` on each broker to the value of that node label, so Kafka spreads each partition's replicas across zones when it creates them (`KafkaClusterSpec.adoc`, "Rack awareness"). The label is set on EKS nodes by the kubelet or cloud controller manager "with the information from the cloud provider" (Kubernetes well-known labels page, read 2026-12-10). The rack value is read by an init container, which needs read access to `Node` objects; that is why the Cluster Operator creates a `ClusterRoleBinding` (`ref-operator-cluster-rbac-resources.adoc`). Strimzi also adds a node affinity rule requiring that the label exists on the node (`TopologyLabelRack.adoc`; `ModelUtils.java` lines 170-176).

The alternative `type: environment-variable` with `envVarName` reads the rack from an environment variable you set yourself, for example per node pool in `template.kafkaContainer.env`. It needs no init container and no cluster-wide permission, but Strimzi adds no affinity at all (`EnvironmentVariableRack.adoc`).

**2. Spreading the pods across zones.** "When rack-awareness is enabled ... Strimzi will not automatically add the best-effort-affinity rules for spreading the Kafka Pods between the zones. Please make sure to set your own `topologySpreadConstraint` or `affinity` rules instead" (CHANGELOG 0.49.0; `TopologyLabelRack.adoc`). The documented pattern is a `topologySpreadConstraints` entry in each pool's `template.pod`, selecting pods by `strimzi.io/cluster` plus `strimzi.io/controller-role: "true"` or `strimzi.io/broker-role: "true"` (`proc-distributing-brokers-across-zones.adoc`). Worked example 1 shows it.

Without part 2, the scheduler may put several brokers in one zone. Kafka then still spreads replicas across the racks it sees, but losing that zone takes out more brokers than you planned for.

Two zone facts interact on EKS:

- The Strimzi docs warn that "the rack in which brokers run can change when pods are deleted or restarted", and recommend Cruise Control's `RackAwareGoal` to restore the spread (`KafkaClusterSpec.adoc`).
- With EBS volumes, a pod with a bound PVC can only be scheduled in its volume's zone (Kubernetes well-known labels page). **Rule of thumb:** on EKS with EBS, a broker's zone is fixed by its first volume, so zone drift comes from scaling and new pools rather than restarts. The flip side is that when a zone fails, its brokers stay `Pending` until the zone returns; they cannot move.

Consumers can read from a replica in their own zone if brokers set `replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` and clients set `client.rack` ([[01 - How Kafka Works]]; `KafkaClusterSpec.adoc`). `KafkaConnect` and `KafkaMirrorMaker2` have their own `rack` field that sets `client.rack` ([[11 - Running Connect]], [[17 - Replication Between Clusters]]). Whether this saves money is a sizing question for [[05 - Hardware and Sizing on AWS]]. For `KafkaConnect`, Strimzi writes the setting as `consumer.client.rack`, so only the task consumers get it ([[11 - Running Connect]]).

## Pod placement and resources

### Scheduling

Strimzi passes the usual Kubernetes scheduling fields through `template.pod`: `affinity`, `tolerations`, `topologySpreadConstraints`, `priorityClassName` and more (`045-Crd-kafkanodepool.yaml`). The docs describe four strategies (`ref-affinity.adoc`):

| Strategy | Purpose |
|---|---|
| Pod anti-affinity | Keep brokers off nodes that run other heavy workloads, and off each other's nodes. |
| Node affinity | Run Kafka on nodes with chosen labels, such as `node.kubernetes.io/instance-type`. |
| Taints, tolerations and node affinity together | Dedicated Kafka nodes: the taint keeps others off, the toleration and affinity bring Kafka on. |
| Topology spread constraints | Balance pods across zones or nodes. |

### Resources and heap

"By default, the Strimzi Cluster Operator does not set these values" (`con-common-configuration.adoc`): with no `resources`, Kafka pods have no CPU or memory requests or limits. Set them.

Kafka's heap is derived like this (`con-common-configuration-properties.adoc`, "Default heap settings"; `JvmOptionUtils.heapOptions`; `KafkaCluster.java` line 1643):

| You set | Heap |
|---|---|
| `jvmOptions` `-Xmx` (and usually `-Xms`) | Exactly that. |
| Memory request or limit, no `-Xmx` | 50% of the container memory, capped at 5 GiB for Kafka. |
| Neither | `-Xms128M` and no maximum, which "is ideal for single node environments in test and development". |

The docs add that "The memory request for Kafka should fit the JVM heap and page cache" (`con-common-configuration-properties.adoc`). Because Kafka relies on the page cache ([[01 - How Kafka Works]]), most of a broker's memory should not be heap. The docs' example production heap for a large cluster is 6 GB (Kafka `docs/operations/java-version.md`, as cited in file 01).

> [!question] Verify against current documentation
> Neither the Kafka 4.3.2 nor the Strimzi 1.3.1 docs explain how the Linux page cache used by a Kafka container counts against that container's memory limit, or whether a limit far above the request helps. Test it on your node type: run a broker at steady load and compare the pod's memory usage, the node's cache and broker read latency at different limits.

CPU limits throttle a container when it uses its quota. [[01 - How Kafka Works]] lists CPU throttling as a cause of missed heartbeats and fenced brokers. **Rule of thumb:** set a CPU request sized for the load and either no CPU limit or a generous one, then watch container throttling metrics and `FencedBrokerCount`.

In-place pod resizing (changing CPU and memory without restart) exists since 1.0.0 behind the annotation `strimzi.io/in-place-resizing`, but "JVM does not register the in-place memory request and limit updates", so heap does not grow (`con-common-configuration-properties.adoc`).

### PodDisruptionBudget

A PodDisruptionBudget (PDB) limits how many pods voluntary evictions, such as node drains, may take down at once. Strimzi creates one PDB for the whole Kafka cluster that "applies to all associated node pool pods", controllers and brokers together. "By default, only one pod can be unavailable at a time", set through `template.podDisruptionBudget.maxUnavailable`; for `StrimziPodSet` pods it is converted to `minAvailable` = pods − `maxUnavailable` (`PodDisruptionBudgetTemplate.adoc`; `PodDisruptionBudgetUtils.java` line 90). `STRIMZI_POD_DISRUPTION_BUDGET_GENERATION=false` turns generation off so you can write per-pool budgets (`proc-disable-pod-disruption-budget-generation.adoc`). How this interacts with EKS node upgrades and the Strimzi Drain Cleaner is in [[07 - Operations and Upgrades]].

## KafkaTopic

The Topic Operator turns each `KafkaTopic` into a Kafka topic and keeps it that way (`ref-operator-topic.adoc`; `043-Crd-kafkatopic.yaml`):

| Field | Notes |
|---|---|
| `metadata.labels["strimzi.io/cluster"]` | Must name the `Kafka` resource, or the operator ignores the resource and no topic is created (`con-operator-topic-names.adoc`). |
| `spec.topicName` | The Kafka topic name if it differs from `metadata.name`, for names that are invalid in Kubernetes such as `My.Topic.1`. Cannot change after creation. |
| `spec.partitions` | Can grow, never shrink. Growing it changes which partition a key maps to ([[02 - Producers]]). |
| `spec.replicas` | Replication factor. Defaults to the broker's `default.replication.factor`. Changing it later "requires a deployment of Cruise Control" (`con-topic-replication.adoc`). |
| `spec.config` | Topic configuration, such as `retention.ms` or `min.insync.replicas` ([[04 - Storage and Retention]]). |

Behaviour to know:

- **One direction only.** "Configuration changes only go in one direction: from the `KafkaTopic` resource to the Kafka topic. Any changes to a Kafka topic managed outside the `KafkaTopic` resource are reverted" (`con-application-topic-handling.adoc`).
- **Unmanaged topics are left alone.** Topics created directly in Kafka without a `KafkaTopic`, such as Connect's internal topics or Kafka Streams' internal topics, are not managed or deleted (`ref-operator-topic.adoc`). To adopt one, create a `KafkaTopic` with the same name (`proc-converting-non-managed-topics.adoc`).
- **Duplicates.** If two `KafkaTopic` resources name the same topic, the oldest wins and the newer gets `Ready=False` with a conflict (`con-operator-topic-names.adoc`).
- **Auto-creation.** Kafka's `auto.create.topics.enable` is `true` by default, so an application can create a topic with default settings before its `KafkaTopic` is applied, and the operator may then fail to apply settings such as fewer partitions. The docs recommend turning auto-creation off (`con-application-topic-handling.adoc`).
- **Deletion and finalizers.** By default the operator adds the finalizer `strimzi.io/topic-operator`, so deleting a `KafkaTopic` deletes the Kafka topic before the resource goes away. If the Topic Operator is down, deletion and namespace deletion hang. Removing the finalizer by hand skips deleting the Kafka topic (`con-deleting-managed-topics.adoc`, `con-removing-topic-finalizers.adoc`). With `delete.topic.enable=false` the finalizers are never removed (`con-disabling-topic-deletion.adoc`).
- **Stop managing without deleting.** Annotate the resource `strimzi.io/managed: "false"`; the status shows it as unmanaged and you can delete the resource while the topic stays (`proc-converting-managed-topics.adoc`).

Recommended topic settings are RF 3 with `min.insync.replicas: 2` (`con-topic-replication.adoc`), matching [[01 - How Kafka Works]].

## KafkaUser

The User Operator creates credentials, ACLs and quotas for one client identity (`044-Crd-kafkauser.yaml`). Only the basics are here; design and detail are in [[19 - Security, Monitoring and the Wider Family]].

| Field | Values |
|---|---|
| `spec.authentication.type` | `tls` (a client certificate signed by the clients CA), `tls-external` (certificate issued elsewhere), `scram-sha-512` (generated or supplied password). |
| `spec.authorization` | `type: simple` with `acls[]`, each with `resource` (`type` topic, group, cluster or transactionalId; `name`; `patternType` literal or prefix), `operations` (list) and optional `type` (allow, the default, or deny) and `host`. |
| `spec.quotas` | `producerByteRate`, `consumerByteRate`, `requestPercentage`, `controllerMutationRate`. |

The credentials land in a Secret with the same name as the `KafkaUser`. For `tls` users it holds `ca.crt`, `user.crt`, `user.key`, `user.p12` and `user.password`; for `scram-sha-512` users it holds `password` and a ready-made `sasl.jaas.config` (`con-securing-client-authentication.adoc`). The 0.49.0 CHANGELOG notes that ACL rules must use the list field `operations`; the old single `operation` field is gone in `v1`.

## What the operator manages for you and what it does not

| Area | Strimzi does | You (or another tool) do |
|---|---|---|
| Pods | Creates and restarts them through `StrimziPodSet`, rolls them one at a time with checks ([[07 - Operations and Upgrades]]). | Provide EC2 nodes with enough CPU, memory and EBS attachment slots; no Fargate. |
| Kafka configuration | Generates identity, roles, quorum, listeners, security, rack and directories; validates your `config`. | Set replication, retention, thread pools and other tuning. |
| Controller quorum | Static quorum, fixed at creation. | Plan controller count and zones up front. |
| Storage | Creates PVCs, resizes up, adds and removes JBOD volumes. | Install the EBS CSI driver or use Auto Mode, create the StorageClass, choose reclaim policy, back up if needed. |
| Partition placement | Nothing after topic creation. | Rebalance after scaling or zone drift with Cruise Control ([[07 - Operations and Upgrades]]). |
| External access | Creates services, waits for addresses, puts them in certificates and advertised listeners. | Install the AWS Load Balancer Controller or use Auto Mode, tag subnets, manage DNS. |
| Zone spreading | Sets `broker.rack`, adds node affinity for the label. | Write `topologySpreadConstraints` or anti-affinity. |
| Certificates | Creates and renews CAs and node certificates, within maintenance windows. | Distribute the CA to external clients; or bring your own CA. |
| Topics and users | Reconciles `KafkaTopic` and `KafkaUser` resources one way. | Decide whether apps may create topics; handle unmanaged topics. |
| Disruption | One PDB across all Kafka pods. | Coordinate node drains ([[07 - Operations and Upgrades]]). |
| Monitoring | Exposes metrics when configured, Kafka Exporter for lag. | Run Prometheus and alerting ([[19 - Security, Monitoring and the Wider Family]]). |
| Itself | Nothing: CRDs and the operator are installed and upgraded by you. | Keep CRDs and operator versions in step ([[07 - Operations and Upgrades]]). |

## Worked examples

### 1. A production-shaped cluster on EKS

> [!info] Illustrative. Built from `packaging/examples/kafka/kafka-persistent.yaml`, `proc-distributing-brokers-across-zones.adoc`, `con-config-kafka-kraft.adoc`, the EKS NLB and storage class pages (read 2026-12-10), and checked against the 1.3.1 CRDs. Sizes are placeholders; sizing is in [[05 - Hardware and Sizing on AWS]].

Assumptions: cluster `events` in namespace `kafka`; EBS CSI driver installed as an add-on (not Auto Mode); AWS Load Balancer Controller installed; nodes for Kafka labelled `example.com/workload: kafka` and tainted `example.com/workload=kafka:NoSchedule`; three zones; clients in a peered VPC `10.20.0.0/16`.

The StorageClass (a plain Kubernetes object, created once):

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: kafka-gp3
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
reclaimPolicy: Retain
parameters:
  type: gp3
  encrypted: "true"
  csi.storage.k8s.io/fstype: xfs
```

`xfs` follows the Kafka docs' filesystem advice in [[01 - How Kafka Works]]; the EBS default would be `ext4`.

The Strimzi resources:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: controllers
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  replicas: 3
  roles:
    - controller
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 20Gi
        class: kafka-gp3
        kraftMetadata: shared
        deleteClaim: false
  resources:
    requests:
      cpu: "1"
      memory: 5Gi
    limits:
      memory: 5Gi
  template:
    pod:
      tolerations:
        - key: example.com/workload
          operator: Equal
          value: kafka
          effect: NoSchedule
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
              - matchExpressions:
                  - key: example.com/workload
                    operator: In
                    values:
                      - kafka
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              strimzi.io/cluster: events
              strimzi.io/controller-role: "true"
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: brokers
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  replicas: 6
  roles:
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 2000Gi
        class: kafka-gp3
        kraftMetadata: shared
        deleteClaim: false
  resources:
    requests:
      cpu: "4"
      memory: 32Gi
    limits:
      memory: 32Gi
  jvmOptions:
    -Xms: 6g
    -Xmx: 6g
  template:
    pod:
      tolerations:
        - key: example.com/workload
          operator: Equal
          value: kafka
          effect: NoSchedule
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
              - matchExpressions:
                  - key: example.com/workload
                    operator: In
                    values:
                      - kafka
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  strimzi.io/cluster: events
                  strimzi.io/broker-role: "true"
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              strimzi.io/cluster: events
              strimzi.io/broker-role: "true"
---
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: events
  namespace: kafka
spec:
  kafka:
    version: 4.3.2
    metadataVersion: 4.3-IV0
    rack:
      type: topology-label
      topologyKey: topology.kubernetes.io/zone
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
        authentication:
          type: tls
      - name: scram
        port: 9094
        type: internal
        tls: true
        authentication:
          type: scram-sha-512
        networkPolicyPeers:
          - namespaceSelector:
              matchLabels:
                example.com/kafka-client: "true"
      - name: vpc
        port: 9095
        type: loadbalancer
        tls: true
        authentication:
          type: scram-sha-512
        configuration:
          loadBalancerSourceRanges:
            - 10.20.0.0/16
    authorization:
      type: simple
    config:
      default.replication.factor: 3
      min.insync.replicas: 2
      offsets.topic.replication.factor: 3
      transaction.state.log.replication.factor: 3
      transaction.state.log.min.isr: 2
      auto.create.topics.enable: false
    template:
      externalBootstrapService:
        metadata:
          annotations:
            service.beta.kubernetes.io/aws-load-balancer-type: external
            service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
            service.beta.kubernetes.io/aws-load-balancer-scheme: internal
      perPodService:
        metadata:
          annotations:
            service.beta.kubernetes.io/aws-load-balancer-type: external
            service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
            service.beta.kubernetes.io/aws-load-balancer-scheme: internal
  entityOperator:
    topicOperator: {}
    userOperator: {}
```

Choices worth noting:

- Tolerations and affinity are repeated in both pools on purpose. Because a pool's `template.pod` replaces the `Kafka` one as a whole, putting them in `Kafka.spec.kafka.template.pod` would be ignored for both pools here.
- Controllers request 5Gi of memory, following the Kafka docs' "5GB of main memory ... is sufficient" for a typical controller ([[01 - How Kafka Works]]). With no `-Xmx`, Strimzi gives them a heap of 50% of 5Gi = 2.5Gi.
- `auto.create.topics.enable: false` means every application topic needs a `KafkaTopic` or an explicit Admin API call. Connect creates its own internal topics through the Admin API ([[08 - Connect Architecture]]), which this setting does not block.
- No CPU limit on either pool; see the resources section.

### 2. Disruption arithmetic

> [!info] Illustrative. Arithmetic from `PodDisruptionBudgetTemplate.adoc` and `PodDisruptionBudgetUtils.java` line 90, applied to example 1.

- Kafka pods: 3 controllers + 6 brokers = 9.
- Default `maxUnavailable` = 1, so `minAvailable` = 9 − 1 = 8.
- A node drain may therefore evict one Kafka pod, controller or broker, at a time across both pools. If a broker is already down for another reason, no further voluntary eviction is allowed until it is back.
- Setting `maxUnavailable: 0` gives `minAvailable` = 9: no voluntary evictions at all, which blocks node drains until someone intervenes. [[07 - Operations and Upgrades]] covers how that is used with the Drain Cleaner.

### 3. Zone loss arithmetic

> [!info] Illustrative. Built from the failure table in [[01 - How Kafka Works]], the spread rules in example 1 and the EBS zone rules (read 2026-12-10).

Three zones, `maxSkew: 1`: controllers 3 / 3 = 1 per zone; brokers 6 / 3 = 2 per zone. Topics use RF 3 and `min.insync.replicas` 2, created after rack awareness was on, so each partition has one replica per zone.

Lose zone A:

| Part | Before | After | Result |
|---|---|---|---|
| Controllers | 3 voters | 2 voters | Majority of 3 is 2: quorum works. |
| Brokers | 6 | 4 | Each partition loses 1 replica: ISR 2 ≥ 2, reads and writes continue. |
| Pods from zone A | Running | `Pending` | Their EBS volumes are in zone A, so they cannot be scheduled elsewhere. They return with the zone. |
| PDB | minAvailable 8 | 6 of 9 available | No voluntary evictions until the zone returns. Plan node upgrades accordingly. |

If brokers had not been spread (say 4 in zone A, 1 each in B and C), losing A could leave partitions with 2 replicas in A down at once: ISR 1 < 2, and `acks=all` writes to those partitions fail.

### 4. Heap and memory for a broker

> [!info] Illustrative. Defaults from `con-common-configuration-properties.adoc` and `KafkaCluster.java` line 1643 (`5L * 1024L * 1024L * 1024L` bytes).

Broker pod with `memory: 32Gi` request and limit:

- With no `jvmOptions`: 50% × 32 GiB = 16 GiB, capped at 5 GiB → heap 5 GiB.
- With `-Xmx: 6g` as in example 1: heap 6 GiB.
- Either way, 26 to 27 GiB of the pod's memory is outside the heap, for JVM overhead and the files Kafka reads and writes.

### 5. How many load balancers?

> [!info] Illustrative. Counts from `GenericKafkaListener.adoc` ("A new loadbalancer service is created for every Kafka broker pod. An additional loadbalancer is created to serve as a Kafka bootstrap address"). Prices are placeholders, not AWS figures.

Example 1 has 6 brokers and one `loadbalancer` listener:

- NLBs = 6 + 1 = 7.
- With `createBootstrapService: false`: 6.
- Adding a second external listener (say for a different network) doubles it: 14.
- Monthly fixed cost formula: `NLBs × hours per month × <NLB hourly price>` plus `<capacity-unit charges for traffic>`. With placeholder `P` per NLB-hour and 730 hours: 7 × 730 × P = 5,110 × P, before traffic.

### 6. Growing broker disks

> [!info] Illustrative. From `con-config-storage-kraft.adoc`, `StorageDiff.java` and the Kubernetes storage class page (read 2026-12-10).

Change `size: 2000Gi` to `size: 3000Gi` in the `brokers` pool. The StorageClass has `allowVolumeExpansion: true`, so Kubernetes grows each of the 6 PVCs, and Strimzi then restarts the brokers using them, one at a time. Total provisioned broker storage goes from 6 × 2000 = 12,000 GiB to 6 × 3000 = 18,000 GiB. Changing it back to `2000Gi` would be ignored, with a `KafkaStorage` warning in the `Kafka` status. To get more capacity without making volumes huge, add a JBOD volume `id: 1` instead, then let Cruise Control move data onto it.

### 7. A topic and a user

> [!info] Illustrative. Built from `con-topic-replication.adoc` and `proc-configuring-kafka-user.adoc`, checked against `043-Crd-kafkatopic.yaml` and `044-Crd-kafkauser.yaml`.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: orders
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  partitions: 12
  replicas: 3
  config:
    min.insync.replicas: 2
    retention.ms: 604800000
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: orders-writer
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: scram-sha-512
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Describe
          - Write
```

`retention.ms: 604800000` is 7 days: 7 × 24 × 3600 × 1000 = 604,800,000 ms. The user's password appears in Secret `orders-writer` in namespace `kafka`. Which further operations a producer or consumer needs (for example on consumer groups or transactional IDs) is ACL design, covered in [[19 - Security, Monitoring and the Wider Family]].

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| API version | — | `kafka.strimzi.io/v1` | **Documented**: CRDs serve only `v1` | Never on 1.3.1 | `v1beta2` manifests are rejected |
| Node pool layout | none | One controller pool of 3, one or more broker pools | **Documented**: `assembly-kraft-mode.adoc` ("In a typical production environment, use dedicated broker and controller nodes") | Dual-role only for test | Controller pools cannot be scaled or renamed later |
| Storage type | none (required) | `jbod` with one `persistent-claim` volume, `kraftMetadata: shared` | **Documented**: JBOD "Recommended for Kafka in a production environment"; the official example marks `kraftMetadata` | — | `persistent-claim` cannot become `jbod` later |
| `deleteClaim` | `false` | `false` | **Documented** default | Test clusters you want cleaned up | `true` deletes PVCs with the node |
| StorageClass | none on EKS Auto Mode; whatever exists otherwise | gp3, encrypted, `WaitForFirstConsumer`, `allowVolumeExpansion: true`, `reclaimPolicy: Retain`, xfs | **Documented** parameters (AWS, Kubernetes); Retain and xfs are **Rule of thumb** (two mistakes needed to lose data; Kafka docs favour XFS) | Other volume types per [[05 - Hardware and Sizing on AWS]] | `Delete` loses the disk when a PVC is deleted |
| `min.insync.replicas` in `spec.kafka.config` | forced to 1 if absent | 2 | **Documented**: Strimzi warning and recommended config | — | Leaving it out gives 1 silently |
| `default.replication.factor`, `offsets.topic.replication.factor`, `transaction.state.log.replication.factor`, `transaction.state.log.min.isr` | 1, 3, 3, 2 (Kafka) | 3, 3, 3, 2 | **Documented**: Strimzi minimal configuration | — | RF 1 topics lose data with one disk |
| `auto.create.topics.enable` | `true` (Kafka) | `false` | **Documented**: Topic Operator docs recommend disabling | If teams cannot use `KafkaTopic` yet | Apps that relied on auto-creation fail until topics exist |
| Rack awareness | off | `topology-label` with `topology.kubernetes.io/zone` | **Documented** example | `environment-variable` if a cluster-wide role binding is not allowed | Without it, replicas can share a zone |
| Zone spreading | none since 0.49 | `topologySpreadConstraints` `maxSkew: 1`, `DoNotSchedule`, per pool | **Documented**: `proc-distributing-brokers-across-zones.adoc` | `ScheduleAnyway` if zones have uneven capacity | `DoNotSchedule` leaves pods Pending if a zone has no room |
| Resources | none | Requests for CPU and memory; memory limit = request; no or high CPU limit | **Documented**: Strimzi recommends requests and limits; CPU limit choice is **Rule of thumb** (throttling causes fencing; test with throttling metrics) | — | No requests means noisy neighbours and evictions |
| Heap | 50% of memory, max 5 GiB | Explicit `-Xms` = `-Xmx`, about 6 GiB for brokers | **Documented** defaults; 6 GB from the Kafka docs' example | Raise only if GC logs show pressure | Large heaps take memory from the page cache |
| External access on EKS | — | `loadbalancer` listener, LBC or Auto Mode, `nlb-target-type: ip`, scheme `internal`, `loadBalancerSourceRanges` | **Documented**: AWS NLB page; Strimzi listener docs | `internet-facing` only for internet clients | Classic Load Balancers from the legacy controller; annotations cannot be edited later |
| PDB | `maxUnavailable: 1` across all Kafka pods | Keep | **Documented** default | See [[07 - Operations and Upgrades]] | Higher values let drains take several nodes at once |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl apply` fails with "no matches for kind ... in version kafka.strimzi.io/v1beta2" | Manifest uses an API version 1.3.1 does not serve | Convert to `kafka.strimzi.io/v1`; Strimzi shipped a v1 API Conversion Tool with 0.49+ (CHANGELOG) |
| A setting in `spec.kafka.config` has no effect | Its key starts with a forbidden prefix | Check the Cluster Operator log for `is forbidden and will be ignored`; use the matching CR field instead (listener, rack, authorization) |
| `Kafka` status `NotReady` with an invalid config message | A `config` value is invalid for the Kafka version | Fix the value; the error names the key (`KafkaCluster.validateConfiguration`) |
| Broker or controller pods stay `Pending`; PVCs `Pending` | No EBS CSI driver or Auto Mode, no default or named StorageClass, or missing IAM permissions (`UnauthorizedOperation`) | Install the driver add-on with IAM, create the StorageClass, check `kubectl describe pvc` events |
| Pods `Pending` after a zone outage or node loss | EBS volume is in a zone with no schedulable node; or `DoNotSchedule` spread cannot be met | Restore capacity in that zone; do not delete PVCs to "unstick" pods |
| Storage change ignored; `KafkaStorage` warning in status | Change is not allowed (class, type, shrink) | Revert, or create a new broker pool and move data |
| `loadbalancer` listener never becomes ready; reconciliation times out | No controller fills the service's load balancer address: LBC not installed, subnets not tagged, security group rule quota hit | Check service events; install the LBC or use Auto Mode; tag subnets `kubernetes.io/role/internal-elb` or `kubernetes.io/role/elb` |
| Classic Load Balancers appear instead of NLBs | Services handled by the legacy in-tree controller | Add `aws-load-balancer-type: external` (LBC) or the right `class`; recreate the listener |
| External clients bootstrap, then every produce fails | Advertised address not reachable: internal NLB from outside the VPC, wrong DNS, or blocked by source ranges | Compare `status.listeners` addresses with what the client can reach ([[01 - How Kafka Works]]) |
| TLS handshake fails from external clients | Client does not trust the cluster CA, or connects by a host name not in the certificate | Import `ca.crt` from `<cluster>-cluster-ca-cert`; add names via `alternativeNames` or `advertisedHost` |
| Several brokers in one zone | No `topologySpreadConstraints` (Strimzi stopped adding zone affinity in 0.49) | Add constraints; existing pods with EBS volumes stay in their zones, so new placement needs a new pool |
| Tolerations or affinity in `Kafka.spec.kafka.template.pod` ignored for a pool | The pool sets its own `template.pod`, which replaces the whole section | Move all scheduling settings into the pool |
| `KafkaTopic` exists but no topic in Kafka | Missing or wrong `strimzi.io/cluster` label, or the resource is in a namespace the Topic Operator does not watch | Fix the label or namespace |
| `KafkaTopic` `Ready=False` with a conflict | Another `KafkaTopic` already manages that topic name | Delete the newer one, or set `strimzi.io/managed: "false"` on one |
| Namespace stuck terminating | Topic Operator down, finalizers on `KafkaTopic` resources | Bring the Entity Operator back; remove finalizers only knowing the Kafka topics will not be deleted |
| `KafkaUser` not ready: "Simple authorization ACL rules are configured but not supported" | `spec.kafka.authorization` not set | Add `authorization.type: simple` |
| Brokers fenced and unfenced under load | CPU throttling from tight CPU limits | Raise or remove CPU limits; see [[01 - How Kafka Works]] failure table |
| Cannot add a controller or change controller storage | Static quorum | Not supported in 1.3.1; plan controller pools at creation |

## Debugging

### Evidence to collect first

1. The `status` of the `Kafka`, each `KafkaNodePool`, and any failing `KafkaTopic` or `KafkaUser`: `conditions` (type, reason, message), `observedGeneration` against `metadata.generation`, and `listeners`. The commands below are examples to read, not to run from this page.
   ```bash
   kubectl -n kafka get kafka events -o yaml
   kubectl -n kafka get kafkanodepool -o wide
   ```
2. The Cluster Operator log around the change, filtered for the resource name. Look for `forbidden and will be ignored`, `InvalidResourceException`, storage warnings and timeouts.
3. Kubernetes events and object state for pods, PVCs and services in the namespace: `Pending` reasons, `FailedScheduling`, volume provisioning errors, load balancer events.
4. The generated per-node configuration, in the ConfigMap Strimzi creates for each node with the same name as the pod (`KafkaCluster.generatePerBrokerConfigurationConfigMaps`, line 1940), to see what Kafka actually received.
5. For topics and users, the Entity Operator logs: containers `topic-operator` and `user-operator` in the `<cluster>-entity-operator` pod (`EntityTopicOperator.java` and `EntityUserOperator.java`, line 51).
6. Kafka-level health as in [[01 - How Kafka Works]] (quorum status, under-replicated partitions), run inside a broker pod.

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Forbidden `spec.kafka.config` prefixes | Lists `listeners.`, `controller`, and a garbled entry `servers,node.id`; omits `metadata.log.dir`, `prometheus.metrics.reporter.`, `client.quota.callback.static.*` and `zookeeper.*`; lists no exceptions for `broker.session.timeout.ms`, `broker.heartbeat.interval.ms`, `controller.socket.timeout.ms`, `sasl.server.max.receive.size` (`documentation/api/io.strimzi.api.kafka.model.kafka.KafkaClusterSpec.adoc`) | Forbids `listeners`, `controller.`, `node.id`, `metadata.log.dir`, `prometheus.metrics.reporter.`, the quota callback keys and `zookeeper.*`; allows the four exceptions (`api/src/main/java/io/strimzi/api/kafka/model/kafka/KafkaClusterSpec.java` lines 56-72) | Use the code's list, shown in this file. The KRaft timing keys `broker.session.timeout.ms` and `broker.heartbeat.interval.ms` can be tuned. |
| Per-listener options | Allows `connections.max.reauth.ms`, `max.connections`, `max.connections.per.ip`, `max.connections.per.ip.overrides` and `max.connection.creation.rate` with the `listener.name.<name>-<port>.` prefix (`KafkaClusterSpec.adoc`) | Allows only `connections.max.reauth.ms`, `max.connections`, `max.connection.creation.rate`, by exact key match (`KafkaClusterSpec.java` line 75; `KafkaConfiguration.modifyWithListeners`; `AbstractConfiguration.filterForbidden` lines 96-102) | A per-listener per-IP connection limit is silently dropped, so a protection you think you configured is absent. Use the broker-wide `max.connections.per.ip`. |
| Static versus dynamic quorum | Strimzi: "Migration between static and dynamic controller quorums is not currently supported by Apache Kafka" (`assembly-kraft-mode.adoc`). Kafka 4.3.2: "Apache Kafka 4.1 added support for upgrading a cluster from a static controller configuration to a dynamic controller configuration" (`src/kafka/docs/operations/kraft.md` line 69) | Strimzi writes a static `controller.quorum.voters` and forbids `controller.` keys (`KafkaBrokerConfigurationBuilder.java` lines 251-277) | Kafka can do it; Strimzi 1.3.1 does not. Controller pools stay fixed. Do not run `kafka-features.sh upgrade --feature kraft.version=1` on a Strimzi cluster. |
| Changing node pool storage | CRD field description: `storage` "Cannot be updated" (`045-Crd-kafkanodepool.yaml`, from `KafkaNodePoolSpec.java` line 54). Docs: size increase and adding or removing JBOD volumes are supported (`con-config-storage-kraft.adoc`) | Allows `deleteClaim`, `kraftMetadata`, `volumeAttributesClass`, size increases and JBOD volume add/remove; ignores other changes with a warning (`StorageDiff.java` line 31, `KafkaPool.java` lines 160-179) | Follow the storage docs; the CRD description is out of date. |
| Default Kafka heap cap | "5 GB" (`con-common-configuration-properties.adoc`, default heap table) | 5 × 1024³ bytes = 5 GiB (`KafkaCluster.java` line 1643) | About 7% more than 5 GB. Matters only if you size memory to the byte. |
| Template merging between `Kafka` and `KafkaNodePool` | CHANGELOG 0.49.0: templates "are now merged at a property level". Current docs: the same template sections "are not combined"; a pool's `template.pod` replaces the cluster one (`con-config-node-pools.adoc`, `ref-affinity.adoc`) | Replaces per section (`pod`, `podSet`, `kafkaContainer` and so on) (`KafkaPool.java` lines 204-227) | The current docs and the code agree; the changelog line does not describe 1.3.1. Repeat scheduling settings in each pool. |

## Checklist

- [ ] Every Strimzi manifest uses `apiVersion: kafka.strimzi.io/v1`.
- [ ] One controller pool of 3 with the `controller` role only, one per zone, decided before first deployment.
- [ ] Broker pools use `jbod` storage with `kraftMetadata: shared` on volume 0 and `deleteClaim: false`.
- [ ] The EBS CSI driver add-on (with IAM) or EKS Auto Mode is in place, and a gp3 StorageClass exists with `WaitForFirstConsumer`, `allowVolumeExpansion: true` and an explicit `reclaimPolicy`.
- [ ] `spec.kafka.config` sets `min.insync.replicas`, `default.replication.factor` and the internal topic replication settings; no forbidden keys (Cluster Operator log has no "forbidden" warnings).
- [ ] `spec.kafka.rack` is `topology-label` on `topology.kubernetes.io/zone`, and every pool has `topologySpreadConstraints` by zone.
- [ ] Each pool's `template.pod` contains all its scheduling settings (tolerations, affinity, spread).
- [ ] Every pool has CPU and memory requests and an explicit heap.
- [ ] External listeners are created through the AWS Load Balancer Controller or Auto Mode, with the scheme and target type decided up front and `loadBalancerSourceRanges` set.
- [ ] `spec.kafka.authorization` is set if any `KafkaUser` uses ACLs.
- [ ] `spec.entityOperator` deploys the Topic and User Operators, and `KafkaTopic`/`KafkaUser` resources live in the cluster's namespace with the right `strimzi.io/cluster` label.
- [ ] `auto.create.topics.enable` is a deliberate choice.
- [ ] The `Kafka` status has no warning conditions.

## Sources

Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1. Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2.

Strimzi documentation (`documentation/`):

- `assemblies/deploying/assembly-kraft-mode.adoc`: roles, static quorum limits.
- `modules/configuring/con-config-kafka-kraft.adoc`, `con-config-kafka-broker-configuration.adoc`: minimal configuration, `min.insync.replicas` fallback.
- `api/io.strimzi.api.kafka.model.kafka.KafkaClusterSpec.adoc`: forbidden options, rack awareness, closest-replica fetching.
- `modules/configuring/con-config-node-pools.adoc`, `con-config-node-pool-roles.adoc`, `proc-managing-node-pools-ids.adoc`, `con-skipping-scale-down-checks.adoc`, `con-node-pools-racks.adoc`.
- `modules/configuring/con-considerations-for-data-storage.adoc`, `con-config-storage-kraft.adoc`, `con-config-storage-kraft-metadata.adoc`.
- `api/io.strimzi.api.kafka.model.common.TopologyLabelRack.adoc`, `EnvironmentVariableRack.adoc`; `modules/configuring/proc-distributing-brokers-across-zones.adoc`, `ref-affinity.adoc`.
- `modules/configuring/con-common-configuration.adoc`, `modules/con-common-configuration-properties.adoc`: resources, heap defaults, in-place resizing.
- `api/io.strimzi.api.kafka.model.common.template.PodDisruptionBudgetTemplate.adoc`, `modules/configuring/proc-disable-pod-disruption-budget-generation.adoc`, `con-pod-management.adoc`, `con-maintenance-time-window-definition.adoc`.
- `modules/overview/con-configuration-points-listeners.adoc`, `api/io.strimzi.api.kafka.model.kafka.listener.GenericKafkaListener.adoc`, `modules/security/proc-accessing-kafka-using-loadbalancers.adoc`.
- `modules/security/con-securing-client-authentication.adoc`, `modules/operators/proc-configuring-kafka-user.adoc`, `modules/overview/con-overview-components-user-operator.adoc`.
- `modules/operators/ref-operator-topic.adoc`, `con-application-topic-handling.adoc`, `con-topic-replication.adoc`, `con-operator-topic-names.adoc`, `con-deleting-managed-topics.adoc`, `con-removing-topic-finalizers.adoc`, `con-disabling-topic-deletion.adoc`, `proc-converting-managed-topics.adoc`, `proc-converting-non-managed-topics.adoc`.
- `modules/operators/con-configuring-cluster-operator.adoc`, `con-operators-namespaces.adoc`, `proc-pausing-reconciliation.adoc`, `ref-operator-cluster-rbac-resources.adoc`; `modules/overview/con-overview-components-cluster-operator.adoc`.
- `shared/attributes.adoc`: supported Kubernetes versions. `CHANGELOG.md`: 0.49.0 to 1.3.0 entries.

Strimzi CRDs and code:

- `packaging/install/cluster-operator/040-Crd-kafka.yaml`, `043-Crd-kafkatopic.yaml`, `044-Crd-kafkauser.yaml`, `045-Crd-kafkanodepool.yaml` (all `v1` only); `kafka-versions.yaml`; `packaging/examples/kafka/kafka-persistent.yaml`.
- `api/.../kafka/KafkaClusterSpec.java`, `api/.../kafka/KafkaResources.java`, `api/.../common/CertificateAuthority.java`, `api/.../kafka/listener/GenericKafkaListener.java`, `api/.../nodepool/KafkaNodePoolSpec.java`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/`: `KafkaBrokerConfigurationBuilder.java`, `KafkaConfiguration.java`, `AbstractConfiguration.java`, `KafkaCluster.java`, `ListenersValidator.java`, `StorageDiff.java`, `KafkaPool.java`, `JvmOptionUtils.java`, `PodDisruptionBudgetUtils.java`, `KafkaSpecChecker.java`, `ModelUtils.java`.
- `cluster-operator/.../operator/assembly/KafkaListenersReconciler.java`; `cluster-operator/.../ClusterOperatorConfig.java`.

Kafka: `docs/operations/kraft.md` (static to dynamic quorum).

AWS and Kubernetes pages, all read 2026-12-10:

- [Amazon EKS: Route TCP and UDP traffic with Network Load Balancers](https://docs.aws.amazon.com/eks/latest/userguide/network-load-balancing.html)
- [Amazon EKS: Use Service Annotations to configure Network Load Balancers (Auto Mode)](https://docs.aws.amazon.com/eks/latest/userguide/auto-configure-nlb.html)
- [AWS Load Balancer Controller: Network Load Balancer](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/service/nlb/)
- [Amazon EKS: Use Kubernetes volume storage with Amazon EBS](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html)
- [Amazon EKS: Create a storage class](https://docs.aws.amazon.com/eks/latest/userguide/create-storage-class.html)
- [Amazon EBS: Amazon EBS volumes](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html)
- [Kubernetes: Well-Known Labels, Annotations and Taints](https://kubernetes.io/docs/reference/labels-annotations-taints/)
- [Kubernetes: Storage Classes](https://kubernetes.io/docs/concepts/storage/storage-classes/)

## Self-check questions

1. Which `apiVersion` must a `KafkaNodePool` manifest use with Strimzi 1.3.1, and what happens to a `v1beta2` manifest?
2. You add `listener.name.tls-9093.max.connections.per.ip: 50` and `broker.rack: us-east-1a` to `spec.kafka.config`. What happens to each?
3. Why can you not add a fourth controller to a Strimzi 1.3.1 cluster, even though Kafka 4.3.2 supports dynamic quorums?
4. A pool sets `template.pod.topologySpreadConstraints`, and the `Kafka` resource sets `template.pod.tolerations`. Do the pool's pods get the tolerations?
5. You change a broker pool's volume `class` from `gp3-a` to `gp3-b`. What does Strimzi do?
6. With rack awareness on, why might all brokers still end up in one zone, and what fixes it?
7. A `loadbalancer` listener on EKS produces Classic Load Balancers. Why, and what would you change?
8. A cluster has 3 controllers and 6 brokers with Strimzi's default PDB. How many Kafka pods can a node drain evict at once?

> [!success]- Answers
> 1. `kafka.strimzi.io/v1`, the only version the 1.3.1 CRDs serve. The API server rejects `v1beta2`, which was removed in Strimzi 1.0.0.
> 2. Both are dropped with a "forbidden and will be ignored" warning in the Cluster Operator log. Per-listener options are only allowed by exact match for `connections.max.reauth.ms`, `max.connections` and `max.connection.creation.rate`, and `broker.` is a forbidden prefix. The rack comes from `spec.kafka.rack`.
> 3. Strimzi always configures a static quorum through `controller.quorum.voters`, and its docs list scaling a controller pool as unsupported. Kafka's own static-to-dynamic upgrade is not available through Strimzi.
> 4. No. A pool's `template.pod` replaces the whole `pod` section of the `Kafka` template, so the tolerations must be repeated in the pool.
> 5. Nothing is applied. Changing the class is not an allowed storage change, so the operator keeps the old storage, logs a warning and adds a `KafkaStorage` warning condition. To change class you create a new pool and move the data.
> 6. Since 0.49 Strimzi only sets `broker.rack` and a node affinity requiring the zone label. It adds no spreading rules, so the scheduler may stack brokers in one zone. Add `topologySpreadConstraints` on `topology.kubernetes.io/zone` to each pool.
> 7. The services are handled by the legacy AWS cloud provider controller, which creates Classic Load Balancers by default. Install the AWS Load Balancer Controller and add `service.beta.kubernetes.io/aws-load-balancer-type: external` (or set `configuration.class`), or use EKS Auto Mode. Because AWS says not to edit these annotations after creation, add the change as a new listener and move clients.
> 8. One. Strimzi makes one PDB for all 9 Kafka pods with `maxUnavailable: 1`, which becomes `minAvailable: 8`.

**Next:** [[07 - Operations and Upgrades]]
