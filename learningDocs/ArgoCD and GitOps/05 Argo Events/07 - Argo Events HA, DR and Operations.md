#argocd #events #scaling #observability #troubleshooting

# Argo Events HA, DR and operations

> [!abstract] What you will learn
> - Which Argo Events components sit on the event path and which only on the control path, and why a controller outage does not stop events.
> - How each component achieves high availability: active-active and active-passive EventSources, leader-elected Sensors, the Kafka exception, and the two leader-election mechanisms with their tunables.
> - What state Argo Events keeps, where it lives, and what you lose in each failure scenario, from a crashed Sensor pod to a lost cluster.
> - How upgrades roll through every EventSource and Sensor at once, and why the image version must match across components.
> - The metrics each component exports, their types and labels, and the alerts worth having, including the controller scrape configuration the docs get wrong.
> - How the namespaced install (`--namespaced`, `--managed-namespace`) and the optional validating admission webhook (Alpha) work, including the webhook's `Ignore` failure policy.

## The problem

Ravi's Argo Events setup now carries the team's CI triggers and the deploy gate. Then a node drain takes the Sensor pod down for 40 seconds during a release, a JetStream pod is rescheduled onto a node without its volume, and an upgrade of the controller restarts every Sensor in the cluster at the same moment. Each time someone asks the same questions: were events lost, will they be replayed, did anything fire twice, and how would we have known?

Argo Events has more moving parts per pipeline than most controllers: a controller, possibly an admission webhook, a broker StatefulSet, and one Deployment per EventSource and per Sensor. They fail independently and keep different state. Operating it well means knowing, for each part, whether it is on the path of events or only on the path of changes, how it fails over, what it remembers, and which metric or log line tells you it is unhealthy. The previous chapters explained how events are filtered and triggered ([[04 - Sensors, Dependencies and Filters]], [[05 - Triggers and Trigger Conditions]]) and how to secure the pieces ([[06 - Argo Events Security and Service Accounts]]). This chapter is about keeping them running.

## Event path and control path

```mermaid
flowchart LR
    subgraph CTRLPATH["Control path (changes)"]
        U["kubectl or Argo CD"] --> API["Kubernetes API"]
        API -.->|"admission (optional, failurePolicy Ignore)"| WH["events-webhook"]
        API --> CM["controller-manager"]
        CM -->|"creates and updates"| DEP["EventSource and Sensor Deployments, EventBus StatefulSet"]
    end
    subgraph EVPATH["Event path (runtime)"]
        SRC["External source"] --> ES["EventSource pods"]
        ES --> BUS["EventBus pods"]
        BUS --> SE["Sensor pod (leader)"]
        SE --> TGT["Kubernetes API or external target"]
    end
    DEP -.->|"runs"| ES
    DEP -.->|"runs"| SE
    DEP -.->|"runs"| BUS
```

The controller and the webhook are only on the control path. Once the Deployments and the StatefulSet exist, events flow from EventSource pods through the bus to Sensor pods without the controller. A controller outage therefore stops changes (new Sensors, edits, scaling, recovery of a deleted Deployment) but not events. The event path depends on three things: the EventSource pods, the bus, and the active Sensor pod, plus whatever the triggers call.

| Component | On the event path | HA mechanism | Covered in |
|---|---|---|---|
| controller-manager | No | Leader election (`--leader-election`, default true, Lease `argo-events-controller`); `install.yaml` runs 1 replica | This chapter |
| events-webhook (optional, Alpha) | No | None built in; `install-validating-webhook.yaml` runs 1 replica; failure policy `Ignore` | This chapter |
| EventBus | Yes | Clustered JetStream (3 replicas recommended), persistence, anti-affinity | [[02 - The EventBus]] |
| EventSource | Yes | `spec.replicas`: active-active for webhook-style types, active-passive with leader election for the others | This chapter, [[03 - EventSources and Webhook Authentication]] |
| Sensor | Yes | `spec.replicas`: active-passive with leader election; no election and horizontal scaling on a Kafka bus | This chapter, [[04 - Sensors, Dependencies and Filters]] |

## High availability, component by component

### EventSources

`docs/eventsources/ha.md` splits source types into two strategies. Webhook-style sources (AWS SNS, AWS SQS, Bitbucket, Bitbucket Server, GitHub, GitLab, NetApp StorageGRID, Slack, Stripe, Webhook) run **active-active**: "When `spec.replicas` is set to N (N > 1), all the N Pods serve traffic." Put a Service in front and every replica accepts requests. All other types run **active-passive**: "only one Pod serves traffic and the rest ones stand by". The code decides with `RecreateStrategyEventSources` in `pkg/apis/events/v1alpha1/const.go`: types in that list run leader election in `EventSourceAdaptor.Start` before consuming, so two replicas never both consume a Kafka topic or both fire a calendar schedule ([[01 - Event-Driven Architecture with Argo Events]] lists them). Despite the list's name and its code comment ("need to use Recreate strategy for its Deployment"), the v1.9.11 reconciler never sets a Deployment strategy, so these Deployments use the Kubernetes default rolling update; it is the election, not the Deployment strategy, that keeps a single consumer.

For active-active sources, HA is ordinary Kubernetes: several replicas, spread across nodes, behind a Service and an Ingress that health-checks `GET /health` on each webhook port (`docs/eventsources/webhook-health-check.md`: it "returns a text `OK` with HTTP response code `200`"). Because the HTTP response is sent only after the bus accepted the event ([[01 - Event-Driven Architecture with Argo Events]]), a sender that retries on errors gets at-least-once delivery even when a replica dies mid-request.

For active-passive sources, failover takes as long as the election. While no replica is leader, polling sources simply do not poll (they resume from their own position, for example a Kafka consumer group offset), and a calendar source misses schedules unless catch-up persistence is configured (`docs/eventsources/calendar-catch-up.md`: it can "execute the missed schedules from last run", bounded by `maxDuration`, with the last event time stored in a ConfigMap).

### Sensors

`docs/sensors/ha.md`: setting `spec.replicas` above 1 gives "`Active-Passive`" HA, "which means only one Pod serves traffic and the rest ones stand by". `SensorContext.Start` (`pkg/sensors/listener.go`) runs the election and only the leader calls `listenEvents`; losing leadership ends the process with "leader lost", and Kubernetes restarts it as a standby. The exception is a Kafka bus: "a Sensor that uses a Kafka EventBus is capable of horizontally scaling", and `Start` skips the election, so every replica joins the Sensor's consumer group and Kafka spreads partitions across them ([[02 - The EventBus]]).

On JetStream, a failover loses nothing that was acknowledged: each trigger's durable consumers keep their position in the bus, half-satisfied conditions live in the Sensor's key-value bucket, and a message being processed when the leader died is redelivered after its acknowledgement deadline, because the `InProgress` heartbeats stop ([[04 - Sensors, Dependencies and Filters]]). What can be lost is work the old leader had already acknowledged but not finished: with `atLeastOnce: false` (the default) the trigger runs in a goroutine after the acknowledgement ([[05 - Triggers and Trigger Conditions]]).

> [!warning] Scale through the spec, never the Deployment
> Both HA docs say "Please DO NOT manually scale up the replicas, that might cause unexpected behaviors!" The controller owns the Deployment and writes `replicas` from `spec.replicas` whenever it next updates it (on any spec change, because the update is driven by the spec hash), and the NATS-based election is sized by `spec.replicas` (`clusterSize` in `NewElector`), so a Deployment scaled by hand runs with a mismatched election size. Change `spec.replicas` on the Sensor or EventSource.

### Leader election mechanisms

`NewElector` (`pkg/shared/leaderelection/leaderelection.go`) chooses the mechanism for both EventSources and Sensors:

| Condition | Mechanism | Details |
|---|---|---|
| Kafka bus, or the object has the annotation `events.argoproj.io/leader-election: k8s` (copied into the pod as `LEADER_ELECTION`) | Kubernetes Lease | Lease named `sensor-<name>` for Sensors in the object's namespace; `LeaseDuration` 5 s, `RenewDeadline` 2 s, `RetryPeriod` 1 s by default, overridable with the environment variables `LEADER_ELECTION_LEASE_DURATION`, `LEADER_ELECTION_RENEW_DEADLINE` and `LEADER_ELECTION_RETRY_PERIOD` (Go duration strings). The service account needs `get`, `create` and `update` on `leases`. |
| NATS Streaming or JetStream bus (default) | Raft over the bus connection, with the graft library | Cluster name `<namespace>-sensor-<name>` for Sensors, cluster size `spec.replicas`, Raft log in `/tmp/graft.log` (an `emptyDir`) |

The default election runs over the bus, so it needs no Kubernetes permissions but depends on the bus being reachable. The Lease election depends on the Kubernetes API instead. Either way, set the election environment variables through `spec.template.container.env`, not on the Deployment, because the controller overwrites the Deployment.

### The controller and the webhook

The controller is not on the event path, so a single replica is often enough; leader election is on by default (`cmd/commands/controller.go`), so running two replicas gives a hot standby. Liveness and readiness probes are `/healthz` and `/readyz` on port 8081 (`ControllerHealthPort`). The webhook is discussed below; its failure policy makes it fail open.

### Placement and disruption

`docs/dr_ha_recommendations.md` recommends, for every component: anti-affinity (by `kubernetes.io/hostname`, or `topology.kubernetes.io/zone` for zone spreading), pod priority (`priorityClassName` or `priority`) to reduce evictions, and a PodDisruptionBudget for the bus. For EventSources and Sensors these are set through `spec.template.affinity`, `nodeSelector`, `tolerations`, `priorityClassName` and `priority`. The generated pods carry stable labels (`controller=sensor-controller` and `sensor-name=<name>`, `controller=eventsource-controller` and `eventsource-name=<name>`, `controller=eventbus-controller` and `eventbus-name=<name>`), which is what anti-affinity rules and PodDisruptionBudgets select on.

## State, and what each failure loses

### Where state lives

| State | Where | Recreated automatically? |
|---|---|---|
| EventBus, EventSource and Sensor specs | Kubernetes objects (and Git, if managed by Argo CD) | From Git only |
| Generated Deployments, StatefulSet, Services, ConfigMaps | Kubernetes, owned by the CRs | Yes, by the controller |
| Bus credentials | Secrets generated by the EventBus installer | Yes, regenerated if missing ([[02 - The EventBus]]); every client restarts when they change |
| Events not yet consumed | JetStream stream `default` on the bus pods' volumes, subject to the stream limits | No |
| Durable consumer positions (one per trigger and dependency) | JetStream, on the bus volumes | Recreated empty with `DeliverNew` |
| Half-satisfied trigger conditions | JetStream key-value bucket named after the Sensor | Recreated empty |
| Sensor de-duplication cache | Sensor pod memory, one minute | Lost on every restart |
| Calendar catch-up position | ConfigMap named in `persistence.configMap` | Only if `createIfNotExist` |
| Source-side positions (Kafka offsets, SQS visibility, Pub/Sub subscriptions) | The external system | Owned by the source |
| Webhook secrets, trigger credentials | Secrets you create | From your secret manager |
| Admission webhook certificate | Secret `events-webhook-certs`, generated by the webhook | Yes |

### Failure scenarios

| Failure | Effect on events | What is lost | Recovery |
|---|---|---|---|
| controller-manager down | None while pods run | Nothing; changes wait | Restart; it reconciles every object on start |
| Webhook down | None | Nothing; admission falls back to allow (`Ignore`), so invalid specs reach the controller | Restart; status conditions still report errors |
| One active-active EventSource replica down | Others serve | Requests in flight on that pod; senders that retry resend them | Automatic |
| Active-passive EventSource leader down | Source paused until a standby wins | Calendar schedules in the gap (without catch-up); nothing for sources that resume from their own position | Automatic election |
| All EventSource pods down | Webhook senders get connection errors | Whatever senders do not retry | Senders' redelivery features; idempotent triggers |
| Bus unavailable | EventSources fail to publish and return errors ("failed to record event" for webhooks); Sensors reconnect every 5 s | Events from senders that do not retry; with Raft election over the bus, standby takeover is also affected | Restore the bus; check `argo_events_events_sent_failed_total` |
| Bus pod loses its volume (or no persistence) | Stream, consumers and key-value buckets on that pod gone; with a 3-replica stream the others may still hold them | Everything only that pod held; with no persistence and a full restart, all unconsumed events, all consumer positions, all half-satisfied conditions | Sensors recreate consumers with `DeliverNew` and start from new events |
| Sensor leader down | Standby takes over, or the pod restarts | With `atLeastOnce: true`, nothing (unacknowledged work is redelivered); with `false`, triggers acknowledged but still running | Automatic; prefer `atLeastOnce` for important triggers |
| Sensor spec edited | Pods restart (every spec change changes the Deployment hash) | Changed dependencies and triggers get fresh consumers with `DeliverNew`: events in the gap are not delivered to them, and their saved conditions are purged | Edit in quiet periods; resend if needed |
| Cluster lost | Everything stops | All bus state, unless you restore volumes | Re-create from Git, cut DNS over, replay from sources |

### Backup and recovery strategy

The JetStream state is short-lived by design (stream limits, `DeliverNew` for new consumers), and restoring an old volume snapshot would bring back a mixture of stale events and stale consumer positions. A realistic plan treats Git and the external sources as the durable record and the bus as a buffer:

1. **Everything declarative in Git, applied by Argo CD:** EventBus, EventSources, Sensors, service accounts, RBAC, NetworkPolicies, PodDisruptionBudgets, monitoring ([[01 - Declarative Setup and Self-Management]] shows the pattern for Argo CD itself).
2. **Secrets from a secret manager** (webhook tokens, trigger credentials), never only in the cluster. Bus credentials can be regenerated.
3. **Persistence and three replicas for the bus** so a single pod or node loss is not a data loss ([[02 - The EventBus]]).
4. **Replayable sources:** Git servers can redeliver webhooks, queues keep messages until acknowledged, calendar sources can catch up. Know, for each source, how to replay the last hours.
5. **Idempotent triggers** (deterministic Workflow names, idempotent steps), so a replay after recovery does not duplicate work ([[05 - Triggers and Trigger Conditions]]).
6. **A restore drill:** recreate the namespace from Git in a scratch cluster, confirm the bus becomes ready, the Sensors subscribe ("Subscribing to subject ..."), and a replayed event fires exactly one action.

## Upgrades

- **One image for everything.** `docs/releases.md`: image versions of the EventSource, Sensor, controller and `events-webhook` "should be the same". The controller enforces it in practice: it puts the image from its `ARGO_EVENTS_IMAGE` environment variable into every EventSource and Sensor Deployment it builds.
- **Upgrading the controller restarts every EventSource and Sensor.** The controller records a hash of the whole generated Deployment in the `resource-spec-hash` annotation (`SetObjectMeta` in `pkg/reconciler/common/util.go`, using `GetObjectHash` over the object) and updates the Deployment when it differs. A new `ARGO_EVENTS_IMAGE` changes every hash, and on start the controller reconciles every object, so all EventSource and Sensor Deployments roll at once. Schedule controller upgrades like a maintenance window: active-active EventSources ride through, active-passive ones and Sensors fail over or restart, and JetStream consumers resume where they stopped.
- **CRDs are cluster-scoped.** Both `install.yaml` and `namespace-install.yaml` contain the three CRDs, so every Argo Events controller in a cluster, namespaced or not, shares them. Upgrade all controllers in a cluster together.
- **Supported versions.** `docs/releases.md`: "We maintain release branches for the most recent two minor releases", and breaking changes or CVE fixes are documented in the release notes. Stay on a supported minor and track the advisory list ([[06 - Argo Events Security and Service Accounts]]).
- **Helm.** The installation doc and the FAQ warn that the community Helm chart "can be out of sync with latest release version"; pin the image explicitly if you use it.
- **Bus versions.** Changing the JetStream version in the EventBus rolls the bus StatefulSet; available versions come from `argo-events-controller-config` ([[02 - The EventBus]]).

## Metrics and alerting

### What each pod exports

Every EventSource and Sensor pod serves Prometheus metrics on the container port named `metrics`, 7777, path `/metrics` (`Metrics.Run` in `pkg/metrics/metrics.go`). All series carry a constant label `namespace`. The metrics doc labels the feature Alpha.

| Metric | Type | Labels | Exported by | Meaning |
|---|---|---|---|---|
| `argo_events_event_service_running_total` | Gauge | `eventsource_name` | EventSource | Configured events actively running (despite the `_total` suffix, a gauge) |
| `argo_events_events_sent_total` | Counter | `eventsource_name`, `event_name` | EventSource | Events published to the bus |
| `argo_events_events_sent_failed_total` | Counter | `eventsource_name`, `event_name` | EventSource | Publishes that failed |
| `argo_events_events_processing_failed_total` | Counter | `eventsource_name`, `event_name` | EventSource | Events that failed for any reason, including publishing |
| `argo_events_event_processing_duration_milliseconds` | Summary | `eventsource_name`, `event_name` | EventSource | From receiving the event to sending it to the bus |
| `argo_events_action_triggered_total` | Counter | `sensor_name`, `trigger_name` | Sensor | Successful trigger executions |
| `argo_events_action_failed_total` | Counter | `sensor_name`, `trigger_name` | Sensor | Failed executions, each attempt |
| `argo_events_action_retries_failed_total` | Counter | `sensor_name`, `trigger_name` | Sensor | Final failures after retries; the doc notes it "is also incremented if no `retryStrategy` is specified" |
| `argo_events_action_duration_milliseconds` | Summary | `sensor_name`, `trigger_name` | Sensor | Trigger execution time |
| `build_info` | Gauge | `version`, `goversion`, `goarch`, `commit` | Both | Constant 1; note it has no `argo_events_` prefix |

The two duration metrics are Summaries without configured quantiles, so they expose only `_sum` and `_count`: use `rate(..._sum[5m]) / rate(..._count[5m])` for an average and do not expect percentiles. There is no metric for events discarded by Sensor filters ([[04 - Sensors, Dependencies and Filters]]) and none for bus lag; the bus has its own exporter on its metrics port ([[02 - The EventBus]]).

The metrics doc's golden signals map latency to the two duration metrics, traffic to `events_sent_total` and `action_triggered_total`, errors to the four failure counters, and saturation to `event_service_running_total` plus CPU and memory.

### The controller's metrics

The controller-manager serves controller-runtime's metrics on `--metrics-port` (default 7777, `ControllerMetricsPort`). The metrics doc's scrape example for "Controller Metrics" selects pods with the label `app in (eventsource-controller,sensor-controller,eventbus-controller)`. Those are the three Deployments from before v1.7 (`docs/managed-namespace.md` describes the change); at v1.9.11 the single Deployment's pods carry `app: controller-manager` (`manifests/install.yaml`), so that example matches nothing. Select `app=controller-manager` instead.

### Alerts worth having

```yaml
# not-validated: Prometheus Operator objects, not Argo resources
apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata:
  name: argo-events-pods
  namespace: team-a
spec:
  selector:
    matchExpressions:
      - key: controller
        operator: In
        values: ["eventsource-controller", "sensor-controller"]
  podMetricsEndpoints:
    - port: metrics
      path: /metrics
---
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: argo-events
  namespace: team-a
spec:
  groups:
    - name: argo-events
      rules:
        - alert: ArgoEventsPublishFailing
          expr: sum by (namespace, eventsource_name) (rate(argo_events_events_sent_failed_total[5m])) > 0
          for: 5m
        - alert: ArgoEventsTriggerGaveUp
          expr: sum by (namespace, sensor_name, trigger_name) (increase(argo_events_action_retries_failed_total[15m])) > 0
        - alert: ArgoEventsEventSourceNotRunning
          expr: sum by (namespace, eventsource_name) (argo_events_event_service_running_total) == 0
          for: 10m
        - alert: ArgoEventsSensorSilent
          expr: |
            sum by (namespace) (increase(argo_events_events_sent_total[1h])) > 0
            unless sum by (namespace) (increase(argo_events_action_triggered_total[1h])) > 0
          for: 1h
```

The last rule catches the quietest failure: events arrive, but no Sensor in the namespace acts on any of them (a dead trigger, a filter that rejects everything, a broken condition). Tune it per pipeline. Also watch the Kubernetes signals that Argo Events does not export itself: Sensor and EventSource Deployments with fewer available replicas than desired, restart counts, and Pod Security Admission rejections ([[06 - Argo Events Security and Service Accounts]]).

## Namespaced installation

The default `install.yaml` runs one controller that watches every namespace, bound to a ClusterRole. `namespace-install.yaml` runs the controller with `--namespaced` and a Role in its own namespace. `docs/managed-namespace.md`: "In namespace scope installation, you must run `controller-manager` deployment with `--namespaced`. If you would like to have the controller watching a separate namespace, add `--managed-namespace` as well."

From the code (`pkg/reconciler/cmd/start.go` and `cmd/commands/controller.go`):

- `--managed-namespace` defaults to the `NAMESPACE` environment variable, else `argo-events`, and names exactly **one** namespace: the manager's cache is configured with that single namespace (`DefaultNamespaces`). For several tenant namespaces, run one namespaced controller per namespace.
- The controller's service account needs the Role from `namespace-install.yaml` in the managed namespace. If the controller runs in `argo-events` but manages `team-a`, bind the Role in `team-a`.
- The CRDs are still cluster-wide, so all controllers must run the same version.
- The gain is security: a namespaced controller's Secret access is limited to its namespace, instead of the cluster-wide Secret access of `argo-events-role` ([[06 - Argo Events Security and Service Accounts]]).

## The validating admission webhook

`docs/validating-admission-webhook.md` labels the webhook Alpha (available since v1.3). It is installed with `manifests/install-validating-webhook.yaml`: a Deployment `events-webhook` (1 replica, args `webhook-service`, port 443), a Service, and the service account `argo-events-webhook-sa` with its ClusterRole. The doc lists two benefits: errors appear "at the time applying the faulty spec", and updates can be checked for immutable fields, which "cannot be done in the controller reconciliation".

How it works at v1.9.11 (`pkg/webhook/webhook.go`, `pkg/webhook/cmd/start.go`):

- **It registers itself.** On start, the webhook generates a self-signed serving certificate for `events-webhook.<namespace>.svc`, stores it in the Secret `events-webhook-certs` (owned by its Deployment), and creates or updates a `ValidatingWebhookConfiguration` named `webhook.argo-events.argoproj.io`, owned by the ClusterRole `argo-events-webhook`. That is why its ClusterRole can write Secrets and ValidatingWebhookConfigurations. The configuration is not in the install manifest; deleting the webhook's Deployment leaves it until the ClusterRole is deleted.
- **Rules.** `CREATE`, `UPDATE` and `DELETE` on `eventbus`, `eventsources` and `sensors` in `argoproj.io/v1alpha1`, side effects `None`.
- **Failure policy `Ignore`.** `register` sets `admissionregistrationv1.Ignore`, so when the webhook is down or slow the API server admits the request. The webhook is a convenience for early feedback, never a security control.
- **What it checks.** The same functions as the controller: `ValidateEventBus`, `ValidateEventSource`, `ValidateSensor` (the Sensor validator first fetches the EventBus). Updates are re-validated only when `metadata.generation` changed. On EventBus updates it also rejects changes to immutable fields, such as "\"spec.nats.native.auth\" is immutable, can not be updated". It does not catch unknown or misspelled fields, because the objects are decoded into Go structs first ([[01 - Event-Driven Architecture with Argo Events]]), and it does not inspect pod templates.

For CI, `argo-events lint` runs the same validation offline (`docs/lint.md`). For Sensors it validates against a placeholder JetStream bus (`cmd/commands/lint.go`), so bus-specific checks such as the NATS Streaming duplicate-dependency rule are not applied.

## Example

Ravi's production profile for team A's deploy gate: a Sensor with a standby on another node, a disruption budget, election tunables and priority; the bus PodDisruptionBudget from the DR recommendations; and the namespaced controller arguments for a tenant that gets its own controller.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: deploy-gate
  namespace: team-a
  annotations:
    events.argoproj.io/leader-election: k8s
spec:
  replicas: 2
  revisionHistoryLimit: 3
  template:
    serviceAccountName: deploy-gate-submitter
    priorityClassName: argo-events-critical
    affinity:
      podAntiAffinity:
        requiredDuringSchedulingIgnoredDuringExecution:
          - labelSelector:
              matchLabels:
                controller: sensor-controller
                sensor-name: deploy-gate
            topologyKey: kubernetes.io/hostname
    container:
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          memory: 256Mi
      env:
        - name: LEADER_ELECTION_LEASE_DURATION
          value: 15s
        - name: LEADER_ELECTION_RENEW_DEADLINE
          value: 10s
        - name: LEADER_ELECTION_RETRY_PERIOD
          value: 2s
  dependencies:
    - name: push
      eventSourceName: git-push
      eventName: push
  triggers:
    - template:
        name: deploy
        argoWorkflow:
          operation: submit
          source:
            resource:
              apiVersion: argoproj.io/v1alpha1
              kind: Workflow
              metadata:
                generateName: deploy-
              spec:
                workflowTemplateRef:
                  name: deploy
      atLeastOnce: true
      retryStrategy:
        steps: 3
        duration: "5s"
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: deploy-gate-sensor
  namespace: team-a
spec:
  minAvailable: 1
  selector:
    matchLabels:
      controller: sensor-controller
      sensor-name: deploy-gate
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: eventbus-default-pdb
  namespace: team-a
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      controller: eventbus-controller
      eventbus-name: default
```

And the controller container arguments for a namespaced controller in `argo-events-team-a` that manages `team-a`:

```yaml
# not-validated: fragment of the controller-manager Deployment
args:
  - controller
  - --namespaced
  - --managed-namespace
  - team-a
```

What each piece buys:

- **Two replicas with required anti-affinity** put the standby on another node, so a node drain moves leadership instead of stopping the Sensor. The PodDisruptionBudget keeps one pod during voluntary disruptions.
- **The Lease election** with a 15-second lease trades a slower failover for tolerance of short API-server hiccups; the defaults (5 s, 2 s, 1 s) fail over faster but are more sensitive. The service account needs the Lease verbs ([[06 - Argo Events Security and Service Accounts]]).
- **`atLeastOnce: true`** makes a failover lose no acknowledged work, and makes the retries real.
- **The priority class** (created separately) lowers the chance of the Sensor being preempted.
- **The bus PodDisruptionBudget** is the one from `docs/dr_ha_recommendations.md`, for a 3-replica bus.

> [!info] Built from
> `argo-events` `docs/dr_ha_recommendations.md`, `docs/sensors/ha.md`, `docs/eventsources/ha.md`, `docs/managed-namespace.md` and `docs/metrics.md` at v1.9.11, with the election environment variables from `pkg/shared/leaderelection/leaderelection.go` and `pkg/apis/events/v1alpha1/const.go`; the Sensor checked against `api/jsonschema/schema.json` at v1.9.11. The PodDisruptionBudgets are standard `policy/v1` objects.

## Under the hood

The operational code paths at v1.9.11, in the order they run.

1. **`cmd/commands/controller.go`, `NewControllerCommand`.** Flags `--namespaced` (false), `--managed-namespace` (`NAMESPACE` or `argo-events`), `--leader-election` (true), `--metrics-port` (7777), `--health-port` (8081), `--kloglevel` (0).
2. **`pkg/reconciler/cmd/start.go`, `Start`.** Builds the controller-runtime manager with the metrics server on the metrics port and health probes on the health port; restricts the cache to the managed namespace when namespaced; enables leader election with ID `argo-events-controller`. On start, the informers list every object, so every EventBus, EventSource and Sensor is reconciled once.
3. **`pkg/reconciler/common/util.go`, `SetObjectMeta`.** Sets the owner reference and the `resource-spec-hash` annotation from `GetObjectHash`, a hash of the whole generated object. The resource builders update an existing Deployment only when the hash differs; this is what makes image upgrades and bus-config changes roll every pod.
4. **`pkg/shared/leaderelection/leaderelection.go`, `NewElector`.** Chooses the Kubernetes Lease elector for a Kafka bus or `LEADER_ELECTION=k8s`, otherwise a graft (Raft over NATS) elector sized by the replica count. `kubernetesElector.RunOrDie` uses `leaderelection.RunOrDie` with `ReleaseOnCancel` and the three duration environment variables.
5. **`pkg/sensors/listener.go`, `SensorContext.Start`, and `pkg/eventsources/eventing.go`, `EventSourceAdaptor.Start`.** Run the election (Sensors always except on Kafka; EventSources only for types in `RecreateStrategyEventSources`) and start consuming in `OnStartedLeading`; `OnStoppedLeading` exits the process.
6. **`pkg/metrics/metrics.go`, `Metrics.Run`.** Registers the Go collector, the Argo Events collector and `build_info` in a private registry and serves `/metrics` on the given address (`:7777` in EventSource and Sensor pods).
7. **`pkg/webhook/cmd/start.go` and `pkg/webhook/webhook.go`.** Read `NAMESPACE` and `PORT` (default 443); generate or load the certificate in `events-webhook-certs`; `register` creates the `ValidatingWebhookConfiguration` with failure policy `Ignore`; the handlers dispatch to `pkg/webhook/validator` for the three kinds.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Every Sensor and EventSource restarted at the same time | Controller upgrade (new `ARGO_EVENTS_IMAGE`) or a bus config change altered every Deployment hash; or the bus credentials changed | Expected; schedule upgrades, give important Sensors standbys |
| Two Sensor replicas but events stop for tens of seconds on node drain | Both replicas on the same node, or no PodDisruptionBudget | Required anti-affinity, PodDisruptionBudget |
| Sensor replicas flap leadership | Lease durations too short for the API server's latency, or bus connectivity issues under Raft election | Raise `LEADER_ELECTION_*` durations, or fix bus connectivity |
| Scaling the Sensor Deployment by hand had no lasting effect or caused odd behaviour | The controller owns the Deployment; the Raft election is sized by `spec.replicas` | Change `spec.replicas` |
| After a bus restart without persistence, a waiting `A && B` condition never fires | Key-value bucket and consumers lost | Persistence and 3 replicas; resend events |
| Calendar events missing after an EventSource outage | No catch-up persistence | Configure `persistence.catchup` and a ConfigMap, with a service account allowed to use it |
| Invalid Sensors are accepted even though the webhook is installed | Webhook down or slow, failure policy `Ignore`; or the error is an unknown field the validator never sees | Check the webhook pod; lint in CI; read status conditions |
| `ValidatingWebhookConfiguration` remains after removing the webhook Deployment | It is owned by the ClusterRole, not the Deployment | Delete it, or delete the ClusterRole |
| Prometheus shows no controller metrics with the docs' scrape config | The doc selects pre-v1.7 labels | Select `app=controller-manager`, port 7777 |
| Percentile panels for trigger latency are empty | The duration metrics are Summaries without quantiles | Use `_sum / _count` averages |
| A namespaced controller ignores objects in a second namespace | `--managed-namespace` takes exactly one namespace | One namespaced controller per namespace |
| Events arrive but nothing acts on them, and no metric moves except `events_sent_total` | Dead trigger, over-strict filter, or broken condition | The "Sensor silent" alert; [[04 - Sensors, Dependencies and Filters]] and [[05 - Triggers and Trigger Conditions]] debugging |

## Debugging

- **Overview.** `kubectl get eventbus,eventsources,sensors -A` and, per object, the conditions (`Configured`, `Deployed` for buses; `SourcesProvided`, `Deployed` for EventSources; `DependenciesProvided`, `TriggersProvided`, `Deployed` for Sensors).
- **Pods per component.** `kubectl -n team-a get pods -l controller=sensor-controller -o wide` shows where replicas run; repeat with `eventsource-controller` and `eventbus-controller`.
- **Who leads.** For the Lease election, `kubectl -n team-a get lease sensor-deploy-gate -o jsonpath='{.spec.holderIdentity}'`; for the Raft election, the leader is the replica that logged "Sensor started." (the others wait without subscribing).
- **Controller.** `kubectl -n argo-events logs deploy/controller-manager` for "deployment is created", "deployment is updated" and validation errors; `kubectl -n argo-events get lease argo-events-controller` for its own election; probes on `:8081/healthz` and `:8081/readyz`.
- **Webhook.** `kubectl get validatingwebhookconfiguration webhook.argo-events.argoproj.io -o yaml` shows the rules, the service and `failurePolicy: Ignore`; `kubectl -n argo-events logs deploy/events-webhook` shows "Webhook already exists" and "Updating webhook" on restarts.
- **Metrics by hand.** `kubectl -n team-a port-forward deploy/<sensor-deployment> 7777` and `curl -s localhost:7777/metrics | grep argo_events_`.
- **Versions.** `curl -s localhost:7777/metrics | grep build_info`, and the image of every generated Deployment: `kubectl get deploy -A -l 'controller in (eventsource-controller,sensor-controller)' -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.spec.template.spec.containers[0].image}{"\n"}{end}'`.
- **Verbose logging.** `LOG_LEVEL=debug` in `spec.template.container.env` of the EventSource or Sensor; for the controller, set `LOG_LEVEL` on its Deployment and `--kloglevel` for client-go logging.

## When to use which setup

| Need | Choose | Why |
|---|---|---|
| Survive a node loss without missing webhook events | Active-active EventSource with 2+ replicas spread across nodes behind a Service | Every replica serves; senders retry failed requests |
| Survive a node loss for a polling or scheduled source | Active-passive EventSource with 2 replicas, plus catch-up for calendars | Election avoids duplicate consumers; catch-up fills gaps |
| Survive a node loss for a Sensor | `replicas: 2`, required anti-affinity, PodDisruptionBudget, `atLeastOnce: true` on important triggers | One standby takes over; unacknowledged work is redelivered |
| Scale Sensor throughput | Kafka EventBus | Only Kafka spreads a Sensor's work across replicas |
| Elections without depending on the bus | `events.argoproj.io/leader-election: k8s` with Lease RBAC | Election through the Kubernetes API |
| Limit the controller's blast radius | Namespaced install per tenant | Secret access limited to one namespace |
| Early feedback on invalid specs | Validating webhook (Alpha) plus `argo-events lint` in CI | Both run the controller's validation; neither is a security control |
| Recover from a lost cluster | Git for every object, a secret manager for credentials, replayable sources, idempotent triggers | Bus state is a buffer, not a record |
| Know that pipelines work end to end | Alerts on publish failures, final trigger failures, stopped EventSources and silent Sensors | Argo Events does not export filter or lag metrics |

## Sources

- `argo-events` `docs/dr_ha_recommendations.md`, `docs/sensors/ha.md`, `docs/eventsources/ha.md`, `docs/eventsources/webhook-health-check.md`, `docs/eventsources/calendar-catch-up.md` at v1.9.11
- `argo-events` `docs/managed-namespace.md`, `docs/metrics.md`, `docs/validating-admission-webhook.md`, `docs/lint.md`, `docs/releases.md`, `docs/installation.md`, `docs/FAQ.md` at v1.9.11
- `argo-events` `manifests/install.yaml`, `manifests/namespace-install.yaml`, `manifests/install-validating-webhook.yaml` at v1.9.11
- `argo-events` `cmd/commands/controller.go` (`NewControllerCommand`), `cmd/commands/lint.go` at v1.9.11
- `argo-events` `pkg/reconciler/cmd/start.go` (`Start`), `pkg/reconciler/common/util.go` (`SetObjectMeta`), `pkg/shared/util/util.go` (`GetObjectHash`) at v1.9.11
- `argo-events` `pkg/shared/leaderelection/leaderelection.go` (`NewElector`, `kubernetesElector.RunOrDie`, `natsEventBusElector.RunOrDie`), `pkg/apis/events/v1alpha1/const.go` (`EnvVarLeaderElection*`, `RecreateStrategyEventSources`, `ControllerMetricsPort`, `ControllerHealthPort`) at v1.9.11
- `argo-events` `pkg/sensors/listener.go` (`SensorContext.Start`), `pkg/eventsources/eventing.go` (`EventSourceAdaptor.Start`) at v1.9.11
- `argo-events` `pkg/metrics/metrics.go` (`NewMetrics`, `Run`, `buildInfo`) at v1.9.11
- `argo-events` `pkg/webhook/webhook.go` (`register`), `pkg/webhook/cmd/start.go` (`Start`), `pkg/webhook/validator/sensor.go` at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/eventsource_types.go` (`EventPersistence`, `CatchupConfiguration`, `ConfigMapPersistence`) at v1.9.11
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)

## Key takeaways

- The controller and the webhook are on the control path only; events flow through EventSource pods, the bus and the active Sensor without them.
- Webhook-style EventSources are active-active; everything else, including every Sensor on NATS or JetStream, is active-passive behind leader election. Only a Kafka bus scales a Sensor horizontally.
- Elections use Raft over the bus by default, or a Kubernetes Lease with the `k8s` annotation (defaults 5 s, 2 s, 1 s, tunable by environment variables). Scale through `spec.replicas`, never the Deployment.
- Bus state (unconsumed events, consumer positions, half-satisfied conditions) is a buffer: protect it with persistence and replicas, but plan recovery around Git, a secret manager, replayable sources and idempotent triggers.
- A controller upgrade changes every generated Deployment's hash and restarts every EventSource and Sensor; keep all images on one version and upgrade all controllers together, since CRDs are shared.
- Export and alert on publish failures, final trigger failures, stopped EventSources and silent Sensors; duration metrics are Summaries without quantiles, and the docs' controller scrape config uses pre-v1.7 labels.
- The namespaced controller manages exactly one namespace; the Alpha webhook fails open (`Ignore`) and is not a security control.

## Common misconceptions

- **"If the controller is down, events are lost."** Events keep flowing; only changes wait.
- **"Three Sensor replicas process three times as many events."** On NATS and JetStream, one leader processes; the others wait.
- **"The bus is our event archive."** It is a buffer with limits; new consumers start at new events.
- **"The validating webhook guarantees only valid specs reach the cluster."** Its failure policy is `Ignore`, and it cannot see unknown fields.
- **"Upgrading the controller is invisible to running pipelines."** It rolls every EventSource and Sensor Deployment.
- **"`--managed-namespace` takes a list."** It takes one namespace.

## Self-check questions

1. Which Argo Events components must be up for a webhook event to start a Workflow, and which can be down?
2. A Kafka EventSource and a webhook EventSource both have `replicas: 3`. How many pods consume or serve in each case, and why?
3. What happens to an unacknowledged JetStream message when the Sensor leader is killed mid-trigger, with `atLeastOnce: true` and with `false`?
4. Why does upgrading the controller restart every Sensor pod, and what should you do before it?
5. A team wants percentile latency for trigger execution. What can the Sensor metrics give them?
6. The webhook pod is crash-looping. Can users still create invalid Sensors? What tells them?
7. One namespaced controller should manage `team-a` and `team-b`. What do you deploy?

> [!success]- Answers
> 1. Up: the EventSource pod(s), the EventBus, the leading Sensor pod, and the Kubernetes API (for the trigger). The controller-manager and the admission webhook can be down.
> 2. Kafka is active-passive: one leader consumes, two stand by. Webhook is active-active: all three serve requests behind the Service. `EventSourceAdaptor.Start` runs leader election only for types in `RecreateStrategyEventSources`, which contains `KafkaEvent` but no webhook-style type. (SQS, by contrast, is not in that list and the HA doc lists it as active-active: all replicas poll the queue.)
> 3. With `atLeastOnce: true` the message is not acknowledged until the trigger finishes, so JetStream redelivers it to the next leader and the trigger runs again (idempotency matters). With `false` the message was acknowledged before the trigger ran in a goroutine, so the action is lost if it had not completed.
> 4. The controller hashes the whole generated Deployment, which includes the image from `ARGO_EVENTS_IMAGE`; the new image changes every hash, and the controller reconciles every object on start. Before upgrading: schedule a window, make sure important Sensors have standbys and `atLeastOnce`, and confirm the bus is healthy.
> 5. Only averages: `argo_events_action_duration_milliseconds` is a Summary without quantiles, exposing `_sum` and `_count`. Percentiles need tracing or timing in the triggered system.
> 6. Yes. The failure policy is `Ignore`, so the API server admits the request. The controller still validates, so the Sensor's `DependenciesProvided` or `TriggersProvided` condition becomes false with the error message.
> 7. Two namespaced controllers, one with `--managed-namespace team-a` and one with `--managed-namespace team-b`, each with the Role bound in its namespace, running the same version because the CRDs are shared. A single controller can watch only one namespace in namespaced mode.

## Exercises

1. Read `RecreateStrategyEventSources` in `pkg/apis/events/v1alpha1/const.go` at v1.9.11 and compare it with the Active-Active and Active-Passive lists in `docs/eventsources/ha.md`. List every type where the doc and the code disagree, and decide which one to trust.
2. Write a disaster-recovery runbook for one namespace: the order in which to restore objects, the checks after each step, and how to replay the last six hours of events from each source type you use.
3. Design alerts for a Sensor with `conditions: "push && scan"` that should fire at least once a day. Which metric shows that it is waiting rather than broken, and what extra signal would you need?
4. Read `register` in `pkg/webhook/webhook.go`. Explain what changes if you edit the `ValidatingWebhookConfiguration` by hand to `failurePolicy: Fail`, and what the webhook does on its next restart.
5. Plan a controller upgrade from one minor version to the next for a cluster with 40 Sensors. Estimate the restart wave, decide which Sensors need standbys first, and write the verification steps.

## What changed in your mental model?

Before: Argo Events is one controller that either works or does not, and its bus stores events safely. After: it is a control plane that only matters for changes, plus a data plane of EventSource, bus and Sensor pods that fail over independently with different strategies, and whose state is a short-lived buffer. Reliability comes from replicas placed apart, elections tuned to the environment, `atLeastOnce` on triggers that matter, alerts on the few signals the pods export, and a recovery plan built on Git, replayable sources and idempotent actions rather than on restoring the bus.

## Can you explain this to a teammate?

A teammate asks why the deploy gate missed events during last week's controller upgrade even though "the bus is persistent". In two minutes, explain that the upgrade restarted every Sensor (hash change), that a Sensor without a standby or `atLeastOnce` can lose work it had already acknowledged, that edited dependencies start from new events, and what you would change: standbys with anti-affinity, `atLeastOnce`, idempotent triggers and an upgrade window.

## Red-team this design

> Ravi's "HA" plan: the controller runs 3 replicas; the webhook is installed "so bad specs can never reach the cluster"; every Sensor has `replicas: 3` "for throughput" on a JetStream bus without persistence "because the bus is replicated"; Sensor Deployments are scaled with an HPA on CPU; monitoring uses the metrics doc's scrape configs verbatim; backups are nightly volume snapshots of the bus; upgrades are applied by Argo CD automatically whenever a new Argo Events release appears.

What can go wrong?

> [!success]- Discussion
> - **Three controller replicas:** harmless but beside the point; the controller is not on the event path, while Sensors and the bus are.
> - **Webhook as a gate:** its failure policy is `Ignore` and it cannot see unknown fields; bad specs reach the cluster whenever it is down. Lint in CI and review in Git.
> - **`replicas: 3` for throughput:** on JetStream two replicas idle behind the election. And an HPA scales the Deployment directly, which the docs forbid and which mismatches the Raft cluster size with `spec.replicas`.
> - **No bus persistence:** a full bus restart loses every unconsumed event, every consumer position and every half-satisfied condition. Use persistence and three replicas.
> - **Docs' scrape configs:** the controller example selects pre-v1.7 labels and matches nothing; the pod example needs checking against the real labels.
> - **Bus snapshots as backup:** restoring mixes stale events and positions; recovery should rely on Git, replayable sources and idempotent triggers.
> - **Automatic upgrades:** every upgrade restarts every EventSource and Sensor at once, CRDs are shared across controllers, and release notes may contain breaking changes. Upgrade deliberately in a window.

## Common interview and system-design question

*"How do you make an event-driven automation platform on Kubernetes highly available and recoverable?"* A strong answer separates the control plane from the data plane and puts redundancy where events flow: stateless receivers active-active behind a load balancer, single-consumer adapters and consumers active-passive with leader election, and a replicated, persistent broker. It is honest about state: the broker is a buffer, consumer positions and partial aggregations live there, and a new consumer starts at new events, so recovery rests on declarative configuration in Git, credentials in a secret manager, sources that can replay, and idempotent actions. It adds upgrade discipline (version skew, restart waves), disruption budgets and anti-affinity, and observability on publish failures, final action failures and "events in but no actions out". With Argo Events it names `spec.replicas`, the Raft and Lease elections, the Kafka exception, the JetStream key-value state, the controller's hash-driven rollouts, the metrics and the webhook's `Ignore` policy.

## What to build next

Move on to [[06 Image Updater and Promotion/_landing]] to see how new images flow through environments, then come back to [[06 - End-to-End Delivery with the Argo Projects]] to combine Argo Events, Workflows, Image Updater and Argo CD into one pipeline. Before that, write the alert rules above for one of your namespaces and run a restore drill in a scratch cluster.

**Next:** [[06 Image Updater and Promotion/_landing]]
