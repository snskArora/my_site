#argocd #events #manifests #troubleshooting

# Sensors, dependencies and filters

> [!abstract] What you will learn
> - What a Sensor is at runtime: one Deployment, one long-running process, and one bus subscription per trigger and dependency.
> - How a dependency names the events it wants, what the event looks like when it reaches the Sensor, and how to address fields in it with GJSON paths.
> - The per-event pipeline in the order the code runs it: de-duplication, dependency matching, transform, filters, then trigger conditions.
> - All five filter types (expr, data, context, time, script), the three levels of logical operators, and how errors turn into "event discarded".
> - The traps the docs understate: string values are unanchored regular expressions, non-numeric strings compare as 0, and a script filter error fails the dependency even under `or`.
> - What the bus gives a Sensor: JetStream durable consumers per trigger and dependency, a one-minute de-duplication cache, and a key-value store holding half-satisfied conditions.
> - How to find out why an event did not fire a trigger, from status conditions to the exact log lines.

## The problem

Asha's CI Sensor from [[01 - Event-Driven Architecture with Argo Events]] starts a build for every push to `git.example.com`. Within a day she has three complaints. Pushes to feature branches start builds nobody wants. The release bot's version-bump commits start builds that start more version bumps. And a tag push, which the Git server reports with a different event header, starts a build with an empty revision.

All three are the same problem: the EventSource delivers every occurrence, and something must decide which occurrences matter. Doing it in the Workflow wastes a pod per unwanted event and hides the decision inside a pipeline. Doing it in the Git server's webhook settings works for one server but not for buckets, queues or calendars. Argo Events puts that decision in the Sensor, declaratively, next to the trigger it guards: a dependency says which events the Sensor wants, an optional transform reshapes them, and filters accept or discard each one before any trigger condition is evaluated.

The decision is only as good as the person writing it understands the evaluation rules. The filter code has several behaviours that the docs do not spell out, and most of them fail open (an event you meant to drop passes) or fail silently (an event you meant to keep is discarded with a debug-level log line). This chapter walks through them with the code open.

## What a Sensor is

A Sensor is a namespaced custom resource with two required lists, `dependencies` (the inputs) and `triggers` (the outputs). The concept page at v1.9.11 says a Sensor "listens to events on the eventbus and acts as an event dependency manager to resolve and execute the triggers". The sensor controller turns each Sensor into a Deployment named `<name>-sensor-<random>` whose pod runs `argo-events sensor-service` ([[01 - Event-Driven Architecture with Argo Events]] shows the controller side).

| `spec` field | What it does at v1.9.11 |
|---|---|
| `dependencies` | The events the Sensor waits for. At least one is required (`validateDependencies`: "no event dependencies found"). |
| `triggers` | The actions. At least one is required, and trigger names must be unique ([[05 - Triggers and Trigger Conditions]]). |
| `template` | The pod template: service account, container resources and environment, volumes, security context, node placement. See [[06 - Argo Events Security and Service Accounts]]. |
| `eventBusName` | The EventBus in the same namespace; `default` when empty. |
| `replicas` | Deployment replicas, default 1 (`GetReplicas` treats nil or anything below 1 as 1). Extra replicas are hot standbys, not extra workers, except on a Kafka bus. |
| `revisionHistoryLimit` | Passed to the Deployment. |
| `loggingFields` | Documented as extra key-value pairs on every log line. At v1.9.11 it has no effect: `pkg/sensors/cmd/start.go` calls `logger.With(name, value)` in a loop and discards the result. |
| `errorOnFailedRound` | Documented in the type as marking the Sensor `error` after a failed trigger round. No code at v1.9.11 reads it. |

> [!warning] Two fields that do nothing
> `loggingFields` and `errorOnFailedRound` are accepted, stored and shown in `docs/APIs.md`, but the v1.9.11 code ignores them. Do not build log queries or alerting on them. The code wins over the API reference here.

### One process, many subscriptions

Inside the pod, `SensorContext.listenEvents` (`pkg/sensors/listener.go`) starts one goroutine per trigger. Each goroutine works out which dependencies its trigger needs (from the trigger's `conditions`, or all dependencies when there are none), opens its own connection to the bus, and subscribes only to those dependencies. So a Sensor with two triggers that both use dependency `push` reads every `push` event twice, once per trigger, and filters it twice. Filters belong to the dependency, so both reads see the same filter result, but each trigger keeps its own condition state.

```mermaid
flowchart LR
    subgraph BUS["EventBus (JetStream stream default)"]
        S1["subject default.git-push.push"]
        S2["subject default.scanner.done"]
    end
    subgraph POD["Sensor pod ci-on-push"]
        T1["trigger run-ci goroutine"]
        T2["trigger notify goroutine"]
        F["dependency filters (shared definitions)"]
    end
    S1 -->|"durable consumer per trigger and dependency"| T1
    S1 -->|"durable consumer per trigger and dependency"| T2
    S2 -->|"durable consumer"| T2
    T1 --> F
    T2 --> F
```

## Dependencies

A dependency has three required fields and three optional ones.

| Field | Meaning |
|---|---|
| `name` | The dependency's name inside this Sensor. Trigger `conditions` and trigger `parameters` refer to it. |
| `eventSourceName` | The EventSource's `metadata.name`. |
| `eventName` | The map key of the event inside that EventSource. |
| `transform` | Optional jq or Lua reshaping of the event data, applied before filters. |
| `filters` | Optional expr, data, context, time and script filters. |
| `filtersLogicalOperator` | How the filter types combine: `and` (default) or `or`. |

The pair `eventSourceName` and `eventName` is the address on the bus. On JetStream the Sensor subscribes to the subject `default.<eventSourceName>.<eventName>`, so a typo in either field means the dependency simply never receives anything. Nothing validates the pair against existing EventSources; the controller checks only that the three required fields are non-empty.

Several dependencies may point at the same event, typically with different filters ("a push to `main`" and "a push to `release-*`"). On JetStream, `NewJetstreamTriggerConn` maps each `eventSourceName__eventName` key to a list of dependency names, and one incoming event is processed once per matching dependency. On the legacy NATS Streaming bus this is refused: `validateDependencies` rejects a second dependency on the same pair with "is referenced for more than one dependency in this Sensor object", and the docs (`docs/sensors/more-about-sensors-and-triggers.md`) say the restriction "is not an issue for the Jetstream bus".

> [!tip] Dependency names and hyphens
> Dependency names may contain `-`. The condition parser rewrites `-` internally (to `_` while translating, then escapes it for govaluate), so `conditions: "git-push && scan-done"` works. The details are in [[05 - Triggers and Trigger Conditions]].

## The event as the Sensor sees it

Filters, transforms and trigger parameters all work on the same converted event, `v1alpha1.Event`, built by `convertEvent` in `listener.go` from the CloudEvent on the bus:

```json
{
  "context": {
    "id": "6532...", "source": "git-push", "subject": "push", "type": "webhook",
    "specversion": "1.0", "time": "2026-11-30T09:14:03Z", "datacontenttype": "application/json"
  },
  "data": {
    "header": { "Content-Type": ["application/json"], "X-Github-Event": ["push"] },
    "body": { "ref": "refs/heads/main", "after": "9f2c...", "pusher": { "name": "asha" } },
    "metadata": {}
  }
}
```

Three details matter when you write paths against it.

- **Paths are GJSON paths into `data`.** Data filters, expr filter fields and trigger `dataKey`s use GJSON (a Go library that queries JSON with dotted paths such as `body.pusher.name`, array indexes such as `labels.0`, and queries such as `labels.#(name=="Approved")`). Context filters and `contextKey` work on `context`.
- **The shape of `data` depends on the EventSource type.** The generic webhook source puts request headers under `header`; the GitHub and GitLab sources use `headers` (`WebhookEventData` and `GithubEventData` in `pkg/eventsources/events`). Copy paths from the event type you actually consume, or log one event at debug level first.
- **HTTP headers are arrays with canonical names.** Go stores headers as `map[string][]string` with canonicalised keys, so the GitHub event header is `X-Github-Event` and its value is `["push"]`. The path `header.X-Github-Event` returns the whole array; `header.X-Github-Event.0` returns the string `push`.

`context.time` is the moment the EventSource adaptor built the CloudEvent, not the moment the Sensor received it ([[01 - Event-Driven Architecture with Argo Events]]). Time filters compare against that value.

## The per-event pipeline

For each message a trigger's subscription receives, the code runs the same steps. With JetStream (the default bus) they live in `JetstreamTriggerConn.processMsg` and `processDependency` (`pkg/eventbus/jetstream/sensor/trigger_conn.go`), calling back into the functions that `listenEvents` passed in.

```mermaid
flowchart TB
    M["Message from durable consumer"] --> U["Unmarshal CloudEvent, else log and drop"]
    U --> D{"Event ID seen in last minute?"}
    D -->|"yes"| DROP1["Ignore (already processed)"]
    D -->|"no"| N["Find dependencies for source and subject"]
    N --> L["For each matching dependency"]
    L --> T["transform (jq or Lua), error: drop for this dependency"]
    T --> F{"filters pass?"}
    F -->|"no"| DROP2["Log 'not interested in dependency', drop"]
    F -->|"yes"| C["Trigger conditions (next chapter)"]
    C --> A["Ack message (always, after processing)"]
    DROP1 --> A
    DROP2 --> A
```

The order has consequences:

- **Transform runs before filters.** A filter sees the transformed data, so a transform that drops `header` makes every header filter fail.
- **Every message is acknowledged, whatever happens.** `processMsg` defers a signal that ends in `m.AckSync()`, and while processing runs it sends `InProgress()` every 500 ms so JetStream does not redeliver. A discarded event is acknowledged and gone. Redelivery only happens if the pod dies mid-processing.
- **The de-duplication cache is short and per trigger.** `storeMessageID` and `purgeOldMsgs` keep event IDs for one minute ("older than 1 minute") in memory, per trigger connection. The docs say "the events IDs delivered in the last 5 minutes"; that figure is the NATS Streaming implementation (`5*60*1000*1000*1000` in `pkg/eventbus/stan/sensor/trigger_conn.go`). On JetStream the code says one minute, and the code wins.

> [!warning] De-duplication is not idempotency
> The cache catches the bus redelivering the same message. It does not catch a webhook sender retrying the HTTP request: the EventSource builds a new CloudEvent with a new random ID for each request ([[01 - Event-Driven Architecture with Argo Events]]), so a retried push is a new event and fires the trigger again. Make triggered actions idempotent, for example by deriving the Workflow name from the commit SHA ([[05 - Triggers and Trigger Conditions]]).

## Transforms

A transform rewrites the event's data before filtering. It is available since v1.6.0 (`docs/sensors/transform.md`) and has two forms, set under `dependencies[].transform`:

| Form | Engine | Input | Output rule |
|---|---|---|---|
| `jq: "<program>"` | gojq (a Go implementation of the jq JSON query language) v0.12.19 | The data object | The first result must be a JSON object, else "jq transformation output must be a JSON object" |
| `script: "<lua>"` | gopher-lua v1.1.2 | A global table `event` holding the data | The script must return a table; empty tables become `{}` unless marked with a `__is_array` metatable |

The docs say "Either a Lua script or a JQ command can be used for the transformation, not both". The code does not reject both: `ApplyTransform` checks `JQ` first and ignores `Script` when `JQ` is set. Only `data` is visible to a transform; `context` is not, and the transform cannot change it. If the transform fails for any reason, the event is dropped for that dependency with the log line "failed to apply event transformation".

The most useful transform is a projection: keep only the fields the trigger needs. That shrinks what the Sensor logs and stores, and it stops request headers (which can include cookies and signatures) from travelling further into the resources the trigger creates.

```yaml
# not-validated: fragment of a dependency
transform:
  jq: '{header: {event: .header["X-Github-Event"][0]}, body: {ref: .body.ref, after: .body.after, pusher: .body.pusher.name}}'
```

## Filters

`docs/sensors/filters/intro.md` lists five filter types. They sit under `dependencies[].filters`:

| Type | Field | Looks at | Engine |
|---|---|---|---|
| Expr | `exprs` (list) | `data`, through named GJSON fields | govaluate (a Go expression evaluator) |
| Data | `data` (list) | `data`, one GJSON path per entry | Typed comparison or regular expression |
| Context | `context` | `context.type`, `subject`, `source`, `datacontenttype` | Exact string equality |
| Time | `time` | `context.time` | Daily window `[start, stop)` |
| Script | `script` | `data` as the Lua global `event` | gopher-lua; passes only if the script returns `true` |

### Three levels of logical operators

```mermaid
flowchart TB
    DEP["dependency: filtersLogicalOperator (and | or) combines the filter TYPES"]
    DEP --> EX["exprs: exprLogicalOperator combines the expr entries"]
    DEP --> DA["data: dataLogicalOperator combines the data entries"]
    DEP --> CT["context: all set fields must match"]
    DEP --> TI["time: one window"]
    DEP --> SC["script: one script"]
    DA --> V["inside one data entry: the value list is always OR"]
```

- `filtersLogicalOperator` on the dependency combines the filter types. `filterEvent` in `pkg/sensors/dependencies/filter.go` evaluates them in the order expr, data, context, time, script. The intro doc lists the order as "expr, data, context, time" and does not mention script; script runs last.
- `exprLogicalOperator` and `dataLogicalOperator` combine the entries inside `exprs` and `data`.
- Inside one data entry, the `value` list is always an OR: the entry passes if any value matches.
- Every operator accepts `""` (meaning `and`), `and` or `or`, lower case only. `validateLogicalOperator` rejects anything else, so `AND` puts the Sensor's `DependenciesProvided` condition to false.

Under `and`, a filter type that is not set counts as passed. Under `or`, the code only counts types that are set (`filter.Exprs != nil && exprFilter`, and so on), so an `or` dependency with only a data filter behaves like an `and` with only that filter.

### How errors are treated

The intro doc says "Any kind of filter error is considered as `false`". The code is more specific:

| Situation | `and` (default) | `or` |
|---|---|---|
| A path does not exist, a value does not parse, a regex does not compile, a template fails | That filter type returns false with an error; the dependency is discarded | The error is collected, evaluation continues; the dependency passes if another set type passes, and the Sensor logs "passed but with filtering error" |
| The script filter's Lua fails to run | Discarded | **Discarded too**: `filterEvent` returns immediately on a script error, whatever the operator |
| The event data is not valid JSON | Expr and data filters fail ("event data not valid JSON") | Collected as above |
| The event has no data at all (`data` is null) | Expr, data and script filters pass | Same |

The last row is easy to miss: a filter that inspects data cannot reject an event that has none. EventSources that can emit events with empty data need a context or expr check that fails closed in another way.

### Data filters

A data filter entry has `path`, `type` (`string`, `number` or `bool`), `value` (a non-empty list of non-empty strings), an optional `comparator` and an optional `template`.

| `type` | How each `value` is compared | Comparators honoured |
|---|---|---|
| `string` | Compiled as a Go regular expression and matched against the field with `regexp.Match` | `=` or empty: match; `!=`: no match. Any other comparator never passes. |
| `number` | Parsed as a float and compared with the field's `gjson.Result.Float()` | `>=`, `>`, `=` or empty, `!=`, `<`, `<=` |
| `bool` | Parsed with `strconv.ParseBool` and compared with the field's `Bool()` | None; the comparator is ignored |

> [!danger] String values are unanchored regular expressions
> The data filter doc says a string value "will be evaluated as a regex". It does not say the match is a substring search: `exp.Match` succeeds if the pattern matches anywhere in the field. The value `main` therefore matches `refs/heads/main`, `refs/heads/maintenance` and `refs/heads/not-main`, and the value `refs/heads/release` matches `refs/heads/release-candidate-from-a-fork`. Anchor every pattern: `^refs/heads/main$`. Remember to escape regex metacharacters too: `v1.2` matches `v1x2`.

Two more conversions fail open:

- **A non-numeric field compares as 0.** `Float()` returns 0 for a string that does not parse, for an object, for an array and for null. A filter `path: body.priority, type: number, comparator: "<", value: ["5"]` passes when `priority` is `"high"`.
- **Arrays and objects are matched as raw JSON text.** For a string filter on `header.X-Github-Event` the field is the array `["push"]`, whose `String()` is the raw text `["push"]`. The unanchored value `push` matches it; the anchored value `^push$` does not. Point the path at the element (`header.X-Github-Event.0`) and anchor the pattern.

`template` runs the field through a Go template with the Sprig function library (a large set of string, encoding and math helpers for Go templates) before the comparison, with the field available as `.Input` (as a string). An empty or `<no value>` result is an error. The doc's example decodes base64: `template: "{{ b64dec .Input }}"`.

GJSON multipaths let one string filter look at several fields at once. The doc's example path `body.action,body.labels.#(name=="Webhook").name,body.labels.#(name=="Approved").name` yields a string such as `"closed","Webhook","Approved"`, which a regex can then match as a whole.

### Expr filters

An expr entry has an `expr` string and a list of `fields`, each mapping a `name` used in the expression to a GJSON `path`. The engine is govaluate, as both `filter.go` and `docs/sensors/filters/expr.md` say (not the `expr` language that the EventSource-level filter uses). Operators include arithmetic, `&&`, `||`, `!`, comparisons, the regex operators `=~` and `!~`, and the ternary `?:`.

- Every field path must exist. Under `and`, a missing path discards the event with "path '...' does not exist".
- Validation requires `expr` and at least one field (`validateEventExprFilter`), so you cannot write a constant expression.
- Values keep their JSON type: a JSON number is a float, a string is a string. `count > 2` works on a number field and errors on a string field.

### Context filters

A context filter compares `type`, `subject`, `source` and `datacontenttype` for exact equality; empty fields are ignored, and `id`, `specversion` and `time` are accepted but ignored. Validation rejects a context filter with no fields set ("aka all events will be discarded"). As the context filter doc notes, `source`, `subject` and `datacontenttype` are fixed by the EventSource (the EventSource name, the event name and `application/json`), so a context filter mostly duplicates the dependency's own address. Its real use is matching `type` when several EventSource types publish under similar names.

### Time filters

A time filter keeps events whose `context.time` falls in a daily window. `start` and `stop` are `HH:MM:SS`; seconds are required, because `ParseTime` parses with the layout `15:04:05`. `start` is inclusive and `stop` exclusive. When `stop` is earlier than `start` the window wraps past midnight. `timezone` takes an IANA zone name and handles daylight saving; without it the window is UTC. Validation rejects an unknown zone and a window where `start` equals `stop`.

Because the filter compares the event's creation time, an event created at 04:29 inside a `02:30:00`–`04:30:00` window passes even if the Sensor was down and only processes it at 05:10. That is usually what you want for business-hours rules, and the opposite of what you want for "do not deploy after hours" rules, which belong in the action itself (for example an Argo CD sync window, [[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

### Script filters

`filters.script` is a Lua program that receives the data as the global table `event` and passes the event only if its last value is `true`. Anything else, including a truthy string, is a rejection. A Lua runtime error discards the event even under `or`. Script filters are the most flexible and the least reviewable: prefer data and expr filters for anything they can express, and treat any Lua in a Sensor as code that runs inside the Sensor pod with its service account and mounted Secrets ([[06 - Argo Events Security and Service Accounts]]).

## What the bus gives a Sensor

How events reach the pipeline depends on the EventBus. [[02 - The EventBus]] covers the bus side in full (streams, acknowledgement, the de-duplication cache and the key-value bucket); this section keeps only what shapes Sensor behaviour. The default and recommended bus is JetStream.

| | JetStream | Kafka | NATS Streaming (legacy) |
|---|---|---|---|
| Subscription | One durable pull consumer per trigger and dependency, named `group-<hash of sensor-trigger-dependency>`, on subject `default.<eventSourceName>.<eventName>` | One consumer group per Sensor (`<namespace>-<sensor>` unless set), plus per-Sensor trigger and action topics | One durable queue subscription per trigger on the namespace subject `eventbus-<namespace>` |
| Where it starts | `DeliverNew()`: a new consumer sees only events published after it was created | Committed group offsets | `StartPosition_NewOnly` |
| De-duplication | Event IDs, 1 minute, in memory | None in the Sensor; offsets and transactions | Event IDs, 5 minutes, in memory |
| Half-satisfied conditions | Stored in a JetStream key-value bucket named after the Sensor | Carried through the per-Sensor trigger topic | In memory |
| Replicas | Leader election, one active pod | No election; replicas share partitions | Leader election, one active pod |

Three JetStream behaviours follow directly from the code and shape day-to-day operations:

- **The key-value bucket is named after the Sensor only.** `SensorJetstream.Initialize` opens or creates `KeyValue(sensorName)`. Two Sensors with the same name in two namespaces that share one JetStream server would share a bucket. That is one more reason, after the subject names, for an EventBus per namespace ([[02 - The EventBus]]).
- **Changing a dependency resets its consumers.** On start, `setStateToSpec` hashes every dependency and compares with the hashes stored in the bucket. A changed or removed dependency, or a trigger whose `conditions` changed, has its stored partial state deleted and its durable consumer deleted. The new consumer starts with `DeliverNew()`, so events published between the old pod stopping and the new consumer being created are not delivered to it.
- **Unchanged dependencies resume where they stopped.** The durable consumer keeps its position while the Sensor pod restarts, so events published during a crash or a node drain are delivered when the pod comes back. Recovery is covered in [[07 - Argo Events HA, DR and Operations]].

## Example

Asha replaces the unfiltered Sensor from [[01 - Event-Driven Architecture with Argo Events]]. She wants builds only for pushes (not tag or ping events) to `main` or to `release-<number>` branches, never for the release bot, and she wants the event trimmed to the four fields the build needs. Ravi asks for a standby replica.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: ci-on-push
  namespace: argo-events
spec:
  replicas: 2
  template:
    serviceAccountName: ci-submitter
  dependencies:
    - name: push
      eventSourceName: git-push
      eventName: push
      transform:
        jq: '{header: {event: .header["X-Github-Event"][0]}, body: {ref: .body.ref, after: .body.after, pusher: .body.pusher.name}}'
      filters:
        data:
          - path: header.event
            type: string
            value:
              - "^push$"
          - path: body.ref
            type: string
            value:
              - "^refs/heads/main$"
              - "^refs/heads/release-[0-9]+$"
          - path: body.after
            type: string
            value:
              - "^[0-9a-f]{40}$"
        exprs:
          - expr: pusher != "release-bot"
            fields:
              - name: pusher
                path: body.pusher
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

How one push flows through it:

1. The webhook EventSource `git-push` publishes the push to `default.git-push.push`. Each of the two Sensor pods joins the leader election; only the leader subscribes.
2. The leader's `run-ci` goroutine has one durable consumer for dependency `push`. It receives the message, checks the ID against its one-minute cache, and finds the dependency `push` for the pair `git-push`/`push`.
3. The jq transform replaces the data with a four-field object. If the push had no `X-Github-Event` header, jq yields `null` for `event`, which the first data filter rejects.
4. The data filters run in order, all required (`dataLogicalOperator` empty means `and`): the event header must be exactly `push`; the ref must be exactly `main` or a numbered release branch; the commit must be a full 40-character hexadecimal SHA, which rejects malformed values but, as written, still accepts the all-zero SHA that GitHub-style payloads send for a branch deletion (exercise 2 fixes that).
5. The expr filter rejects the release bot. Expr runs before data in the code, so a push by `release-bot` is discarded before the data filters are evaluated.
6. With one dependency and no `conditions`, the trigger fires immediately and copies `body.after` from the transformed data into the Workflow's `revision` parameter.

> [!info] Built from
> `argo-events` `examples/sensors/github.yaml`, `examples/sensors/filter-with-multiple-filters-mixed.yaml`, `examples/sensors/transform.yaml`, `docs/sensors/filters/data.md`, `docs/sensors/filters/expr.md` and `docs/sensors/transform.md` at v1.9.11, with the filter semantics read from `pkg/sensors/dependencies/filter.go`; field names checked against `api/jsonschema/schema.json` at v1.9.11.

## Under the hood

The path of one event inside the Sensor pod, in the order the code runs at v1.9.11. The controller side (validation and the Deployment) comes first because it decides what the pod receives.

```mermaid
sequenceDiagram
    participant C as sensor controller
    participant P as Sensor pod (sensorcmd.Start)
    participant L as listenEvents
    participant J as JetStream (KV and consumers)
    participant TC as JetstreamTriggerConn
    C->>C: ValidateSensor (dependencies, filters, triggers)
    C->>P: Deployment with SENSOR_OBJECT, EVENTBUS_CONFIG
    P->>P: decode spec, start metrics on 7777
    P->>L: Start, leader election unless Kafka
    L->>J: Initialize: open or create KV bucket, setStateToSpec
    L->>L: per trigger: dependency expression, govaluate vars
    L->>TC: Connect, then Subscribe
    TC->>J: PullSubscribe per dependency (durable, DeliverNew)
    J-->>TC: message
    TC->>TC: dedup, dependency lookup, transform, filter
    TC->>L: action(events) when conditions hold
```

1. **`pkg/reconciler/sensor/validate.go`, `ValidateSensor`.** `validateDependencies` requires at least one dependency with `name`, `eventSourceName` and `eventName`, refuses duplicate source and event pairs on a NATS Streaming bus, and calls `validateEventFilter`: logical operators must be empty, `and` or `or`; data comparators must be one of the six; each data entry needs `path`, `type` and a non-empty `value` list with no empty strings; each expr needs `expr` and fields with `name` and `path`; a context filter needs at least one field; a time filter needs parseable `HH:MM:SS` times, a loadable timezone and `start` different from `stop`. Failures set `DependenciesProvided` false with reason `InvalidDependencies`. Transforms, script filters, data `type` values and the trigger `conditions` expression are not validated here.
2. **`pkg/reconciler/sensor/resource.go`, `buildDeployment`.** Serialises the Sensor's name, namespace and spec into `SENSOR_OBJECT` (base64 JSON), passes the bus's `status.config` as `EVENTBUS_CONFIG`, sets `EVENTBUS_SUBJECT` to `eventbus-<namespace>`, and copies the annotation `events.argoproj.io/leader-election` into `LEADER_ELECTION`. Every Secret and ConfigMap referenced anywhere in the Sensor spec is mounted into the pod. The controller updates the Deployment only when the spec hash annotation changes, so every spec edit restarts the Sensor pods.
3. **`pkg/sensors/cmd/start.go`, `Start`.** Decodes the two environment variables, starts the metrics server on port 7777 (`SensorMetricsPort`), and calls `SensorContext.Start`. The `loggingFields` loop here has no effect, as noted above.
4. **`pkg/sensors/listener.go`, `SensorContext.Start`.** With a Kafka bus it calls `listenEvents` directly. Otherwise it creates an elector (`pkg/shared/leaderelection`): a Kubernetes Lease named `sensor-<name>` if `LEADER_ELECTION` is `k8s`, else a Raft election over the NATS or JetStream connection (the graft library), sized by `spec.replicas`. Losing leadership ends the process with "leader lost".
5. **`listenEvents`.** Builds a map from dependency name to dependency, gets the bus driver with `eventbus.GetSensorDriver` and calls `Initialize` with `DefaultBackoff` (5 tries starting at 1 second). For JetStream, `SensorJetstream.Initialize` opens the key-value bucket named after the Sensor (creating it if needed) and runs `setStateToSpec`, which purges state for changed or removed dependencies and triggers and deletes their durable consumers. Then one goroutine per trigger: `getDependencyExpression` returns the trigger's `conditions` or all dependency names joined with `&&`, govaluate extracts the variable names, each must be a known dependency ("Dependency expression and dependency list do not match"), and `ebDriver.Connect` opens the trigger's connection.
6. **The callbacks.** `listenEvents` builds three closures and hands them to the connection: `transformFunc` (calls `ApplyTransform` when the dependency has a transform), `filterFunc` (converts the CloudEvent with `convertEvent` and calls `dependencies.Filter`, logging at warn level when a filter errors and at debug level when it simply rejects), and `actionFunc` (retries, dead-letter trigger, covered in [[05 - Triggers and Trigger Conditions]]). A daemon checks the connection every 5 seconds and reconnects and resubscribes if it closed.
7. **`pkg/eventbus/jetstream/sensor/trigger_conn.go`, `Subscribe`.** For each dependency it calls `PullSubscribe` on `default.<eventSourceName>.<eventName>` with durable name `group-<hash>` (`getDurableName`), `AckExplicit` and `DeliverNew`. One goroutine per subscription fetches one message at a time with a one-second wait and pushes it into an unbuffered channel; a single `processMsgs` goroutine handles every message, so processing for one trigger is serial.
8. **`processMsg`.** Starts the 500 ms `InProgress` heartbeat and defers the `AckSync`. Unmarshals the CloudEvent, drops it if its ID is in `recentMsgsByID`, looks up dependency names with `getDependencyNames(source, subject)`, and calls `processDependency` for each. Afterwards it stores the ID and evicts IDs older than one minute.
9. **`processDependency`.** Runs `transform`, then `filter`. If the trigger's expression contains no `&` (`requiresANDLogic` is false), it calls `action` with just this event. Otherwise it reads the saved events for this trigger from the key-value bucket, evaluates the expression, and either fires with all saved events plus this one and clears the bucket keys, or saves this event under `<trigger>/<dependency>`. The condition logic is the subject of [[05 - Triggers and Trigger Conditions]].
10. **`pkg/sensors/dependencies/filter.go`, `Filter` and `filterEvent`.** Runs `filterExpr`, `filterData`, `filterContext`, `filterTime` and `filterScript` in that order and combines them as described in the filter sections above.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `DependenciesProvided` false, reason `InvalidDependencies` | A required dependency field is empty, an operator is not lower-case `and`/`or`, a data entry has an empty value, a context filter is empty, or a time filter has a bad time or zone | Read the condition message; fix the field it names |
| The Sensor runs, the EventSource logs "Succeeded to publish an event", the Sensor logs nothing | `eventSourceName` or `eventName` does not match the EventSource's name and map key, so the subject differs | Compare the dependency with `kubectl get eventsource <name> -o yaml`; on JetStream the subject is `default.<eventSourceName>.<eventName>` |
| Builds start for branches that should be excluded | Unanchored string value (`main` matches `maintenance`) | Anchor every pattern with `^...$` |
| A number filter passes for a value that is not a number | `Float()` returns 0 for non-numeric fields | Add a string filter or expr that checks the type, or compare with an expr that errors on strings |
| A string filter on a header never matches once anchored | The header value is an array; the path returns `["push"]` | Use `header.<Name>.0` |
| Every event is discarded after adding a transform | The filters still use pre-transform paths | Write filters against the transformed shape |
| An `or` dependency is discarded although another filter passed | The script filter raised a Lua error, which is fatal under any operator | Make the script total (handle missing fields), or move the logic to expr or data filters |
| An event with empty data passes data filters | Data, expr and script filters pass when `data` is null | Add a check that fails closed, for example a required context `type`, or reject empty data in the EventSource filter |
| Time filter never passes | `start`/`stop` written as `HH:MM`, or the window is in UTC while you meant local time | Use `HH:MM:SS` and set `timezone` |
| The same push fires two Workflows | The sender retried the webhook (new event ID), or two triggers both consume the dependency | Make actions idempotent; check the trigger list |
| After editing a dependency, events sent during the rollout never fired | The changed dependency's durable consumer was deleted and recreated with `DeliverNew` | Expect a gap on dependency edits; resend, or make edits when sources are quiet |
| `loggingFields` do not appear in logs; `errorOnFailedRound` does nothing | Both are ignored by the v1.9.11 code | Do not rely on them |

## Debugging

- **Status.** `kubectl -n argo-events get sensor ci-on-push -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason} {.message}{"\n"}{end}'`. `DependenciesProvided` and `TriggersProvided` come from validation; `Deployed` from the Deployment step.
- **Find the active replica.** Sensor pods carry `controller=sensor-controller` and `sensor-name=<name>`. With several replicas only the leader logs "Sensor started." and the subscription lines; with the `k8s` election, `kubectl -n argo-events get lease sensor-ci-on-push -o jsonpath='{.spec.holderIdentity}'` names it.
- **Raise the log level.** The logger reads `LOG_LEVEL` (`debug`, `info`, `warn`, `error`; default `info`). Set it on the Sensor, not the Deployment, because the controller overwrites the Deployment: `spec.template.container.env: [{name: LOG_LEVEL, value: debug}]`.
- **Log lines to grep for**, all at v1.9.11:
  - "Dependency expression for trigger run-ci: push" (info): what the trigger waits for.
  - "Subscribing to subject default.git-push.push with durable name group-..." (info): the subscription exists.
  - "not interested in dependency push (didn't pass filter)" (info, JetStream): the filters rejected the event.
  - "Event [ID '...', Source '...', Time '...', Data '...'] discarded due to filtering error: data filter error (path 'body.ref' does not exist)" (warn): a filter errored. The message includes the full event data, which matters if events carry secrets.
  - "Event [...] discarded due to filtering" (debug): a clean rejection; visible only at debug level.
  - "Event [...] passed but with filtering error" (warn): an `or` dependency passed despite an error in another filter type.
  - "failed to apply event transformation" (error): the transform failed and the event was dropped.
  - "Failed to get the dependency names, discarding it..." (error): an event arrived whose source and subject match no dependency of this trigger.
  - "Triggering actions after receiving dependency push" (info): filters passed and conditions held.
  - "EventBus connection lost, reconnecting..." (info): the 5-second connection daemon fired.
- **Look at the condition state.** With JetStream and the `nats` CLI pointed at the bus, the key-value bucket named after the Sensor holds `Triggers`, `Deps` (dependency hashes), `<trigger>/Expression` and one `<trigger>/<dependency>` key per saved event.
- **Metrics.** The Sensor exports `argo_events_action_triggered_total`, `argo_events_action_failed_total`, `argo_events_action_retries_failed_total` and `argo_events_action_duration_milliseconds` on port 7777 at `/metrics`. There is no metric for discarded events; a Sensor that silently filters everything shows flat trigger counters, so alert on "events sent by the EventSource but no actions triggered" over a window.
- **Test filters offline.** Paste a real event's data into a GJSON playground or run the jq program locally, then apply the regex with anchors. Most filter bugs are path or anchoring bugs.

## When to use Sensor filters

| Need | Choose | Why |
|---|---|---|
| Drop events no Sensor will ever want (health pings, noise) before they reach the bus | The EventSource-level `filter.expression` ([[03 - EventSources and Webhook Authentication]]) | Saves bus storage and Sensor work for every consumer |
| Select events for one particular trigger | Sensor dependency filters | Keeps the rule next to the trigger it guards; other Sensors can still consume the same events |
| Exact or pattern match on one field | Data filter with an anchored regex | Simple, declarative, reviewable |
| Numeric thresholds or combinations of fields | Expr filter | One expression over several typed fields |
| Logic that needs loops or string processing | Script filter, sparingly | Most powerful, hardest to review, runs code in the Sensor pod |
| Reshape or minimise data before filters and triggers | Transform (jq preferred) | Smaller events, fewer leaked headers, simpler paths |
| Act only in business hours | Time filter with `timezone` | Built in, daylight-saving aware |
| Block actions outside a change window | The action's own guard (Argo CD sync windows, Workflow `when`) | Time filters use event creation time and are bypassed by late delivery |
| Combine events from several sources | Trigger `conditions` | That is a trigger concern, not a filter ([[05 - Triggers and Trigger Conditions]]) |

## Sources

- `argo-events` `docs/concepts/sensor.md`, `docs/sensors/more-about-sensors-and-triggers.md`, `docs/sensors/transform.md`, `docs/sensors/ha.md` at v1.9.11
- `argo-events` `docs/sensors/filters/intro.md`, `ctx.md`, `data.md`, `expr.md`, `script.md`, `time.md` at v1.9.11
- `argo-events` `docs/metrics.md`, `docs/APIs.md` at v1.9.11
- `argo-events` `examples/sensors/github.yaml`, `filter-with-multiple-filters-mixed.yaml`, `transform.yaml` at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/sensor_types.go` (`SensorSpec`, `EventDependency`, `EventDependencyFilter`, `DataFilter`, `ExprFilter`, `TimeFilter`, `GetReplicas`) at v1.9.11
- `argo-events` `pkg/reconciler/sensor/validate.go` (`ValidateSensor`, `validateDependencies`, `validateEventFilter`, `validateLogicalOperator`), `pkg/reconciler/sensor/resource.go` (`buildDeployment`, `buildDeploymentSpec`) at v1.9.11
- `argo-events` `pkg/sensors/cmd/start.go` (`Start`), `pkg/sensors/listener.go` (`SensorContext.Start`, `listenEvents`, `getDependencyExpression`, `convertEvent`) at v1.9.11
- `argo-events` `pkg/sensors/dependencies/filter.go` (`Filter`, `filterEvent`, `filterExpr`, `filterData`, `filterContext`, `filterTime`, `filterScript`), `pkg/sensors/dependencies/transform.go` (`ApplyTransform`, `applyJQTransform`, `applyScriptTransform`) at v1.9.11
- `argo-events` `pkg/eventbus/jetstream/sensor/sensor_jetstream.go` (`Initialize`, `setStateToSpec`, `getDurableName`), `pkg/eventbus/jetstream/sensor/trigger_conn.go` (`Subscribe`, `processMsg`, `processDependency`, `purgeOldMsgs`) at v1.9.11
- `argo-events` `pkg/eventbus/stan/sensor/trigger_conn.go`, `pkg/eventbus/kafka/sensor/kafka_sensor.go` (`NewKafkaSensor`) at v1.9.11
- `argo-events` `pkg/shared/leaderelection/leaderelection.go` (`NewElector`), `pkg/shared/util/time.go` (`ParseTime`), `pkg/shared/util/retry.go` (`DefaultBackoff`), `pkg/shared/logging/logger.go`, `pkg/metrics/metrics.go` at v1.9.11
- `argo-events` `pkg/eventsources/events/events.go` (`WebhookEventData`, `GithubEventData`) at v1.9.11
- `argo-events` `go.mod` at v1.9.11 (govaluate, gjson v1.19.0, gojq v0.12.19, gopher-lua v1.1.2, sprig v3.3.0)
- `tidwall/gjson` `gjson.go` (`Result.String`, `Result.Float`) at v1.19.0
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)

## Key takeaways

- A Sensor is one Deployment; each trigger in it opens its own bus connection and subscribes only to the dependencies its conditions name.
- A dependency is addressed by `eventSourceName` and `eventName`; nothing checks that the pair exists, so a typo is silent.
- Per event the order is: de-duplication, dependency lookup, transform, filters, conditions. Every message is acknowledged after processing, including discarded ones.
- Filter types run in the order expr, data, context, time, script, combined by `filtersLogicalOperator`; entries inside `exprs` and `data` have their own operators; values inside one data entry are always OR.
- String data filters are unanchored regular expressions, non-numeric fields compare as 0, header values are arrays, and events with no data pass data, expr and script filters. Anchor, type-check and point paths at scalars.
- JetStream gives each trigger and dependency a durable consumer that starts at new messages, a one-minute ID cache, and a key-value bucket named after the Sensor for half-satisfied conditions. Editing a dependency resets its consumer.
- `loggingFields` and `errorOnFailedRound` have no effect at v1.9.11.

## Common misconceptions

- **"`value: [main]` matches the branch `main`."** It matches any ref containing `main`. Use `^refs/heads/main$`.
- **"Filter errors are logged loudly."** Clean rejections are logged at debug level only; under info level a misbehaving filter looks like silence.
- **"The Sensor de-duplicates webhook retries."** It de-duplicates bus redeliveries by event ID for one minute. A retried webhook is a new event with a new ID.
- **"Transforms run after filters, so filters see the original payload."** Transforms run first.
- **"More replicas means more throughput."** On NATS and JetStream buses extra replicas are standbys behind leader election. Only a Kafka bus spreads work across Sensor replicas.
- **"Time filters use the time the Sensor processes the event."** They use the CloudEvent `time` set when the EventSource built the event.
- **"`or` makes every filter error harmless."** A Lua script error discards the event under any operator.

## Self-check questions

1. A data filter has `path: body.ref`, `type: string`, `value: ["refs/heads/release"]`. Which of `refs/heads/release`, `refs/heads/release-2` and `refs/heads/prerelease-fix` pass, and why?
2. Why does `path: header.X-Github-Event` with value `^push$` never match, while the unanchored `push` does?
3. A dependency has `filtersLogicalOperator: or`, a data filter that passes and a script filter whose Lua indexes a nil field. What happens to the event?
4. In what order does the Sensor apply the transform, the five filter types and the trigger conditions?
5. Asha edits only the expr filter of dependency `push`. What happens to the JetStream durable consumer for that dependency, and what does that mean for events published during the rollout?
6. Why might the same commit start two builds even though the Sensor has an event-ID de-duplication cache?
7. A Sensor has `replicas: 3` on a JetStream bus. How many pods process events, and how is that decided?

> [!success]- Answers
> 1. The first two pass, and the third does not. The value is an unanchored Go regular expression matched with `regexp.Match`, so it passes for any field containing `refs/heads/release`: `refs/heads/release` and `refs/heads/release-2` both contain it, `refs/heads/prerelease-fix` does not (it contains `release` but not `refs/heads/release`). Anchor it as `^refs/heads/release$` or `^refs/heads/release-[0-9]+$` depending on intent.
> 2. Headers are stored as arrays, so that path returns the JSON array `["push"]`, whose `String()` is the raw text `["push"]`. `^push$` requires the whole text to be `push`; the unanchored `push` matches the substring. Use `header.X-Github-Event.0`.
> 3. It is discarded. `filterEvent` returns `false` with the error as soon as `filterScript` fails, regardless of the operator, so the passing data filter does not save it. The Sensor logs "discarded due to filtering error".
> 4. Transform first, then expr, data, context, time and script filters (combined by `filtersLogicalOperator`), then, only if the dependency passed, the trigger's condition evaluation.
> 5. The dependency's hash changes, so on start `setStateToSpec` deletes its stored partial state and its durable consumer. The new consumer is created with `DeliverNew()`, so events published after the old consumer stopped and before the new one was created are not delivered to the Sensor.
> 6. The cache only recognises the same event ID within one minute on one trigger connection. If the Git server retried the webhook, the EventSource created a new CloudEvent with a new random ID; if two triggers consume the dependency, each fires on its own. Idempotent actions (for example Workflow names derived from the SHA) are the fix.
> 7. One. `SensorContext.Start` runs leader election (Raft over the bus connection, or a Kubernetes Lease with the `k8s` annotation) sized by `spec.replicas`; only the leader calls `listenEvents`. The others wait and take over if the leader goes away.

## Exercises

1. Read `filterData` in `pkg/sensors/dependencies/filter.go` at v1.9.11 and write a table of every way a data entry can return an error. For each, decide whether you would rather it fail open or closed, and how you would rewrite the filter to get that.
2. In GitHub-style push payloads a branch deletion has `after` set to forty zeros. The example's SHA filter accepts it. Extend the example so deletions are rejected, using only data and expr filters, without a script.
3. Read `setStateToSpec` and `getChangedDeps` in `pkg/eventbus/jetstream/sensor/sensor_jetstream.go`. Predict exactly which keys and consumers are deleted when you (a) rename a trigger, (b) change one dependency's filter, (c) add a new dependency used by no trigger.
4. Design the filters for a Sensor that should start a nightly data import only when a file named `export-YYYY-MM-DD.csv` lands in a bucket between 01:00 and 05:00 Europe/Berlin time. Write the data and time filters, and explain what happens to a file uploaded at 04:59 that the Sensor processes at 05:03.
5. Take a Sensor from your own cluster or from `examples/sensors/` and audit every string data filter for anchoring and every number filter for type safety. Rewrite the ones that fail open.

## What changed in your mental model?

Before: a Sensor is a list of event names with some optional filters, and filters work the way their YAML reads. After: a Sensor is a small stream processor with one subscription per trigger and dependency, a fixed pipeline (de-duplicate, match, transform, filter, combine), and filter semantics that are defined by the Go code rather than by the YAML's appearance. String values are substring regexes, conversions default to permissive values, empty data passes, and rejections are quiet. Writing a filter is writing a security rule: anchor it, type it, and test it against real event data.

## Can you explain this to a teammate?

A teammate's Sensor fires builds for feature branches although the filter says `value: [main]`, and the logs show nothing useful. In two minutes, explain why the filter matches (unanchored regex), why the logs are quiet (rejections are debug level, passes are not "errors"), and the three changes you would make: anchor the pattern, point header paths at array elements, and set `LOG_LEVEL=debug` on the Sensor template while testing.

## Red-team this design

> Ravi builds a deploy Sensor. Its dependency listens to the GitHub EventSource and has a data filter `path: headers.X-Github-Event, type: string, value: [push]` and a second data filter `path: body.ref, type: string, value: [main]`, with `dataLogicalOperator: or` "so either condition is enough". A Lua script filter checks that `body.sender.login` is in an allow-list of maintainers. The trigger creates a Workflow that deploys `body.after`. To debug, the Sensor runs at `LOG_LEVEL=debug` in production, and the transform is omitted "to keep the full payload for auditing".

What can go wrong?

> [!success]- Discussion
> - **`or` between the two data filters:** any push to any branch passes (the header matches), and any event whose ref contains `main` passes regardless of type. The intent was `and`.
> - **Unanchored values:** `push` also matches `["push"]` only by accident and would match an event type containing `push`; `main` matches `maintenance`, `main-backup` and `not-main`. Anchor both and point the header path at `.0`.
> - **The allow-list in Lua:** script filters run after data filters and decide alone under `and`, but here the operator between filter types is the default `and`, so the script matters; a Lua error (a payload without `sender`) discards the event, which is fail-closed and fine, but the allow-list is code in the Sensor that reviewers rarely read. An expr filter with `login =~ "^(asha|ravi)$"` is reviewable.
> - **Sender identity from the payload:** `body.sender.login` is only trustworthy if the webhook is authenticated and its signature verified ([[03 - EventSources and Webhook Authentication]]). Without that, anyone who can reach the endpoint can claim to be a maintainer.
> - **Debug logging in production with full payloads:** the filter error and debug lines include the entire event data, so headers, signatures and anything secret in the body end up in the log pipeline. Use a jq transform to project only needed fields and keep `info` level in production.
> - **Deploying from the trigger:** the Sensor deploys `body.after` directly, bypassing Git and Argo CD. Have the Workflow update Git and let Argo CD deploy ([[01 - Event-Driven Architecture with Argo Events]]).

## Common interview and system-design question

*"How would you make sure an event-driven pipeline only reacts to the events it should, and how would you debug it when it does not?"* A strong answer separates where filtering happens (at the source to drop noise for everyone, at the consumer for per-action rules, inside the action as a last guard), insists on exact, anchored, typed matching against a known payload shape, and treats filter rules as security rules when they gate deployments. It mentions authenticating the source before trusting payload fields, minimising payloads before they spread, idempotent actions because de-duplication windows are short and retries create new events, and observability for rejections (debug logs, counters of events in versus actions out). With Argo Events it names dependencies, transforms, the five filter types and their order, and the JetStream consumer and key-value behaviour.

## What to build next

Read [[05 - Triggers and Trigger Conditions]] to see what happens after an event passes its filters: how conditions combine dependencies, how parameters copy event data into the Workflow, and how retries, rate limits and dead-letter triggers behave. Then audit one of your Sensors against the failure-mode table above.

**Next:** [[05 - Triggers and Trigger Conditions]]
