#argocd #events #secrets #troubleshooting

# EventSources and webhook authentication

> [!abstract] What you will learn
> - The anatomy of an EventSource: per-type event maps, `template`, `service`, `replicas`, `eventBusName`, and the EventSource-level `filter`.
> - The three families of source types (HTTP receivers, consumers and pollers, watchers) and how each one scales: active-active or active-passive, from the code rather than the doc's list.
> - How the shared webhook server works: one HTTP server per port, routes per endpoint, the `/health` route, method and body handling, payload limits, TLS.
> - How each webhook-style source authenticates requests at v1.9.11: bearer tokens for `webhook`, HMAC signatures for GitHub and Bitbucket Server, tokens for GitLab, signing secrets for Slack, certificate signatures for SNS, and which sources verify nothing.
> - How to expose a webhook EventSource safely: your own Service, an Ingress with TLS, a NetworkPolicy, and secret rotation.
> - How the request path runs through the source, and how to debug a webhook that returns 400, 401 or 500.

## The problem

The CI pipeline from [[01 - Event-Driven Architecture with Argo Events]] now starts on every push. Ravi notices that the EventSource answers anyone who can reach it. Anyone on the network, or on the internet once the Ingress is up, can POST a fake push and make the Sensor start a Workflow with a `revision` of their choosing. That is the webhook threat model in one sentence: an HTTP endpoint that turns unauthenticated input into actions inside the cluster ([[08 - Threat Model - Argo Events Webhooks]]).

The fix depends on who sends the events. A Git server can sign its payloads with a shared secret; a home-grown script can send a bearer token; AWS SNS signs messages with a certificate; some providers send nothing usable. Argo Events supports each of these differently, per source type, and some protections only work in specific configurations. This chapter maps them precisely, together with the rest of what an EventSource does.

## Anatomy of an EventSource

An `EventSourceSpec` (`pkg/apis/events/v1alpha1/eventsource_types.go`) has a handful of general fields and one map per source type. Each map entry is one event, named by its key ([[01 - Event-Driven Architecture with Argo Events]]).

| Field | What it does |
|---|---|
| `eventBusName` | The EventBus in the same namespace; default `default` ([[02 - The EventBus]]) |
| `template` | Pod settings for the EventSource Deployment: `serviceAccountName`, `metadata`, `volumes`, pod `securityContext`, `nodeSelector`, `tolerations`, `affinity`, `imagePullSecrets`, `priorityClassName`, `priority`, and `container` (resources, image pull policy, container security context, env, envFrom, volume mounts) |
| `service` | Ports (and `metadata`, `clusterIP`) for a generated ClusterIP Service `<name>-eventsource-svc`. The services doc: "the generated service is **ONLY** for testing purpose" |
| `replicas` | Deployment replicas, default 1 (`GetReplicas` treats values below 1 as 1) |
| `webhook`, `github`, `gitlab`, `kafka`, `calendar`, ... | One map per source type: `map[eventName]<TypeEventSource>` |

Most source types also accept `filter.expression`, evaluated before publishing. `filterEvent` in `pkg/eventsources/eventing.go` unmarshals the event data into a map, replaces `-` with `_` in the top-level keys, and evaluates the expression with the `expr` language (a small expression language for Go). An event that does not match is dropped with the debug log "Filter condition not met, skip dispatching"; an expression that fails to evaluate drops the event with "Failed to filter event". EventSource filters cut traffic early. Sensor filters ([[04 - Sensors, Dependencies and Filters]]) decide what triggers.

### Three families of source types

| Family | Types (the spec map name) | What the pod does |
|---|---|---|
| HTTP receivers | `webhook`, `github`, `gitlab`, `bitbucket`, `bitbucketserver`, `slack`, `sns`, `stripe`, `storageGrid`, `gerrit` | Runs an HTTP server and waits for requests. Some also call the provider's API to create the webhook for you |
| Consumers and pollers | `kafka`, `amqp`, `nats`, `mqtt`, `nsq`, `pulsar`, `redis`, `redisStream`, `pubSub`, `sqs`, `azureEventsHub`, `azureServiceBus`, `azureQueueStorage`, `emitter`, `mns` | Connects out to a broker or queue and consumes |
| Watchers and generators | `resource` (Kubernetes objects), `file`, `sftp`, `hdfs`, `minio`, `calendar`, `generic` (a gRPC server you write) | Watches a system, or produces events on a schedule |

HTTP receivers only need inbound network access and accept requests from whoever can reach them, which is why authentication matters most for them. Consumers and pollers authenticate outward with their own credentials (SASL, TLS, cloud keys), and the trust question is who can write to the topic or queue they read.

### How each type scales

The HA doc warns "Please DO NOT manually scale up the replicas, that might cause unexpected behaviors!" and splits the types into Active-Active (all replicas serve) and Active-Passive (one replica serves, others stand by). What the code actually does is decided by `RecreateStrategyEventSources` in `const.go`, checked in `EventSourceAdaptor.Start`:

- **Active-Passive (leader election):** AMQP, Calendar, Kafka, PubSub, Azure Events Hub, Azure Service Bus, NATS, MQTT, Minio, Emitter, NSQ, Pulsar, Redis, Redis Streams, Resource, HDFS, File, SFTP, Generic.
- **Active-Active (every replica runs):** everything else, which includes all HTTP receivers, and also SQS, Azure Queue Storage and MNS.

The doc's lists agree for the types they mention, but they omit Azure Service Bus, Redis Streams and SFTP (Active-Passive in the code) and Azure Queue Storage, MNS and Gerrit (Active-Active in the code). For HTTP receivers, Active-Active means `replicas: 2` behind a Service gives real redundancy: each request reaches exactly one pod. For an Active-Active poller such as SQS, every replica polls the queue, and the queue's own visibility semantics decide who gets a message.

Because the two kinds behave so differently, `ValidateEventSource` rejects an EventSource that mixes them: "event sources with rolling update and recreate update strategy can not be put together".

## The shared webhook server

All HTTP receivers share one implementation in `pkg/eventsources/common/webhook`. Its configuration is the `WebhookContext` (`webhook_context.go`), which appears inline in `webhook` events and as the `webhook` field of `github`, `gitlab`, `sns` and the others:

| Field | Meaning | Notes from the code |
|---|---|---|
| `port` | Port the server listens on (string) | Required; must parse as an integer (`ValidateWebhookContext`) |
| `endpoint` | URL path of the route | Required |
| `method` | HTTP method the route accepts | Compared exactly with the request method |
| `url` | Public URL of the endpoint | Used by sources that register webhooks with the provider (GitHub, GitLab, Bitbucket, Bitbucket Server); ignored by plain `webhook` |
| `serverCertSecret`, `serverKeySecret` | TLS certificate and key | When both are set the server uses `ListenAndServeTLS`; otherwise plain HTTP |
| `authSecret` | Secret holding a bearer token | Checked before the route's handler runs (below) |
| `metadata` | Key-value pairs | Copied into every event's data |
| `maxPayloadSize` | Maximum body size in bytes | Default `1048576` (1 MiB, `DefaultMaxWebhookPayloadSize`) |

How requests are routed (`startServer` in `webhook.go`):

- **One server per port.** The first route on a port starts an `http.Server` with a gorilla/mux router; later routes on the same port are added to it. Several events can share a port as long as their endpoints differ.
- **Routes are named `<port><endpoint>`.** If two events use the same port and endpoint, the second finds the route already registered and adds no handler, so every request goes to the first event. Nothing reports this as an error. Use distinct endpoints.
- **`/health` on every port.** Each server also answers `GET /health` with `200 OK`, without authentication, for load balancer health checks (the webhook health check doc). Do not use `/health` as an endpoint.
- **Inactive routes.** A route that is not yet active (or was deactivated) answers 400 "endpoint is inactive".

What the plain `webhook` handler does with a request (`Router.HandleRoute` and `GetBody` in `pkg/eventsources/sources/webhook/start.go`):

| Request | Result |
|---|---|
| Method differs from `method` | 400 "http method does not match" |
| `GET` | The query parameters become the body, as JSON |
| `POST` with `Content-Type: application/x-www-form-urlencoded` | The parsed form fields become the body, as JSON |
| Any other `POST` | The body is read through `http.MaxBytesReader` with `maxPayloadSize` and must be valid JSON, because it is embedded as a raw JSON value; a non-JSON body fails with 400 when the event is serialised |
| Any other method (`PUT`, `PATCH`, `DELETE`) | `GetBody` returns "unsupoorted method" (sic) and the request fails with 400, even if `method` is set to that verb |
| Body larger than `maxPayloadSize` | 400 with the read error |
| Publish to the bus succeeded | 200 "success" |
| Publish failed after retries | 500 "failed to record event" |

The event data is `WebhookEventData`: `header` (all request headers, with `Authorization` replaced by `*** Masked Auth Secret ***`), `body`, and `metadata`.

## Webhook authentication, source by source

```mermaid
flowchart TD
    REQ["Request arrives on port and endpoint"] --> AS{"authSecret set on the route?"}
    AS -->|"yes"| BEARER{"Authorization is Bearer and equals the token?"}
    BEARER -->|"no"| R401["401 Invalid Authorization Header or Invalid Auth token"]
    BEARER -->|"yes"| MASK["Mask Authorization header"]
    AS -->|"no"| MASK
    MASK --> TYPE{"Source type handler"}
    TYPE -->|"github"| GH["HMAC check of X-Hub-Signature-256 or X-Hub-Signature if webhookSecret is set"]
    TYPE -->|"gitlab, bitbucketserver"| GL["Token or HMAC check with the secret loaded for managed hooks"]
    TYPE -->|"slack"| SL["X-Slack-Signature check with signingSecret"]
    TYPE -->|"sns"| SN["Certificate signature check if validateSignature is true"]
    TYPE -->|"webhook, bitbucket, stripe, gerrit"| NONE["No provider signature check"]
    GH --> PUB["Build event, publish to bus"]
    GL --> PUB
    SL --> PUB
    SN --> PUB
    NONE --> PUB
```

### `authSecret`: a bearer token on any route

The webhook authentication doc introduces it for the plain `webhook` type and adds: "This simple authentication approach also works for `webhook` extended event sources, if that event source does not have a built in authenticator." The check lives in the route handler that `startServer` registers, so it runs for every HTTP receiver whose `WebhookContext` has `authSecret`, before the type's own handler:

1. The token is read from the mounted Secret file on every request (`GetSecretFromVolume`, which strips one trailing newline). A failure to read it returns 500 "Error loading auth token".
2. The `Authorization` header must start with `Bearer `; otherwise 401 "Invalid Authorization Header".
3. The rest of the header must equal the token exactly; otherwise 401 "Invalid Auth token".
4. Any `Authorization` header that reaches this point is masked before the handler sees it.

Because the token is read from the file per request, rotating it needs no restart: update the Secret, wait for the kubelet to refresh the mounted file, and switch the senders. During the switch both old and new tokens cannot be accepted at once, since only one token is configured; schedule the change, or run a second event on another endpoint with the new token for the transition.

A bearer token is only as good as its transport. Over plain HTTP anyone on the path can copy it and replay it. Terminate TLS in front of the EventSource (an Ingress) or in it (`serverCertSecret` and `serverKeySecret`). A bearer token also authenticates the sender, not the content: anyone holding it can send anything, and it does not protect against replay of a captured request.

### GitHub: HMAC signatures with `webhookSecret`

GitHub signs each delivery with an HMAC (a keyed hash proving the sender knows the shared secret and the body was not changed) in `X-Hub-Signature-256` (HMAC-SHA256) and, for compatibility, `X-Hub-Signature` (HMAC-SHA1).

- `StartListening` in `pkg/eventsources/sources/github/start.go` loads `webhookSecret` whenever it is set, whether or not Argo Events manages the hook.
- `HandleRoute` limits the body to `maxPayloadSize` and calls `parseValidateRequest`, which calls go-github's `ValidatePayload`. That function prefers `X-Hub-Signature-256`, falls back to `X-Hub-Signature`, accepts `application/json` and `application/x-www-form-urlencoded` bodies, and compares MACs with `hmac.Equal`. Its documentation (go-github v50.2.0 `github/messages.go`) is explicit about the empty-secret case: "Only validate the signature if a secret token exists. This is intended for local development only and all webhooks should ideally set up a secret token."
- So **without `webhookSecret`, a GitHub EventSource accepts any well-formed request.** With it, a missing or wrong signature returns 400 with the validation error.
- The handler adds the `X-GitHub-Event` and `X-GitHub-Delivery` header values into the body, so Sensors can filter on the event type and use the delivery ID.
- If `apiToken` or `githubApp` credentials and `webhook.url` are set, Argo Events creates the hook itself (`NeedToCreateHooks`) and configures it with the same secret, the `events` list, `contentType` (`json` or `form`), `insecure` (skip TLS verification on GitHub's side) and `active`. `deleteHookOnFinish` removes it when the EventSource stops.

### GitLab and Bitbucket Server: secrets on managed hooks

- **GitLab.** `secretToken` is the token GitLab sends in `X-Gitlab-Token`; the handler compares that header with the token and answers 400 "token mismatch" when they differ. The token is loaded in the hook-management branch of `StartListening` (`pkg/eventsources/sources/gitlab/start.go`), which runs when `NeedToCreateHooks` is true: `accessToken` and `webhook.url` set. Argo Events then registers the hook with the token (`AddProjectHookOptions.Token`, and the group-hook equivalent for `groups`).
- **Bitbucket Server.** `webhookSecret` is registered on the hooks Argo Events manages (`manageBitbucketServerWebhooks`, which runs when `ShouldCreateWebhooks` is true) and checked with HMAC-SHA256 against `X-Hub-Signature` in `validateBitbucketServerRequest`, using `hmac.Equal`; a missing header fails with "missing signature header".

> [!warning] Let Argo Events manage GitLab and Bitbucket Server hooks
> For both types, the secret is read in the code path that creates and maintains the provider's webhook. Configure `accessToken` and `webhook.url` so Argo Events registers the hook with the secret, and then test that a request without the token or signature is rejected before you rely on it. If the hook must be created by hand, protect the route with `authSecret` only if the provider can send a bearer token, and otherwise with network controls.

### Slack: signing secret

`validate` in `pkg/eventsources/sources/slack/validate.go` requires both `token` and `signingSecret`. `verifyRequest` uses slack-go's `SecretsVerifier` on the `X-Slack-Signature` header and the body, and a failure returns 401. Event API callbacks are additionally parsed with the verification token comparator. Slack's signing scheme includes a timestamp, so it also limits replay; that is enforced by the slack-go library, not by Argo Events code.

### AWS SNS: certificate signatures, off by default

SNS signs each message with an AWS certificate. `validateSignature` (default false) turns on `httpNotification.verify` in `pkg/eventsources/sources/awssns/start.go`: the `SigningCertURL` must use `https` and its host must match `^sns\.[a-zA-Z0-9\-]{3,}\.amazonaws\.com(\.cn)?$`, the certificate is downloaded (at most 65 KiB) and the message signature checked with SHA1-with-RSA. Without `validateSignature`, any POST shaped like an SNS notification is published. `SubscriptionConfirmation` messages are confirmed against the configured `topicArn` with the EventSource's AWS credentials. Always set `validateSignature: true`.

### Bitbucket Cloud, Stripe, Gerrit: no signature verification

At v1.9.11 these handlers read the body (with `maxPayloadSize`) and publish it without verifying any signature:

- **Bitbucket (Cloud):** `auth` (basic or OAuth token) is for the Bitbucket API that creates hooks, not for checking incoming requests.
- **Stripe:** the type has no field for Stripe's endpoint signing secret, and `HandleRoute` does not read the `Stripe-Signature` header. `eventFilter` only filters by event type; `apiKey` is for creating the webhook.
- **Gerrit:** `auth` is for the Gerrit REST API.

For these, the endpoint is protected only by what is in front of it: a secret, unguessable path is weak but better than nothing; an Ingress that restricts source IP ranges published by the provider is stronger; `authSecret` helps only if the sender can be configured to send `Authorization: Bearer ...`. Treat their events as unauthenticated and keep triggers harmless (for example, a trigger that fetches the real state from the provider's API before acting, instead of trusting the payload).

### Summary

| Source | Inbound authentication at v1.9.11 | Configure |
|---|---|---|
| `webhook` | Bearer token, exact match | `authSecret` |
| `github` | HMAC-SHA256 (or SHA-1) via go-github; none without a secret | `webhookSecret` |
| `gitlab` | `X-Gitlab-Token` comparison, token loaded for Argo Events-managed hooks | `secretToken`, `accessToken`, `webhook.url` |
| `bitbucketserver` | HMAC-SHA256 on `X-Hub-Signature`, secret loaded for Argo Events-managed hooks | `webhookSecret`, `accessToken`, `webhook.url` |
| `slack` | Slack signing secret | `signingSecret` (required), `token` (required) |
| `sns` | AWS certificate signature | `validateSignature: true` |
| `bitbucket`, `stripe`, `gerrit` | None | Network controls; `authSecret` if the sender supports bearer tokens |
| Any HTTP receiver | Bearer token in addition to the above | `authSecret` |

## Exposing a webhook EventSource

```mermaid
flowchart LR
    GIT["git.example.com"] -->|"HTTPS"| ING["Ingress hooks.example.com, TLS, source IP allow-list"]
    ING -->|"HTTP inside the cluster"| SVC["Service git-push-webhook (selector eventsource-name)"]
    SVC --> P1["EventSource pod 1"]
    SVC --> P2["EventSource pod 2"]
    NP["NetworkPolicy: only the ingress controller may reach port 12000"] -.->|"guards"| P1
    NP -.->|"guards"| P2
```

- **Your own Service.** Select the pods with the label the controller sets, `eventsource-name: <name>` (also `controller: eventsource-controller`), as the services doc shows, and leave `spec.service` unset.
- **TLS at the edge.** Terminate TLS at an Ingress or Gateway with a real certificate. Use `serverCertSecret`/`serverKeySecret` if the hop inside the cluster must be encrypted too.
- **Restrict paths.** Expose only the event endpoints, not `/health` unless the load balancer needs it.
- **NetworkPolicy.** Allow ingress to the webhook port only from the ingress controller's namespace. Without it, any pod in the cluster can reach the EventSource directly and skip whatever the Ingress enforces.
- **Replicas.** HTTP receivers are Active-Active, so `replicas: 2` behind the Service survives a node loss.

## Example

Asha's GitHub organisation `example` sends push events for the repository `shop` to `https://hooks.example.com/github`, signed with a shared secret. Her own deploy script posts JSON to `https://hooks.example.com/deploy-request` with a bearer token. Ravi manages the GitHub hook by hand in GitHub's settings, so the EventSource needs no API token.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: hook-secrets
  namespace: argo-events
type: Opaque
stringData:
  github-webhook-secret: "replace-with-a-long-random-value"
  deploy-request-token: "replace-with-another-long-random-value"
---
apiVersion: argoproj.io/v1alpha1
kind: EventSource
metadata:
  name: hooks
  namespace: argo-events
spec:
  replicas: 2
  template:
    serviceAccountName: hooks-eventsource
    container:
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          memory: 256Mi
  github:
    shop-push:
      repositories:
        - owner: example
          names:
            - shop
      webhook:
        port: "12000"
        endpoint: /github
        method: POST
        maxPayloadSize: 2097152
      events:
        - push
      webhookSecret:
        name: hook-secrets
        key: github-webhook-secret
      filter:
        expression: "body['X-GitHub-Event'] == 'push'"
  webhook:
    deploy-request:
      port: "12000"
      endpoint: /deploy-request
      method: POST
      authSecret:
        name: hook-secrets
        key: deploy-request-token
      metadata:
        source: deploy-script
---
apiVersion: v1
kind: Service
metadata:
  name: hooks-eventsource
  namespace: argo-events
spec:
  selector:
    eventsource-name: hooks
  ports:
    - name: http
      port: 12000
      targetPort: 12000
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: hooks
  namespace: argo-events
spec:
  ingressClassName: nginx
  tls:
    - hosts:
        - hooks.example.com
      secretName: hooks-example-com-tls
  rules:
    - host: hooks.example.com
      http:
        paths:
          - path: /github
            pathType: Exact
            backend:
              service:
                name: hooks-eventsource
                port:
                  number: 12000
          - path: /deploy-request
            pathType: Exact
            backend:
              service:
                name: hooks-eventsource
                port:
                  number: 12000
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: hooks-eventsource-ingress
  namespace: argo-events
spec:
  podSelector:
    matchLabels:
      eventsource-name: hooks
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
      ports:
        - protocol: TCP
          port: 12000
```

Why it is built this way:

- Both events share port 12000 with different endpoints, so one HTTP server serves both, and `github` and `webhook` are both Active-Active types, so they may share one EventSource and run with `replicas: 2`.
- The GitHub event is protected by `webhookSecret` (HMAC); the deploy-script event by `authSecret` (bearer token). Neither secret ever appears in the event data: GitHub's signature header is on the bus but useless without the secret, and the `Authorization` header is masked.
- `events` only matters when Argo Events creates the hook (it has no API credentials here), but it documents the intent and matches the official example.
- The GitHub filter uses the `X-GitHub-Event` value that the GitHub handler copies into the body, so non-push deliveries (pings, issue events) never reach the bus. Index syntax is needed because the key contains `-`.
- `maxPayloadSize` is raised to 2 MiB for large pushes; the EventBus `maxPayload` must be larger still ([[02 - The EventBus]]).
- Only the two endpoints are routed through the Ingress, with TLS. The NetworkPolicy stops other pods from calling the EventSource directly and skipping TLS and the allow-list. The namespace label `kubernetes.io/metadata.name` is set by Kubernetes on every namespace.
- `hook-secrets` is shown inline for completeness; in Git it would be sealed or come from an external secret store ([[05 - Secrets in GitOps]]).

> [!info] Built from
> `argo-events` `examples/event-sources/github.yaml`, `docs/eventsources/webhook-authentication.md`, `docs/eventsources/services.md`, `docs/eventsources/webhook-health-check.md`, `docs/eventsources/filtering.md` and the `WebhookContext` and `GithubEventSource` types at v1.9.11; the EventSource checked against `api/jsonschema/schema.json` at v1.9.11. Ingress and NetworkPolicy follow the Kubernetes `networking.k8s.io/v1` API.

## Under the hood

The life of one request to the `deploy-request` event, in the order the code runs at v1.9.11.

```mermaid
sequenceDiagram
    participant C as Client
    participant MUX as mux router on port 12000
    participant RH as route handler (startServer)
    participant H as webhook Router.HandleRoute
    participant MRC as manageRouteChannels
    participant AD as adaptor dispatch callback
    participant B as EventBus
    C->>MUX: POST /deploy-request
    MUX->>RH: route 12000/deploy-request
    RH->>RH: read token file, check Bearer, mask Authorization
    RH->>H: HandleRoute
    H->>H: Active, method, GetBody with MaxBytesReader
    H->>MRC: DispatchEvent sends Dispatch on DispatchChan
    MRC->>AD: dispatch(data)
    AD->>AD: filter, CloudEvent, Publish with retries
    AD->>B: publish
    AD-->>MRC: nil or error
    MRC-->>H: SuccessChan true or false
    H-->>C: 200 success or 500 failed to record event
```

1. **Start-up.** `EventListener.StartListening` (`pkg/eventsources/sources/webhook/start.go`) creates a `Route` with `webhook.NewRoute` and hands it to `webhook.ManageRoute`. The package's `init` started `ProcessRouteStatus` for a package-level `Controller`, so every webhook event in the pod shares one set of servers.
2. **`ManageRoute`** (`pkg/eventsources/common/webhook/webhook.go`). Validates the route (`validateRoute`), starts `manageRouteChannels` in a goroutine, and activates the route: `activateRoute` sends it on `RouteActivateChan` and waits for `StartCh`. Then it runs `PostActivate` (where GitHub, GitLab and the others create provider webhooks) and blocks until the context ends, after which it deactivates the route and runs `PostInactivate` (hook deletion when `deleteHookOnFinish` is set).
3. **`ProcessRouteStatus` and `startServer`.** On activation, under a package mutex, starts an `http.Server` on `:<port>` if none is registered for the port (TLS if both cert and key Secrets are set), then registers the route `<port><endpoint>` (unless one with that name exists) and `/health`. The route's handler does the `authSecret` check described above, masks `Authorization`, and calls the type's `HandleRoute`.
4. **`Router.HandleRoute`.** Checks `route.Active` and the method, records `argo_events_event_processing_duration_milliseconds`, reads the body (`GetBody`), wraps it in `WebhookEventData`, marshals it, and calls `DispatchEvent`.
5. **`DispatchEvent`.** Sends a `Dispatch{Data, SuccessChan}` on the route's unbuffered `DispatchChan` and waits for the answer, so the HTTP response reflects the bus result.
6. **`manageRouteChannels`.** Receives the dispatch and calls the adaptor's callback. On error it answers false and increments `argo_events_events_processing_failed_total`. This loop handles one dispatch at a time per route, so a slow bus slows every request to that endpoint.
7. **The adaptor callback** (`EventSourceAdaptor.run` in `pkg/eventsources/eventing.go`). Applies the EventSource filter, builds the CloudEvent, and publishes with retries ([[01 - Event-Driven Architecture with Argo Events]]).
8. **Typed handlers** follow the same skeleton and differ only in step 4: GitHub calls `parseValidateRequest`, GitLab compares `X-Gitlab-Token`, Bitbucket Server calls `validateBitbucketServerRequest`, Slack calls `verifyRequest`, SNS calls `httpNotification.verify` when enabled and handles subscription confirmations.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| 401 "Invalid Authorization Header" | `authSecret` set and the header is missing or not `Bearer ...` | Send `Authorization: Bearer <token>` |
| 401 "Invalid Auth token" right after a token change | Mounted Secret file not yet refreshed, or a trailing space or second newline in the Secret | Wait for the kubelet sync; store the token without extra whitespace (only one trailing `\n` is stripped) |
| 500 "Error loading auth token" | The Secret or key named in `authSecret` does not exist, so the file is missing | Create the Secret with that key; the pod mounts every referenced Secret |
| 400 "http method does not match" | Request method differs from `method` | Fix `method` or the sender |
| 400 "unsupoorted method: PUT" | Only `GET` and `POST` are implemented for plain `webhook` | Use `POST` |
| 400 with a JSON error for a text body | Non-JSON `POST` body that is not form-encoded | Send JSON, or form-encode |
| 400 "http: request body too large" | Body over `maxPayloadSize` | Raise `maxPayloadSize` (and the bus `maxPayload`) |
| 500 "failed to record event" | The bus rejected the publish after retries | Check EventSource logs and the bus ([[02 - The EventBus]]) |
| GitHub deliveries fail with a signature error in the EventSource log | `webhookSecret` differs from the secret configured on GitHub, or the Secret has extra whitespace | Make them identical |
| GitHub accepts anything | No `webhookSecret` | Set it; go-github skips validation when the secret is empty |
| GitLab answers 400 "token mismatch" | `X-Gitlab-Token` differs from `secretToken` | Align the token on the hook |
| One of two events never fires; the other gets both endpoints' traffic | Same `port` and `endpoint` used twice | Give each event its own endpoint |
| Requests reach the pod but no event is published, debug log "Filter condition not met" | EventSource `filter` rejects them | Fix the expression; remember `-` in top-level keys becomes `_` and nested keys need index syntax |
| SNS messages accepted from anywhere | `validateSignature` not set | Set `validateSignature: true` |
| EventSource never becomes `Deployed`: "event sources with rolling update and recreate update strategy can not be put together" | An HTTP receiver mixed with, for example, `calendar` | Split into two EventSources |

## Debugging

- **Reproduce with curl from inside the cluster**, bypassing the Ingress: `kubectl -n argo-events port-forward svc/hooks-eventsource 12000:12000`, then `curl -i -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer <token>' -d '{"ping":true}' http://localhost:12000/deploy-request`. Then repeat through the Ingress; a difference points at the Ingress (path, TLS, body size limits of the ingress controller).
- **Health.** `curl http://localhost:12000/health` returns `OK` once the server on that port is up.
- **Logs of the EventSource pod** (container `main`): "route is activated" with port and endpoint at start-up; per request "a request received, processing it...", then one of "endpoint is not active...", "http method does not match", "invalid auth header", "invalid auth token", "failed to get body", or "dispatching event on route's dispatch channel..." followed by "successfully dispatched the request to the event bus" or "failed to dispatch the request to the event bus". GitHub logs "request is not valid event notification, discarding it" with the validation error; Slack "failed to validate the request"; SNS "failed to verify sns message".
- **Check what the pod mounted.** `kubectl -n argo-events exec deploy/<eventsource deployment> -c main -- ls /argo-events/secrets/hook-secrets/` lists the keys the pod can read; the path is `/argo-events/secrets/<secret>/<key>` (`GetSecretVolumePath`).
- **Status.** `SourcesProvided` false with "Invalid spec: <eventsource> - <event>" names the event whose type-specific validation failed; the controller log has the exact message (for example "signingSecret not provided" for Slack).
- **Metrics** on port 7777: `argo_events_events_processing_failed_total` counts handler-level failures, `argo_events_events_sent_failed_total` counts bus failures, `argo_events_event_processing_duration_milliseconds` shows handler latency, `argo_events_event_service_running_total` the number of running event listeners.

## When to use which protection

| Sender | Use | Avoid |
|---|---|---|
| GitHub or GitHub Enterprise | `webhookSecret`, TLS at the Ingress, NetworkPolicy | Unsigned hooks; relying on a secret path |
| GitLab | `secretToken` with Argo Events-managed hooks (`accessToken`, `webhook.url`), then test that a request without the token is rejected | Assuming a token is checked without testing it |
| Bitbucket Server | `webhookSecret` with Argo Events-managed hooks, then test | Same |
| Slack | `signingSecret` (required anyway) | |
| AWS SNS | `validateSignature: true` | The default (off) |
| Your own scripts and services | `authSecret` over TLS; rotate the token | Plain HTTP |
| Bitbucket Cloud, Stripe, Gerrit | Source IP allow-lists at the Ingress, idempotent and payload-distrusting triggers, `authSecret` only if the sender can send bearer tokens | Triggers that act on payload content without re-checking it |
| Internal producers that can write to a queue | A consumer type (`kafka`, `sqs`, `nats`) with authenticated access to the queue | An HTTP endpoint when a queue with access control already exists |

## Sources

- `argo-events` `docs/concepts/event_source.md`, `docs/eventsources/webhook-authentication.md`, `docs/eventsources/webhook-health-check.md`, `docs/eventsources/services.md`, `docs/eventsources/ha.md`, `docs/eventsources/filtering.md`, `docs/eventsources/multiple-events.md`, `docs/eventsources/naming.md` at v1.9.11
- `argo-events` `examples/event-sources/github.yaml`, `examples/event-sources/webhook.yaml` at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/eventsource_types.go` (`EventSourceSpec`, `GithubEventSource`, `GitlabEventSource`, `BitbucketServerEventSource`, `BitbucketEventSource`, `SlackEventSource`, `SNSEventSource`, `StripeEventSource`, `GerritEventSource`, `NeedToCreateHooks`), `webhook_context.go`, `template.go`, `const.go` at v1.9.11
- `argo-events` `pkg/eventsources/common/webhook/webhook.go` (`startServer`, `ProcessRouteStatus`, `ManageRoute`, `activateRoute`, `manageRouteChannels`, `DispatchEvent`), `validate.go`, `types.go` at v1.9.11
- `argo-events` `pkg/eventsources/sources/webhook/start.go` (`HandleRoute`, `GetBody`, `StartListening`), `validate.go` at v1.9.11
- `argo-events` `pkg/eventsources/sources/github/start.go` (`HandleRoute`, `parseValidateRequest`, `StartListening`), `validate.go` at v1.9.11
- `argo-events` `pkg/eventsources/sources/gitlab/start.go`, `bitbucketserver/start.go` (`validateBitbucketServerRequest`, `manageBitbucketServerWebhooks`), `bitbucket/start.go`, `slack/start.go` (`verifyRequest`), `slack/validate.go`, `awssns/start.go` (`verify`, `verifySigningCertUrl`), `stripe/start.go`, `gerrit/start.go` at v1.9.11
- `argo-events` `pkg/eventsources/eventing.go` (`EventSourceAdaptor.Start`, `run`, `filterEvent`), `pkg/reconciler/eventsource/validate.go` at v1.9.11
- `argo-events` `pkg/shared/util/util.go` (`GetSecretFromVolume`, `GetSecretVolumePath`, `SendErrorResponse`) at v1.9.11
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)
- go-github v50.2.0 `github/messages.go` (`ValidatePayload`, `ValidatePayloadFromBody`): https://github.com/google/go-github/blob/v50.2.0/github/messages.go (read 2026-11-30)
- Kubernetes Ingress and NetworkPolicy: https://kubernetes.io/docs/concepts/services-networking/ingress/ and https://kubernetes.io/docs/concepts/services-networking/network-policies/

## Key takeaways

- An EventSource is a set of named events per source type plus pod settings. Most types accept an `expr` filter that drops events before they reach the bus.
- HTTP receivers share one webhook server per port, with routes named `<port><endpoint>` and an unauthenticated `/health` on every port. Duplicate port and endpoint pairs fail silently.
- HTTP receivers and a few pollers are Active-Active; consumers and watchers listed in `RecreateStrategyEventSources` are Active-Passive with leader election. Do not mix the two in one EventSource.
- `authSecret` adds a bearer-token check to any HTTP receiver; the token is re-read per request, so rotation needs no restart.
- GitHub verifies HMAC signatures only when `webhookSecret` is set. GitLab and Bitbucket Server load their secrets in the code path that manages hooks; test rejection before trusting them. Slack requires its signing secret; SNS verifies signatures only with `validateSignature: true`; Bitbucket Cloud, Stripe and Gerrit verify nothing.
- The plain `webhook` type implements only `GET` and `POST`, requires JSON (or form) bodies, and limits body size with `maxPayloadSize` (1 MiB by default).
- Expose EventSources through your own Service and an Ingress with TLS, and add a NetworkPolicy so pods cannot bypass the Ingress.

## Common misconceptions

- **"The generated `spec.service` is how you expose an EventSource."** The docs call it testing-only; use your own Service and Ingress.
- **"Configuring a secret means requests are verified."** For GitHub only if the secret is set, for SNS only with `validateSignature`, for GitLab and Bitbucket Server only in the code path that manages hooks, and for Stripe never.
- **"`method: PUT` makes the webhook accept PUT."** The plain webhook type reads bodies only for `GET` and `POST`.
- **"A bearer token over HTTP is fine inside the cluster."** Any pod on the path can read it; and without a NetworkPolicy, any pod can call the EventSource directly.
- **"`/health` is protected by `authSecret`."** It is a separate route with no checks.
- **"Scaling a Kafka EventSource to three replicas triples throughput."** Kafka sources are Active-Passive: one replica consumes, two wait.

## Self-check questions

1. Two `webhook` events in one EventSource both use port 13000 and endpoint `/hook`. What happens to requests, and what does the status show?
2. A GitHub EventSource has no `webhookSecret`. Walk through what `ValidatePayload` does with a forged request that has no signature header.
3. Why does a token rotation for `authSecret` not require restarting the EventSource, and what makes the switchover awkward?
4. Ravi adds `calendar` and `webhook` events to one EventSource. What does the controller report, and why does the code forbid it?
5. A sender POSTs `text/plain` content to a plain `webhook` endpoint. What response does it get and why?
6. Which webhook-style sources at v1.9.11 have no inbound signature verification, and what controls remain for them?
7. Why is a NetworkPolicy necessary even when the Ingress enforces TLS and an IP allow-list?

> [!success]- Answers
> 1. The route name is `13000/hook` for both. The first event to activate registers the handler; the second finds the route already present and adds nothing, so every request is dispatched to the first event. Status shows `SourcesProvided` true and `Deployed` true: nothing detects the clash.
> 2. go-github reads `X-Hub-Signature-256`, then `X-Hub-Signature`, finds neither, parses the content type and reads the body. Because the secret is empty, it skips `ValidateSignature` ("Only validate the signature if a secret token exists") and returns the payload. The handler adds the event and delivery headers and publishes it.
> 3. The route handler reads the token from the mounted Secret file on every request, and the kubelet refreshes mounted Secret files after the Secret changes. Only one token is configured at a time, so senders using the old token start failing the moment the file changes; coordinate the switch or use a temporary second endpoint.
> 4. `SourcesProvided` false with "Some types of event sources can not be put in one spec", and the reconcile error "event sources with rolling update and recreate update strategy can not be put together". `calendar` must run in one replica under leader election (Recreate type), while `webhook` runs in all replicas; the adaptor decides the mode for the whole EventSource, and the comment says recreate "will have downtime".
> 5. 400. `GetBody` reads the raw body for any POST that is not form-encoded, and `HandleRoute` embeds it as a raw JSON value; serialising non-JSON content fails, and the handler answers with the error.
> 6. Bitbucket Cloud, Stripe and Gerrit (and plain `webhook` unless `authSecret` is set). What remains: TLS, source-IP allow-lists at the Ingress, a NetworkPolicy, `authSecret` if the sender can send a bearer token, EventSource and Sensor filters, and triggers that re-check state with the provider's API instead of trusting the payload.
> 7. The EventSource pod listens on its port for any client that can reach it. Without a NetworkPolicy, any pod in the cluster (including a compromised workload) can POST directly to the pod or its Service, bypassing the Ingress's TLS and allow-list.

## Exercises

1. Read `startServer` in `pkg/eventsources/common/webhook/webhook.go` at v1.9.11 and list, in order, every check a request passes before reaching `HandleRoute`. Which response codes can each produce?
2. Read `StartListening` for `gitlab` and `bitbucketserver` at v1.9.11 and write down exactly which fields must be set for the secret to be loaded into the router. Then design a test you would run after every change to these EventSources.
3. Design the exposure of five webhook EventSources in different namespaces through one ingress controller: hostnames or paths, TLS, NetworkPolicies, and which Secrets each namespace holds.
4. For a Stripe integration, design a Sensor and trigger pair that is safe even though the EventSource does not verify signatures. What would the trigger have to fetch, and from where?
5. Write an EventSource `filter` expression for a GitLab push event that passes only pushes to `refs/heads/main`, using the GitLab payload's `ref` field and the `X-Gitlab-Event` header. Explain which syntax you need for the header.

## What changed in your mental model?

Before: an EventSource is "a webhook receiver" and webhook security is "set the secret". After: an EventSource is a pod running one shared HTTP server per port, whose routes accept GET and POST JSON, whose scaling mode depends on the source type, and whose authentication is entirely per type: a bearer token any route can add, HMAC verification that GitHub skips without a secret, secrets that GitLab and Bitbucket Server load in their hook-management path, an SNS check that is off by default, and no verification at all for some providers. The only universal protections are network ones (TLS, allow-lists, NetworkPolicies) and triggers that do not trust payloads.

## Can you explain this to a teammate?

A teammate has configured `secretToken` on a GitLab EventSource and the hook in GitLab's UI, and asks if the endpoint is now safe. In two minutes, explain how to check it (a request without `X-Gitlab-Token` must be rejected with "token mismatch"), what to change if it is not rejected, and what network controls they should add anyway.

## Red-team this design

> Ravi exposes a single EventSource `hooks` through a LoadBalancer Service on port 80 (plain HTTP) for GitHub, Stripe and an internal script. GitHub uses the hook's secret in GitHub's settings, but `webhookSecret` is commented out in the EventSource "until we sort out the Secret". The internal script uses `authSecret`. Stripe has no protection because "Stripe only talks to us". A `calendar` event for nightly runs is added to the same EventSource. The Sensor copies `body.ref` from GitHub events into the `revision` parameter of a Workflow that runs `git checkout` and a build script from that revision with a service account that can push images.

What can go wrong?

> [!success]- Discussion
> - **Plain HTTP on a LoadBalancer:** the internal script's bearer token travels in clear text and can be replayed; anyone on the internet can reach all three endpoints and `/health`. Put an Ingress with TLS in front and a NetworkPolicy behind it.
> - **GitHub without `webhookSecret`:** go-github skips validation, so anyone can forge a push with a `ref` of their choice. Set `webhookSecret` to the same value as on GitHub.
> - **Stripe without verification:** the source does not check `Stripe-Signature`; "only Stripe talks to us" is false on a public endpoint. Restrict source IPs at the Ingress and make the trigger fetch the event from Stripe's API before acting.
> - **`calendar` in the same EventSource:** Recreate and rolling types cannot be mixed; the EventSource never deploys, so all three webhooks are down. Split it.
> - **`body.ref` into a build:** a forged push makes the Workflow check out and run attacker-chosen code with a service account that can push images, which is a supply-chain compromise. Authenticate the source, filter on the expected repository and branch, and resolve the revision from Git rather than trusting the payload ([[07 - Threat Model - Argo Workflows]]).

## Common interview and system-design question

*"How do you secure a public webhook endpoint that triggers jobs in your cluster?"* A strong answer authenticates every request with the strongest mechanism the sender supports (HMAC signatures with a shared secret, provider certificate signatures, or bearer tokens over TLS), verifies before acting on the payload, limits body size, and rejects unexpected methods and content types. It terminates TLS at an ingress, restricts source IPs where providers publish them, and uses network policies so internal callers cannot bypass the ingress. It treats the payload as untrusted even after authentication, filters early, and makes triggered jobs idempotent and least-privileged. Applied to Argo Events, the candidate knows which source types verify what (and that some verify nothing), tests that unauthenticated requests are actually rejected, and keeps EventSource credentials in Secrets mounted only where needed.

## What to build next

Read [[04 - Sensors, Dependencies and Filters]] to see how the Sensor selects and filters the events this chapter put on the bus, and then [[08 - Threat Model - Argo Events Webhooks]] for the full attacker's view of the endpoint you just exposed.

**Next:** [[04 - Sensors, Dependencies and Filters]]
