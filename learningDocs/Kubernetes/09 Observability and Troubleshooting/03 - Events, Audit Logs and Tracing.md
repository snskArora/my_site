#kubernetes #operations #security

# Events, Audit Logs and Tracing

> [!abstract] What you will learn
> - Which of the three records answers which question: what a component noticed, who asked the API server for what, and where the time went.
> - Both Event APIs and both recorders, field by field, and the exact limits that make events merge, disappear or show an old count.
> - How the one-hour lifetime of events works in etcd, and how to read events without being misled.
> - How the API server builds an audit event, which stages and levels exist, and how a policy is evaluated rule by rule.
> - What the audit backends do under load, what is lost when they fail, and what auditing costs.
> - Which spans the API server, the kubelet, etcd and containerd can produce, and where the trace context is passed on and where it stops.
> - How to combine all three to find out who deleted a Deployment and why a pod died.

## Summary

Kubernetes keeps three records of what happened. They are written by different code, for different readers, with different promises.

| | Events | Audit log | Traces |
|---|---|---|---|
| Question | What did a component notice or do? | Who asked the API server for what, and what was the answer? | Where did the time of one operation go? |
| Written by | The kubelet, the scheduler, controllers | Each API server, for its own requests | The API server and the kubelet, if configured |
| Stored in | etcd, as API objects | A file, or an outside HTTP service | An outside trace store |
| Default | On, kept for 1 hour | Off | Off |
| Promise | Best effort. Merged, dropped and expired | Complete within the policy, as long as the backend keeps up | A sample |
| Read with | `kubectl events`, `kubectl describe` | A log search | A trace viewer |

Three sentences are worth remembering:

1. **An event does not say who asked.** It names the component that reported it. "Who" is only in the audit log.
2. **The audit log does not say why a container died.** It sees API requests, and a crash is not an API request. "Why" is in events, in the Pod's status and in the logs ([[01 - Logging]]).
3. **Neither exists by itself when you need it.** Events are gone after an hour, and audit is off until you configure it. Both have to be arranged before the incident.

One word causes confusion. An *Event* in the API groups core and `events.k8s.io` is an object about something in the cluster. An *audit event* (`audit.k8s.io`) is a log record about one request. They share only the name. A *watch event* is a third thing, a message in a watch stream.

This file describes Kubernetes v1.38.0.

## Events: the object

An Event is a normal API object with a namespace, a name and a lifetime. The API documentation tells consumers what not to expect: events are "informative, best-effort, supplemental data", and nobody should rely on the timing or on the continued existence of a reason. So a program must not make decisions from events. It should read `status` and conditions.

### One object, two APIs

There are two APIs for the same stored object:

- **core `v1`**, the original.
- **`events.k8s.io/v1`**, stable since v1.19 (KEP-383). It was designed to make events cheaper and easier to process by machine.

Both are served from the same storage: the storage factory declares the two resources as cohabiting (`pkg/kubeapiserver/default_storage_factory_builder.go`), and the server converts the fields. An event written through one API can be read through the other.

| Meaning | core `v1` | `events.k8s.io/v1` |
|---|---|---|
| Object that the event is about | `involvedObject` | `regarding` |
| Second object, for example the preemptor | `related` | `related` |
| Short machine-readable cause | `reason` | `reason` (required, at most 128 characters) |
| What was done or tried | `action` | `action` (required, at most 128) |
| Text for people | `message` | `note` (at most 1,024 bytes) |
| Severity | `type`: `Normal` or `Warning` | `type` (required) |
| Reporting component | `source.component`, and `reportingComponent` | `reportingController` (required) |
| Reporting instance | `source.host`, and `reportingInstance` | `reportingInstance` (required, at most 128) |
| Time | `firstTimestamp`, `lastTimestamp` | `eventTime` (required, microseconds) |
| Repeats | `count` | `series.count`, `series.lastObservedTime` |

The older time and count fields appear in the newer API as `deprecatedFirstTimestamp`, `deprecatedLastTimestamp`, `deprecatedCount` and `deprecatedSource`.

The two APIs also validate differently (`pkg/apis/core/validation/events.go`). Through `events.k8s.io/v1` the required fields are enforced, the deprecated fields must be empty on creation, and on update practically everything except the metadata and `series` is immutable. Through core `v1` almost nothing is checked, so that old clients keep working. This has one visible effect: the message of a core event can change with each repeat, and the note of a new-style event never does.

An event lives in the namespace of its object. An event about a cluster-scoped object, such as a Node, goes to the namespace **`default`** (`makeEvent` in both recorders).

> [!warning] An event is a claim, not evidence
> The API server does not check whether an event is true. Anybody with `create` on `events` can write one about any object in the namespace, and the default roles `edit` and `admin` include that right ([[03 - Authorization and RBAC]]). For a security question, use the audit log.

## Events: the two recorders

Components do not call the API for each event. They use one of two libraries in client-go. [[01 - Controllers, Informers and the Reconciliation Loop]] compares them briefly. This section covers what decides whether you see an event.

| Component in v1.38.0 | Library | Writes to |
|---|---|---|
| kubelet, kube-controller-manager, cloud-controller-manager | `tools/record` | core `v1` |
| kube-scheduler, kube-proxy | `tools/events` | `events.k8s.io/v1` |
| kube-apiserver, the loops that repair Service IP and node port allocation | `tools/events` | `events.k8s.io/v1` |
| kube-apiserver, the loop for the default ServiceCIDR | `tools/record` | core `v1` |

(Derived from the callers of `NewBroadcaster`. The scheduler goes through an adapter that falls back to the older library if the server does not offer `events.k8s.io/v1`.)

### The shared front part

`Eventf(...)` builds the object and puts it into a **broadcaster**, a queue of 1,000 entries. The call never blocks. If the queue is full, the event is dropped, and the component logs `Unable to record event: too many queued events, dropped event`. One goroutine takes events out and sends them, one at a time.

What happens on an error is the most important difference between "delayed" and "lost":

- **The server cannot be reached** (a transport error): try again, up to 12 attempts, about 10 seconds apart. That is roughly 100 to 110 seconds of waiting in the older library. All later events wait in the queue behind it.
- **The server answered with an error status**: do not try again. A 403, a validation error, a 429 from `EventRateLimit` or a namespace that is being deleted loses the event at once.

### `tools/record`: aggregate, count, filter

Each event passes three steps in the `EventCorrelator` (`staging/src/k8s.io/client-go/tools/record/events_cache.go`). Each step uses a different key, and each remembers at most 4,096 keys.

| Step | Two events belong together if they have the same | Rule |
|---|---|---|
| 1. Aggregate | source, object, type, reason | From the 10th *different* message on, replace the event by one with the message `(combined from similar events): ...` The memory resets when 10 minutes pass without such an event |
| 2. Count | the above plus the field path and the message | First time: create. Later: patch `count`, `lastTimestamp` and `message` |
| 3. Filter | source, object, type | Token bucket with 25 tokens, refilled with 1 token every 5 minutes. No token: skip silently |

Four consequences follow from the order and the keys (derived from the code):

- **The filter does not look at the reason.** All `Warning` events from one kubelet about one pod share 25 tokens, across all containers of that pod. A readiness probe that fails every 5 seconds uses them up in two minutes. After that, a new and more important warning such as `FailedMount` is most likely dropped. The absence of a warning about a noisy pod proves nothing. `Normal` events have their own bucket.
- **A repeat costs a token too.** The filter limits writes, not only new objects.
- **Dropped repeats are still counted.** Step 2 runs before step 3. When a later event gets through, `count` jumps to the full number.
- **The memory is in the process.** After a restart of the kubelet or a change of the leading controller manager, the same problem starts a new Event object with a count of 1 and a full bucket.

### `tools/events`: series

The newer library has no aggregation by message and no token bucket. It groups identical events into a **series** (`staging/src/k8s.io/client-go/tools/events/event_broadcaster.go`). The key consists of type, action, reason, reporting controller, reporting instance, `regarding` and `related`. The note is **not** part of it.

| Moment | What happens in the process | What the API shows |
|---|---|---|
| First occurrence | Stored in the cache | A new Event without `series` |
| Second | `series` is created with `count: 2` | One patch: `series.count: 2` |
| Third and later | Count and time change in memory | Nothing |
| Every 30 minutes | The refresh loop writes every series | The current count. The write also renews the lifetime |
| Quiet for 6 minutes | The finishing loop, which runs every 6 minutes, writes the final count and forgets the series | The final count |
| Single event older than 6 minutes | Forgotten | Unchanged. The next occurrence is a new Event |

So `series.count` can be up to 30 minutes old. This is a deliberate trade: a repeated event costs a few writes per hour, whatever its frequency.

The series keeps the note of its *first* occurrence. But `regarding` contains the object's `resourceVersion`, which the recorder copies from the object it was given. If the object changes in between, the key is different and a new Event begins. A Pod that cannot be scheduled is a good example. When the reason changes, the scheduler also writes a new message into the `PodScheduled` condition, which changes the Pod, so a new event with the new text follows at a later attempt. When the event and the condition disagree, believe the condition.

> [!info] Why two designs?
> The old library protects the cluster by throwing events away. KEP-383 wanted structured events at a predictable cost, so the new library compresses repeats without a budget. The price is that the new library has no brake against many *different* events. That is one reason to keep reasons and actions few and fixed.

### More limits on the way

- **The kubelet's client**: `eventRecordQPS` 50 per second, `eventBurst` 100.
- **`EventRateLimit`**, an admission plugin: alpha since v1.13 and off by default. It is a validating plugin that sees creations and changes of Events through both APIs, and answers 429 when a bucket is empty. Limits are per `Server`, `Namespace`, `User` or `SourceAndObject`. Because recorders do not retry an error status, a limited event is lost.

```yaml
# not-validated: configuration file of an admission plugin, not an API object
apiVersion: eventratelimit.admission.k8s.io/v1alpha1
kind: Configuration
limits:
  - type: Namespace
    qps: 50
    burst: 100
    cacheSize: 2000
```

`qps` and `burst` must be positive, and `cacheSize` defaults to 4,096. The file is named in the `--admission-control-config-file` ([[05 - Admission Control, Webhooks and CEL Policies]]). The case for a separate etcd for Events is in [[08 - Scale Limits and Performance]].

## Events: lifetime

The API server flag `--event-ttl` sets how long an event lives. The default is 1 hour. No controller cleans up. The mechanism is an etcd **lease**, an expiry timer to which keys can be attached ([[01 - etcd Internals - Raft, MVCC and bbolt]]):

1. The event registry returns the TTL for every write of an event (`TTLFunc` in `pkg/registry/core/event/storage/storage.go`).
2. The storage layer asks its lease manager for a lease. Creating leases is expensive, so one is shared: it is granted for the TTL plus a small extra, and reused while it still has at least the full TTL left. The extra is 5% of the TTL, at most 60 seconds. A lease takes at most 1,000 objects (`staging/src/k8s.io/apiserver/pkg/storage/etcd3/lease_manager.go`).
3. When the lease expires, etcd deletes all its keys. Watchers see normal deletions.

With the default, a lease is granted for 3,600 + 60 = 3,660 seconds. An event therefore disappears between 60 and 61 minutes after its **last write**. A patch of the count attaches the event to a new lease, so a problem that keeps repeating keeps its event alive, and a single event is gone after an hour. A change of the etcd leader restarts lease timers, so it can take longer.

Events are special in two more ways. They are not kept in the API server's watch cache, so every list goes to etcd ([[03 - Storage, Resource Versions and the Watch Cache]]). And they do not belong to their object: deleting a Pod leaves its events in place until they expire. Deleting the *namespace* deletes them.

### Why an event is missing

| You see | Cause | Where to look instead |
|---|---|---|
| Nothing about an old incident | The TTL has passed | An exported copy, component logs |
| Nothing, although the pod has problems now | The token bucket is empty | `status`, conditions, the kubelet's log |
| Nothing after an API server outage | 12 attempts failed, or the queue was full | The component's log |
| Nothing in the namespace being deleted | New objects are refused there | The namespace's conditions |
| No event about a node | It is in the namespace `default` | `kubectl events -n default --for node/<name>` |
| Fewer objects than occurrences | Counting, aggregation or a series | `count` or `series.count` |

If you need events for longer than an hour, export them. Raising `--event-ttl` keeps every event in etcd for longer and multiplies their number there. An exporter is a program that watches events and writes them to your log system. It can use either API. It must expect duplicates after a reconnect, and updates of the same object as counts rise.

## Events: reading them

| | `kubectl events` | `kubectl get events` |
|---|---|---|
| Order | By time: the last time in the series, else `lastTimestamp`, else `eventTime` | None. The server returns them in the order of their keys, which is by namespace and name |
| Filter by object | `--for TYPE/NAME` | `--field-selector` |
| Filter by severity | `--types=Warning` | `--field-selector type=Warning` |
| Repeats | In the column LAST SEEN, such as `2m (x14 over 30m)` | Column COUNT, with `-o wide` |
| Labels, `-o wide`, custom columns | No | Yes |

An event's name is the object's name followed by a time in hexadecimal, so the default order of `kubectl get events` groups by object. `--sort-by=.lastTimestamp` is a popular but bad choice: events of the scheduler and kube-proxy have no `lastTimestamp`. `--sort-by=.metadata.creationTimestamp`, which the documentation's quick reference uses, works for all events, but it sorts by the *first* occurrence.

`--for` is translated into a field selector on the server: kind, API version and name (`staging/src/k8s.io/kubectl/pkg/cmd/events/events.go`). It does not include the UID. For a StatefulSet pod that was replaced under the same name, it shows the events of both pods. `kubectl describe` does add the UID and shows only the events of the current object. This also means that `describe` cannot help once the object is gone, while `kubectl events --for pod/web-7d9f-abcde` still works.

These field selectors work (`pkg/apis/core/v1/conversion.go`, `pkg/apis/events/v1/conversion.go`):

| core `v1` | `events.k8s.io/v1` |
|---|---|
| `involvedObject.kind`, `.namespace`, `.name`, `.uid`, `.apiVersion`, `.resourceVersion`, `.fieldPath` | the same with `regarding.` |
| `reason`, `type`, `metadata.name`, `metadata.namespace` | the same |
| `reportingComponent` | `reportingController` |
| `source` | not available |

A selector on `source` also finds new-style events, because the server uses the reporting controller when the source is empty. Selectors cannot compare times or search in text. They save network traffic, not etcd work: the API server still reads the namespace's events and filters them.

```bash
kubectl events -n shop --types=Warning
kubectl events -n shop --for deployment/web --watch
kubectl get events -A --field-selector reason=FailedScheduling,type=Warning
kubectl get events -n shop --field-selector involvedObject.uid=<uid> -o yaml
```

`kubectl get events` can print whichever API you ask for: `kubectl get events.events.k8s.io` shows the newer form.

## Audit: how a record is made

Auditing happens inside `kube-apiserver`, in the filter chain that every request passes ([[01 - The API Server Request Path]]). It needs two things: a **policy file** (`--audit-policy-file`) that decides what to record, and at least one **backend** that stores it. With only one of the two, nothing is recorded. Both are read at start-up, so a changed policy needs a restart of the API server.

1. The very first filter gives the request an **audit ID**. It takes the header `Audit-ID` from the client if there is one, otherwise it generates a UUID. The ID goes back to the client in the response header.
2. After authentication, the audit filter compares the request with the policy and fixes a level for it. This happens once per request.
3. The filter fills in the metadata: user, verb, URI, addresses, object.
4. While the request is processed, other parts of the server add to the same record: the impersonated user, the authorization decision, bodies, annotations.
5. At each **stage** the current state of the record is sent to the backends, unless the stage is omitted.

```mermaid
sequenceDiagram
  participant C as "Client"
  participant A as "Audit filter"
  participant R as "Rest of the chain"
  participant B as "Backend"
  C->>A: "request, user already known"
  A->>A: "evaluate the policy, first match wins"
  A->>B: "RequestReceived"
  A->>R: "impersonation, fairness, authorization, handler"
  R-->>A: "adds annotations and bodies"
  R-->>C: "headers. Long-running requests only: ResponseStarted"
  R-->>C: "body"
  A->>B: "ResponseComplete, or Panic"
```

The position of the filter explains several properties:

- It runs **after authentication**, so it knows the user. A failed authentication takes a separate path, described below.
- It runs **before impersonation**, so policy rules match the *real* user, and the record can name both.
- It runs **before priority and fairness and before authorization**, so requests refused with 429 or 403 there are recorded.
- What never reaches it is not recorded: a failed TLS handshake, or a request refused during shutdown.

### Stages

| Stage | When | Which requests |
|---|---|---|
| `RequestReceived` | Before the request goes further | All that were authenticated |
| `ResponseStarted` | Headers sent, body not yet | Long-running requests: `watch`, `proxy`, and the subresources `exec`, `attach`, `portforward`, `log`, `proxy`. Also failed authentications |
| `ResponseComplete` | The response is finished | All that were authenticated |
| `Panic` | The handler crashed. The status is set to 500 | Instead of `ResponseComplete` |

So a normal request produces two records and a watch three, all with the same `auditID`. `RequestReceived` holds nothing that the last record does not repeat, except the proof that the request arrived. That is why most policies omit it. For a watch or an `exec` session, `ResponseComplete` appears only when it ends, perhaps hours later. Its `requestReceivedTimestamp` and `stageTimestamp` give you the start and the duration.

> [!warning] Omitting `ResponseStarted` hides failed logins
> A request with a bad credential is recorded only at the stage `ResponseStarted` (`WithFailedAuthenticationAudit` in `staging/src/k8s.io/apiserver/pkg/endpoints/filters/authn_audit.go`). The documentation describes this stage as one for long-running requests, so it looks like a safe way to save space on watches. A policy that omits it everywhere records no 401 at all. Omit it only in the rules for the noisy watches.

### Levels

| Level | Recorded |
|---|---|
| `None` | Nothing |
| `Metadata` | Who, what, when, from where, the result, and most annotations |
| `Request` | The above and the request body |
| `RequestResponse` | The above and the response body |

Bodies are recorded only for resource requests. A list at `RequestResponse` contains every object in the list.

The request body needs some care when you read it:

- For a **patch**, `requestObject` is the patch, not the object. Its form depends on the patch type.
- For a **create or update**, it is the object after decoding, encoded again as JSON. Decoding fills in defaults, so you also see fields that the user did not send. Changes by admission are not in it.
- For a **delete**, it is the `DeleteOptions`, if the client sent any.

### The record, field by field

| Field | Meaning, and what to watch out for |
|---|---|
| `auditID` | The same for all stages. The client can choose it, so it is not guaranteed to be unique |
| `level`, `stage` | See above |
| `requestURI`, `verb` | The raw URI, and the Kubernetes verb. For non-resource requests the verb is the HTTP method in lower case |
| `user.username`, `.uid`, `.groups`, `.extra` | The authenticated caller |
| `impersonatedUser` | Set if the request used impersonation. Authorization then applied to this user |
| `authenticationMetadata.impersonationConstraint` | Only for constrained impersonation: the verb that allowed it |
| `sourceIPs` | From `X-Forwarded-For`, `X-Real-Ip` and the connection. The API documentation warns that all but the last can be set freely by the client |
| `userAgent` | Chosen by the client. Cut at 1,024 characters |
| `objectRef` | `resource`, `subresource`, `namespace`, `name`, `apiGroup`, `apiVersion`, and sometimes `uid` and `resourceVersion` |
| `responseStatus` | `code`, and for errors `reason` and `message`. If the response is a `Status` object, its details too |
| `requestObject`, `responseObject` | Bodies, depending on the level |
| `requestReceivedTimestamp`, `stageTimestamp` | Microseconds |
| `annotations` | Notes of other components. See below |

The credential itself is never recorded. But `user.extra` contains `authentication.kubernetes.io/credential-id`, a fingerprint of a client certificate (`X509SHA256=...`) or the ID of a token (`JTI=...`). With it you can follow one stolen token even if many programs share the user name. For a pod's token, `extra` also names the pod and the node. See [[02 - Authentication]] and [[04 - Service Accounts and Workload Identity]].

## Audit: the policy

A policy is a list of rules. For each request, the API server goes through the list from the top. **The first rule that matches decides, and the rest is ignored.** If no rule matches, the level is `None`. There is no way to combine two rules.

### What a rule can match

All fields that are set must match. An empty or missing field matches everything.

| Field | Matches | Details |
|---|---|---|
| `users` | The authenticated user name | Exact. No wildcards. Not the impersonated user |
| `userGroups` | At least one group of the user | Exact |
| `verbs` | The Kubernetes verb, or the lower-case HTTP method | Exact |
| `namespaces` | The namespace of the request | `""` means requests without a namespace. A list over all namespaces has none, so `namespaces: ["shop"]` does not match it. A request for the Namespace object `shop` itself does match |
| `resources[].group` | The API group, without a version | `""` is the core group. `*` for all groups works since v1.36 |
| `resources[].resources` | Resource, or resource and subresource | `pods` does **not** include `pods/log`. `*` matches everything, `*/scale` matches that subresource everywhere. An empty list matches all in the group, with subresources |
| `resources[].resourceNames` | The name in the request | A create request has no name in its URL, so it does not match |
| `nonResourceURLs` | Paths such as `/healthz*` | `*` only at the end. Cannot be combined with `resources` or `namespaces` |

A rule also has settings: `level` (required), `omitStages` and `omitManagedFields`. The policy has the last two as well. Stages are added together: a stage is omitted if the policy *or* the rule names it. For `omitManagedFields`, the rule wins over the policy. It removes `metadata.managedFields` from recorded bodies, which can be a large part of an object ([[06 - Declarative Management and Server-Side Apply]]).

> [!question] Verify against current documentation
> The API reference describes `pods/*` as "all subresources of pods". Test on your version whether such a rule also covers requests for `pods` itself. Until you know, do not use this form in a `None` rule. List the subresources by name.

### How a policy file fails

- **A wrong value**, such as an unknown level or a policy without rules, stops the API server at start.
- **An unknown field does not.** The file is first read strictly. If that fails because of an unknown or duplicate field, the server logs `Audit policy contains errors, falling back to lenient decoding` and ignores the field (`staging/src/k8s.io/apiserver/pkg/audit/policy/reader.go`).

> [!danger] A typo can switch auditing off
> A rule with `level: None` and the misspelled field `resource:` has no valid condition left, so it matches every request. If it is the first rule, nothing is recorded, and the only hint is one warning in the log at start. After each change of the policy, search the log for that message, and confirm that a test request appears.

### A policy to start from

This is my example. It favours changes over reads, and it keeps secret values out of the log. The documentation also points to the policy in the script `cluster/gce/gci/configure-helper.sh` as a starting point.

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
omitManagedFields: true
rules:
  - level: None
    nonResourceURLs: ["/healthz*", "/livez*", "/readyz*"]
  - level: None
    resources:
      - group: ""
        resources: ["events"]
      - group: events.k8s.io
        resources: ["events"]
  - level: None
    userGroups: ["system:nodes"]
    verbs: ["get", "update"]
    resources:
      - group: coordination.k8s.io
        resources: ["leases"]
  - level: Metadata
    resources:
      - group: ""
        resources: ["secrets", "configmaps", "serviceaccounts/token"]
      - group: authentication.k8s.io
        resources: ["tokenreviews"]
  - level: Metadata
    verbs: ["get", "list", "watch"]
  - level: Request
    resources:
      - group: ""
      - group: apps
      - group: batch
      - group: networking.k8s.io
      - group: rbac.authorization.k8s.io
      - group: admissionregistration.k8s.io
  - level: Metadata
```

Why this order: the exceptions come first, because a later rule cannot take anything back. Rule 4 protects secrets, ConfigMaps and tokens and must stand before every rule that records bodies. The last rule catches what nobody thought of, for example custom resources.

> [!warning] Secrets in the audit log
> At `Request`, a new Secret is in the log in readable form (base64 is not encryption). At `RequestResponse`, so is every Secret that somebody reads, and every new token from `serviceaccounts/token`. A custom resource that carries a password has the same problem. The URI is recorded at every level, and for `exec` it contains the command with its arguments.

## Audit: annotations

Annotations are the most useful part of a record, because they tell you why the server decided as it did. They are part of the audit event and are not stored on the object. A key can be set only once per request; a later different value is ignored.

| Annotation | Set when | Source |
|---|---|---|
| `authorization.k8s.io/decision`: `allow` or `forbid`, and `authorization.k8s.io/reason` | The authorization filter ran. Missing for 401, and for 429 from priority and fairness. If the authorizer itself failed, only the reason `internal error` is set | `apiserver/pkg/endpoints/filters/authorization.go` |
| `pod-security.kubernetes.io/enforce-policy`, `audit-violations`, `exempt`, `error` | Pod Security Admission evaluated the request | `pod-security-admission/admission/admission.go` |
| `validation.policy.admission.k8s.io/validation_failure` | A binding with the action `Audit` failed | `apiserver/pkg/admission/plugin/policy/validating/dispatcher.go` |
| `<policy name>/<key>` | A ValidatingAdmissionPolicy defines `auditAnnotations` | the same |
| `mutation.webhook.admission.k8s.io/round_N_index_M` | A mutating webhook was called | `apiserver/pkg/admission/plugin/webhook/mutating/dispatcher.go` |
| `patch.webhook.admission.k8s.io/round_N_index_M` | It changed the object. Only from the level `Request` | the same |
| `failed-open.mutation.webhook.admission.k8s.io/...`, `failed-open.validating.webhook.admission.k8s.io/...` | A webhook failed and the request went on | both dispatchers |
| `authentication.kubernetes.io/issued-credential-id` | A service account token was issued. The value matches the later `credential-id` | `pkg/registry/core/serviceaccount/storage/token.go` |
| `authentication.k8s.io/stale-token` | A pod uses a token past its intended lifetime | `pkg/serviceaccount/claims.go` |
| `authentication.k8s.io/legacy-token` | A long-lived token from a Secret was used | `pkg/serviceaccount/jwt.go` |
| `k8s.io/deprecated`, `k8s.io/removed-release` | The API version is deprecated | `apiserver/pkg/endpoints/metrics/metrics.go` |
| `apiserver.latency.k8s.io/...` | The request took more than 500 ms and is not a watch | `apiserver/pkg/endpoints/filters/audit.go` |
| `audit.k8s.io/truncated` | The bodies were removed because of the size | `apiserver/plugin/pkg/audit/truncate` |

The **latency** group has one value per layer, and only for layers that took part: `authentication`, `impersonation`, `apf-queue-wait`, `authorization`, `mutating-webhook`, `validating-webhook`, `etcd`, `decode-response-object`, `transform-response-object`, `serialize-response-object`, `response-write` and `total`. `apf-queue-wait` is the time in the queue of API Priority and Fairness ([[04 - API Priority and Fairness]]). It is the only thing about priority and fairness in the audit record; the priority level is not there. On a server without tracing, this is the cheapest way to learn why a request was slow.

What the policy annotations mean is explained in [[05 - Admission Control, Webhooks and CEL Policies]] and [[06 - Pod Security - Security Contexts and Pod Security Standards]].

## Audit: what is not in it

| Activity | In the audit log? |
|---|---|
| Objects delivered by a watch | No. You see that the watch began and ended, not what it carried |
| Input and output of an `exec` session | No. You see the request with its command |
| Direct calls to the kubelet API | No. Documented under "API Server Bypass Risks". Calls through `nodes/proxy` appear, as requests to that subresource |
| Direct access to etcd | No |
| A static pod started from a file on a node | No. Only the mirror Pod appears, created by `system:node:<name>` |
| A container that crashed or was restarted by the kubelet | Only indirectly, as patches of `pods/status` by the node |
| Requests to an aggregated API | Yes, at the front, with metadata but without bodies. The extension server has its own audit log if its operator configures one. The audit ID is passed on, so the two can be joined |
| The separate steps inside one request | No. There is one record for each request. An eviction is recorded as `create` on `pods/eviction`, so when you search for deleted Pods, search for that subresource as well as for `delete` on `pods` |

Each API server writes only the requests that it handled itself. With three of them, you need all three logs.

One trap concerns `exec`. Current kubectl versions open `exec`, `attach` and `port-forward` over WebSocket, which begins with an HTTP `GET`. The audit verb is therefore `get`, although the user also needs the permission `create`. In rules, alerts and searches, match the subresource and leave the verb out.

## Audit: the backends

### Log backend

`--audit-log-path` names a file, or `-` for standard output. Each record is one line of JSON. The file is created with mode 0600.

| Flag | Default |
|---|---|
| `--audit-log-maxsize` | 100 (MB). 0 turns rotation off |
| `--audit-log-maxbackup` | 100 files. 0 means no limit |
| `--audit-log-maxage` | 366 days. 0 means no limit |
| `--audit-log-compress` | `false` |
| `--audit-log-format` | `json`. `legacy` is one line of text |
| `--audit-log-mode` | `blocking` |

The limits for age and number are new in v1.36. Before that, old files were never deleted, and a full disk could stop a control plane node. Now the risk is the opposite: a busy server reaches 100 files within hours. The arithmetic is in [[12 - Cluster Hardening and Benchmarks]].

### Webhook backend

`--audit-webhook-config-file` names a file in kubeconfig format that contains the address and the credentials of an HTTP service. Batches are sent as an `EventList` by POST.

### Modes

| Mode | Behaviour | If storing fails |
|---|---|---|
| `blocking` (default for the log) | The request waits until the record is written | The record is lost, the request goes on |
| `blocking-strict` | The same | A failure at `RequestReceived` refuses the request with 500. Later failures do not |
| `batch` (default for the webhook) | The record goes into a buffer, and the request continues | The record is lost, the request goes on |

`blocking-strict` works only if `RequestReceived` is not omitted. With `omitStages: ["RequestReceived"]`, there is no write at that stage that could fail, so the mode has no more effect than `blocking` (derived from `ProcessEventStage` in `apiserver/pkg/audit/context.go`).

### Batching

| Setting (`--audit-webhook-batch-...`) | Webhook | Log, if set to `batch` |
|---|---|---|
| `buffer-size` | 10,000 records | 10,000 |
| `max-size` | 400 records per batch | 1 |
| `max-wait` | 30 s | not used |
| `throttle-enable` | `true` | `false` |
| `throttle-qps` | 10 batches per second | not used |
| `throttle-burst` | 15 | not used |

A batch is sent when it has 400 records or after 30 seconds. If the buffer is full, new records are dropped with the error `audit buffer queue blocked`.

A failed batch is tried again after 10, 15, 22.5 and 33.75 seconds, each plus up to 20%: five attempts in total, for any kind of error. The first value is `--audit-webhook-initial-backoff`. After that, the batch is lost. Batches are sent in parallel, so a slow receiver does not fill the *buffer*. The waiting batches pile up in the *memory* of the API server, and their number is not limited (`plugin/pkg/audit/buffered/buffered.go` has a TODO about it).

On a clean shutdown, the server sends what is still buffered. A crash loses it.

### Truncation

It is off by default. `--audit-log-truncate-enabled` or `--audit-webhook-truncate-enabled` turns it on, with 100 KiB per record (`...-truncate-max-event-size`) and 10 MiB per batch (`...-truncate-max-batch-size`). If a record is too large, both bodies are removed, and it gets the annotation `audit.k8s.io/truncated`. If it is still too large, it is discarded and counted as an error.

### Watching the audit system

| Metric (all alpha) | Meaning |
|---|---|
| `apiserver_audit_event_total` | Records handed to the backends |
| `apiserver_audit_level_total{level}` | Requests by level, including `None` |
| `apiserver_audit_error_total{plugin}` | Records lost. `plugin` names the part that failed: `buffered`, `truncate`, `log`, `webhook` |
| `apiserver_audit_requests_rejected_total` | Requests refused in `blocking-strict` |

A lost record is also written to the API server's normal log as one line of text, without the bodies. So `Error in audit plugin` in the log is worth an alert, and that log can fill quickly when a webhook is down.

## Tracing: the model

A **trace** describes one operation. It consists of **spans**: named steps with a start, an end, attributes and a parent. Together they form a tree. OpenTelemetry is the standard project for producing such data, and OTLP (OpenTelemetry Protocol) is its wire format. A **collector** is a program that receives spans and passes them on to a trace store.

For spans from different programs to join one trace, the caller sends its trace ID, its span ID and a flag "sampled" along with the request. Kubernetes uses the W3C Trace Context format, the HTTP header `traceparent` (and the same as gRPC metadata). Passing it on is called **propagation**.

The feature is stable since v1.34 for the API server (KEP-647) and for the kubelet (KEP-2831). Both feature gates, `APIServerTracing` and `KubeletTracing`, are gone from the v1.38.0 code, so do not set them. Nothing is exported until you configure it. Names of spans and attributes may still change: the documentation gives no guarantee for them.

No other component of kubernetes/kubernetes exports spans in v1.38.0. The scheduler, the controller manager and kube-proxy create no trace provider (derived from the callers of the tracing packages).

## Tracing: configuration

The API server reads a file named by `--tracing-config-file`:

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: apiserver.config.k8s.io/v1
kind: TracingConfiguration
endpoint: localhost:4317
samplingRatePerMillion: 100
```

The kubelet has the same two fields in its configuration file:

```yaml
# not-validated: kubelet configuration file, not an API object
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
tracing:
  endpoint: localhost:4317
  samplingRatePerMillion: 100
```

| Field | Default | Rules |
|---|---|---|
| `endpoint` | `localhost:4317` | OTLP over gRPC. Schemes: none, `dns`, `unix`, `unix-abstract`. An `http://` address is refused |
| `samplingRatePerMillion` | Unset: start no traces | 0 to 1,000,000 |

> [!warning] The connection is not encrypted
> The API reference states it: the connection is insecure and does not support TLS. The recommended value is to leave `endpoint` unset and run a collector on the same machine. The documentation allows headers with credentials through `OTEL_EXPORTER_OTLP_HEADERS`; they would then cross the network in clear text. Spans contain request URIs, names of objects and user agents.

Some OpenTelemetry environment variables work as well, for example `OTEL_RESOURCE_ATTRIBUTES` to add a cluster name. The API server reports itself with the service name `apiserver`, the kubelet with `kubelet` and its host name.

### Sampling

The sampler is **parent-based** (`staging/src/k8s.io/component-base/tracing/utils.go`):

- If a span has a parent, it follows the parent's decision, whatever the rate says.
- If it has none, it is the root of a new trace, and the rate decides: at 100 per million, 1 in 10,000.

So the rate counts *traces*, not spans. A trace is recorded as a whole within the components that share it. And a rate of 0, or an unset rate, does not mean "never". It means "only if a trusted caller asks".

### Whom the API server trusts

A caller that can set "sampled" decides how much work and data the API server produces. KEP-647 names this as the main risk. So the API server asks who is calling (`notSystemPrivilegedGroup` in `staging/src/k8s.io/apiserver/pkg/endpoints/filters/traces.go`):

| The authenticated user is in the group | What happens with an incoming `traceparent` |
|---|---|
| `system:masters` or `system:monitoring` | It is respected. The request becomes part of the caller's trace, and the caller's sampling decision counts |
| Neither | The API server starts a new trace with its own sampling decision. It only stores a *link* to the caller's span |

The check is on the **group**, not on permissions. The ClusterRole `system:monitoring` is bound to the group of that name, but binding the role to your ServiceAccount does not put it into the group. This is usually what you want: a metrics scraper needs the role, not the influence on tracing ([[02 - Metrics and Monitoring]]). The check uses the user who authenticated, because it runs before impersonation.

This allows you to trace one single request without a general rate. KEP-647 describes it with `kubectl proxy` and `curl`:

```bash
kubectl proxy --port=8080 &
curl http://localhost:8080/api/v1/nodes -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4737-00f067aa0ba902b7-01"
```

The last field, `01`, means sampled. Two details decide whether it works. The parent ID in the third field must not be all zeros, as it is in the KEP's own example, because the OpenTelemetry library ignores such a header as invalid. And your user must be in one of the two groups. The `admin.conf` of a kubeadm cluster is not: its group is `kubeadm:cluster-admins` ([[02 - Building a Cluster with kubeadm]]).

## Tracing: which spans exist

### In the API server

| Span | Covers |
|---|---|
| `authentication` | Starts before the user is known. For an untrusted caller it is a small trace of its own, with its own sampling decision |
| `POST /apis/apps/v1/namespaces/{:namespace}/deployments` and similar | The whole request. Has the attributes `http.target` and `audit-id` |
| `audit`, `constrainedimpersonation`, `priorityandfairness`, `authorization` | One for each of these filters |
| `Create`, `Get`, `List`, `Update`, `Patch`, `Delete`, `WatchList` | The handler, with events such as `About to check admission control` |
| `Call mutating webhook`, `Call validating webhook`, `Call conversion webhook` | One call, with the names of the configuration and the webhook |
| `cacher.Get`, `cacher.GetList`, `cacher.Watch` | The watch cache |
| `Create etcd3`, `Get etcd3`, `GuaranteedUpdate etcd3`, `List(recursive=...) etcd3` | The storage layer |
| `etcdserverpb.KV/Txn` and similar | One gRPC call to etcd |
| `TransformToStorage with envelopeTransformer`, `TransformFromStorage ...` | Encryption with KMS v2 |
| `SerializeObject` | Encoding the response |

> [!warning] A filter span is not the time of the filter
> The spans of the filters are nested, and each ends only when everything behind it has ended (`trackStarted` in `apiserver/pkg/endpoints/filterlatency/filterlatency.go`). So the span `authorization` contains the handler and etcd. The time of a filter is the distance from the start of its span to the start of the next one.

Even without tracing, the same code helps you. When a handler takes longer than its threshold, 500 ms for most of them, the server writes the steps and their times to its log.

### In the kubelet

| Span | Covers |
|---|---|
| `syncPod`, `syncTerminatingPod`, `syncTerminatedPod` | One pass over one pod, with its name, namespace and UID |
| `runtime.v1.RuntimeService/RunPodSandbox` and all other CRI methods | One call to the container runtime (CRI is the Container Runtime Interface) |
| `Containers/GarbageCollect`, `Images/GarbageCollect` | Garbage collection |
| `GET`, `PATCH` and other HTTP methods | Requests to the API server, as the client sees them |
| Server spans with the service `kubelet` | Requests to the kubelet's own HTTP servers |

A CRI call inside `syncPod` is its child. The regular calls of other loops, such as listing all containers, have no parent, so each starts a trace of its own at the configured rate.

### In etcd and containerd

Both can take part, but each has its own configuration:

- **etcd** v3.7.3: `--enable-distributed-tracing`, with `--distributed-tracing-address` and `--distributed-tracing-sampling-rate` (per million, default 0). Its sampler is parent-based too, so with the default rate it records exactly the requests that the API server has sampled.
- **containerd** v2.4.4: OpenTelemetry environment variables of the daemon, such as `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_TRACES_SAMPLER`. Its default protocol is `http/protobuf`, not gRPC, so it needs another port on the collector than the kubelet. Its spans have names such as `pkg.cri.sbserver.CreateContainer`. See [[04 - Container Runtimes - CRI, containerd and runc]].

## Tracing: where the context goes, and where it stops

| From | To | Passed on? |
|---|---|---|
| API server | etcd | Yes |
| API server | Admission and conversion webhooks | Yes. The webhook must continue the trace itself |
| API server | An aggregated API server | Yes, except for connections that are upgraded, such as WebSocket |
| API server | Kubelet (logs, exec) | Its kubelet client is not instrumented, so it starts no span for the call (derived: no tracing code in `pkg/kubelet/client`) |
| Kubelet | Container runtime | Yes |
| Kubelet | API server | Sent, but the API server does not trust the group `system:nodes`, so you get two traces with a link |
| An object | The controller that reacts to it | **No** |

The last row is the important limit. A Deployment that becomes running pods is not one trace. Your request ends when the object is stored. The controller learns of it through a watch, possibly together with ten other changes, and starts work of its own. This is the level-triggered design from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: a controller reacts to a state and does not know which request caused it.

To follow a change across components, you must join by something else:

| Join | With |
|---|---|
| One request across log, audit and trace | The audit ID: response header, `auditID`, `audit-ID` in the server's log, span attribute `audit-id` |
| Objects in a chain | `ownerReferences`, and the UID |
| Requests of one credential | `credential-id` |
| Events with objects | `involvedObject.uid` |
| Node work with a pod | The pod UID, in the kubelet's log and in the spans |

### What tracing costs

KEP-647 estimates less than a microsecond per request for the bookkeeping, and up to 5 MB for a full queue of spans. Export happens in the background. The queue holds 2,048 spans, and if it is full, spans are dropped and requests are not delayed (`batch_span_processor.go` in the OpenTelemetry SDK v1.48.0 that v1.38.0 uses). The real cost is the volume of data, so the rate is what matters. Example 5 calculates it.

## Worked examples

> [!info] How these examples were built
> They are illustrative. Nothing was run on a cluster. The results are derived from the v1.38.0 source by hand. Rates and record sizes are assumptions, and are marked as such.

### Example 1: a noisy probe hides a warning

A pod's readiness probe fails every 5 seconds with the same text. The bucket for `Warning` events of this kubelet about this pod has 25 tokens.

1. At 0 s: the first event is created. One token used.
2. At 5, 10, ... 120 s: each repeat is a patch. After 25 events the bucket is empty, except for the refill of 120 ÷ 300 = 0.4 tokens.
3. At 125 s the 26th failure is dropped. In memory the count is 26, in the API it is 25.
4. The next full token is there at 300 s. This is failure number 300 ÷ 5 + 1 = 61. The patch sets `count: 61`.
5. From then on there is one write every 5 minutes, and the count grows by 60 each time.

If a volume problem causes a `FailedMount` warning about the same pod at 200 s, there is no token for it. It is lost. Look at the pod's status and the kubelet's log.

The kube-scheduler with its series would have written far less: one creation, one patch, and then one patch every 30 minutes.

### Example 2: when does this event disappear?

`--event-ttl` is 1 hour. A single event is written at 12:00:00. The lease manager grants a new lease for 3,660 s, until 13:01:00. Another event at 12:00:40 needs a lease that lasts at least until 13:00:40. The existing one does, so it is reused, and both disappear at about 13:01:00. An event at 12:01:10 would need 13:01:10, so it gets a new lease.

If the first event is repeated and patched at 12:30:00, it moves to a new lease and lives until about 13:31.

With `--event-ttl=10m`, 5% is 30 s, so the lease is granted for 630 s.

### Example 3: the policy against nine requests

The policy is the one above. "Rule" is the first one that matches.

| Request | Rule | Level | Records |
|---|---|---|---|
| `GET /readyz` by a load balancer, anonymous | 1 | `None` | 0 |
| The kubelet creates an Event | 2 | `None` | 0 |
| The kubelet renews its Lease | 3 | `None` | 0 |
| Sam reads Secret `db` in `shop` | 4 | `Metadata` | 1: `ResponseComplete` |
| Sam *creates* a Secret | 4 | `Metadata` | 1, without the body |
| A controller watches Pods | 5 | `Metadata` | 2: `ResponseStarted`, and `ResponseComplete` at the end |
| Sam runs `kubectl exec` over WebSocket | 5, because the verb is `get` | `Metadata` | 2, with the command in `requestURI` |
| Sam deletes Deployment `web`, impersonating `ops` | 6 | `Request` | 1, with `user` sam and `impersonatedUser` ops |
| Somebody lists Pods with an expired token | 5 | `Metadata` | 1: `ResponseStarted`, code 401, no user name |

Now three changes, to see how order matters:

- **Rule 5 before rule 4.** Reads of Secrets are still `Metadata`. But if rule 5 had the level `RequestResponse`, every Secret that is read would be in the log.
- **`users: ["ops"]` in a rule.** It does not match the deletion, because the rule sees sam.
- **Rule 6 with `resources: ["deployments"]` for the group `apps`.** A `kubectl scale` goes to `deployments/scale`. It would no longer match, and rule 7 would record it without the body, so you would not see the new number.

### Example 4: what auditing costs

Assume 500 requests per second after the `None` rules, none of them long-running, and 1.5 kB per record at `Metadata`.

| Policy | Records per second | Data per second | Per day |
|---|---|---|---|
| `Metadata`, all stages | 1,000 | 1,500 kB | 129.6 GB |
| `Metadata`, without `RequestReceived` | 500 | 750 kB | 64.8 GB |
| The same, but 10% with bodies, 12 kB each | 500 | 450 × 1.5 + 50 × 12 = 1,275 kB | 110.2 GB |

Omitting one stage halves the volume and loses almost nothing. Bodies for a tenth of the requests add 70%.

**Webhook capacity.** 10 batches of 400 are 4,000 records per second. At 500 per second, a batch is full after 0.8 s, so about 1.25 batches per second are sent. The defaults are enough.

**Webhook outage.** Each batch stays in memory through five attempts. The waits add up to 10 + 15 + 22.5 + 33.75 = 81.25 s, or 97.5 s with the largest jitter. If connections are refused at once, about 500 × 97.5 = 48,750 records wait at any time, about 73 MB of data at 1.5 kB, and more as Go objects. If instead each attempt runs into the 30-second timeout, add 150 s: 247.5 s and 123,750 records. After that, the server loses 500 records per second and writes each as a line into its own log.

### Example 5: what tracing costs

Assume 1,000 requests per second, and about 12 spans for each.

- At 100 per million: 1,000 × 0.0001 = 0.1 traces per second, or 8,640 per day, about 104,000 spans.
- At 1,000,000 per million: 12,000 spans per second. The queue of 2,048 is full after 0.17 s if nothing is sent. At 512 spans per export, the server needs 23.4 exports per second, one after another. If an export takes longer than about 43 ms, spans are lost.

The full rate is for a test cluster. In production use a low rate, and trace single requests as described above.

### Example 6: who deleted the Deployment, and why did the pod die?

It is 14:00. Deployment `web` in `shop` is gone since about 11:20. And in the same namespace, pod `api-0` was replaced at about 13:40.

**Part 1: the Deployment.** Events do not help. They have expired, and there never was one that names a person. The Deployment controller only notices that the object no longer exists.

Search the audit logs of *all* API servers:

```bash
jq -c 'select(.stage=="ResponseComplete" and .objectRef.apiGroup=="apps"
  and .objectRef.resource=="deployments" and .objectRef.namespace=="shop"
  and (.verb=="delete" or .verb=="deletecollection"))' audit*.log
```

| Field | What it tells you |
|---|---|
| `verb` | `delete` names one object. `deletecollection` has no `objectRef.name`, so do not filter by name in the first search |
| `responseStatus.code` | Only 2xx was successful. A 403 or 404 is somebody who tried |
| `responseStatus.details.uid` | The UID of the deleted object, if it was removed at once. It proves that this was *the* Deployment and not an earlier one of the same name |
| `user.username`, `user.groups` | Who. If this is a ServiceAccount, look for the pipeline or the controller behind it |
| `impersonatedUser` | If set, `user` is the real caller |
| `user.extra["authentication.kubernetes.io/credential-id"]` | Which certificate or token. Search for it to see what else this credential did |
| `sourceIPs` (the last one), `userAgent` | From where, and a hint which tool |
| `annotations["authorization.k8s.io/reason"]` | Which binding allowed it, so you know what to change |
| `requestObject.propagationPolicy` | `Background` is the default of `kubectl delete`. `Orphan` would have left the ReplicaSet |

A record could look like this, reduced to these fields:

```json
{"auditID":"5a0c...","stage":"ResponseComplete","verb":"delete",
 "user":{"username":"system:serviceaccount:ci:deployer",
  "extra":{"authentication.kubernetes.io/credential-id":["JTI=7d1f..."],
           "authentication.kubernetes.io/pod-name":["cleanup-28711"]}},
 "sourceIPs":["10.244.2.7"],
 "objectRef":{"resource":"deployments","namespace":"shop","name":"web","apiGroup":"apps","apiVersion":"v1"},
 "requestObject":{"propagationPolicy":"Background"},
 "responseStatus":{"status":"Success","code":200},
 "annotations":{"authorization.k8s.io/decision":"allow",
  "authorization.k8s.io/reason":"RBAC: allowed by RoleBinding \"deployer/shop\" of ClusterRole \"edit\" to ServiceAccount \"deployer/ci\""}}
```

So a cleanup job in the namespace `ci` did it. The next question is who created that job: search for `create` on `jobs` or `pods` in `ci`. This is the chain that you often have to walk.

What follows in the log is the cascade. The ReplicaSet and then the Pods are deleted by `system:serviceaccount:kube-system:generic-garbage-collector`, if the controllers have their own identities, as in a kubeadm cluster. Do not stop at this name: it is a consequence. If instead the whole *namespace* was deleted, you find `deletecollection` requests by `...:namespace-controller`, and the cause is a `delete` on `namespaces`. See [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

**Part 2: the pod.** First separate two cases. If the *same* Pod (same UID) has a higher `restartCount`, a container died and was restarted. If the UID is new, the Pod was removed. Here it is new. The incident is 20 minutes old, so events exist:

```bash
kubectl events -n shop --for pod/api-0
```

Compare what you find with this table. Reasons and condition values are copied from the source.

| Cause | Event | `DisruptionTarget` reason, or Pod status | Audit record |
|---|---|---|---|
| A person or a controller deleted it | `Killing`: `Stopping container ...` | None | `delete` on `pods` by that user |
| Drain, or another use of the eviction API | `Killing` | `EvictionByEvictionAPI` | `create` on `pods/eviction` |
| Preemption by the scheduler | `Preempted`, component `default-scheduler` | `PreemptionByScheduler` | `delete` by `system:kube-scheduler` |
| Node not ready, or a `NoExecute` taint | `TaintManagerEviction`: `Marking for deletion Pod ...` | `DeletionByTaintManager` | `delete` by `...:node-controller` |
| Node pressure | `Evicted` (`Warning`) | `TerminationByKubelet`; phase `Failed`, reason `Evicted` | `patch` on `pods/status` by `system:node:<name>` |
| Its node object is gone | - | `DeletionByPodGC` | `delete` by `...:pod-garbage-collector` |
| Liveness probe | `Unhealthy`, then `Killing`: `Container ... failed liveness probe, will be restarted` | Same Pod, higher `restartCount` | Only `pods/status` |
| Memory limit | `BackOff`, if it repeats | Same Pod, `lastState.terminated.reason: OOMKilled` | Only `pods/status` |

Suppose you see `Killing` and nothing else. That fits several rows, because `Killing` only says that the kubelet stopped a container. The Pod object, with its conditions, is gone. The audit log still decides: search for `pods` with the name `api-0`, the verbs `delete` and `create`, between 13:30 and 13:45. You find `create` with the subresource `eviction`, by the user `ops-anna`, and shortly before it a `patch` on `nodes` by the same user that set `spec.unschedulable`. It was a drain. A second `delete` for the same Pod comes from `system:node:<name>`: this is the kubelet, which removes the object after the containers have stopped. It is never the cause.

**Part 3: the time.** Tracing adds one kind of answer: why something took long. If the replacement needed three minutes to start, a kubelet trace of `syncPod` for its UID shows whether the time was in `PullImage` or `RunPodSandbox`. This works only if the pod's trace was sampled.

## Good practice

- **Export events.** Rule of thumb, because the default lifetime is one hour and most incidents are examined later. Test: find yesterday's `Warning` events of one namespace in your log system.
- **Turn on auditing before you need it, and archive the log on another server.** Documented ("Securing a Cluster"). A policy with `Metadata` for everything is a better start than none.
- **Put `None` rules first, protect Secrets next, end with a catch-all.** Rule of thumb. Test: send one request of each kind and compare with a table like the one in example 3.
- **Never record the bodies of Secrets, ConfigMaps, token requests and token reviews.** The example policies of the project do the same. Test: create a Secret with a marker text and search for its base64 form in the log.
- **Keep the audit log away from general access.** Documented ("Security Checklist").
- **Give each controller, pipeline and person its own identity.** Rule of thumb. An audit record is only as good as the user name in it.
- **Keep the clocks of the control plane nodes in step.** You will merge records from several machines by time.
- **Alert on lost records:** any increase of `apiserver_audit_error_total`. Rule of thumb. Test: point the webhook of a test cluster at a closed port.
- **In your own controllers,** use few, constant reasons, and put changing values into the message only if you need them. Never let a program act on an event.
- **Tracing: a collector on the same machine, a low rate, and single requests on demand.** The first part is recommended by the API reference. The rest is a rule of thumb.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl describe` shows no events for a broken pod | Older than the TTL, or the token bucket is empty | Read `status` and the kubelet's log. Export events |
| An event shows a small count, but the problem is constant | Dropped by the filter, or a series that is written every 30 minutes | Use metrics for frequencies |
| `(combined from similar events)` | At least 10 different messages for one reason | Read the component's log for the single messages |
| `kubectl get events` seems to be in random order | It is not sorted by time | `kubectl events` |
| No events at all from one component | No permission for `events`, or `EventRateLimit` | Search its log for `Server rejected event (will not retry!)` |
| Audit log is empty | Only one of policy and backend is set, or a typo turned the first rule into a match for everything | Check both flags. Search the server's log for `falling back to lenient decoding` |
| API server does not start after a policy change | Unknown level, no rules, or a path that is not mounted into the static pod | Read the container's log on the node |
| The log has no 401 records | `ResponseStarted` is omitted in the whole policy | Omit it per rule |
| Rule for a user never matches | It names the impersonated user, or the identity has another name. kube-proxy in a kubeadm cluster is `system:serviceaccount:kube-system:kube-proxy`, not `system:kube-proxy` as in the documentation's example policy | Take the name from a real record |
| Audit history covers only hours | 100 files of 100 MB are reached before 366 days | Ship the log, raise the limits, or record less |
| All API requests are slow | Mode `blocking` on a slow or busy disk | Faster disk, less data |
| Memory of the API server grows while the audit webhook is down | Batches wait for their retries | Repair the receiver. Consider a local log file with a shipping agent |
| No traces arrive | Rate unset and no trusted caller, wrong port or protocol, or an `http://` endpoint | Rate 1,000,000 for a short test. The port for OTLP over gRPC is 4317 |
| A `traceparent` header has no effect | The user is in neither trusted group, or the parent ID is all zeros | See "Whom the API server trusts" |

## Debugging

Choose the record by the question:

```mermaid
flowchart TD
  Q{"What do you want to know?"}
  Q -- "Who changed or deleted it?" --> A["Audit log: verb, objectRef, user"]
  Q -- "Why does it not work now?" --> S["status and conditions, then events"]
  Q -- "Why did it die?" --> E["Events and last state. If the object is gone: audit"]
  Q -- "Why was it slow?" --> L["Latency annotations over 500 ms, then a trace"]
  A --> N{"No record?"}
  N -- "yes" --> P["Other API server? Policy level None? Rotated away? Bypass?"]
```

Steps that settle most doubts:

1. **Follow one request.** Run `kubectl -v=8` and note the `Audit-Id` in the response headers. Search for it in the audit logs of all API servers, and in the server's own log. If you find it only in the server's log, the policy dropped it.
2. **Find out which rule matched.** Neither the record nor the log names the rule. Read the policy from the top with the attributes in the record: user, groups, verb, group, resource with subresource, namespace.
3. **Test the policy with metrics.** `apiserver_audit_level_total` shows how many requests end at each level. If `None` grows as fast as all requests, a rule matches too much.
4. **Test the event path.** If a component's events are missing, look in its log for `Unable to write event` (transport), `Server rejected event` (refused) or `too many queued events` (overload).

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Stage of tracing | "Traces For Kubernetes System Components": beta since v1.27 | Stable since v1.34, gates removed (KEP-647, KEP-2831; the feature gate pages agree with the code) | Do not set the gates. A removed gate stops the component |
| Incoming trace context | The same page: the API server "does not make use of" it. "Using RBAC Authorization": `system:monitoring` causes it to be respected | Respected for the groups `system:masters` and `system:monitoring` (`apiserver/pkg/endpoints/filters/traces.go`) | Membership in these groups lets a caller start traces. The role alone does not |
| Stage `ResponseStarted` | "Auditing": only for long-running requests | Also the only stage of failed authentications (`authn_audit.go`) | Omitting it everywhere hides 401s |
| `objectRef` | Audit API reference: does not apply to list requests | Set for every resource request, without a name for lists (`apiserver/pkg/audit/request.go`) | You can search lists by resource and namespace |
| `requestObject` | Audit API reference: recorded before defaulting | For create and update, recorded after decoding, which applies defaults (`handlers/create.go`, `runtime/serializer/versioning/versioning.go`) | Do not take every field for something the user wrote |
| Audit stage | "Securing a Cluster" calls the audit logger a beta feature | The API is `audit.k8s.io/v1`, and there is no feature gate | Use it in production |

## Checklist

- [ ] `Warning` events are exported and can be searched for at least as long as we examine incidents.
- [ ] Our people use `kubectl events`, and know that node events are in `default`.
- [ ] Every API server has an audit policy *and* a backend, and all logs reach one place.
- [ ] The server's log contains no message about lenient decoding of the policy.
- [ ] No Secret values are in the audit log. We have tested it.
- [ ] Failed logins (401) and refused requests (403) appear in the log.
- [ ] We know how many hours the local audit files cover.
- [ ] There is an alert on `apiserver_audit_error_total`.
- [ ] We can name the person or pipeline behind each ServiceAccount that may delete workloads.
- [ ] If tracing is on: the rate is low, the collector is local, and we know who is in `system:monitoring`.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Empty the bucket.** Goal: see the token bucket at work. Give a pod a readiness probe that always fails, with a period of 5 seconds. Observe `count` and `lastTimestamp` of the event for 15 minutes, and compare with example 1.
2. **Predict, then check.** Goal: read a policy like the server does. Take the example policy, write down the rule and the level for ten requests of your own, and then find the records. Include an `exec`, a list over all namespaces, and a request with a wrong token.
3. **Solve a case.** Goal: find a cause from records only. Ask a partner to make a pod disappear in a way of their choice: delete, drain, taint, scale or namespace deletion. Name the user, the time and the method.
4. **One request in three places.** Goal: join the records. Find one request in the audit log, in the API server's log and, with tracing on, as a trace.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Auditing: `/docs/tasks/debug/debug-cluster/audit/`
- Audit Annotations: `/docs/reference/labels-annotations-taints/audit-annotations/`
- kube-apiserver Audit Configuration (v1): `/docs/reference/config-api/apiserver-audit.v1/`
- Traces For Kubernetes System Components: `/docs/concepts/cluster-administration/system-traces/`
- kube-apiserver Configuration (v1) and Kubelet Configuration (v1beta1): `/docs/reference/config-api/apiserver-config.v1/`, `/docs/reference/config-api/kubelet-config.v1beta1/`
- kube-apiserver flags: `/docs/reference/command-line-tools-reference/kube-apiserver/`
- kubectl events, kubectl Quick Reference: `/docs/reference/kubectl/generated/kubectl_events/`, `/docs/reference/kubectl/quick-reference/`
- Admission Control in Kubernetes (EventRateLimit): `/docs/reference/access-authn-authz/admission-controllers/`
- User Impersonation (Auditing): `/docs/reference/access-authn-authz/user-impersonation/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- API Server Bypass Risks, Security Checklist, Securing a Cluster: `/docs/concepts/security/api-server-bypass-risks/`, `/docs/concepts/security/security-checklist/`, `/docs/tasks/administer-cluster/securing-a-cluster/`

KEPs (the GitHub repository `kubernetes/enhancements`): KEP-383 New Event API GA Graduation, KEP-647 APIServer Tracing, KEP-2831 Kubelet OpenTelemetry Tracing.

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- Events: `staging/src/k8s.io/client-go/tools/record/event.go` and `events_cache.go`, `staging/src/k8s.io/client-go/tools/events/event_broadcaster.go` and `event_recorder.go`, `staging/src/k8s.io/api/events/v1/types.go`, `pkg/apis/core/validation/events.go`, `pkg/registry/core/event/`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/lease_manager.go`, `plugin/pkg/admission/eventratelimit/`, `staging/src/k8s.io/kubectl/pkg/cmd/events/`
- Event reasons: `pkg/kubelet/events/event.go`, `pkg/controller/tainteviction/taint_eviction.go`, `pkg/scheduler/framework/preemption/executor.go`, `pkg/kubelet/eviction/eviction_manager.go`
- Audit: `staging/src/k8s.io/apiserver/pkg/apis/audit/v1/types.go`, `pkg/audit/`, `pkg/endpoints/filters/audit.go`, `pkg/server/options/audit.go` and `plugin/pkg/audit/` in the same module
- Tracing: `staging/src/k8s.io/component-base/tracing/`, `staging/src/k8s.io/apiserver/pkg/endpoints/filters/traces.go`, `staging/src/k8s.io/apiserver/pkg/server/options/tracing.go`, `cmd/kubelet/app/server.go`, `pkg/kubelet/kubelet.go`, `staging/src/k8s.io/cri-client/pkg/remote_runtime.go`
- `CHANGELOG/CHANGELOG-1.36.md` (audit log defaults, group wildcard)

Other projects:

- The GitHub repository `etcd-io/etcd` at tag v3.7.3, `server/embed/config.go` and `config_tracing.go`
- The GitHub repository `containerd/containerd` at tag v2.4.4, `docs/tracing.md`

## Self-check questions

1. A pod has had a failing readiness probe for an hour. Its volume then has a problem, but no `FailedMount` event appears. Why?
2. `kubectl events` shows a `FailedScheduling` event with `x2 over 25m`. Did the scheduler try only twice?
3. You raise nothing and change nothing, and an event is still there after three hours. How is this possible?
4. A policy has the rule `level: None, users: ["ops"]`. Sam deletes a Secret while impersonating `ops`. Is it recorded?
5. A team omits `ResponseStarted` in the whole policy to save space. What do they lose?
6. The audit webhook is down for ten minutes. Which records are lost, and where do the others wait?
7. In a trace, the span `authorization` lasts 900 ms. Is the authorizer slow?
8. The audit log says that a Pod was deleted by `generic-garbage-collector`. What do you look for next?

> [!success]- Answers
> 1. All warnings of one kubelet about one pod share a bucket of 25 tokens, refilled once every 5 minutes. The probe has used them up.
> 2. Probably not. After the second occurrence, the scheduler counts in memory only and writes the count every 30 minutes, or after 6 quiet minutes.
> 3. It repeats. Each write attaches the event to a new lease, so the lifetime starts again. A new etcd leader can also extend it, but not by hours.
> 4. That rule does not match, because rules see the authenticated user, sam. A later rule decides.
> 5. The start records of watches and `exec` sessions, and all records of failed authentications, which have no other stage.
> 6. Batches wait in the memory of the API server for about 81 to 98 seconds, or longer if the connections time out. Then they are lost. So everything is gone except the records of roughly the last minute and a half before the recovery, unless there is also a log backend.
> 7. Not necessarily. The span contains everything behind the filter: the handler, webhooks and etcd. Look at the child spans.
> 8. The owner. The garbage collector deletes what has lost its owner, so search for the deletion of the ReplicaSet, and then of the Deployment.

**Next:** [[04 - Troubleshooting Workloads]]
