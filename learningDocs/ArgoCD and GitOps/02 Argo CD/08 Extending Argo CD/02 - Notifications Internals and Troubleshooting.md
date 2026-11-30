#argocd #notifications #troubleshooting #observability

# Notifications internals and troubleshooting

> [!abstract] What you will learn
> - How `argocd-notifications-controller` starts: its flags, informers, work queue, repo server client and metrics endpoint, and which settings it does not share with the rest of Argo CD.
> - The processing loop for one Application, step by step through the Argo CD and notifications-engine source.
> - The `notified.notifications.argoproj.io` annotation: its key format, how it is written, and why it is the controller's only memory.
> - Delivery semantics: when a failed notification is retried, when it is lost, and when it is sent twice.
> - How configuration is cached and reloaded, how self-service configuration changes the loop, and what the controller asks the repo server for.
> - How to scale, secure and debug the controller with its logs, metrics and the `argocd admin notifications` tools.

## The problem

Asha says Slack never told her about last night's failed sync. Ravi sees the same "deployed" message posted twice after a cluster maintenance window. Another team says notifications stopped entirely on Tuesday, for everyone. All three are questions about one small controller, and none can be answered from the configuration alone: you need to know when the controller looks at an Application, what it remembers, where it keeps that memory, and what it does when a send fails.

[[01 - Notifications]] covered the configuration model: services, triggers, templates and subscriptions. This chapter follows the controller through its source at Argo CD v3.6.3 and the notifications-engine commit `0cff13b8a717` that v3.6.3 pins, then turns that into a troubleshooting method. The architecture context (ports, Kubernetes RBAC, NetworkPolicies) is in [[01 - Argo CD Architecture Overview]].

## The controller process

`argocd-notifications` is one of the names of the multi-call `argocd` binary; the Deployment `argocd-notifications-controller` runs it as `/usr/local/bin/argocd-notifications` (`manifests/base/notification/argocd-notifications-controller-deployment.yaml`). `NewCommand` in `cmd/argocd-notification/commands/argocd_notification.go` defines its flags:

| Flag | Environment variable (from `argocd-cmd-params-cm` key) | Default |
|---|---|---|
| `--processors-count` | `ARGOCD_NOTIFICATION_CONTROLLER_PROCESSORS_COUNT` (`notificationscontroller.processors.count`) | 1 |
| `--loglevel` | `ARGOCD_NOTIFICATIONS_CONTROLLER_LOGLEVEL` (`notificationscontroller.log.level`) | `info` |
| `--logformat` | `ARGOCD_NOTIFICATIONS_CONTROLLER_LOGFORMAT` (`notificationscontroller.log.format`) | `json` |
| `--application-namespaces` | `ARGOCD_APPLICATION_NAMESPACES` (`application.namespaces`) | empty |
| `--self-service-notification-enabled` | `ARGOCD_NOTIFICATION_CONTROLLER_SELF_SERVICE_NOTIFICATION_ENABLED` (`notificationscontroller.selfservice.enabled`) | `false` |
| `--argocd-repo-server` | none | `argocd-repo-server:8081` (`common.DefaultRepoServerAddr`) |
| `--argocd-repo-server-plaintext` | `ARGOCD_NOTIFICATION_CONTROLLER_REPO_SERVER_PLAINTEXT` (`notificationscontroller.repo.server.plaintext`) | `false` |
| `--repo-server-ca-cert-path`, `--repo-server-client-cert-path`, `--repo-server-client-cert-key-path` | `ARGOCD_NOTIFICATION_CONTROLLER_REPO_SERVER_*` (`notificationscontroller.repo.server.ca.cert.path` and the client cert keys) | empty CA path; client cert under `/app/config/reposerver/mtls/` |
| `--app-label-selector` | none | empty (all Applications) |
| `--config-map-name`, `--secret-name` | none | `argocd-notifications-cm`, `argocd-notifications-secret` |
| `--metrics-port` | none | 9001 |

Three things in that table matter in practice:

- **The repo server address is not shared.** `--argocd-repo-server` has no environment variable, and the base Deployment does not pass it, so the controller always dials `argocd-repo-server:8081` and ignores `repo.server` in `argocd-cmd-params-cm`, as [[01 - Argo CD Architecture Overview]] notes. If you rename or move the repo server, change this Deployment's `args` too.
- **TLS to the repo server is not verified by default.** The client verifies the repo server's certificate only when a CA path is set (`AddClientTLSFlagsToCmdWithPrefix` in `util/tls/tls.go` sets `StrictValidation` only then; the repo server clientset otherwise sets `InsecureSkipVerify`). Set `notificationscontroller.repo.server.ca.cert.path` for the same reason you set the other components' strict-TLS keys ([[04 - The Repo Server]]).
- **No leader election.** Nothing in `NewCommand` or the controller elects a leader. The base Deployment has no `replicas` field (so one pod) and uses `strategy: Recreate`, so an upgrade stops the old pod before the new one starts. Two replicas would both evaluate every Application and both send.

Startup then runs in this order:

1. Build a Kubernetes client with Argo CD's shared defaults (`v1alpha1.SetK8SConfigDefaults`: QPS 50 and burst 100 unless `ARGOCD_K8S_CLIENT_QPS` and `ARGOCD_K8S_CLIENT_BURST` say otherwise). The comment in the code explains why: client-go's defaults of 5 and 10 throttle the per-Application `PATCH` that saves the record annotation.
2. Build the repo server clientset and `NewArgoCDService` (`util/notification/argocd/service.go`), which holds the repo server client and a settings manager for repository credentials.
3. Create the metrics registry with prefix `argocd` and serve `/metrics` on port 9001 (also the liveness probe's TCP target).
4. `notificationscontroller.NewController` (`notification_controller/controller/controller.go`) creates four informers and the engine's controller (next section).
5. `Init` registers the TLS certificate resolver for outgoing service calls (`httputil.SetCertResolver(argocert.GetCertificateForConnect)`), starts the informers and waits for their caches. Then `Run` starts `--processors-count` workers.

## Informers, queue and workers

```mermaid
flowchart LR
    subgraph K8S["Kubernetes API"]
        A["Applications"]
        P["AppProjects"]
        CM["argocd-notifications-cm"]
        S["argocd-notifications-secret"]
    end
    A -->|"informer, resync 60 s"| AI["Application informer"]
    P -->|"informer, resync 60 s"| PI["AppProject informer"]
    CM -->|"informer, resync 3 min, name filter"| F["API factory: parsed config per namespace"]
    S -->|"informer, resync 3 min, name filter"| F
    AI -->|"add or update: namespace/name"| Q["Rate-limited work queue"]
    Q --> W["Workers: processors-count"]
    W --> F
    W --> PI
    W -->|"GetRevisionMetadata, GetAppDetails"| RS["Repo server :8081"]
    W -->|"HTTPS"| EXT["Slack, SMTP, webhooks"]
    W -->|"merge patch: notified annotation"| A
```

| Informer | Created in | Scope | Resync |
|---|---|---|---|
| Applications | `newInformer` | The controller namespace, or all namespaces with a list filter when `--application-namespaces` is set; optional `--app-label-selector` | 60 s (`resyncPeriod`) |
| AppProjects | `newInformer` | The controller namespace only | 60 s |
| ConfigMap | `k8s.NewConfigMapInformer` (`util/notification/k8s/informers.go`) | Field selector `metadata.name=<config-map-name>`; controller namespace, or all namespaces in self-service mode | 3 min (`settingsResyncDuration`) |
| Secret | `k8s.NewSecretInformer` | Same, for the Secret | 3 min |

The engine's `NewController` (`pkg/controller/controller.go`) registers only `AddFunc` and `UpdateFunc` on the Application informer; each enqueues the key `namespace/name` into a `workqueue.NewTypedRateLimitingQueue` with the default controller rate limiter. There is no `DeleteFunc`: a deleted Application is simply not found when its key is processed. Because an informer resync replays every cached object as an update, **every Application is evaluated at least every 60 seconds**, plus once per real change. The controller's own annotation patch is also a change, so a send is followed by one more evaluation, which finds nothing new to send.

The queue guarantees that one key is never processed by two workers at once, so `--processors-count` above 1 adds parallelism across Applications, never within one.

## The processing loop

```mermaid
sequenceDiagram
    participant Q as Work queue
    participant W as Worker (processQueueItem)
    participant F as API factory
    participant T as Triggers and templates
    participant SV as Service (Slack, webhook...)
    participant K as Kubernetes API
    Q->>W: guestbook key
    W->>W: get from informer, skipProcessing?
    W->>F: GetAPI (or GetAPIsFromNamespace)
    F-->>W: parsed config, cached
    W->>W: getDestinations: global, app, project
    W->>W: read notified annotation into state
    loop each trigger with destinations
        W->>T: RunTrigger: evaluate when, oncePer
        loop each true condition and destination
            W->>W: SetAlreadyNotified(true) changed?
            W->>T: render templates
            W->>SV: Send
            SV-->>W: ok or error
        end
    end
    W->>K: merge patch annotations if state changed
```

In code order, `processQueueItem` in the engine does this for one key:

1. **Fetch.** `informer.GetIndexer().GetByKey(key)`. Not found means deleted; return.
2. **Skip rules.** Argo CD's `WithSkipProcessing` function (in `NewController`) skips the Application, logging `Processing skipped: <reason>`, when:
   - it is in neither the controller namespace nor a namespace matching `--application-namespaces` (`checkAppNotInAdditionalNamespaces`, glob or regular expression matching via `glob.MatchStringInList`); reason `app is not in one of the application-namespaces, nor the notification controller namespace`.
   - its sync status is stale (`isAppSyncStatusRefreshed`): the operation phase is `Succeeded`, `Failed` or `Error` and `status.operationState.finishedAt` is later than both `status.reconciledAt` and `status.observedAt` (or `finishedAt` is missing or unparsable); reason `sync status out of date`. This waits for the application controller's first refresh after an operation, so a trigger such as `on-deployed` that combines the operation phase with sync or health status does not see the pre-sync values.
3. **Configuration.** Without self-service, `apiFactory.GetAPI()` returns the parsed configuration of the controller namespace. An error is logged as `Failed to get api: <err>` and the Application is dropped for this round. With self-service, `GetAPIsFromNamespace(app namespace)` returns one configuration per namespace (the app's and the controller's), and the rest of the loop runs once per configuration.
4. **Destinations.** `getDestinations` merges global subscriptions, the Application's annotations and, through Argo CD's `alterDestinations`, the AppProject's annotations (looked up by `getAppProj` in the controller namespace, `default` if `spec.project` is empty), then deduplicates. No destinations means nothing to do.
5. **State.** `NewStateFromRes` parses the `notified.notifications.argoproj.io` annotation into a map. Invalid JSON yields an empty map.
6. **Evaluate.** For each trigger, `RunTrigger` builds the variables (Argo CD's `GetVars`: `app`, `context`, `secrets`, `appProject`, helpers) and evaluates each condition, logging `Trigger '<name>' TRIGGERED|FAILED | revision: <first 8 characters of oncePer> | templates: [...]`. Note that `FAILED` here means "condition false", not an error. An unknown trigger name logs `Failed to evaluate condition of trigger <name>: trigger '<name>' is not configured using the configuration in namespace <ns>`.
7. **Decide and send.** For a false condition, `SetAlreadyNotified(..., false)` clears the record (unless `oncePer` is set). For a true condition and each destination, `SetAlreadyNotified(..., true)` returns whether the record changed. Unchanged: log `Notification about condition '<trigger>.<key>' already sent to '<dest>' ...`. Changed: log `Sending notification about condition ...`, then `api.Send`, which renders the condition's templates with `serviceType` and `recipient` and calls the service.
8. **On send error.** Log `Failed to notify recipient <dest> defined in resource <ns>/<name>: <err> ...`. `services.HandleSendError` decides whether to retry: only the GitHub service's "too many commit statuses" error (HTTP 422) is final. Otherwise the record is set back to "not notified" and `argocd_notifications_deliveries_total{succeeded="false"}` is incremented.
9. **Persist.** `NotificationsState.Persist` truncates the map to 100 entries and writes it as JSON into the annotation (or removes the annotation if the map is empty). `processResource` compares old and new annotations and, if they differ, sends a JSON merge patch of `metadata.annotations` with the dynamic client, then writes the patched object into the informer's store. A failed patch is logged as `Failed to patch resource: <err>`.

## The record annotation

The controller's only memory is the annotation `notified.notifications.argoproj.io` on each Application (the key is `"notified." + annotationPrefix` in `pkg/subscriptions/annotations.go`). Its value is a JSON object mapping keys to the Unix time the notification was recorded. `StateItemKey` in `pkg/controller/state.go` builds each key:

```text
[<oncePer value>:][<config namespace>:]<trigger>:[<condition index>].<hash of when>:<service>:<recipient>
```

- The `oncePer` prefix is present only for conditions with `oncePer` that evaluated to a non-empty value.
- The namespace part is present only for configurations from a namespace other than the controller's, in self-service mode, so a team's records cannot collide with the admin's.
- The hash is the SHA-1 of the `when` text, base64url-encoded without padding (`hash` in `pkg/triggers/service.go`). **Editing a condition's `when` text, even whitespace inside the expression, changes the key**, so every recipient whose condition is currently true is notified again. Reordering conditions changes the index with the same effect.

For the catalog's `on-sync-succeeded` trigger, Slack recipient `team-guestbook` and revision `8f3c2d1e...`, the key is:

```text
8f3c2d1e...:on-sync-succeeded:[0].IwKhHw9Hu8IE3z5Y8CQE4vReLYs:slack:team-guestbook
```

(The hash was computed from the catalog's `when` text with the same algorithm.)

`truncate` keeps the 100 most recent entries by timestamp. With `oncePer`, old revisions' entries accumulate until they are pushed out, which bounds the annotation's size. Applications with many recipients and frequent revisions could in principle push out an entry that is still relevant, which would re-send it if that condition were still true; with typical subscription counts, 100 entries cover a long history.

Because the memory is an annotation, anything that rewrites the Application's annotations wholesale resets it. The ApplicationSet controller knows this: `notified.notifications.argoproj.io` is in `defaultPreservedAnnotations` (`applicationset/controllers/applicationset_controller.go`), so regenerating an Application does not wipe it. A tool that replaces the whole Application object from Git does, and every currently true condition fires again.

## Delivery semantics

There is no outbox and no explicit retry queue. `processQueueItem` calls `queue.Done(key)` and never `AddRateLimited`, whatever happened. Combining that with the loop above gives the real semantics:

| Situation | Outcome | Why |
|---|---|---|
| Send fails, condition stays true | Retried at the next evaluation, normally within 60 s | Record reset to "not notified", and the resync re-enqueues the app |
| Send fails, condition becomes false before the next evaluation | Lost | The record was never set, and the false condition is not an edge |
| Transient conditions (operation `Running` lasting less than the time to the next evaluation) | May never be seen | The controller samples state; it does not receive every intermediate status |
| Send succeeds, annotation patch fails | Sent again at the next evaluation | The record was not saved |
| Annotation wiped (object replaced, manual edit) | Every currently true condition sends again | No record |
| `when` text edited or conditions reordered | Re-send for every true condition | New state key |
| Two controller replicas | Duplicates likely | No leader election; both evaluate and send before either patch lands |
| Controller restarts | No re-sends | The record lives on the Application, not in memory |
| GitHub returns 422 for commit statuses | Not retried, logged as a warning | `HandleSendError` returns false for `TooManyGitHubCommitStatusesError` |

So notifications are best effort: usually exactly once per edge, with lost messages possible for short-lived states and failed sends, and duplicates possible when the record cannot be saved. Do not build anything that requires exactly-once delivery on them. For audit trails, use Kubernetes events and Argo CD's own history ([[04 - Logs, Tracing and Observability]]).

### Inside the services

- **Webhook.** `NewWebhookService` (`pkg/services/webhook.go`) defaults to `retryMax` 3, `retryWaitMin` 1 s and `retryWaitMax` 5 s, using `hashicorp/go-retryablehttp`. The default method is `GET` with the `message` as body; a `webhook.<service name>` block in the template overrides method, body and path. A non-2xx response is an error that includes the response body. Retries happen inside one `Send`, so a dead endpoint holds a worker for several seconds.
- **Slack.** All Slack services share one process-wide state (`slackState` in `pkg/services/slack.go`): a rate limiter that obeys Slack's `Retry-After` on HTTP 429 by waiting, and the message timestamps used for `groupingKey` threads and `Update` delivery policies. That state is in memory only: after a controller restart, the next message for a `groupingKey` starts a new thread.
- **TLS.** For HTTP services, a certificate for the target host in `argocd-tls-certs-cm` becomes the only trusted root for that host (`NewTransport` in `pkg/util/http/transport.go`).

## Configuration caching and reload

The engine's `apiFactory` (`pkg/api/factory.go`) caches one parsed configuration per namespace. Its event handlers on the ConfigMap and Secret informers call `invalidateIfHasName`, which clears that namespace's cache entry on any add, update or delete of an object with the configured name, logging `invalidated cache for resource in namespace: <ns> with the name: <name>`. The next worker that needs the configuration rebuilds it from the listers. Changes therefore apply within seconds, without a restart; the troubleshooting page's advice to restart the controller after fixing a Secret is not needed for this reason (`invalidateIfHasName` runs on Secret updates too).

Rebuilding runs `ParseConfig`, Argo CD's `InitGetVars` and `NewAPI` (described in [[01 - Notifications]]). Any error fails the build and is logged on every attempt: `error getting api from namespace: <ns> error: <err>` from the factory, then `Failed to get api: <err>` (or `Failed to get api with namespace: ...` in self-service mode) for each Application. Nothing is cached on failure, so the controller re-parses on every Application until the ConfigMap is fixed. This is the "notifications stopped for everyone on Tuesday" case: someone merged a ConfigMap change with one bad key.

A missing ConfigMap or Secret is replaced by an empty one, so deleting the Secret does not stop the controller; it silently turns every `$key` into its literal text, with a `config referenced ... but key does not exist in secret` warning.

The API server keeps its own copy: `server/server.go` builds an `apiFactory` on the same two objects for the `NotificationService` gRPC service (`server/notification/notification.go`), which only lists trigger, service and template names for the UI's subscription editor. When the configuration fails to parse, `ListTriggers` continues with a nil configuration instead of returning the error; the resulting panic is caught by the API server's gRPC recovery interceptor, so the editor's trigger list fails to load. It is a quick visual sign of a broken ConfigMap.

## Self-service mode

With `--self-service-notification-enabled`:

- The ConfigMap and Secret informers watch all namespaces (still filtered by name), so the controller's ServiceAccount needs cluster-wide `list` and `watch` on ConfigMaps and Secrets. The example ClusterRole in `examples/k8s-rbac/argocd-server-applications/` grants exactly that, plus `get` on all Secrets. The field selector limits what the informer caches, not what the RBAC allows.
- The engine is created with `NewControllerWithNamespaceSupport`. For each Application, `GetAPIsFromNamespace` returns the configuration of the app's namespace (built from an empty ConfigMap if the team has none) and of the controller namespace, and `processResource` runs once for each, re-reading the Application from the informer between the two passes.
- Configurations from a namespace other than the controller's are marked `IsSelfServiceConfig`, which adds the namespace to their state keys.
- Argo CD builds template variables with `initGetVarsWithoutSecret` for every configuration, including the controller's own, so `.secrets` disappears for everyone, not only for teams. Admin templates that use `.secrets` must move the value into service options with `$key` before self-service is turned on.

## Calls to the repo server

Two template and trigger helpers reach the repo server through `argoCDService` (`util/notification/argocd/service.go`):

| Helper | What it does |
|---|---|
| `repo.GetCommitMetadata(sha)` | `getCommitMetadata` (`util/notification/expression/repo/repo.go`) reads `spec.source.repoURL` and `spec.project` from the Application, looks up the repository and its credentials (`db.GetRepository(repoURL, project)`), and calls the repo server's `GetRevisionMetadata`. Returns message, author, date and tags |
| `repo.GetAppDetails()` | Calls the repo server's `GetAppDetails` for the first source (`GetSourcePtrByIndex(0)`) with Helm repositories and Kustomize and Helm settings, and returns the type plus Helm, Kustomize or directory details |

`getCommitMetadata` panics with `failed to get application source repo URL` when `spec.source` is absent, which is the case for multi-source Applications ([[06 - Multiple Sources]]) and Applications that use only `spec.sourceHydrator` (the Source Hydrator is Beta). Go's template engine and expr both turn the panic into an error, so the notification fails and is retried every minute for as long as the condition is true. For multi-source Applications, avoid `GetCommitMetadata` and read `status.operationState.syncResult.revisions` instead.

The `appProject` variable does not need the repo server: `GetAppProject` serves it from the AppProject informer in the controller namespace (the comment cites issue #28137 for why the app's namespace is not used), falling back to a live `GET` only when no informer is wired, as in the CLI.

## Example

Ravi runs 3,000 Applications with several slow webhook endpoints. He raises the worker count, turns on self-service for two team namespaces, makes TLS to the repo server strict, and limits the controller's egress to the services it should reach.

```yaml
# not-validated: Kubernetes ConfigMap and NetworkPolicy, not Argo CD custom resources
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  # Workers; one key is never processed by two workers at once
  notificationscontroller.processors.count: "8"
  # Verify the repo server's certificate (the CA is mounted from argocd-repo-server-tls)
  notificationscontroller.repo.server.ca.cert.path: /app/config/reposerver/tls/ca.crt
  # Self-service: teams keep argocd-notifications-cm/-secret next to their Applications
  application.namespaces: team-guestbook, team-payments
  notificationscontroller.selfservice.enabled: "true"
  notificationscontroller.log.level: info
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: argocd-notifications-controller-egress
  namespace: argocd
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: argocd-notifications-controller
  policyTypes:
  - Egress
  egress:
  # Kubernetes API, DNS and the repo server; adjust the API server address for your cluster
  - to:
    - podSelector:
        matchLabels:
          app.kubernetes.io/name: argocd-repo-server
    ports:
    - protocol: TCP
      port: 8081
  - ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
  - to:
    - ipBlock:
        cidr: 10.0.0.1/32
    ports:
    - protocol: TCP
      port: 443
  # Outbound HTTPS to chat and webhook providers through the egress proxy only
  - to:
    - ipBlock:
        cidr: 10.20.0.10/32
    ports:
    - protocol: TCP
      port: 3128
```

The `notified.notifications.argoproj.io` annotation on `guestbook` after a successful sync of revision `8f3c2d1e...` with a team (self-service) subscription in `team-guestbook` looks like this:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: team-guestbook
  annotations:
    notifications.argoproj.io/subscribe.on-sync-succeeded.slack: team-guestbook
    notified.notifications.argoproj.io: '{"8f3c2d1e:on-sync-succeeded:[0].IwKhHw9Hu8IE3z5Y8CQE4vReLYs:slack:team-guestbook":1796040000,"8f3c2d1e:team-guestbook:on-sync-succeeded:[0].IwKhHw9Hu8IE3z5Y8CQE4vReLYs:slack:team-guestbook":1796040001}'
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/guestbook.git
    targetRevision: main
    path: deploy/prod
  destination:
    name: prod
    namespace: guestbook
```

Two keys, because the annotation matched a `slack` service in both the controller's configuration and the team's: one key without a namespace part (controller configuration), one with `team-guestbook:` (the team's). Both Slack workspaces received a message. (Revisions shortened for readability; the real key holds the full revision.)

> [!info] Built from
> `cmd/argocd-notification/commands/argocd_notification.go`, `notification_controller/controller/controller.go`, `docs/operator-manual/argocd-cmd-params-cm.yaml` and `docs/operator-manual/notifications/index.md` at v3.6.3, and `pkg/controller/state.go` in notifications-engine at commit `0cff13b8a717`. The proxy address, API server address and timestamps are illustrative; the state keys follow `StateItemKey`. Not captured from a running cluster.

## Under the hood

The complete path, in the order the code runs, with the file for each step:

1. `cmd/argocd-notification/commands/argocd_notification.go`, `NewCommand`: parse flags, `SetK8SConfigDefaults`, repo server TLS (`AddClientTLSFlagsToCmdWithPrefix(&command, "NOTIFICATION_CONTROLLER")`), `NewRepoServerClientset(argocdRepoServer, 5, tlsConfig)`, `service.NewArgoCDService`, `controller.NewMetricsRegistry("argocd")`, `/metrics` on `--metrics-port`.
2. `notification_controller/controller/controller.go`, `NewController`: Application informer (`newInformer`, list filtered to the allowed namespaces), AppProject informer, ConfigMap and Secret informers (all namespaces in self-service mode), `argocdService.SetAppProjectInformer`, `api.NewFactory(settings.GetFactorySettings(...))`, skip function, metrics option, `alterDestinations` option, then `controller.NewController` or `NewControllerWithNamespaceSupport`.
3. Same file, `Init`: `httputil.SetCertResolver(argocert.GetCertificateForConnect)`, start informers, `cache.WaitForCacheSync`; `Run` starts the engine with `processors` workers.
4. notifications-engine `pkg/controller/controller.go`, `NewController`: Add and Update handlers enqueue `namespace/name`; `Run` starts workers that loop on `processQueueItem`.
5. `processQueueItem`: fetch from the indexer; `skipProcessing` (Argo CD: namespace check, `isAppSyncStatusRefreshed`); `GetAPI` or `GetAPIsFromNamespace`; `processResource` per configuration.
6. `processResourceWithAPI`: `NewStateFromRes`; `getDestinations` (`GetGlobalDestinations`, `Annotations.GetDestinations`, Argo CD's `alterDestinations` with `getAppProj` and `GetLegacyDestinations`, `Dedup`); `toUnstructured`; per trigger `RunTrigger` and `logTriggerResults`; per condition result `IncTriggerEvaluationsCounter`; per destination `SetAlreadyNotified`, `api.Send`, `HandleSendError`, `IncDeliveriesCounter`; `Persist`.
7. `pkg/api/api.go`, `Send`: `getVars` (Argo CD's closure from `initGetVars` or `initGetVarsWithoutSecret`, which adds `appProject` via `GetAppProject` and helpers via `expression.Spawn`), adds `serviceType` and `recipient`, `FormatNotification`, `notificationService.Send`.
8. `processResource`: compare annotations (`mapsEqual`), JSON merge patch of `metadata.annotations` (keys that disappeared are set to `null`), `client.Namespace(ns).Patch(..., types.MergePatchType, ...)`, `informer.GetStore().Update`.
9. Configuration side, at any time: `apiFactory.invalidateIfHasName` on ConfigMap or Secret events; next `GetAPIsFromNamespace` rebuilds through `getApiFromNamespace`, `ParseConfig`, `InitGetVars`, `NewAPI`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| No notifications for any Application, starting at one moment | A ConfigMap change that fails to parse or compile | Find `error getting api from namespace` in the logs, fix the key, validate with `argocd admin notifications trigger get --config-map` in CI |
| UI subscription editor cannot load triggers | Same broken configuration, seen through the API server's `ListTriggers` | Same fix |
| One Application never notifies; logs show `Processing skipped: sync status out of date` | `finishedAt` later than `reconciledAt` and `observedAt`, for example while the application controller is down or very behind | Fix the application controller ([[05 - The Application Controller]]); the notification follows its next refresh |
| Applications in other namespaces never notify | Namespace not in `--application-namespaces` | Set `application.namespaces` in `argocd-cmd-params-cm` and restart the controller |
| Failed sync never reported | Send failed and the condition was no longer true at the next evaluation, or the operation state changed between samples | Watch `argocd_notifications_deliveries_total{succeeded="false"}`; use triggers on durable states |
| Same message twice after maintenance | Annotation patch failed, annotation wiped, or two replicas | Check `Failed to patch resource` logs, keep one replica, do not replace Applications wholesale |
| Burst of old messages after a config change | `when` text edited or conditions reordered, so state keys changed | Expected; batch such edits and warn teams |
| `failed to get application source repo URL` | `repo.GetCommitMetadata` on a multi-source or hydrator-only Application | Read `syncResult.revisions` instead |
| Notifications delayed by minutes on a large instance | One worker blocked by slow services and webhook retries | Raise `notificationscontroller.processors.count`, fix the slow endpoint |
| `Failed to patch resource` with a `forbidden` error for apps in other namespaces | ServiceAccount lacks cluster-wide `patch` on Applications | Apply the cluster RBAC for apps in any namespace ([[05 - Applications in Any Namespace]]) |
| Repo server calls fail after moving the repo server | `--argocd-repo-server` still defaults to `argocd-repo-server:8081` | Add the flag to the controller's `args` |
| Slack threads restart after a controller restart | Thread timestamps kept in memory | Expected; accept, or avoid `groupingKey` for long-lived threads |

## Debugging

Work from the outside in.

1. **Is the configuration valid?** Run `argocd admin notifications trigger get` and `template get` (in the controller pod, or locally with `--config-map` and `--secret`). An error here is the error the controller sees. In the controller log, search for `error getting api from namespace` and `Failed to get api`.
2. **Is the Application processed?** Logs carry the field `resource=<namespace>/<name>`. Look for `Start processing`, `Processing skipped: <reason>` and `Processing completed` for that key. No `Start processing` at all within a minute means the informer does not see it: wrong namespace, `--app-label-selector`, or RBAC.
3. **Does the trigger fire?** The log line `Trigger '<name>' TRIGGERED | revision: ... | templates: [...]` shows each condition's result per evaluation (`FAILED` means false). `argocd admin notifications trigger run <trigger> <app>` evaluates it on demand.
4. **Was it already sent?** `Notification about condition '...' already sent to '...'` means a record exists. Read the annotation: `kubectl get application guestbook -n argocd -o jsonpath='{.metadata.annotations.notified\.notifications\.argoproj\.io}'` and match keys with the format above. Deleting one key (or the whole annotation) makes the controller send again if the condition is still true, which is also the cleanest way to re-send deliberately.
5. **Did the send fail?** `Failed to notify recipient ...: <error>` carries the service's error: HTTP status and body for webhooks, Slack API errors, `notification service 'x' is not supported`, `template 'x' is not supported`, template execution errors. `argocd admin notifications template notify <template> <app> --recipient <service>:<recipient>` reproduces the send outside the controller.
6. **Metrics.** `argocd_notifications_trigger_eval_total{name,triggered}` counts condition evaluations; `argocd_notifications_deliveries_total{trigger,service,succeeded}` counts send attempts that succeeded or failed with retry. Useful alerts: `increase(argocd_notifications_deliveries_total{succeeded="false"}[15m]) > 0`, and the absence of any `argocd_notifications_trigger_eval_total` growth, which means nothing is being evaluated (broken configuration or a stuck controller). `docs/operator-manual/notifications/grafana-dashboard.json` is a ready-made dashboard; scraping needs a ServiceMonitor for Service `argocd-notifications-controller-metrics` (`docs/operator-manual/metrics.md`). See [[03 - Argo CD Metrics and Alerting]].
7. **Debug logging.** `notificationscontroller.log.level: debug` adds condition details and HTTP-level logging from the service clients. It is verbose and can include message contents; use it briefly and treat those logs as sensitive.

> [!tip] A ten-minute playbook for "I did not get notified"
> Trigger exists and parses (`trigger get`), subscription annotation spelled right (`subscribe.<trigger>.<service>`, no extra dots), Application processed (`Start processing`), condition true (`trigger run`), not already recorded (annotation), send succeeded (no `Failed to notify recipient`). One of these six is always the answer. The general method is in [[07 - The Troubleshooting Playbook]].

## Security considerations

- **Kubernetes RBAC.** The namespace Role (`argocd-notifications-controller-role.yaml`) allows reading and patching Applications and AppProjects, listing and watching ConfigMaps and Secrets, and getting only the two named objects. Self-service widens Secret and ConfigMap access to the whole cluster.
- **Who can send what.** Anyone who can set annotations on an Application (through Git or Argo CD's `applications, update` permission, see [[02 - The RBAC Model and Policy Language]]) can subscribe any recipient to any admin-defined trigger and service: any Slack channel the bot is in, any email address. The content is limited to admin templates, but the recipient is not. Keep services scoped (separate bots per audience) if that matters.
- **Self-service and outbound requests.** In self-service mode, a team's ConfigMap can define a `webhook` service with any URL. The controller then sends HTTP requests from inside the Argo CD namespace to wherever its pod can reach. Restrict the controller's egress with a NetworkPolicy, as in the example, when teams control webhook URLs.
- **Template data.** `.app` is the whole Application, including `spec.source.helm.values` and parameters, and templates are `text/template` without escaping. Anything placed in a template goes to the recipient; data from repositories (commit messages, condition messages) goes into JSON or HTML unescaped unless the template escapes it ([[01 - Notifications]]).
- **Repo server reach.** The controller is one of the four pods the repo server's NetworkPolicy admits on 8081 ([[01 - Argo CD Architecture Overview]]), and repository credentials are resolved for its `GetCommitMetadata` calls. Treat its ServiceAccount and pod as part of the control plane. The full threat model is in [[01 - Argo CD Security Model and Hardening]].

## When to use which controller settings

| Situation | Change | Trade-off |
|---|---|---|
| Hundreds of Applications with notifications, slow endpoints | Raise `notificationscontroller.processors.count` | More concurrent calls to services and to the Kubernetes API for patches |
| Teams want their own channels and tokens | Self-service with apps in any namespace | Cluster-wide Secret read RBAC, `.secrets` gone for everyone, egress exposure |
| Only some Applications need notifications | `--app-label-selector` on the controller | Subscriptions on unlabelled apps silently do nothing |
| Wish for high availability | Keep one replica; rely on the Deployment restarting it | Notifications pause during a restart; evaluation resumes from the annotations |
| Strict environments | CA path for repo server TLS, egress NetworkPolicy | More configuration to keep in sync |
| Exactly-once or auditable delivery needed | Do not use notifications for it; emit events into a durable system (for example a webhook into Argo Events with its own retries) | More moving parts |

## Sources

- `argo-cd` `cmd/argocd-notification/commands/argocd_notification.go` at v3.6.3: `NewCommand`, flags, `defaultMetricsPort`
- `argo-cd` `notification_controller/controller/controller.go` at v3.6.3: `resyncPeriod`, `NewController`, `checkAppNotInAdditionalNamespaces`, `alterDestinations`, `newInformer`, `Init`, `Run`, `getAppProj`, `isAppSyncStatusRefreshed`
- `argo-cd` `util/notification/k8s/informers.go` (`settingsResyncDuration`), `util/notification/settings/settings.go`, `util/notification/settings/legacy.go`, `util/notification/argocd/service.go`, `util/notification/expression/repo/repo.go` at v3.6.3
- `argo-cd` `util/tls/tls.go` (`AddClientTLSFlagsToCmdWithPrefix`), `reposerver/apiclient/clientset.go`, `common/common.go` (`DefaultRepoServerAddr`), `pkg/apis/application/v1alpha1/types.go` (`SetK8SConfigDefaults`) and `cluster_constants.go` at v3.6.3
- `argo-cd` `server/server.go` (notifications factory, gRPC recovery interceptor) and `server/notification/notification.go` at v3.6.3
- `argo-cd` `applicationset/controllers/applicationset_controller.go`, `defaultPreservedAnnotations`, at v3.6.3
- `argo-cd` `manifests/base/notification/` (Deployment, Role, NetworkPolicy, ConfigMap, Secret) and `examples/k8s-rbac/argocd-server-applications/` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/metrics.md`, `docs/operator-manual/notifications/` (`index.md`, `monitoring.md`, `troubleshooting.md`, `troubleshooting-errors.md`, `grafana-dashboard.json`) and `docs/operator-manual/feature-maturity.md` at v3.6.3
- notifications-engine at commit `0cff13b8a717`: `pkg/controller/controller.go` (`NewController`, `NewControllerWithNamespaceSupport`, `processQueueItem`, `processResource`, `processResourceWithAPI`, `getDestinations`, `logTriggerResults`), `pkg/controller/state.go` (`StateItemKey`, `SetAlreadyNotified`, `truncate`, `Persist`, `notifiedHistoryMaxSize`), `pkg/controller/metrics.go`, `pkg/api/factory.go`, `pkg/api/api.go`, `pkg/triggers/service.go` (`hash`, `Run`), `pkg/services/services.go` (`HandleSendError`), `pkg/services/webhook.go`, `pkg/services/slack.go`, `pkg/util/slack/client.go`, `pkg/util/http/transport.go`, `pkg/subscriptions/annotations.go`: https://github.com/argoproj/notifications-engine/tree/0cff13b8a717

## Key takeaways

- One process, no leader election, one replica with `Recreate`. Every Application is evaluated at least every 60 seconds (informer resync) and on every change.
- Skip rules: wrong namespace, or sync status not yet refreshed after an operation.
- The only memory is the `notified.notifications.argoproj.io` annotation, keyed by `oncePer` value, namespace (self-service), trigger, condition index and `when` hash, service and recipient, truncated to 100 entries. Editing `when` resets it.
- No retry queue: failed sends are retried only while the condition stays true, at the next evaluation. Short-lived states can be missed; failed patches and wiped annotations cause duplicates.
- Configuration is cached per namespace and rebuilt on any change of the ConfigMap or Secret; any parse error stops all notifications until fixed.
- The controller ignores `repo.server` from `argocd-cmd-params-cm`, does not verify the repo server's certificate unless a CA path is set, and calls the repo server only for `repo.GetCommitMetadata` and `repo.GetAppDetails`.
- Debug in six steps: configuration, processing, condition, record, send, metrics.

## Common misconceptions

- **"Failed notifications are queued and retried."** They are re-attempted at the next evaluation only if the condition is still true.
- **"Scaling the controller to two replicas makes it highly available."** It makes it send twice.
- **"Restarting the controller re-sends everything."** The record survives on the Application; only in-memory Slack thread state is lost.
- **"A configuration change needs a controller restart."** The factory invalidates its cache on every ConfigMap or Secret change.
- **"`FAILED` in the trigger log means an error."** It means the condition evaluated to false.
- **"The notifications controller uses the same repo server settings as everything else."** It has its own flags and never reads `repo.server`.

## Self-check questions

1. Why is every Application evaluated at least once a minute, and which line of code sets that period?
2. A sync fails at 10:00:05, Slack is down until 10:00:40, and someone fixes and re-syncs at 10:00:30 with success. Which messages are sent?
3. Write the state key for trigger `on-deployed` (condition index 0, `when` hash `H`), `oncePer` revision `R`, service `email`, recipient `ops@example.com`, from a team configuration in namespace `team-payments`.
4. Why does the controller skip an Application with `Processing skipped: sync status out of date`, and what ends the skip?
5. A ConfigMap edit adds a template with an unclosed `{{`. Describe every symptom you would see: controller logs, metrics, UI.
6. Which two helpers call the repo server, and why does one of them fail for multi-source Applications?
7. What changes for admin-owned templates when self-service is enabled?

> [!success]- Answers
> 1. The Application informer is created with `resyncPeriod = 60 * time.Second` in `notification_controller/controller/controller.go`, and the engine's `UpdateFunc` enqueues every resync event.
> 2. Most likely only the success message. At the 10:00:05 evaluation the failure send errors (Slack down), so the record is reset. By the next evaluation (within about 60 s, or sooner on the status change) the operation phase is `Running` or `Succeeded`, so `on-sync-failed` is no longer true and the failure is never sent. The success is sent once Slack is back and the sync status is refreshed. This is the "lost" row of the delivery table.
> 3. `R:team-payments:on-deployed:[0].H:email:ops@example.com`.
> 4. The last operation finished after the application controller's latest `reconciledAt` and `observedAt`, so sync and health fields may still describe the state before the operation. The skip ends when the application controller refreshes the Application after the operation, updating `reconciledAt` or `observedAt`.
> 5. `ParseConfig` succeeds but `NewAPI` fails in `templates.NewService`; the factory logs `error getting api from namespace: argocd error: template: ...` and every Application logs `Failed to get api: ...`. `argocd_notifications_trigger_eval_total` and `argocd_notifications_deliveries_total` stop increasing. The UI's subscription editor fails to load triggers. No notification is sent for any Application until the template is fixed.
> 6. `repo.GetCommitMetadata` and `repo.GetAppDetails`. `GetCommitMetadata` reads `spec.source.repoURL`, which multi-source Applications do not have, and panics with `failed to get application source repo URL`; the panic becomes a template or expression error.
> 7. Argo CD uses `initGetVarsWithoutSecret` for every configuration, so `.secrets` is unavailable in admin templates too; any template using it renders `<no value>` or fails. Credentials must move to service options with `$key`.

## Exercises

1. Read `processResourceWithAPI` and `SetAlreadyNotified` and draw a state diagram for one condition and one destination, with and without `oncePer`, including the send-failure transitions.
2. Read `isAppSyncStatusRefreshed` and construct an Application status (timestamps only) that is skipped, and one that is processed although an operation just finished. Explain the role of `observedAt`.
3. Design an alerting rule set for the notifications controller itself from its two metrics, its liveness probe and its logs. Decide what pages and what only warns.
4. Your organisation replaces Applications wholesale from Git with a custom tool. Predict the notification behaviour on every deploy, and design two different fixes.
5. Write the Deployment `args` change needed when the repo server runs as `repo.argocd.svc.cluster.local:8081` with a private CA, and list every other component you would also have to change ([[09 - Configuration Surfaces]]).

## What changed in your mental model?

Before: the notifications controller is an event bus that pushes a message for every Argo CD event. After: it is a sampling evaluator. It looks at each Application about once a minute and on changes, compares conditions against a memory stored in an annotation, and sends on edges. Its guarantees follow from that design: no queue, no exactly-once, no leader, and a configuration that either parses completely or not at all.

## Can you explain this to a teammate?

A teammate proposes running two notification controller replicas "for HA" and adding a retry sidecar for failed Slack messages. Explain, in two minutes, why the first causes duplicates, why the second is unnecessary for most failures and insufficient for the rest, and what you would monitor instead.

## Red-team this design

> A platform team enables self-service notifications for 30 tenant namespaces using the example ClusterRole. They scale the notifications controller to 3 replicas for availability. Admin templates send build credentials to Jenkins with `{{.secrets.jenkinsToken}}` in the webhook body. Tenants may define their own webhook services. The controller has no egress policy. The repo server was moved behind a new Service name last month, and the team updated `repo.server` in `argocd-cmd-params-cm`. Alerting is "someone will notice".

What can go wrong?

> [!success]- Discussion
> - **Three replicas:** no leader election, so each notification is likely sent up to three times, and the replicas race on the annotation patch.
> - **`.secrets` with self-service:** Argo CD drops `.secrets` for every configuration in self-service mode, so the Jenkins webhook body loses its token and every call fails (or sends `<no value>`). Move the token into the service's `headers` or `basicAuth` with `$key`.
> - **Tenant webhooks without egress control:** tenants can make the controller send requests to anything its pod can reach inside the cluster or the cloud network. Add an egress NetworkPolicy and, ideally, a proxy allowlist.
> - **Cluster-wide Secret read:** the example ClusterRole grants `get`, `list` and `watch` on every Secret in the cluster to this ServiceAccount. A compromise of the controller is now a compromise of all Secrets. Consider scoping RoleBindings per tenant namespace instead.
> - **Repo server address:** the controller ignores `repo.server`, so every `repo.GetCommitMetadata` call fails against the old name. Change the controller's `--argocd-repo-server` argument.
> - **No alerting:** a single bad key from any admin change silences everything. Alert on failed deliveries and on the absence of trigger evaluations, and validate the ConfigMap in CI.

## Common interview and system-design question

*"What delivery guarantees does Argo CD Notifications give, and how would you build reliable deployment events on top of Argo CD?"* A strong answer explains the sampling design (informer resync every 60 s plus change events), edge detection against a per-recipient record in an annotation, `oncePer`, the absence of a retry queue (failed sends retried only while the condition holds), possible duplicates (failed patch, wiped annotation, multiple replicas) and possible losses (short-lived states, failures followed by a state change). For reliability it proposes treating notifications as best-effort signals for humans, and for machine consumers either a webhook into a durable event system with its own retries and idempotency keys (the revision makes a good key), or consuming Argo CD's state directly (watching Applications, or metrics). Strong candidates mention the one-bad-key failure and how to monitor it.

## What to build next

Write the metrics-based alerts from exercise 3 into your Prometheus rules and add `argocd admin notifications trigger get --config-map` to the CI pipeline of the repository that holds `argocd-notifications-cm`. Then read [[03 - UI Extensions and Proxy Extensions]], the other way Argo CD lets you add behaviour without forking it.

**Next:** [[03 - UI Extensions and Proxy Extensions]]
