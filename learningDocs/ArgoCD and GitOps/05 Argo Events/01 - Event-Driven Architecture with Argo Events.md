#argocd #events #manifests #troubleshooting

# Event-driven architecture with Argo Events

> [!abstract] What you will learn
> - Why event-driven automation is a different problem from GitOps reconciliation and from pipelines, and where Argo Events sits between the two.
> - The four building blocks (EventSource, EventBus, Sensor, trigger), the CloudEvent envelope that flows between them, and how `eventSourceName` and `eventName` identify an event.
> - What actually runs in the cluster: one controller-manager with three controllers, plus a Deployment per EventSource and Sensor and a StatefulSet per native EventBus.
> - Why the Argo Events CRDs accept almost anything at admission, and where validation really happens (controller status conditions, the optional admission webhook, `argo-events lint`).
> - How an event travels from an HTTP request to a running Workflow, traced through the source at v1.9.11, from `controllercmd.Start` to `EventSourceAdaptor.run`.
> - How Argo Events fits with Argo CD and Argo Workflows, and when to choose something else.

## The problem

Asha's team runs its services with Argo CD and its CI with Argo Workflows. The CI pipeline is a WorkflowTemplate ([[06 - WorkflowTemplates and CronWorkflows]]), and today someone starts it by hand with `argo submit --from`. The team wants it to start by itself: when a commit lands on `git.example.com`, when a file arrives in an object-storage bucket, when a message appears on a Kafka topic, or at 02:00 every night.

Argo CD does not help here. Its webhook endpoint only tells the controller to refresh Applications sooner ([[12 - Reconciliation Timing and Webhooks]]); it cannot start a pipeline. A reconciler is built to drive the cluster towards a desired state ([[02 - Desired State and Reconciliation Loops]]), and "a commit arrived" is not a desired state, it is something that happened. Argo Workflows can run the pipeline, but it does not listen to Git servers, buckets or queues; the Argo Server's own events endpoint accepts only authenticated JSON posts aimed at WorkflowTemplates.

The usual answer is glue code: a small service per source that receives a webhook or polls a queue, parses the payload and calls the Kubernetes API. Every team writes its own, each with its own retry logic, credentials and failure modes. Argo Events replaces that glue with declarative resources. Its README describes it as "an event-driven workflow automation framework for Kubernetes" that can "trigger 10 different actions (such as the creation of Kubernetes objects, invoke workflows or serverless workloads) on over 20 different events (such as webhook, S3 drop, cron schedule, messaging queues - e.g. Kafka, GCP PubSub, SNS, SQS)".

## Event-driven vocabulary in one minute

- An **event** is a record that something happened: a push, a file upload, a message. It is immutable and carries data about the occurrence.
- A **producer** emits events; a **consumer** reacts to them. In an event-driven system they do not call each other directly. They share a **broker** (a message transport), so the producer does not need to know who consumes.
- **Delivery guarantees** describe what the transport promises: *at-most-once* (an event may be lost, never duplicated), *at-least-once* (never lost while the transport is healthy, possibly duplicated), and *exactly-once* (neither, which in practice is at-least-once plus de-duplication).
- An action is **idempotent** when running it twice has the same effect as running it once. With at-least-once delivery, idempotent actions are what keep duplicates harmless.
- **CloudEvents** is a Cloud Native Computing Foundation (CNCF) specification for describing event data in a common format: a small set of attributes (`id`, `source`, `type`, `subject`, `time`, `datacontenttype`) wrapped around the payload.

## The four building blocks

The concepts pages at v1.9.11 name the main components: Event Source, Sensor, EventBus and Trigger.

```mermaid
flowchart LR
    subgraph EXT["Outside the namespace"]
        GIT["git.example.com webhook"]
        S3["Bucket notification"]
        K["Kafka topic"]
        CAL["Clock (calendar)"]
    end
    subgraph NS["Namespace argo-events"]
        ES["EventSource pod(s)"]
        EB["EventBus (JetStream StatefulSet)"]
        SE["Sensor pod(s)"]
    end
    subgraph OUT["Actions"]
        WF["Argo Workflow"]
        K8S["Any Kubernetes object"]
        HTTP["HTTP endpoint, Slack, Kafka, Lambda"]
    end
    GIT --> ES
    S3 --> ES
    K --> ES
    CAL --> ES
    ES -->|"CloudEvent per occurrence"| EB
    EB -->|"subscribed by dependency"| SE
    SE -->|"trigger"| WF
    SE -->|"trigger"| K8S
    SE -->|"trigger"| HTTP
```

| Building block | What it is | What it does | Covered in |
|---|---|---|---|
| **EventSource** | A namespaced custom resource; the controller runs a Deployment for it | Connects to one or more external systems, turns each occurrence into a CloudEvent and publishes it on the EventBus | [[03 - EventSources and Webhook Authentication]] |
| **EventBus** | A namespaced custom resource; the controller runs a NATS JetStream or NATS Streaming StatefulSet, or points at an existing JetStream or Kafka | The transport between EventSources and Sensors | [[02 - The EventBus]] |
| **Sensor** | A namespaced custom resource; the controller runs a Deployment for it | Subscribes to the events it depends on, filters them, decides when its trigger conditions are met, and executes triggers | [[04 - Sensors, Dependencies and Filters]] |
| **Trigger** | Part of a Sensor's spec, not a resource of its own | The action: create or patch a Kubernetes object, submit an Argo Workflow, call an HTTP endpoint, send to Kafka, NATS, Slack, AWS Lambda and more | [[05 - Triggers and Trigger Conditions]] |

The EventSource doc lists the source types: AMQP, AWS SNS, AWS SQS, Azure Events Hub, Azure Queue Storage, Bitbucket, Bitbucket Server, Calendar, Emitter, file events, GCP PubSub, a generic gRPC source, GitHub, GitLab, HDFS, Kubernetes resources, Kafka, Minio, NATS, NetApp StorageGRID, MQTT, NSQ, Pulsar, Redis, Slack, Stripe and plain webhooks. The code at v1.9.11 has a few more than that list (`EventSourceType` in `pkg/apis/events/v1alpha1/const.go` also includes Azure Service Bus, Gerrit, Redis Streams, SFTP and Alibaba Cloud MNS).

The decoupling is the point. The EventSource knows how to talk to GitHub but nothing about Workflows. The Sensor knows which Workflow to submit but nothing about GitHub's API. One EventSource can feed many Sensors, and one Sensor can wait for events from many EventSources, including combinations such as "a push and a passing scan" ([[05 - Triggers and Trigger Conditions]]).

### Naming an event: `eventSourceName` and `eventName`

An EventSource can define many events. Each type is a map in the spec, and the map key is the event's name. The naming doc spells it out: `eventSourceName` is "the `name` of the dependent `EventSource` object" and `eventName` is "the map key of a configured event".

```yaml
# not-validated: fragment showing only the naming, the full resource is in the Example
metadata:
  name: git-push            # eventSourceName
spec:
  webhook:
    push:                   # eventName
      port: "12000"
      endpoint: /push
      method: POST
```

A Sensor dependency names both: `eventSourceName: git-push`, `eventName: push`. Two rules follow from the code. Event names must be unique within one EventSource even across different types (`ValidateEventSource` in `pkg/reconciler/eventsource/validate.go` rejects "more than one ... found"), because the pair is the only address a Sensor has. And the pair is all the bus knows: on JetStream the subject is `default.<eventSourceName>.<eventName>`, which is why the next chapter warns against sharing one bus between namespaces.

### The CloudEvent envelope

Every event on the bus is a CloudEvent serialised as JSON. `EventSourceAdaptor.run` in `pkg/eventsources/eventing.go` builds it the same way for every source type, and a source can only override attributes through options:

| CloudEvent attribute | Value set by the adaptor |
|---|---|
| `id` | A new random UUID, hex-encoded, unless the source overrides it with the `WithID` option (the Kafka source does) |
| `type` | The event source type, for example `webhook`, `github`, `calendar` |
| `source` | The EventSource name (`eventSourceName`) |
| `subject` | The event name (`eventName`) |
| `time` | When the adaptor built the event |
| `datacontenttype` | `application/json` |
| data | The source-specific payload. For a webhook: the request headers, the body and the configured `metadata` |

Sensors filter on these attributes ("context") and on the data, and triggers copy values out of them into the resources they create ([[04 - Sensors, Dependencies and Filters]], [[05 - Triggers and Trigger Conditions]]).

> [!warning] Headers travel with the event
> The webhook payload keeps every request header except `Authorization`, which the shared webhook handler replaces with `*** Masked Auth Secret ***` (`startServer` in `pkg/eventsources/common/webhook/webhook.go`). Cookies, signatures and anything else a client sends end up on the bus, in the Sensor, and in whatever the trigger copies them into. Treat event data as untrusted input and copy only the fields you need ([[06 - Argo Events Security and Service Accounts]]).

## What runs in the cluster

```mermaid
flowchart TB
    subgraph CTRL["Namespace argo-events: control plane"]
        CM["Deployment controller-manager (argo-events controller)"]
        CFG["ConfigMap argo-events-controller-config"]
        WH["Optional: validating admission webhook (argo-events webhook-service)"]
    end
    subgraph DATA["Each namespace that uses Argo Events"]
        EBOBJ["EventBus default"] -->|"eventbus-controller"| STS["StatefulSet eventbus-default-js"]
        ESOBJ["EventSource git-push"] -->|"eventsource-controller"| ESD["Deployment git-push-eventsource-xxxxx"]
        ESOBJ -->|"if spec.service is set"| SVC["Service git-push-eventsource-svc"]
        SOBJ["Sensor ci-on-push"] -->|"sensor-controller"| SD["Deployment ci-on-push-sensor-xxxxx"]
    end
    CFG --> CM
    CM --> EBOBJ
    CM --> ESOBJ
    CM --> SOBJ
```

**One binary, several roles.** The image `quay.io/argoproj/argo-events` contains one `argo-events` binary with five subcommands (`cmd/commands/root.go`): `controller`, `eventsource-service`, `sensor-service`, `webhook-service` and `lint`. The controller-manager runs `controller`; every EventSource pod runs `eventsource-service`; every Sensor pod runs `sensor-service`. The managed-namespace doc notes that before v1.7 there were three separate controller Deployments; since v1.7 one `controller-manager` hosts all three controllers.

**The controller-manager.** `install.yaml` deploys a single replica of `controller-manager` with the service account `argo-events-sa`, a liveness probe on `/healthz` and a readiness probe on `/readyz` at port 8081, and the ConfigMap `argo-events-controller-config` mounted at `/etc/argo-events`. That ConfigMap lists the NATS Streaming and JetStream versions the controller can deploy, with their images and the default JetStream settings ([[02 - The EventBus]]). Leader election is on by default (`--leader-election`, lease name `argo-events-controller`).

**Per-object workloads.** For each EventSource the controller creates a Deployment whose name starts with `<name>-eventsource-` and, only if `spec.service` lists ports, a ClusterIP Service named `<name>-eventsource-svc`. For each Sensor it creates a Deployment whose name starts with `<name>-sensor-`. For each native EventBus it creates a StatefulSet, a headless Service, a ConfigMap and Secrets. Nothing else creates pods: EventSources and Sensors are long-running processes, not jobs.

**Scope.** The default install is cluster-wide: the controller watches every namespace, and the EventBus, EventSources and Sensors of a pipeline live together in one namespace, because an EventSource or Sensor only looks for its EventBus in its own namespace. A namespaced install runs the controller with `--namespaced`, and `--managed-namespace` chooses which namespace it watches (default: the `NAMESPACE` environment variable, else `argo-events`).

**Install manifests.** `manifests/install.yaml` (cluster-wide), `manifests/namespace-install.yaml`, and `manifests/install-validating-webhook.yaml`, which adds the validating admission webhook. The webhook doc labels that webhook Alpha (an Argo Events maturity label, separate from Argo CD's feature-maturity list). The Helm chart for Argo Events lives in `argoproj/argo-helm`, and the installation doc warns it "is maintained solely by the community and hence the image version for controllers can go out of sync".

### The CRDs accept almost anything

The three CRDs at v1.9.11 (`manifests/base/crds/`) declare `spec` and `status` as objects with `x-kubernetes-preserve-unknown-fields: true`. The API server therefore checks only that `spec` is an object. A misspelled field such as `authSecrett` or `endpiont` is stored silently, and the controller unmarshals the object into Go structs that simply ignore unknown keys.

That moves validation to three other places, each covered in [[07 - Argo Events HA, DR and Operations]] for day-to-day use:

| Where | When it runs | What it catches |
|---|---|---|
| Controller reconcile | After the object is stored | `ValidateEventBus`, `ValidateEventSource`, `ValidateSensor`; failures show as status conditions (`Configured`, `SourcesProvided`, `DependenciesProvided`, `TriggersProvided`, `Deployed`) and controller log lines |
| Validating admission webhook (Alpha, optional) | At `kubectl apply` | The same validation, plus immutable fields on update, for example "\"spec.nats.native.auth\" is immutable, can not be updated" and "\"spec.jetstream.streamConfig\" is immutable" (`pkg/webhook/validator/eventbus.go`) |
| `argo-events lint PATH...` | In CI, before anything reaches a cluster | The lint doc says it "performs the same validation checks that the Argo Events controllers run" |

None of these catch an unknown field: Go's JSON decoder drops it before validation sees it. A typo in an optional field, such as the `authSecret` that protects a webhook, produces a valid-looking EventSource that simply lacks the protection. Review Argo Events manifests the way you review security configuration.

## The path of one event

```mermaid
sequenceDiagram
    participant G as git.example.com
    participant ES as EventSource pod (webhook route)
    participant A as EventSourceAdaptor
    participant B as EventBus (JetStream)
    participant S as Sensor pod
    participant K as Kubernetes API
    G->>ES: POST /push with headers and JSON body
    ES->>ES: check Authorization if authSecret is set, method, body size
    ES->>A: dispatch(payload of header, body, metadata)
    A->>A: optional EventSource filter (expr)
    A->>A: build CloudEvent (id, type, source, subject, time)
    A->>B: Publish to subject default.git-push.push (retry with backoff)
    B-->>A: stored
    A-->>ES: success
    ES-->>G: 200 success
    B->>S: durable consumer delivers the event
    S->>S: dependency filters, trigger conditions
    S->>K: create Workflow from the trigger template
    S->>B: acknowledge
```

The HTTP response is sent only after the bus accepted the event (`DispatchEvent` waits on a success channel). A sender that retries on non-2xx responses, as most Git servers do, therefore gets at-least-once delivery into the bus. What happens after the bus (filters, conditions, retries, de-duplication) is the Sensor's job and belongs to [[04 - Sensors, Dependencies and Filters]] and [[05 - Triggers and Trigger Conditions]].

## Argo Events in a GitOps platform

Argo Events and GitOps meet in two places.

**Argo Events resources are ordinary manifests.** EventBus, EventSource and Sensor objects belong in Git and are synced by Argo CD like anything else. Argo CD v3.6.3 ships a built-in health check only for `EventBus` (`resource_customizations/argoproj.io/EventBus/health.lua`, which reads the `Deployed` condition); there is no built-in health check for `EventSource` or `Sensor`, so a broken EventSource does not turn its Application Degraded unless you add a custom Lua check ([[09 - Health Assessment and Lua Health Checks]]).

**Triggers create things that are not in Git.** A Sensor that creates a Deployment directly bypasses Git, review and drift detection, which is the push model GitOps tries to retire ([[03 - Push vs Pull Delivery]]). The patterns that keep GitOps intact are:

- The trigger submits a Workflow from a WorkflowTemplate that is itself in Git. The event chooses *when*; Git decides *what*.
- The trigger (or the Workflow it starts) writes a commit, for example an image tag bump, and Argo CD deploys it. The event changes Git, never the cluster directly ([[06 - End-to-End Delivery with the Argo Projects]]).
- The trigger only asks Argo CD to act, for example through an HTTP trigger to the Argo CD API, so the Application stays the source of truth.

## Example

Asha wants every push to `git.example.com` to start the CI WorkflowTemplate `ci-build` in the `argo-events` namespace. Ravi has installed the cluster-wide controller and Argo Workflows (which must watch `argo-events`, as the tutorial prerequisites point out). The webhook token lives in a Secret `git-webhook-token` with key `token`; how to protect the endpoint properly is the subject of [[03 - EventSources and Webhook Authentication]].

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
      volumeSize: 10Gi
---
apiVersion: argoproj.io/v1alpha1
kind: EventSource
metadata:
  name: git-push
  namespace: argo-events
spec:
  template:
    serviceAccountName: git-push-eventsource
  webhook:
    push:
      port: "12000"
      endpoint: /push
      method: POST
      authSecret:
        name: git-webhook-token
        key: token
---
apiVersion: v1
kind: Service
metadata:
  name: git-push-webhook
  namespace: argo-events
spec:
  selector:
    eventsource-name: git-push
  ports:
    - port: 12000
      targetPort: 12000
---
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: ci-on-push
  namespace: argo-events
spec:
  template:
    serviceAccountName: ci-submitter
  dependencies:
    - name: push
      eventSourceName: git-push
      eventName: push
  triggers:
    - template:
        name: run-ci
        argoWorkflow:
          operation: submit
          source:
            resource:
              apiVersion: argoproj.io/v1alpha1
              kind: Workflow
              metadata:
                generateName: ci-build-
              spec:
                workflowTemplateRef:
                  name: ci-build
                arguments:
                  parameters:
                    - name: revision
                      value: unknown
          parameters:
            - src:
                dependencyName: push
                dataKey: body.after
              dest: spec.arguments.parameters.0.value
```

What each piece does:

- The **EventBus** named `default` is found automatically by every EventSource and Sensor in `argo-events` that does not set `eventBusName`. The JetStream version must be one listed in `argo-events-controller-config` (`2.10.29` is listed in `install.yaml` at v1.9.11); [[02 - The EventBus]] explains why not to use `latest`.
- The **EventSource** produces a Deployment `git-push-eventsource-xxxxx` whose pod listens on port 12000 for `POST /push` and `GET /health`. It has no `spec.service`, because the services doc says the generated Service is "**ONLY** for testing purpose"; instead Ravi's own Service selects the pods by the label `eventsource-name: git-push`, and an Ingress (not shown) exposes it.
- The **Sensor** produces a Deployment `ci-on-push-sensor-xxxxx`. Its pod subscribes to `git-push`/`push`, and for every event submits a Workflow that references `ci-build`, copying `body.after` (the pushed commit in GitHub-style push payloads) into the `revision` parameter. The service account `ci-submitter` needs RBAC to create Workflows in the namespace; the example RBAC in the repository (`examples/rbac/sensor-rbac.yaml`) is broader than needed ([[06 - Argo Events Security and Service Accounts]]).

> [!info] Built from
> `argo-events` `examples/event-sources/webhook.yaml`, `examples/sensors/webhook.yaml`, `docs/eventbus/jetstream.md`, `docs/eventsources/services.md` and `docs/eventsources/webhook-authentication.md` at v1.9.11, checked field by field against `api/jsonschema/schema.json` at v1.9.11.

## Under the hood

The path from the controller process to a published event, in the order the code runs at v1.9.11.

```mermaid
sequenceDiagram
    participant M as controller-manager (controllercmd.Start)
    participant EBR as eventbus reconciler
    participant ESR as eventsource reconciler
    participant API as Kubernetes API
    participant P as EventSource pod (eventsourcecmd.Start)
    participant AD as EventSourceAdaptor
    M->>M: LoadConfig(/etc/argo-events/controller-config), require ARGO_EVENTS_IMAGE
    M->>EBR: watch EventBus, owned ConfigMaps, StatefulSets, Services
    M->>ESR: watch EventSource, owned Deployments, Services
    ESR->>API: get EventBus (default or spec.eventBusName), require Ready
    ESR->>API: create or update Deployment (spec hash), create or recreate Service
    API->>P: pod starts with EVENTSOURCE_OBJECT, EVENTBUS_CONFIG, EVENTBUS_SUBJECT
    P->>AD: NewEventSourceAdaptor, Start
    AD->>AD: leader election only for Recreate-type sources
    AD->>AD: run: driver Initialize and Connect, reconnect daemon
    AD->>AD: one goroutine per event, StartListening(dispatch)
```

1. **`cmd/commands/controller.go`, `NewControllerCommand`.** Parses `--namespaced` (default false), `--managed-namespace` (default from `NAMESPACE`, else `argo-events`), `--leader-election` (default true), `--metrics-port` and `--health-port` (`ControllerMetricsPort` 7777 and `ControllerHealthPort` 8081 in `const.go`) and calls `Start`.
2. **`pkg/reconciler/cmd/start.go`, `Start`.** Loads the global configuration with `reconciler.LoadConfig` (`pkg/reconciler/config.go`: file `controller-config.yaml` in `/etc/argo-events`, watched and re-read on change) and validates it. It exits if `ARGO_EVENTS_IMAGE` is not set, because that image is what it puts into every EventSource and Sensor Deployment. It builds a controller-runtime manager (restricted to the managed namespace when namespaced, leader election ID `argo-events-controller`) and registers three controllers. Each watches its own kind with `GenerationChangedPredicate` or `LabelChangedPredicate`, so status-only updates do not trigger reconciles, and watches the objects it owns: the EventBus controller watches ConfigMaps, StatefulSets and Services; the EventSource controller watches Deployments and Services; the Sensor controller watches Deployments.
3. **`pkg/reconciler/eventsource/controller.go`, `Reconcile` and `reconcile`.** Adds the finalizer `eventsource-controller` (and removes it on delete, with no other cleanup), sets the conditions to Unknown with `InitConditions`, and runs `ValidateEventSource`. After `reconcile` returns it updates the object if the finalizers changed, and always writes `status`.
4. **`pkg/reconciler/eventsource/validate.go`, `ValidateEventSource`.** Builds the eventing servers with `eventsources.GetEventingServers`, rejects duplicate event names, calls each server's own `ValidateEventSource`, and rejects a spec that mixes types from `RecreateStrategyEventSources` (`const.go`) with other types: "event sources with rolling update and recreate update strategy can not be put together". The comment explains why: a recreate strategy "will have downtime".
5. **`pkg/reconciler/eventsource/resource.go`, `Reconcile`.** Looks up the EventBus named `spec.eventBusName` or `default` in the same namespace. A missing bus marks `Deployed` false with reason `EventBusNotFound`; a bus whose conditions are not all true marks `EventBusNotReady`. Both return an error, so controller-runtime retries with backoff. Then `buildDeployment` assembles the pod:
   - container `main`, image from `ARGO_EVENTS_IMAGE`, args `eventsource-service`, port `metrics` 7777;
   - environment `EVENTSOURCE_OBJECT` (the EventSource's name, namespace and spec as base64 JSON), `EVENTBUS_CONFIG` (the bus's `status.config` as base64 JSON), `EVENTBUS_SUBJECT` (`eventbus-<namespace>`, used only by NATS Streaming), `POD_NAME`, and `LEADER_ELECTION` from the annotation `events.argoproj.io/leader-election`;
   - the bus credential Secret mounted as `/etc/eventbus/auth/auth.yaml`, bus TLS Secrets under `/argo-events/secrets/<secret-name>`;
   - **every Secret and ConfigMap referenced anywhere in the EventSource spec**, found by reflection (`VolumesFromSecretsOrConfigMaps` in `pkg/shared/util`) and mounted under `/argo-events/secrets/<name>/<key>` and `/argo-events/config/<name>/<key>`. Source code reads credentials from these files (`GetSecretFromVolume`), never from the Kubernetes API.
   - the user's `spec.template`: service account, volumes, pod security context, node selector, tolerations, affinity, image pull secrets, priority; `spec.template.container` adds only resources, image pull policy, container security context, env, envFrom and volume mounts (`Container.ApplyToContainer` in `template.go`).
   
   `SetObjectMeta` records a spec hash in the `resource-spec-hash` annotation; the existing Deployment is updated only when the hash differs. The Service is created when `spec.service.ports` is set, deleted when it is removed, and deleted and recreated (not updated) when its hash changes, "to avoid service updating issues such as port name change". Finally `MarkDeployed`.
6. **`pkg/eventsources/cmd/start.go`, `Start`.** In the pod: decodes `EVENTSOURCE_OBJECT` and `EVENTBUS_CONFIG`, requires `EVENTBUS_SUBJECT` and `POD_NAME`, starts the metrics server on 7777, and calls `EventSourceAdaptor.Start`.
7. **`pkg/eventsources/eventing.go`, `EventSourceAdaptor.Start`.** If the spec's type is in `RecreateStrategyEventSources` (AMQP, Calendar, Kafka, PubSub, Azure Events Hub, Azure Service Bus, NATS, MQTT, Minio, Emitter, NSQ, Pulsar, Redis, Redis Streams, Resource, HDFS, File, SFTP, Generic), it runs leader election first (`leaderelection.NewElector`), so only one replica consumes; losing leadership exits the process. Webhook-style types skip election and run in every replica.
8. **`EventSourceAdaptor.run`.** Gets the bus driver (`eventbus.GetEventSourceDriver`), then `Initialize` and `Connect` with `DefaultBackoff` (5 steps from 1 s, `pkg/shared/util/retry.go`). A daemon checks the connection every 5 seconds and reconnects with a fresh client ID. For each configured event it starts a goroutine that calls `StartListening` with a `dispatch` callback, retried with a 10-step backoff. The callback applies the EventSource-level `filter` expression if one is set (`filterEvent`, using the `expr` language), builds the CloudEvent, refuses to publish if the bus connection is closed, publishes with `DefaultBackoff`, and records `argo_events_events_sent_total` or `argo_events_events_sent_failed_total`. If every listener goroutine ends, `run` returns "no active event server running" and the process exits so Kubernetes restarts it.
9. **The Sensor side, briefly.** `pkg/reconciler/sensor/resource.go` builds the Sensor Deployment the same way (args `sensor-service`, env `SENSOR_OBJECT`). In the pod, `SensorContext.Start` (`pkg/sensors/listener.go`) runs leader election for NATS and JetStream buses, so only one Sensor replica processes events; with a Kafka bus it skips election and every replica consumes. [[04 - Sensors, Dependencies and Filters]] continues from there.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| EventSource or Sensor has no pod; status `Deployed` false, reason `EventBusNotFound` | No EventBus named `default` (or `spec.eventBusName`) in the same namespace | Create the EventBus in that namespace, or set `eventBusName` |
| Status reason `EventBusNotReady` | The EventBus exists but its `Deployed` or `Configured` condition is not true | Fix the EventBus first ([[02 - The EventBus]]) |
| `SourcesProvided` false with "Some types of event sources can not be put in one spec" | Webhook-style and Recreate-type sources mixed in one EventSource | Split into two EventSources |
| `SourcesProvided` false with "more than one ... found" | The same event name used twice, possibly under different types | Rename one event |
| A field in the manifest has no effect, no error anywhere | Typo or wrong nesting; the CRD preserves unknown fields and Go drops them | Lint in CI, compare `kubectl get -o yaml` with intent, read the field names in `docs/APIs.md` |
| Events reach the EventSource (logs show "a request received") but no Workflow appears | Sensor not running, dependency names do not match `metadata.name` and map key, filters reject, or the Sensor's service account cannot create Workflows | Check Sensor status and logs ([[04 - Sensors, Dependencies and Filters]]) |
| Workflows are created but never run | Argo Workflows controller does not watch the `argo-events` namespace | Install Argo Workflows cluster-wide or add the namespace to its managed namespaces |
| Webhook sender gets HTTP 500 "failed to record event" | The publish to the bus failed after retries | Check the EventSource logs for "Failed to publish an event" and the bus health |
| Editing the EventSource changes nothing in the running pod | The controller only reconciles on generation or label change; if the object did not change generation (for example an annotation-only edit) no new Deployment is built | Make a spec change, or restart the Deployment |
| Argo CD shows the EventSource Healthy while its pod crash-loops | No built-in health check for EventSource or Sensor in Argo CD v3.6.3 | Add a Lua health check that reads the `Deployed` condition |

## Debugging

- **Status first.** `kubectl -n argo-events get eventbus,eventsources,sensors` then `kubectl -n argo-events get eventsource git-push -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason} {.message}{"\n"}{end}'`. The condition types are `SourcesProvided` and `Deployed` for EventSources, `DependenciesProvided`, `TriggersProvided` and `Deployed` for Sensors, `Configured` and `Deployed` for EventBuses; `Ready` is derived from them.
- **Find the pods by label.** EventSource pods carry `controller=eventsource-controller` and `eventsource-name=<name>`; Sensor pods carry `controller=sensor-controller` and `sensor-name=<name>`; EventBus pods carry `controller=eventbus-controller` and `eventbus-name=<name>`.
- **Controller logs.** `kubectl -n argo-events logs deploy/controller-manager`. Useful lines from `resource.go`: "EventBus not found", "event bus is not in ready status", "deployment is created", "deployment is updated", "service is re-created", and "validation error" from the reconcile.
- **EventSource pod logs** (container `main`): "Starting event source server...", "Eventing server started.", per request "a request received, processing it...", then "Succeeded to publish an event" with `eventID`, or "Failed to publish an event". "NATS connection lost, reconnecting..." comes from the reconnection daemon for every bus type.
- **What the pod was told.** The bus configuration the pod uses is the EventBus's `status.config`: `kubectl -n argo-events get eventbus default -o jsonpath='{.status.config}'`. The pod receives a copy in `EVENTBUS_CONFIG`.
- **Metrics** on port 7777 of every EventSource and Sensor pod (`pkg/metrics/metrics.go`, prefix `argo_events_`): `event_service_running_total`, `events_sent_total`, `events_sent_failed_total`, `events_processing_failed_total`, `event_processing_duration_milliseconds` for EventSources; `action_triggered_total`, `action_failed_total`, `action_retries_failed_total`, `action_duration_milliseconds` for Sensors. The metrics doc labels them Alpha.
- **Lint in CI.** `argo-events lint path/to/eventsource.yaml path/to/sensor.yaml`.

## When to use Argo Events

| Need | Choose | Why |
|---|---|---|
| Refresh Argo CD Applications as soon as Git changes | Argo CD's own webhook ([[12 - Reconciliation Timing and Webhooks]]) | Built in; Argo Events would add moving parts for nothing |
| Start Argo Workflows from many kinds of sources (Git servers, buckets, queues, schedules, Kubernetes resource changes), with filtering and multi-event conditions | Argo Events | Declarative sources and Sensors, many source types, combination logic |
| Start a WorkflowTemplate from a simple authenticated JSON POST | The Argo Server events endpoint with a WorkflowEventBinding (`argo-workflows` `docs/events.md`, which notes it "is not related to Argo Events") ([[10 - The Argo Server]]) | No extra components; uses Argo Workflows' own tokens and RBAC |
| Run something on a fixed schedule | CronWorkflow ([[06 - WorkflowTemplates and CronWorkflows]]) | Simpler than a calendar EventSource plus a Sensor |
| React to Argo CD sync or health changes | Argo CD Notifications ([[01 - Notifications]]), optionally posting into an Argo Events webhook | Notifications sees Application state; Argo Events does not |
| Deploy a new version of a service | Change Git and let Argo CD sync | Keep the cluster driven by Git; use events to change Git, not the cluster |
| High-volume stream processing, complex event processing over windows | A stream processor (Kafka Streams, Flink and similar) | Argo Events triggers actions; it is not a stream-processing engine |

## Sources

- `argo-events` `README.md` at v1.9.11
- `argo-events` `docs/concepts/architecture.md`, `docs/concepts/event_source.md`, `docs/concepts/eventbus.md`, `docs/concepts/sensor.md`, `docs/concepts/trigger.md` at v1.9.11
- `argo-events` `docs/installation.md`, `docs/managed-namespace.md`, `docs/quick_start.md`, `docs/tutorials/01-introduction.md` at v1.9.11
- `argo-events` `docs/eventsources/naming.md`, `docs/eventsources/services.md`, `docs/eventsources/multiple-events.md`, `docs/eventsources/ha.md`, `docs/eventsources/filtering.md` at v1.9.11
- `argo-events` `docs/validating-admission-webhook.md`, `docs/lint.md`, `docs/metrics.md` at v1.9.11
- `argo-events` `manifests/install.yaml`, `manifests/base/crds/` at v1.9.11
- `argo-events` `cmd/commands/root.go`, `cmd/commands/controller.go` at v1.9.11
- `argo-events` `pkg/reconciler/cmd/start.go` (`Start`), `pkg/reconciler/config.go` (`LoadConfig`) at v1.9.11
- `argo-events` `pkg/reconciler/eventsource/controller.go`, `resource.go` (`Reconcile`, `buildDeployment`, `buildDeploymentSpec`, `buildService`), `validate.go` (`ValidateEventSource`) at v1.9.11
- `argo-events` `pkg/reconciler/sensor/resource.go`, `pkg/sensors/listener.go` (`SensorContext.Start`) at v1.9.11
- `argo-events` `pkg/eventsources/cmd/start.go`, `pkg/eventsources/eventing.go` (`GetEventingServers`, `EventSourceAdaptor.Start`, `run`, `filterEvent`) at v1.9.11
- `argo-events` `pkg/eventsources/common/webhook/webhook.go` (`startServer`, `DispatchEvent`) at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/const.go`, `template.go`, `status_types.go`, `eventsource_types.go`, `sensor_types.go` at v1.9.11
- `argo-events` `pkg/webhook/validator/eventbus.go`, `pkg/shared/util/util.go`, `pkg/shared/util/retry.go`, `pkg/metrics/metrics.go` at v1.9.11
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)
- `argo-workflows` `docs/events.md` at v4.1.7
- `argo-cd` `resource_customizations/argoproj.io/EventBus/health.lua` at v3.6.3
- CloudEvents specification: https://github.com/cloudevents/spec

## Key takeaways

- Argo Events turns things that happen outside the cluster into actions inside it, declaratively. It complements Argo CD (desired state) and Argo Workflows (run to completion); it replaces per-team webhook and polling glue.
- Four blocks: an EventSource adapts an external system and publishes CloudEvents, the EventBus carries them, a Sensor subscribes, filters and decides, and a trigger acts.
- An event is addressed by `eventSourceName` (the EventSource's `metadata.name`) and `eventName` (the map key). Event names must be unique within an EventSource.
- One controller-manager runs three controllers. Each EventSource and Sensor becomes a Deployment; each native EventBus becomes a StatefulSet. EventSources and Sensors find their bus by name in their own namespace.
- The CRDs preserve unknown fields, so typos are silently accepted. Validation happens in the controller (status conditions), in the optional Alpha admission webhook, and in `argo-events lint`.
- Every Secret an EventSource or Sensor references is mounted into its pod; sources read credentials from files.
- Keep GitOps intact: manage Argo Events resources with Argo CD, and let events start Workflows from Git-managed templates or change Git, rather than mutate the cluster directly.

## Common misconceptions

- **"Argo CD's webhook and Argo Events do the same thing."** Argo CD's webhook only shortens the time until Applications refresh. Argo Events starts arbitrary actions.
- **"The API server validates my Sensor."** It checks that `spec` is an object. Everything else is checked later, or not at all for unknown fields.
- **"EventSources run once per event, like Jobs."** They are long-running Deployments that listen or poll continuously.
- **"An EventSource can use the EventBus in another namespace."** The lookup is by name in the EventSource's own namespace.
- **"The webhook returns 200, so the Workflow ran."** The 200 means the event reached the bus. The Sensor may still filter it out, fail to trigger, or lack permissions.
- **"Argo Events is the Argo Workflows events API."** The Argo Workflows docs state the Argo Server's `/api/v1/events` endpoint "is not related to Argo Events".

## Self-check questions

1. A Sensor dependency says `eventSourceName: push` and `eventName: git-push`, but the EventSource is the one in this chapter's example. What happens and why?
2. Which component sends the HTTP response to a webhook caller, and what has already happened when it sends 200?
3. Why can a misspelled `authSecret` field leave a webhook unprotected without any error, and which tools would and would not catch it?
4. Name the objects the controller creates for one EventSource with `spec.service` set, and how they are named.
5. Why does `ValidateEventSource` refuse an EventSource that has both a `webhook` and a `kafka` event?
6. An EventSource has `Deployed` false with reason `EventBusNotReady`. What does "ready" mean for an EventBus in the code?
7. Give two ways to use Argo Events that keep Git as the source of truth for what runs in the cluster.

> [!success]- Answers
> 1. Nothing is ever delivered to that dependency. `eventSourceName` must be the EventSource's `metadata.name` (`git-push`) and `eventName` the map key (`push`); the pair is reversed, so no published event matches its subject or source/subject pair.
> 2. The EventSource pod's HTTP handler. `DispatchEvent` sends 200 only after the adaptor's dispatch callback returned success, which means the event passed the EventSource filter (or was filtered out without error) and the bus accepted the publish.
> 3. The CRD has `x-kubernetes-preserve-unknown-fields: true`, so the API server stores the typo, and Go's JSON decoding ignores the unknown key, so the controller sees no `authSecret` at all and the route accepts every request. The admission webhook and `argo-events lint` run the same validation as the controller and see the same decoded struct, so they do not catch it either. Review, policy engines with a strict schema, or a strict schema check in CI against `api/jsonschema/schema.json` would.
> 4. A Deployment named `<name>-eventsource-` plus a random suffix (`GenerateName`) and a ClusterIP Service `<name>-eventsource-svc`, both owned by the EventSource and labelled `eventsource-name=<name>`.
> 5. `kafka` is in `RecreateStrategyEventSources` and uses leader election so only one replica consumes, while `webhook` runs in every replica. The validator refuses to mix the two kinds in one spec, because the source treats the whole EventSource as one or the other.
> 6. `Status.IsReady` returns true only if the bus has conditions and all of them are true: `Configured` (the spec passed `ValidateEventBus`) and `Deployed` (the installer succeeded, or skipped deployment for an exotic bus).
> 7. Triggers that submit Workflows from WorkflowTemplates stored in Git (the event decides when, Git decides what), and triggers or Workflows that commit a change to Git which Argo CD then syncs. Also: an HTTP trigger that asks Argo CD to sync rather than creating resources directly.

## Exercises

1. Read `GetEventingServers` in `pkg/eventsources/eventing.go` at v1.9.11. Which source types have no `Filter` field handled there? What does that mean for where filtering of those types must happen?
2. Read `buildDeployment` in `pkg/reconciler/eventsource/resource.go` and list every path that ends up mounted into the EventSource pod for the example in this chapter. Which of them would change if the EventBus were Kafka?
3. Design the namespace layout for three teams that each want their own EventSources and Sensors. Decide how many EventBuses you need, where they live, and why, before reading [[02 - The EventBus]].
4. Write a Lua health check for `EventSource` that returns Degraded when the `Deployed` condition is false and Healthy when it is true, modelled on Argo CD's `EventBus/health.lua`. What would it miss?
5. Take a manual step in your own delivery process that someone triggers by hand. Write down the event that should trigger it, which EventSource type would observe it, and what the Sensor's trigger would create.

## What changed in your mental model?

Before: Argo Events is "webhooks for Argo Workflows". After: it is a small event platform with three moving parts per namespace, an EventSource Deployment that adapts the outside world into CloudEvents, a broker StatefulSet, and a Sensor Deployment that turns events into actions, all reconciled by one controller from CRDs that accept almost anything. Its reliability depends on the bus and the Sensor, its safety depends on careful manifests because the API server will not check them, and it fits GitOps when events change *when* or *what is in Git*, not the cluster directly.

## Can you explain this to a teammate?

A teammate asks why the team needs three new resource kinds just to run CI on push, when "a tiny webhook receiver that calls `kubectl create`" would do. In two minutes, explain what the EventSource, EventBus and Sensor each take off their plate (source protocols and credentials, buffering and retries, filtering and multi-event conditions), and what the tiny receiver would have to reimplement.

## Red-team this design

> Ravi installs Argo Events cluster-wide. To save effort he lets every team create EventSources and Sensors in one shared namespace `events`, with one EventBus. The Sensors run as a service account bound to `cluster-admin` "so triggers never fail on RBAC". EventSources expose webhooks through the generated `spec.service` and a NodePort Service. Manifests are applied by a CI job with `kubectl apply`; nobody lints them. The Sensors create Deployments directly from webhook payloads so that "deploys are instant".

What can go wrong?

> [!success]- Discussion
> - **`cluster-admin` Sensors:** any team that can edit a Sensor in `events` can create anything anywhere in the cluster through a trigger, and any field copied from an event into a resource becomes an injection point for whoever can send events. Give each Sensor a service account allowed to create only what its triggers need ([[06 - Argo Events Security and Service Accounts]]).
> - **Shared namespace:** every team can read every Secret the namespace holds through the Secrets EventSources mount, can point its Sensors at other teams' events, and can edit other teams' objects. Use a namespace (and an EventBus) per team.
> - **Generated Service and NodePort:** the services doc says the generated Service is for testing only. A NodePort exposes the webhook on every node without TLS or an Ingress in front. Use a dedicated Service and an Ingress with TLS, and authenticate requests ([[03 - EventSources and Webhook Authentication]]).
> - **No linting, no review:** typos in security fields such as `authSecret` are silently dropped by the CRD and the controller. Lint in CI and review Argo Events manifests like security configuration, or manage them through Argo CD with review on Git.
> - **Direct Deployments from payloads:** this bypasses Git and Argo CD, so drift detection and rollback stop working, and anyone who can forge a webhook can deploy. Have the event start a Workflow that changes Git, and let Argo CD deploy.

## Common interview and system-design question

*"Design a system that runs a pipeline when code is pushed, when a file lands in a bucket, or when a message arrives on a queue, on Kubernetes."* A strong answer separates concerns: adapters per source that normalise events into one envelope (CloudEvents), a durable broker in between so that adapters and consumers fail independently, and consumers that filter, combine events and trigger idempotent actions. It names the delivery guarantees (at-least-once into the broker, de-duplication downstream) and how webhook senders' retries interact with them. With Argo Events it maps to EventSources, an EventBus and Sensors, and the candidate mentions authenticating webhooks, least-privilege trigger service accounts, the CRDs' weak admission validation, and keeping deployments flowing through Git and Argo CD rather than from triggers.

## What to build next

Read [[02 - The EventBus]] to understand what actually stores events between the EventSource and the Sensor and which bus to choose, then [[03 - EventSources and Webhook Authentication]] to expose the example's webhook safely.

**Next:** [[02 - The EventBus]]
