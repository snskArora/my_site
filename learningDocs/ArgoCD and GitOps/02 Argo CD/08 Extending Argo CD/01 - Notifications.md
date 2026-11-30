#argocd #notifications #observability

# Notifications

> [!abstract] What you will learn
> - The four building blocks of Argo CD Notifications (services, triggers, templates and subscriptions) and which person usually owns each one.
> - Every key `argocd-notifications-cm` understands, how `$key` references into `argocd-notifications-secret` are resolved, and the 21 service types the engine supports at v3.6.3.
> - How a trigger decides to fire: `when` expressions, condition bundles, and the exact "notify once" semantics with and without `oncePer`.
> - How templates are rendered (Go `text/template` plus Sprig, not `html/template`), which variables and helper functions exist, and how several templates merge into one message.
> - Every way to subscribe: Application and AppProject annotations, the YAML `subscriptions` annotation, default triggers and global subscriptions with label selectors.
> - Self-service notifications for Applications in other namespaces, and what they change.
> - Where the documentation and the code disagree at v3.6.3, and which traps follow from that.

## The problem

Asha's team syncs `guestbook` to `prod` several times a day. She wants a Slack message when a sync fails and a commit status on GitHub when a new commit is up and healthy. Ravi, the platform admin, wants every Degraded application in any project reported to an on-call channel, without each team configuring it. Neither of them wants to poll the UI.

Argo CD already knows all of this: the Application's `status` holds the sync result, the operation phase, the health and the revision ([[02 - The Application Resource End to End]]). What is missing is a component that watches those fields, decides when a change is worth telling someone about, renders a message for a specific chat or HTTP service, and remembers what it already sent so people are not flooded. That component is the notifications controller (`argocd-notifications-controller`), introduced in [[01 - Argo CD Architecture Overview]]. This chapter is the user's view: how to configure it. [[02 - Notifications Internals and Troubleshooting]] follows the controller through its source and covers operating it.

## The model: four building blocks

Argo CD Notifications is built on a separate library, `github.com/argoproj/notifications-engine` (Argo CD v3.6.3 pins the pseudo-version `v0.5.1-0.20260503100631-0cff13b8a717` in `go.mod`, which is commit `0cff13b8a717`). The engine knows nothing about Applications; Argo CD supplies the objects, the template variables and some helper functions. The engine defines four concepts:

| Building block | What it is | Where it lives | Usually owned by |
|---|---|---|---|
| Service | A configured delivery channel: a Slack workspace and token, an SMTP server, a webhook URL | `service.<type>[.<name>]` keys in `argocd-notifications-cm`, secrets in `argocd-notifications-secret` | Platform admin |
| Trigger | A named list of conditions; each condition says *when* to notify and *which templates* to use | `trigger.<name>` keys in `argocd-notifications-cm` | Platform admin |
| Template | How to render the message, per service | `template.<name>` keys in `argocd-notifications-cm` | Platform admin |
| Subscription | Who gets notified by which trigger through which service | Annotations on the Application or AppProject, or global `subscriptions` in the ConfigMap | Application owner (annotations) or admin (global) |

```mermaid
flowchart LR
    APP["Application status changes"] --> SUB{"Subscriptions for this app: trigger plus service plus recipient"}
    SUB --> TRG["Trigger: evaluate each when condition"]
    TRG -->|"true, not yet notified"| TPL["Templates listed in send"]
    TPL --> MSG["One rendered notification"]
    MSG --> SVC["Service: slack, email, webhook and so on"]
    SVC --> R["Recipient: channel, address, path"]
    TRG -.->|"false or already notified"| SKIP["Nothing sent"]
```

The split is deliberate. Admins define *what is worth saying and how*, once. Application owners only say *"tell me about `on-sync-failed` on Slack channel `team-guestbook`"* with one annotation, without touching shared configuration or seeing any token.

## Where configuration lives

The controller reads one ConfigMap and one Secret in its own namespace, by default `argocd-notifications-cm` and `argocd-notifications-secret` (flags `--config-map-name` and `--secret-name` in `cmd/argocd-notification/commands/argocd_notification.go`). Both ship empty in the base manifests (`manifests/base/notification/`): a fresh install has no triggers, no templates and no services, so nothing is ever sent until you add them.

The engine's `ParseConfig` (`pkg/api/config.go` in notifications-engine) recognises these keys in the ConfigMap's `data`:

| Key | Value | Notes |
|---|---|---|
| `service.<type>` | YAML options for a service of that type; the service's name is `<type>` | `service.slack` defines a service called `slack` |
| `service.<type>.<name>` | Same, with a custom name | `service.slack.oncall` defines a Slack service called `oncall`. A key with more than three dot-separated parts is an error |
| `trigger.<name>` | YAML **list** of conditions | The name may contain dots, but see the subscription rules below before using them |
| `template.<name>` | YAML template definition | |
| `defaultTriggers` | YAML list of trigger names | Used when a subscription names no trigger |
| `defaultTriggers.<service>` | YAML list of trigger names | Overrides `defaultTriggers` for annotation subscriptions to that service |
| `subscriptions` | YAML list of global subscriptions | Applies to every Application, optionally filtered by labels |
| `context` | YAML map of string keys and values | Available to templates as `.context`; parsed by Argo CD, not the engine (`getContext` in `util/notification/settings/settings.go`) |

Two deprecated keys from the old standalone `argocd-notifications` project are still honoured with a warning: `config.yaml` in the ConfigMap and `notifiers.yaml` in the Secret (`ApplyLegacyConfig` in `util/notification/settings/legacy.go`). Do not write new configuration in that form.

> [!danger] One bad key silences every notification
> The whole ConfigMap is parsed into one configuration object. If any key fails (a YAML error, an unknown service type, a template that does not parse, a trigger expression that does not compile), building the configuration fails and the controller sends nothing for any Application until the key is fixed. [[02 - Notifications Internals and Troubleshooting]] shows the log line to look for. Validate changes with `argocd admin notifications trigger get --config-map <file>` before applying them.

### Installing the catalog

Argo CD ships a catalog of eight triggers and eight templates in `notifications_catalog/install.yaml`. The documentation (`docs/operator-manual/notifications/index.md` at v3.6.3) installs it with `kubectl apply -n argocd --server-side --force-conflicts -f` pointed at the `stable` branch on GitHub. Pin it instead to the tag you run (`.../argo-cd/v3.6.3/notifications_catalog/install.yaml`), so a later edit on `stable` cannot change your triggers. The catalog's ConfigMap contains only `template.*` and `trigger.*` keys; your `service.*`, `context` and `subscriptions` keys stay in the same object.

| Catalog trigger | Condition (summary) | `oncePer` |
|---|---|---|
| `on-created` | `true` | `app.metadata.name` |
| `on-deleted` | `app.metadata.deletionTimestamp != nil` | `app.metadata.name` |
| `on-deployed` | Operation `Succeeded`, health `Healthy`, and health changed at the right time relative to the operation | `app.status.operationState?.syncResult?.revision` |
| `on-health-degraded` | `app.status.health.status == 'Degraded'` | sync result revision |
| `on-sync-failed` | Operation phase `Error` or `Failed` | sync result revision |
| `on-sync-running` | Operation phase `Running` | sync result revision |
| `on-sync-status-unknown` | `app.status.sync.status == 'Unknown'` | sync result revision |
| `on-sync-succeeded` | Operation phase `Succeeded` | sync result revision |

The catalog templates use `{{.context.argocdUrl}}` for links, so define `argocdUrl` in `context`. Read the `oncePer` column carefully; the next sections explain why `on-sync-succeeded` sends once per revision, not once per sync.

## Services

A service is a `service.<type>[.<name>]` key whose value is YAML options for that type. `NewService` in `pkg/services/services.go` knows exactly these 21 types at the pinned engine commit:

`alertmanager`, `awssqs`, `email`, `gcppubsub`, `github`, `googlechat`, `grafana`, `mattermost`, `nats`, `newrelic`, `opsgenie`, `pagerduty`, `pagerdutyv2`, `pushover`, `rocketchat`, `slack`, `teams`, `teams-workflows`, `telegram`, `webex`, `webhook`.

Any other type fails with `service type '<type>' is not supported`. The overview page (`docs/operator-manual/notifications/services/overview.md`) lists fewer types than the code supports; each type has its own page under `docs/operator-manual/notifications/services/`. The overview also marks `teams` (Office 365 connectors) as a legacy service and recommends `teams-workflows`.

What the recipient means depends on the type: a channel for Slack, Mattermost and Rocket.Chat, one or more comma-separated addresses for email (`parseTo` splits on `,`), nothing at all for a webhook (the URL is in the service options, and the template can append a path).

### Secret references

Service options can reference values in `argocd-notifications-secret` with `$<key>`:

```yaml
# not-validated: fragment of a ConfigMap data section
service.slack: |
  token: $slack-token
```

The replacement is done by `replaceServiceConfigSecrets` and `replaceStringSecret` in `pkg/api/config.go`. It walks every string scalar in the service's YAML and replaces every match of the regular expression `[$][\w-]+` (a `$` followed by letters, digits, `_` and `-`) with the Secret value of that key. Three consequences follow from the code:

- A reference can sit anywhere inside a string, so `url: https://hooks.example.com/$hook-path` works.
- A missing key is not an error. The controller logs `config referenced '<value>', but key does not exist in secret` and leaves the literal `$key` text in place, so Slack receives the token `$slack-token` and rejects it.
- Only the controller's own notifications Secret is consulted. The `$<secret-name>:<key>` syntax that `argocd-cm` supports ([[09 - Configuration Surfaces]]) does **not** work here: `[$][\w-]+` stops at the colon, so `$argocd-slackbot:slack-token` is looked up as the key `argocd-slackbot` in `argocd-notifications-secret`.

> [!warning] The documentation shows a syntax the code does not implement
> `docs/operator-manual/notifications/troubleshooting-errors.md` at v3.6.3 shows `token: $argocd-slackbot:slack-token` referencing a separate Secret labelled `app.kubernetes.io/part-of: argocd`. In the engine at the pinned commit there is no such lookup: the controller only has an informer for the one Secret named by `--secret-name`, and the regular expression cannot match a colon. Put every service secret in `argocd-notifications-secret`.

Secrets are substituted when the configuration is built, so they never pass through templates. That is different from the `.secrets` template variable described below.

### TLS to services

HTTP-based services such as Slack and webhook build their client with `NewServiceHTTPClient` (`pkg/util/http/transport.go`). If `insecureSkipVerify` is false, Argo CD's certificate resolver is consulted: the controller registers `GetCertificateForConnect` (`util/cert/cert.go`) in `Init`, which reads a certificate for the service's host name from `argocd-tls-certs-cm`, mounted at `/app/config/tls`. If a certificate exists for that host, it becomes the only trusted root for that service; otherwise the system roots are used. That is how you reach a self-hosted Mattermost or webhook endpoint with a private certificate authority without turning verification off.

## Triggers

A trigger is a named YAML list of conditions. Each condition (`triggers.Condition` in `pkg/triggers/service.go`) has four fields:

| Field | Meaning |
|---|---|
| `when` | A boolean expression over the Application. An empty `when` compiles as `false` |
| `send` | Template names to render when the condition is true |
| `oncePer` | Optional expression; the notification is sent once per distinct value of it |
| `description` | Free text, shown by `argocd admin notifications trigger get` |

```yaml
# not-validated: fragment of a ConfigMap data section
trigger.on-sync-failed-or-error: |
  - description: Sync operation ended badly
    when: app.status.operationState != nil and app.status.operationState.phase in ['Error', 'Failed']
    oncePer: app.status.operationState?.syncResult?.revision
    send: [sync-failed]
```

> [!warning] The value must be a list
> `ParseConfig` unmarshals every `trigger.*` value into `[]triggers.Condition`. A single mapping without the leading `-` fails with `failed to unmarshal trigger <name>`, and per the danger callout above that stops all notifications. The "Avoid Sending Same Notification Too Often" example for `trigger.on-deployed` in `docs/operator-manual/notifications/triggers.md` at v3.6.3 is written without the `-`; the reference ConfigMap `argocd-notifications-cm.yaml` in the same folder uses the list form. Use the list form.

### The expression language

`when` and `oncePer` are compiled with `expr-lang/expr` (Argo CD's `go.mod` resolves `github.com/expr-lang/expr` v1.17.8), a small expression language for Go with operators such as `==`, `in`, `and`, `or`, `!`, member access and method calls. The variable `app` is the Application as a generic map, with the same field names as its YAML. Missing fields are `nil`, so `app.status.operationState.phase` fails with a runtime error when `operationState` is absent. Use `?.` (optional chaining, "stop and return nil if the left side is nil") as in `app.status?.operationState.phase`, or guard with `app.status.operationState != nil and ...`, which is what the catalog does.

A runtime error in `when` is logged as `failed to execute when condition: ...` and the condition counts as false. A compile error (a syntax error) fails the whole configuration.

Expressions can call Argo CD's helper functions. `expression.Spawn` in `util/notification/expression/expr.go` registers exactly three namespaces:

| Namespace | Functions and constants (v3.6.3) |
|---|---|
| `time` | `Now()`, `Parse(rfc3339String)`, the Go duration constants (`Second`, `Minute`, `Hour` and smaller) and layout constants (`RFC3339`, `Kitchen` and the rest) |
| `strings` | `ReplaceAll(s, old, new)`, `ToUpper(s)`, `ToLower(s)` |
| `repo` | `RepoURLToHTTPS(url)`, `FullNameByRepoURL(url)`, `QueryEscape(s)`, `GetCommitMetadata(sha)`, `GetAppDetails()` |

> [!warning] `sync.GetInfoItem` does not exist at v3.6.3
> `docs/operator-manual/notifications/functions.md` documents `sync.GetInfoItem(app, name)`. Nothing registers a `sync` namespace in `util/notification/expression/` or in the engine at the pinned commit, so a trigger or template that calls it fails. Read operation info directly, for example `app.status.operationState.operation.info`.

`repo.GetCommitMetadata` and `repo.GetAppDetails` call the repo server over gRPC, so they are slower than everything else and can fail. Their details, including why `GetCommitMetadata` fails for multi-source Applications, are in [[02 - Notifications Internals and Troubleshooting]].

Time arithmetic works because `time.Parse` returns a Go `time.Time`, whose methods are callable:

```yaml
# not-validated: fragment of a ConfigMap data section
trigger.on-sync-running-too-long: |
  - when: app.status.operationState != nil and app.status.operationState.phase == 'Running' and time.Now().Sub(time.Parse(app.status.operationState.startedAt)).Minutes() >= 10
    send: [sync-running-too-long]
```

The time zone for `.Local()` is the controller container's; set the `TZ` environment variable on `argocd-notifications-controller` to change it (`functions.md`).

### Condition bundles

A trigger can hold several conditions, each with its own templates. Subscribers subscribe to the trigger and get whichever conditions become true:

```yaml
# not-validated: fragment of a ConfigMap data section
trigger.sync-operation-change: |
  - when: app.status?.operationState.phase in ['Running']
    send: [github-commit-status]
  - when: app.status?.operationState.phase in ['Succeeded']
    send: [github-commit-status]
  - when: app.status?.operationState.phase in ['Error', 'Failed']
    send: [sync-failed, github-commit-status]
```

Every condition is evaluated and tracked separately: its identity is its position in the list plus a hash of its `when` text (`Key: fmt.Sprintf("[%d].%s", i, hash(condition.When))` in `triggers.service.Run`).

### When a trigger actually sends

A condition being true is not enough. The controller keeps a record of what it already sent in an annotation on the Application, and the rules (from `NotificationsState.SetAlreadyNotified` in the engine's `pkg/controller/state.go`) are:

| Situation | Without `oncePer` | With `oncePer` |
|---|---|---|
| Condition becomes true for a destination with no record | Send, record it | Send, record it under the current `oncePer` value |
| Condition stays true on later evaluations | Nothing | Nothing |
| Condition becomes false | Record deleted: the next true sends again | Record kept |
| Condition true again, same `oncePer` value | (record was deleted) Send | Nothing |
| Condition true again, new `oncePer` value | Send | Send |

So a trigger without `oncePer` fires on every false-to-true transition. That is right for "sync status became Unknown" and noisy for health, which can flap between `Progressing` and `Healthy`. With `oncePer`, a trigger fires at most once per value, however often the condition flaps. Records are per trigger, per condition, per service and per recipient, and the most recent 100 are kept per Application ([[02 - Notifications Internals and Troubleshooting]]).

Three consequences of the catalog's choice of `oncePer: app.status.operationState?.syncResult?.revision`:

- `on-sync-succeeded` sends once per *revision*. Syncing the same commit again, for example after drift, sends nothing.
- `on-health-degraded` sends once per revision too. An application that degrades, recovers and degrades again on the same commit alerts only the first time. If you page on it, write your own trigger without `oncePer`, or use Prometheus alerting on `argocd_app_info` ([[03 - Argo CD Metrics and Alerting]]).
- For monorepos, `app.status.sync.revision` changes on every commit to the repository, while the sync result revision is per Application, so the documentation (`triggers.md`, "Mono Repo Usage") recommends the latter as `oncePer`.

> [!tip] Subscribing to a condition that is already true sends right away
> Records are per recipient. A new subscription has no record, so if the condition is currently true it fires on the next evaluation. Adding `on-sync-succeeded` to an application that last synced yesterday produces yesterday's success message within about a minute. Subscribing an existing application to `on-created` (condition `true`) always sends "created" immediately.

## Templates

A template is a YAML object with a `message` field plus optional service-specific fields (`services.Notification` in `pkg/services/services.go`): `email`, `slack`, `mattermost`, `rocketchat`, `teams`, `teams-workflows`, `webhook`, `opsgenie`, `github`, `alertmanager`, `googlechat`, `pagerduty`, `pagerdutyv2`, `newrelic`, `awssqs` and `gcppubsub`. Services without their own block (Telegram, Webex, Pushover, NATS and Grafana, for example) use `message`.

```yaml
# not-validated: fragment of a ConfigMap data section with Go template syntax
template.sync-failed: |
  message: |
    Sync of {{.app.metadata.name}} failed: {{.app.status.operationState.message}}
    {{.context.argocdUrl}}/applications/{{.app.metadata.namespace}}/{{.app.metadata.name}}?operation=true
  email:
    subject: "[{{.context.environmentName}}] {{.app.metadata.name}} sync failed"
  slack:
    attachments: |
      [{"title": "{{.app.metadata.name}}", "color": "#E96D76",
        "fields": [{"title": "Revision", "value": "{{.app.status.operationState.syncResult.revision}}", "short": true}]}]
```

### Rendering rules

- **Engine.** Every field is a Go `text/template` (the engine imports `texttemplate "text/template"` in every service file). The documentation's `templates.md` says templates use `html/template`; the code uses `text/template`, which does no escaping at all. The code wins.
- **Functions.** The Sprig library's text functions (`sprig.TxtFuncMap()`, Sprig v3.3.0, a widely used set of template helpers such as `upper`, `default`, `toJson` and `date`) are available, minus `env` and `expandenv`, which `templates.NewService` deletes so templates cannot read the controller's environment.
- **Variables.** `.app` (the Application), `.appProject` (its AppProject, or an empty map if it cannot be read), `.context` (your `context` map plus `notificationType`, the service name, added by `injectLegacyVar`), `.secrets` (the notifications Secret's data, except in self-service mode), `.serviceType` (the destination's service name), `.recipient` (the recipient), and the helpers `.repo`, `.time` and `.strings`. Helpers are Go functions in a map, so call them with `call`: `{{(call .repo.GetCommitMetadata .app.status.sync.revision).Author}}`.
- **Merging.** When a condition's `send` lists several templates, they are rendered in order into one notification (`templates.service.FormatNotification`). A later template's non-empty `message` replaces an earlier one; service blocks are filled by whichever template defines them. Each destination then receives one message built from the parts its service understands.
- **Resource health.** Since Argo CD 3.0 the health of individual resources is not stored in the Application by default, so `.app.status.resources[].health` is empty and renders as `<no value>`; `.app.status.health` is still there (`templates.md`).

> [!warning] Escape values that go into JSON, HTML or URLs
> Slack attachments and blocks, Teams facts and webhook bodies are JSON strings built by text substitution. A commit message or condition message containing a double quote or a newline produces invalid JSON, and the send fails with `failed to unmarshal attachments`. Use Sprig's `toJson` (which adds the quotes) or `quote` for free text. For email with `html: true` in the service options, values are inserted unescaped into HTML. For URLs, use `.repo.QueryEscape` or Sprig's `urlquery`.

### `.secrets` in templates

`initGetVars` in `util/notification/settings/settings.go` exposes the whole notifications Secret as `.secrets`, so a webhook body can carry a token: `body: 'token={{ .secrets.jenkinsToken }}'`. Prefer service options with `$key` for credentials (headers, `basicAuth`), because then the secret never depends on template content. When self-service notifications are on, the controller uses `initGetVarsWithoutSecret` for every configuration, including the one in its own namespace, so `.secrets` is unavailable everywhere.

## Subscriptions

### Annotations on an Application or AppProject

The usual form is one annotation per trigger and service:

```text
notifications.argoproj.io/subscribe.<trigger>.<service>: <recipient>[;<recipient>...]
```

`Annotations.iterate` in `pkg/subscriptions/annotations.go` splits the part after `subscribe.` on dots: the first part is the trigger, the second the service. The value is split on `;` and trimmed. Rules that follow:

- **No trigger.** `notifications.argoproj.io/subscribe.<service>: <recipient>` (one part) subscribes to `defaultTriggers.<service>` if defined, otherwise to `defaultTriggers`.
- **No dots in trigger or service names.** `subscribe.on.deployed.slack` is read as trigger `on`, service `deployed`. Give triggers dot-free names even though the ConfigMap would accept them. The UI's subscription editor (`edit-notification-subscriptions.tsx`) only shows annotations whose trigger and service match `[a-zA-Z-]{1,100}`, so names with digits or underscores work but do not appear in the UI.
- **Empty value.** An empty value subscribes one empty recipient, which is fine for services that ignore the recipient, such as webhooks.
- **Project-wide.** The same annotation on an AppProject applies to every Application in that project. The controller merges the project's subscriptions in `alterDestinations` (`notification_controller/controller/controller.go`), looking the project up in the controller's namespace.

A second, structured form fits many triggers and destinations in one annotation:

```yaml
# not-validated: fragment of Application metadata
notifications.argoproj.io/subscriptions: |
  - trigger: [on-sync-failed, on-health-degraded]
    destinations:
      - service: slack
        recipients: [team-guestbook, oncall]
      - service: email
        recipients: [asha@example.com]
```

It is parsed by the same `iterate` function (`subscriptions.Subscription` has fields `Trigger` and `Destinations`) and documented only on the Slack service page (`services/slack.md`).

Duplicate destinations from all sources are removed (`Destinations.Dedup`), so an app-level and a project-level subscription to the same trigger, service and recipient produce one message.

### Global subscriptions and default triggers

Ravi's "all Degraded apps to on-call" belongs in the ConfigMap:

```yaml
# not-validated: fragment of a ConfigMap data section
subscriptions: |
  - recipients: [slack:oncall]
    triggers: [on-health-degraded]
    selector: env=prod
  - recipients: [email:platform@example.com]
```

Each entry (`subscriptions.DefaultSubscription`) has `recipients` in `service:recipient` form (split on `:`; the first part is the service and the second the recipient, so a recipient cannot contain a colon), optional `triggers` (empty means `defaultTriggers`), and an optional `selector`, a Kubernetes label selector string matched against the Application's labels (`labels.Parse`). For a webhook service, the recipient is just the service name, for example `- recipients: [jenkins]`.

### Self-service notifications

With [[05 - Applications in Any Namespace]], teams own Applications in their own namespaces. Self-service notifications let them also own their notification configuration there. Ravi turns it on with `notificationscontroller.selfservice.enabled: "true"` and `application.namespaces` in `argocd-cmd-params-cm` (environment variables `ARGOCD_NOTIFICATION_CONTROLLER_SELF_SERVICE_NOTIFICATION_ENABLED` and `ARGOCD_APPLICATION_NAMESPACES`). The controller then also needs read access to ConfigMaps and Secrets in those namespaces; the example ClusterRole `examples/k8s-rbac/argocd-server-applications/argocd-notifications-controller-rbac-clusterrole.yaml` grants `get`, `list` and `watch` on Secrets and ConfigMaps cluster-wide.

A team then creates its own `argocd-notifications-cm` and `argocd-notifications-secret` next to its Applications. For an Application in `team-guestbook`, the controller evaluates subscriptions against both configurations, the controller's and the team's, and sends through each independently. When the same trigger and service exist in both, both notifications are sent (`index.md`, "Namespace based configuration"). A team's configuration is only used for Applications in the team's namespace. The internals, including how the "already sent" records are kept apart, are in [[02 - Notifications Internals and Troubleshooting]].

## Example

Ravi installs the catalog pinned to v3.6.3 and adds the services, context and a global subscription. Asha subscribes `guestbook` to failures on Slack and to deployments through a GitHub commit-status webhook.

```yaml
# not-validated: ConfigMap and Secret with Go template syntax inside string values
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-notifications-cm
  namespace: argocd
data:
  context: |
    argocdUrl: https://argocd.example.com
    environmentName: prod
  service.slack: |
    token: $slack-token
    username: argocd
  service.webhook.github: |
    url: https://api.github.com
    headers:
    - name: Authorization
      value: token $github-token
  defaultTriggers: |
    - on-sync-failed
  trigger.on-deployed-commit-status: |
    - description: New revision synced and healthy
      when: app.status.operationState != nil and app.status.operationState.phase in ['Succeeded'] and app.status.health.status == 'Healthy'
      oncePer: app.status.operationState?.syncResult?.revision
      send: [github-commit-status]
  template.github-commit-status: |
    webhook:
      github:
        method: POST
        path: /repos/{{call .repo.FullNameByRepoURL .app.spec.source.repoURL}}/statuses/{{.app.status.operationState.syncResult.revision}}
        body: |
          {"state": "success", "context": "argocd/{{.app.metadata.name}}",
           "description": {{printf "%s is synced and healthy" .app.metadata.name | toJson}},
           "target_url": "{{.context.argocdUrl}}/applications/{{.app.metadata.namespace}}/{{.app.metadata.name}}"}
  subscriptions: |
    - recipients: [slack:oncall]
      triggers: [on-health-degraded]
      selector: env=prod
---
apiVersion: v1
kind: Secret
metadata:
  name: argocd-notifications-secret
  namespace: argocd
type: Opaque
stringData:
  slack-token: xoxb-replace-me
  github-token: ghp-replace-me
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
  labels:
    env: prod
  annotations:
    notifications.argoproj.io/subscribe.on-sync-failed.slack: team-guestbook
    notifications.argoproj.io/subscribe.on-deployed-commit-status.github: ""
spec:
  project: guestbook
  source:
    repoURL: https://github.com/example/guestbook.git
    targetRevision: main
    path: deploy/prod
  destination:
    name: prod
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: guestbook
  namespace: argocd
  annotations:
    notifications.argoproj.io/subscribe.on-sync-failed.email: guestbook-owners@example.com
spec:
  sourceRepos:
    - https://github.com/example/guestbook.git
  destinations:
    - name: prod
      namespace: guestbook
```

What happens: a failed sync of `guestbook` sends the catalog's `app-sync-failed` message to Slack channel `team-guestbook` (app annotation) and by email to `guestbook-owners@example.com` (project annotation). A successful, healthy sync of a new revision posts one commit status to GitHub, once per revision, because the webhook service name `github` matches the `webhook.github` block in the template. If `guestbook` ever turns Degraded, `oncall` hears about it through the global subscription, because the app carries `env: prod`. The `toJson` call keeps the description valid JSON whatever the app name contains.

> [!info] Built from
> `docs/operator-manual/notifications/` (index, triggers, templates, subscriptions, `services/webhook.md`, `services/slack.md`, `argocd-notifications-cm.yaml`) and `notifications_catalog/` at v3.6.3, checked against `pkg/api/config.go`, `pkg/subscriptions/` and `pkg/services/webhook.go` in notifications-engine at commit `0cff13b8a717`. Illustrative; not captured from a running cluster.

## Under the hood

The controller loop itself is the subject of [[02 - Notifications Internals and Troubleshooting]]. Here is how the configuration you write turns into the objects that loop uses, in the order the code runs.

1. **Read the ConfigMap and Secret.** The engine's `apiFactory` (`pkg/api/factory.go`) gets both from informer caches. A missing ConfigMap or Secret is replaced by an empty one, not treated as an error. The result is cached per namespace and invalidated whenever either object is added, updated or deleted (`invalidateIfHasName`), so configuration changes apply without a restart.
2. **Parse keys.** `ParseConfig` (`pkg/api/config.go`) reads `subscriptions` and `defaultTriggers` first, then loops over every key: `template.*` into `services.Notification`, `service.*` into a factory closure (after `replaceServiceConfigSecrets` has substituted `$key` references), `trigger.*` into `[]triggers.Condition`, `defaultTriggers.*` into per-service lists. Any error aborts the whole parse.
3. **Add Argo CD's variables.** Argo CD's `InitGetVars` (`GetFactorySettings` in `util/notification/settings/settings.go`) parses `context`, applies the legacy `config.yaml` and `notifiers.yaml` if present, and returns the function that builds the variables for each evaluation: `app`, `context`, `secrets` (unless self-service), `appProject`, and through `expression.Spawn` the `time`, `strings` and `repo` helpers.
4. **Build services, triggers and templates.** `NewAPI` (`pkg/api/api.go`) calls every service factory (`services.NewService`, which unmarshals the options for the type), compiles every `when` and `oncePer` with `expr.Compile` (`triggers.NewService`), and parses every template field with `text/template` plus Sprig without `env` and `expandenv` (`templates.NewService`). Errors here also abort.
5. **Collect destinations for one Application.** `getDestinations` (`pkg/controller/controller.go`) starts with global subscriptions (`Config.GetGlobalDestinations`, which applies `selector` to the app's labels), merges the app's annotations (`Annotations.GetDestinations`, applying `defaultTriggers` and `defaultTriggers.<service>`), then Argo CD's `alterDestinations` hook merges the AppProject's annotations, including the legacy `recipients.argocd-notifications.argoproj.io` form (`GetLegacyDestinations`). `Dedup` removes repeats. The result maps each trigger name to a list of service and recipient pairs.
6. **Evaluate and send.** For each trigger, `RunTrigger` evaluates every condition; for each true condition and each destination not yet recorded, `Send` renders the condition's templates with `serviceType` and `recipient` added and hands the notification to the service. The service picks the parts it understands.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Nothing is sent for any Application after a ConfigMap edit | One key fails to parse or compile, which fails the whole configuration | Find the error in the controller log (see [[02 - Notifications Internals and Troubleshooting]]), validate with `argocd admin notifications trigger get --config-map` |
| A trigger copied from the docs breaks everything | Trigger written as a mapping instead of a list | Add the leading `-` |
| Slack rejects the token, or a header contains `$something` literally | `$key` not found in `argocd-notifications-secret`, or `$secret:key` syntax used | Put the key in `argocd-notifications-secret`; the log shows `config referenced ... but key does not exist in secret` |
| `notification service 'x' is not supported` | Subscription names a service that is not defined, or whose definition failed | Define `service.<type>.x`, check the service name in the annotation |
| `trigger 'x' is not configured` | Subscription names a trigger that does not exist (typo, or catalog not installed) | Install the catalog or fix the name |
| Message sent once, never again for later syncs of the same commit | `oncePer` on the sync result revision | Expected; write a trigger without `oncePer` or with a different `oncePer` if you need every sync |
| Health alert does not repeat after recovery and new degradation | `on-health-degraded` has `oncePer` on revision | Own trigger without `oncePer`, or Prometheus alerting |
| Flood of notifications from a flapping condition | Trigger without `oncePer` on a value that flaps | Add `oncePer`, or tighten `when` |
| Old "succeeded" or "created" message arrives right after subscribing | Condition already true and the new recipient has no record | Expected; subscribe before the event, or accept one message |
| `failed to unmarshal attachments` or invalid webhook JSON | Unescaped quote or newline from app data inside JSON template | `toJson` or `quote` for free text |
| `<no value>` in a message | Field absent, for example `.app.status.resources[].health` since 3.0, or `.app.spec.source` on a multi-source app | Use fields that exist, `index .app.spec.sources 0` for multi-source ([[06 - Multiple Sources]]) |
| Template calling `sync.GetInfoItem` fails | Function documented but not registered at v3.6.3 | Read `app.status.operationState.operation.info` directly |
| Subscription not visible in the UI editor | Trigger or service name contains characters outside `[a-zA-Z-]` | Rename, or manage the annotation in Git |
| Webhook service fails to build with a duration error | `retryWaitMin` or `retryWaitMax` given as a string like `2s`; the fields are Go `time.Duration` decoded from JSON numbers (nanoseconds) | Omit them to get the defaults (1 s and 5 s) or give nanoseconds; source reading, not tested |

## Debugging

The `argocd admin notifications` command group (`cmd/argocd/commands/admin/notifications.go`, built on the engine's `pkg/cmd`) loads the same configuration as the controller and runs it locally. It reads the ConfigMap and Secret from the cluster in the current kubeconfig namespace, or from files with `--config-map <file>` and `--secret <file>` (`--secret :empty` for no secrets, `-` for stdin).

- `argocd admin notifications trigger get` and `template get` list what parsed. If they fail, the controller cannot build its configuration either.
- `argocd admin notifications trigger run on-sync-failed guestbook` evaluates every condition of a trigger against a live Application (or a YAML file path) and prints `CONDITION` and `RESULT` for each. It ignores the "already sent" record, so it tells you whether the condition is true now.
- `argocd admin notifications template notify sync-failed guestbook` renders a template and prints it to the console (the default recipient is `console:stdout`). With `--recipient slack:team-guestbook` it really sends.
- `GetCommitMetadata` and `GetAppDetails` need the repo server. From a laptop, run the commands inside the controller pod, as `docs/operator-manual/notifications/troubleshooting.md` shows with `kubectl exec ... /usr/local/bin/argocd admin notifications trigger get`.
- Metrics on port 9001: `argocd_notifications_trigger_eval_total{name,triggered}` and `argocd_notifications_deliveries_total{trigger,service,succeeded}` (`pkg/controller/metrics.go`, registry prefix `argocd`). A rising `succeeded="false"` count is the alert to set.
- The "already sent" record is the annotation `notified.notifications.argoproj.io` on the Application, a JSON map of keys to Unix timestamps. Reading it explains most "why did it not send" questions; [[02 - Notifications Internals and Troubleshooting]] decodes its keys.

## When to use notifications

| Need | Use | Why |
|---|---|---|
| Tell humans about sync results, health and deployments | Notifications | Built for it: per-team subscriptions, templates, deduplication |
| Commit statuses, deployment records or PR comments on GitHub | Notifications `github` service or a webhook | Runs on Argo CD's own state, no extra pipeline |
| Page on sustained bad health, with repeat and resolve semantics | Prometheus alerting on Argo CD metrics ([[03 - Argo CD Metrics and Alerting]]) | Alertmanager handles grouping, silencing and resolution; notifications only send edges |
| Run something inside the cluster as part of a sync (smoke test, migration, cleanup on failure) | Sync hooks ([[06 - Sync Phases, Waves and Hooks]]) | Hooks are part of the sync and can fail it; notifications are fire-and-forget |
| Start workflows or other automation from Argo CD events with filtering and retries | A webhook notification into Argo Events ([[01 - Event-Driven Architecture with Argo Events]]) | Notifications are not a workflow engine; hand off quickly |
| Let teams configure their own channels without admin help | Annotations with admin-defined triggers, or self-service config with apps in any namespace | Owners touch only their own objects |

## Sources

- notifications-engine at commit `0cff13b8a717` (the pseudo-version `v0.5.1-0.20260503100631-0cff13b8a717` pinned by Argo CD v3.6.3 `go.mod`): `pkg/api/config.go` (`ParseConfig`, `replaceStringSecret`, `replaceServiceConfigSecrets`, `GetGlobalDestinations`), `pkg/api/api.go` (`NewAPI`, `Send`, `RunTrigger`), `pkg/api/factory.go` (`apiFactory`, `invalidateIfHasName`), `pkg/triggers/service.go`, `pkg/templates/service.go`, `pkg/services/services.go` (`Notification`, `NewService`, `getTemplater`), `pkg/services/webhook.go`, `pkg/services/email.go`, `pkg/services/slack.go`, `pkg/subscriptions/annotations.go`, `pkg/subscriptions/global.go`, `pkg/controller/state.go`, `pkg/controller/metrics.go`, `pkg/util/http/transport.go`, `pkg/cmd/`: https://github.com/argoproj/notifications-engine/tree/0cff13b8a717
- `argo-cd` `go.mod` at v3.6.3 (notifications-engine, `expr-lang/expr` v1.17.8, `Masterminds/sprig/v3` v3.3.0)
- `argo-cd` `notification_controller/controller/controller.go` at v3.6.3: `NewController`, `alterDestinations`, `getAppProj`, `Init`
- `argo-cd` `util/notification/settings/settings.go` (`GetFactorySettings`, `getContext`, `initGetVars`, `initGetVarsWithoutSecret`) and `util/notification/settings/legacy.go` (`ApplyLegacyConfig`, `GetLegacyDestinations`, `injectLegacyVar`) at v3.6.3
- `argo-cd` `util/notification/expression/` (`expr.go`, `repo/repo.go`, `time/time.go`, `strings/strings.go`) at v3.6.3
- `argo-cd` `cmd/argocd-notification/commands/argocd_notification.go` and `cmd/argocd/commands/admin/notifications.go` at v3.6.3
- `argo-cd` `util/cert/cert.go`, `GetCertificateForConnect`, at v3.6.3
- `argo-cd` `notifications_catalog/install.yaml`, `triggers/`, `templates/` at v3.6.3
- `argo-cd` `manifests/base/notification/` and `examples/k8s-rbac/argocd-server-applications/` at v3.6.3
- `argo-cd` `ui/src/app/applications/components/application-summary/edit-notification-subscriptions.tsx` at v3.6.3
- `argo-cd` `docs/operator-manual/notifications/` at v3.6.3: `index.md`, `triggers.md`, `templates.md`, `functions.md`, `subscriptions.md`, `catalog.md`, `troubleshooting.md`, `troubleshooting-errors.md`, `monitoring.md`, `argocd-notifications-cm.yaml`, `services/overview.md`, `services/slack.md`, `services/webhook.md`
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`notificationscontroller.*` keys)

## Key takeaways

- Notifications have four parts: services (where), triggers (when), templates (what) and subscriptions (who). Admins own the first three in `argocd-notifications-cm`; owners subscribe with annotations.
- The ConfigMap is parsed as a whole. One broken key stops every notification, so validate with `argocd admin notifications` before applying.
- `$key` in service options reads only `argocd-notifications-secret`, anywhere in a string; a missing key leaves the literal text and logs a warning. `$secret:key` does not work here.
- Triggers are lists of `when` conditions in the expr language. Without `oncePer` they fire on every false-to-true edge; with `oncePer` once per value. The catalog's `oncePer` on the sync result revision means once per commit, not once per sync.
- Templates are `text/template` with Sprig (no `env`), so nothing is escaped: use `toJson` or `quote` inside JSON.
- Subscriptions come from app annotations, project annotations, the YAML `subscriptions` annotation and global ConfigMap subscriptions with label selectors, deduplicated per trigger, service and recipient.
- At v3.6.3 the docs describe `html/template`, `sync.GetInfoItem` and `$secret:key`, and show a non-list trigger; the code supports none of these.

## Common misconceptions

- **"Argo CD sends notifications out of the box."** The base ConfigMap is empty. Without the catalog or your own triggers and templates, and at least one service, nothing is sent.
- **"`on-sync-succeeded` tells me about every successful sync."** Once per sync result revision. A re-sync of the same commit is silent.
- **"A notification fires every time the controller sees the condition true."** It fires on the transition, or once per `oncePer` value; the record on the Application suppresses repeats.
- **"Templates are HTML-escaped, so app data is safe in them."** They are `text/template`; nothing is escaped.
- **"I can reference any Secret with `$name:key` like in `argocd-cm`."** Only keys of `argocd-notifications-secret`, as `$key`.
- **"Unsubscribing and resubscribing does nothing harmful."** A new recipient has no record, so a currently true condition sends immediately.

## Self-check questions

1. Name the four building blocks and the ConfigMap key or annotation that defines each.
2. A colleague adds `service.webhook.ci.prod: |` to the ConfigMap. What happens, and to which Applications?
3. `token: $team-slack:token` is in `service.slack`. What value does Slack receive, and what is logged?
4. A trigger has no `oncePer`. Its condition is true, then false, then true again. How many notifications does one recipient get? What if it had `oncePer: app.status.sync.revision` and the revision did not change?
5. Which helper namespaces can a trigger expression use at v3.6.3, and which documented one is missing?
6. A template's Slack attachment uses `"value": "{{.app.status.operationState.message}}"`. Why does it sometimes fail, and how do you fix it?
7. List every source of subscriptions the controller merges for one Application.
8. With self-service enabled, a team template uses `{{.secrets.token}}`. What renders, and why?

> [!success]- Answers
> 1. Services: `service.<type>[.<name>]`. Triggers: `trigger.<name>`. Templates: `template.<name>`. Subscriptions: `notifications.argoproj.io/subscribe.<trigger>.<service>` (or `.../subscriptions`) annotations on the Application or AppProject, and the `subscriptions` key in the ConfigMap.
> 2. The key has four dot-separated parts, so `ParseConfig` returns `invalid service key; expected 'service.<type>(.<name>)'`. The whole configuration fails, so no Application gets any notification until it is renamed, for example to `service.webhook.ci-prod`.
> 3. The regular expression `[$][\w-]+` matches `$team-slack`, which is looked up as a key in `argocd-notifications-secret`. If it is absent, the controller logs `config referenced '$team-slack:token', but key does not exist in secret` and Slack receives the literal `$team-slack:token`.
> 4. Two: the record is deleted when the condition goes false, so the second true sends again. With `oncePer` and an unchanged value, one: the record under that value is kept when the condition goes false.
> 5. `time`, `strings` and `repo`. `sync` (with `GetInfoItem`) is documented in `functions.md` but not registered.
> 6. The message can contain double quotes or newlines, which break the JSON after plain text substitution (`text/template` does not escape). Use `"value": {{.app.status.operationState.message | toJson}}` (without surrounding quotes).
> 7. Global `subscriptions` in the ConfigMap (filtered by `selector`), the Application's `subscribe.*` and `subscriptions` annotations, the AppProject's annotations of both kinds, and the legacy `recipients.argocd-notifications.argoproj.io` annotations on the project. In self-service mode, this is done once per configuration (controller namespace and app namespace).
> 8. `<no value>`: in self-service mode Argo CD builds variables with `initGetVarsWithoutSecret` for every configuration, so there is no `secrets` variable. Use `$key` in the service options instead.

## Exercises

1. Read `pkg/controller/state.go` in notifications-engine and write the exact state key for the catalog's `on-sync-failed` trigger, service `slack`, recipient `team-guestbook`, revision `abc123`. Predict what happens to it when the next sync of `abc123` succeeds.
2. Write a trigger `on-degraded-repeat` that fires every time `guestbook` becomes Degraded, and another that fires at most once per hour of continuous degradation. Explain which uses `oncePer` and with what expression.
3. Design the notification configuration for a platform with 40 teams: which triggers and templates are global, which subscriptions are global with selectors, and what teams put in annotations. Decide whether self-service configuration is worth enabling and list what it costs.
4. Take the catalog's `app-sync-succeeded` Slack attachment and rewrite every free-text value with `toJson`. Explain which fields can never contain quotes and therefore do not need it.
5. Compare `notifications_catalog/install.yaml` at v3.6.3 with the docs' installation command and write the command you would put in your runbook.

## What changed in your mental model?

Before: notifications are "send a Slack message when something happens". After: they are a small rules engine with persistent memory. Conditions are evaluated continuously, edges are detected per recipient and remembered in an annotation on the Application, `oncePer` turns edges into "once per value", and templates are plain text substitution. Configuration is one all-or-nothing document, and in a few places at v3.6.3 the documentation describes behaviour the code does not have.

## Can you explain this to a teammate?

A teammate asks why they got a "sync succeeded" message for yesterday's deployment the moment they added an annotation, and why today's re-sync of the same commit sent nothing. Explain both with the record annotation and `oncePer`, in two minutes, without looking at the code.

## Red-team this design

> The platform team writes all notification config by hand in the ConfigMap. To let teams reuse a Slack app installed in another namespace's Secret, service definitions use `token: $team-slack-secret:token`. The `on-deployed` trigger is copied from the triggers documentation as a single mapping. Templates build Slack blocks with `"text": "{{.app.status.operationState.message}}"` and an HTML email with `html: true`. `on-health-degraded` from the catalog pages on-call. Two teams named triggers `on-deploy.v2` and `on-fail_prod`.

What can go wrong?

> [!success]- Discussion
> - **Single-mapping trigger:** the whole ConfigMap fails to parse, so no notification of any kind is sent, and nothing in the UI shows it.
> - **`$team-slack-secret:token`:** only `argocd-notifications-secret` is read; Slack receives the literal string and every Slack send fails.
> - **Unescaped operation message in JSON:** any message with a quote or newline makes the blocks invalid JSON and that notification fails; with `html: true`, the same data goes unescaped into HTML email, so commit or error text controlled by repository contributors can inject markup into the email.
> - **Paging on `on-health-degraded`:** it fires once per revision, so a second degradation on the same commit never pages. Use Prometheus alerting for paging.
> - **`on-deploy.v2`:** the annotation parser splits on dots, so `subscribe.on-deploy.v2.slack` means trigger `on-deploy`, service `v2`. **`on-fail_prod`:** works, but the UI editor hides it.
> - **No validation step:** run `argocd admin notifications trigger get --config-map` in CI on every change.

## Common interview and system-design question

*"How would you design deployment notifications for many teams on a shared Argo CD?"* A strong answer separates ownership: admins define services (secrets only in `argocd-notifications-secret`), triggers and templates, version them in Git and validate them in CI because the ConfigMap is all-or-nothing; teams subscribe with annotations on their Applications or projects; global subscriptions with label selectors cover platform-wide alerts. It explains edge-triggered semantics, `oncePer` and the monorepo revision choice, escapes data in JSON templates, uses the `github` service or webhooks for commit statuses, and sends paging alerts through Prometheus and Alertmanager rather than notifications. Strong candidates mention self-service configuration with apps in any namespace and its RBAC cost.

## What to build next

Read [[02 - Notifications Internals and Troubleshooting]] to follow one Application through the controller loop, see exactly when the record annotation is written, and learn how to debug lost or duplicate notifications. Then wire a notification webhook into Argo Events ([[01 - Event-Driven Architecture with Argo Events]]) to trigger a post-deployment workflow.

**Next:** [[02 - Notifications Internals and Troubleshooting]]
