#iam-ory #ops #kratos

# Observability for identity

> [!abstract] What you will learn
> - The four signals an identity system produces (metrics, logs, traces and identity events) and which question each one answers during an incident.
> - Exactly what Kratos and Hydra v26.2.0 export: six HTTP metric families on the admin port, JSON logs, OpenTelemetry traces, and identity events that exist only as span events inside those traces.
> - Why trace sampling decides whether identity events exist at all, and how the W3C `traceparent` header lets any client switch its own failed logins in or out of your records.
> - A small Go bridge that turns Ory's span events into log records, shipped to VictoriaLogs and queried with LogsQL, run against real Kratos and Hydra.
> - How to keep one-time codes and session cookies out of the log store with Fluent Bit filters, tested on the exact Fluent Bit build the homelab runs.
> - Which metrics and events to alert on, and why the client IP in Kratos's events cannot be used as-is.
> - What wiring Ory into the homelab's VictoriaMetrics, VictoriaLogs and Fluent Bit takes, and the decisions it leaves for you.

## The problem

At 09:12 Asha says she cannot log in. At 09:14 a colleague says the same. Is it the password hashing slowing down under load, a broken cookie domain after last night's deploy, or someone spraying passwords at every account? Each question needs a different signal. A latency graph answers the first, a log line with the error ID answers the second, and a count of failed logins per account and per source answers the third. Later, an auditor asks who disabled Ravi's account last Tuesday, and that needs a fourth kind of record: an event that names the actor, the subject and the outcome.

[[06 - Reading Ory Logs and Errors]] taught you to read one failing request. [[07 - Audit Trails and Identity Events]] designed the audit record and found that Kratos's real event stream is OpenTelemetry span events. This chapter wires all of it into a monitoring stack: what to scrape, what to ship, what to export, how to filter secrets out on the way, and what to alert on. It also finds a property of span events that the audit chapter did not cover: whether an event is recorded at all depends on trace sampling, and the client can influence sampling.

## Four signals, four questions

| Signal | Answers | Ory source (v26.2.0) | Cost and retention | Who should read it |
|---|---|---|---|---|
| Metrics | "How much, how fast, how often?" Login rate, error rate, latency | Prometheus text format on the admin port | Cheap; months | Anyone on call |
| Logs | "What happened to this request, and why?" | JSON lines on stdout ([[06 - Reading Ory Logs and Errors]]) | Medium; days to weeks | Operators. Contains secrets in known paths |
| Traces | "Where did this request spend its time, across services?" | OpenTelemetry (OTel) spans over OTLP, the OpenTelemetry protocol | Expensive; usually sampled, kept days | Developers debugging latency |
| Identity events | "Who did what to whom, when, from where, with what result?" | OTel span events inside the traces | Small per event; keep as long as policy requires | Security and audit |

OpenTelemetry is the vendor-neutral standard for traces, metrics and logs. A **span** is one timed operation (an HTTP request, a database query), a **trace** is the tree of spans for one request, and a **span event** is a named, timestamped record attached to a span. The OTel trace API defines an event as a name, a timestamp and "Zero or more `Attributes` further describing the event" ([OpenTelemetry trace API, Add Events](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/api.md#add-events), read 2026-11-29).

The last row is the one people miss. Ory does not write identity events to a log or a table. They exist only while a span is being recorded, and they leave the process only through the trace exporter.

## What Ory exports

### Metrics

Kratos and Hydra both serve Prometheus metrics on the **admin** port at `/admin/metrics/prometheus` (Hydra also at `/metrics/prometheus` on the same port), and nothing on the public port. Apart from the Go runtime and process metrics, there are six HTTP families from Ory's shared `prometheusx` package: `http_requests_total`, `http_requests_statuses_total`, `http_requests_duration_seconds`, `http_requests_size_bytes`, `http_response_size_bytes` and `http_response_time_seconds`. Each series carries `app`, `endpoint`, `method`, `code` and `version` labels.

There is no `logins_failed_total` or `sessions_active` metric. Identity outcomes are visible only through HTTP status codes on known endpoints: a failed password login is `POST /self-service/login` with `code="400"` ([[06 - Reading Ory Logs and Errors]], scenario K1). That is good enough for rate alerts and useless for "which account". The `endpoint` label uses the route pattern with parameters replaced by `{param}` (`GetLabelForPattern` in `oryx/prometheusx/metrics.go`), so `/admin/identities/{param}` is one series, not one per identity, and cardinality stays bounded.

### Logs

Covered in [[06 - Reading Ory Logs and Errors]]: one JSON line per request start and end, error lines with `error.reason` and `error.debug`, `otel.trace_id` when tracing is on. Two things matter here. First, admin changes leave only the two request lines, with the method, the path (which contains the identity ID) and the status: no actor and no description of the change. Second, three known paths put credentials into logs: the courier's `message_subject` with one-time codes ([[14 - Running and Debugging Kratos]]), the CSRF (cross-site request forgery) failure handler's `received_cookies` ([[06 - CSRF]]), and Oathkeeper's startup configuration dump.

### Traces and the tracing configuration

All Ory services share one tracing block (`oryx/otelx/config.schema.json`). An illustrative example with every OTLP key, not a file from the demo:

```yaml
tracing:
  provider: otel              # jaeger | otel | zipkin
  service_name: kratos
  providers:
    otlp:
      server_url: collector:4318   # host:port, OTLP over HTTP
      insecure: true               # plain HTTP; the default is HTTPS
      sampling:
        sampling_ratio: 1.0        # default 1 when unset (configx/provider.go)
      authorization_header: ""     # sent as Authorization to the collector
```

The OTLP exporter sends protobuf over HTTP to `server_url` (`SetupOTLP` in `oryx/otelx/otlp.go`). When `sampling_ratio` is unset, Ory uses 1 for OTLP and Jaeger, and 0 for Zipkin (`TracingConfig` in `oryx/configx/provider.go`). The sampler is `ParentBased(TraceIDRatioBased(ratio))`, and the propagators accept W3C Trace Context, Jaeger and B3 headers. Health and metrics paths are never traced (`WithDefaultFilters` in `oryx/otelx/middleware.go`).

### Identity events

Kratos defines 28 events in `x/events/events.go` and Hydra 15 in the file of the same name in its own tree. Every one is emitted with `trace.SpanFromContext(ctx).AddEvent(...)`.

| Kratos | Hydra |
|---|---|
| `RegistrationInitiated`, `RegistrationSucceeded`, `RegistrationFailed`, `LoginInitiated`, `LoginSucceeded`, `LoginFailed`, `SessionIssued`, `SessionChanged`, `SessionChecked`, `SessionLifespanExtended`, `SessionRevoked` (self-service logout only), `SessionTokenizedAsJWT`, `IdentityCreated`, `IdentityUpdated`, `IdentityDeleted`, `RecoverySucceeded`, `RecoveryFailed`, `RecoveryInitiatedByAdmin`, `SettingsSucceeded`, `SettingsFailed`, `VerificationSucceeded`, `VerificationFailed`, `WebhookDelivered`, `WebhookSucceeded`, `WebhookFailed`, `JsonnetMappingFailed`, `CourierMessageDispatched`, `CourierMessageAbandoned` | `OAuth2LoginAccepted`, `OAuth2LoginRejected`, `OAuth2ConsentAccepted`, `OAuth2ConsentRejected`, `OAuth2ConsentRevoked`, `OAuth2DeviceUserCodeAccepted`, `OAuth2ClientCreated`, `OAuth2ClientUpdated`, `OAuth2ClientDeleted`, `OAuth2AccessTokenIssued`, `OAuth2RefreshTokenIssued`, `OIDCIdentityTokenIssued`, `OAuth2AccessTokenInspected`, `OAuth2AccessTokenRevoked`, `OAuth2TokenExchangeError` |

Every event also carries the request's `ClientIP` and, if present, Cloudflare's geolocation headers, added by `semconv.Middleware` in `oryx/otelx/semconv/context.go`.

> [!info] Standard versus implementation
> Span events, sampling and the `traceparent` header are OpenTelemetry and W3C standards. Using span events as the *only* carrier of identity events, the event names and their attributes, and the missing events for admin session revocation and Hydra login-session revocation are Ory's own choices in v26.2.0.

## Sampling decides whether an event exists

Tracing is designed to be sampled: recording every span of every request is expensive, so most deployments keep a fraction. For performance data that is fine. For identity events it is not, because a span that is not sampled is not recorded, and the OTel SDK specification says what happens to its events: with the `DROP` decision, "`IsRecording` will be `false`, the `Span` will not be recorded and all events and attributes will be dropped" ([OpenTelemetry trace SDK, Sampler](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md#shouldsample), read 2026-11-29). A sampling ratio of 0.1 means nine in ten `LoginFailed` events never existed.

The second half is subtler. `ParentBased` means "if the request arrives with a parent span context, follow the parent's decision". The specification's defaults are `remoteParentSampled` = AlwaysOn and `remoteParentNotSampled` = AlwaysOff ([OpenTelemetry trace SDK, ParentBased](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md#parentbased)). The parent context comes from the `traceparent` request header defined by W3C Trace Context, whose last two hex digits are the trace flags; `01` means sampled ([Trace Context §3.2.2.5.1](https://www.w3.org/TR/trace-context/#sampled-flag), W3C Recommendation, 23 November 2021). Kratos's public API accepts that header from anyone. So:

- With `sampling_ratio: 1`, a client that sends `traceparent: 00-…-00` turns its own request's spans off, and with them its `LoginFailed` event.
- With `sampling_ratio: 0` (or any low ratio), a client that sends `…-01` turns them on.

The W3C specification warns about the second direction: a service with a public API that "naively continues any trace with the sampled flag set" lets an attacker "overwhelm an application with tracing overhead, forge trace-id collisions that make monitoring data unusable, or run up your tracing bill" ([Trace Context §7.2](https://www.w3.org/TR/trace-context/#denial-of-service)). For identity, the first direction is worse: Mallory can spray passwords with `-00` on every request and none of her attempts appears in the event stream.

> [!danger] Production-critical: do not let the internet set your sampling flag
> Strip `traceparent`, `tracestate`, `uber-trace-id` (Jaeger) and the B3 headers (`b3`, `X-B3-*`) from requests at the edge before they reach Kratos or Hydra's public port, and set `sampling_ratio: 1` if span events feed your audit trail. Then Ory starts a fresh root trace for every external request and samples it by your ratio alone. Keep propagation between your own services behind the edge.

## The pipeline

```mermaid
flowchart LR
    subgraph ory["Ory pods"]
        K["Kratos"]
        H["Hydra"]
    end
    K -->|"stdout JSON"| FB["Fluent Bit DaemonSet<br>filters secrets"]
    H -->|"stdout JSON"| FB
    FB -->|"/insert/jsonline"| VL[("VictoriaLogs")]
    K -->|"OTLP traces"| BR["Event bridge<br>span events to records"]
    H -->|"OTLP traces"| BR
    BR -->|"/insert/jsonline"| VL
    VM[("VictoriaMetrics")] -->|"scrape /admin/metrics/prometheus"| K
    VM -->|"scrape /admin/metrics/prometheus"| H
    VL --> G["Grafana and alerts"]
    VM --> G
```

The bridge is the only new component. A general OpenTelemetry Collector can play the same role; this chapter writes a 117-line Go program instead so you can see every field.

## Seeing it: metrics, events, sampling and secrets

The demo runs Kratos and Hydra v26.2.0 with in-memory databases and OTLP tracing, a Go bridge that receives OTLP over HTTP and writes every span event as one JSON log record, VictoriaLogs v1.54.0 (the image digest the homelab pins) in a container, and the homelab's Fluent Bit image by digest. It runs six blocks: the metrics Kratos exports; one user's day at sampling ratio 1; failed logins at ratio 0 with and without a client `traceparent`; a Hydra login and revocation; LogsQL queries over the bridged events; and a Fluent Bit filter test over Kratos's own log.

The core of the bridge, `bridge/main.go` (Go 1.27.4, `go.opentelemetry.io/proto/otlp` v1.11.0, `google.golang.org/protobuf` v1.36.12; full file in `demos/07-ops/11-observability/bridge/`):

```go
func handle(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var req coltrace.ExportTraceServiceRequest
	if err := proto.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var lines bytes.Buffer
	for _, rs := range req.ResourceSpans {
		service := "" // from the resource attribute service.name
		for _, a := range rs.GetResource().GetAttributes() {
			if a.Key == "service.name" {
				service = a.GetValue().GetStringValue()
			}
		}
		for _, ss := range rs.ScopeSpans {
			for _, sp := range ss.Spans {
				spans.Add(1)
				for _, ev := range sp.Events {
					rec := map[string]any{
						"_time":    time.Unix(0, int64(ev.TimeUnixNano)).UTC().Format(time.RFC3339Nano),
						"_msg":     ev.Name,
						"event":    ev.Name,
						"service":  service,
						"span":     sp.Name,
						"trace_id": hex.EncodeToString(sp.TraceId),
					}
					for _, a := range ev.Attributes {
						rec[a.Key] = value(a.Value)
					}
					b, _ := json.Marshal(rec)
					lines.Write(append(b, '\n'))
				}
			}
		}
	}
	// ... append lines to events.jsonl, then POST them to
	// VictoriaLogs /insert/jsonline?_stream_fields=service&_msg_field=_msg&_time_field=_time
	w.Header().Set("Content-Type", "application/x-protobuf")
	b, _ := proto.Marshal(&coltrace.ExportTraceServiceResponse{})
	w.Write(b)
}
```

The Kratos tracing block points at the bridge; `run.sh` overrides the ratio per block with the environment variable `TRACING_PROVIDERS_OTLP_SAMPLING_SAMPLING_RATIO`:

```yaml
tracing:
  provider: otel
  service_name: kratos
  providers:
    otlp:
      server_url: 127.0.0.1:22910
      insecure: true
```

The Fluent Bit pipeline, `fluent-bit.yaml`, uses the YAML configuration format the homelab uses. `tail` with the `json` parser produces the same top-level fields that the homelab's `kubernetes` filter produces with `merge_log: on`:

```yaml
pipeline:
  inputs:
    - name: tail
      path: /logs/kratos.log
      parser: json
      read_from_head: true
      exit_on_eof: true
  filters:
    - name: record_modifier
      match: "*"
      remove_key: received_cookies
    - name: modify
      match: "*"
      condition: Key_exists message_subject
      set: message_subject REDACTED-BY-FLUENT-BIT
  outputs:
    - name: stdout
      match: "*"
      format: json_lines
```

A condensed outline of `run.sh` (156 lines in the demo folder; output handling left out, not runnable as shown):

```bash
NOTSAMPLED='traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00'
SAMPLED='traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
start_kratos 1
login wrong-1
login wrong-2 -H 'True-Client-IP: 203.0.113.7'
login wrong-3 -H "$NOTSAMPLED"
login 'correct horse battery staple'
curl -X DELETE $KA/admin/identities/$ID/sessions
curl -X PATCH  $KA/admin/identities/$ID -d '[{"op":"replace","path":"/state","value":"inactive"}]'
curl -X DELETE $KA/admin/identities/$ID
stop_kratos; start_kratos 0
for i in 1 2 3 4 5; do login "wrong-$i"; done
for i in 1 2 3 4 5; do login "wrong-$i" -H "$SAMPLED"; done
# ... Hydra: auth code flow, introspect, revoke login sessions, revoke consent, delete client
lq 'event:LoginFailed | stats by (ClientIP) count() hits'
# ... Kratos with --watch-courier and an unreachable SMTP server: recovery code, CSRF failure,
#     then the homelab's Fluent Bit image over the log file
```

Output (Kratos built from the v26.2.0 tag with SQLite support, which reports its version as `master`; Hydra v26.2.0; VictoriaLogs v1.54.0; Fluent Bit v5.1.3; Go 1.27.4; captured 2026-11-29). Two consecutive runs produced the same output apart from random values: identity, flow, session and client IDs, and the TCP source ports, which the scripts replace with `<port>`:

```text
kratos master, hydra v26.2.0, VictoriaLogs v1.54.0

== 1. What Kratos exports on /admin/metrics/prometheus (metric families, runtime ones counted)
  go_*: 29, process_*: 9, promhttp_*: 2
  http_requests_duration_seconds
  http_requests_size_bytes
  http_requests_statuses_total
  http_requests_total
  http_response_size_bytes
  http_response_time_seconds
  public port /metrics/prometheus: HTTP 404

== 2. Kratos with sampling_ratio 1 (the OTLP default): one user's day, then the admin cleans up
  registered asha, identity a0122a88...
  login, wrong password:                          400 
  login, wrong password, True-Client-IP set:       400 
  login, wrong password, traceparent not sampled:  400 
  login, right password: 200 ory_st...
  whoami: HTTP 200
  admin: DELETE sessions 204, PATCH state=inactive 200, DELETE identity 204
  spans exported for the successful login alone: 38
  identity events received by the bridge:
  kratos RegistrationInitiated    ClientIP=127.0.0.1:<port> FlowID=09c19549... SelfServiceFlowType=api
  kratos IdentityCreated          ClientIP=127.0.0.1:<port> IdentityID=a0122a88... SelfServiceFlowName=registration
  kratos SessionIssued            ClientIP=127.0.0.1:<port> IdentityID=a0122a88... SelfServiceFlowName=registration SessionAAL=aal1 SessionID=909e50e9...
  kratos RegistrationSucceeded    ClientIP=127.0.0.1:<port> FlowID=09c19549... IdentityID=a0122a88... SelfServiceFlowName=registration SelfServiceFlowType=api SelfServiceMethodUsed=password SelfServiceSSOProviderUsed=
  kratos LoginInitiated           ClientIP=127.0.0.1:<port> FlowID=e2cce5b8... FlowRefresh=False FlowRequestedAAL=aal1 SelfServiceFlowType=api
  kratos LoginFailed              ClientIP=127.0.0.1:<port> ErrorReason=the provided credentials are invalid, ch... FlowID=e2cce5b8... IdentityID=a0122a88... LoginRequestedAAL=aal1 LoginRequestedPrivilegedSession=False SelfServiceFlowName=login SelfServiceFlowType=api SelfServiceMethodUsed=password
  kratos LoginInitiated           ClientIP=127.0.0.1:<port> FlowID=07d53906... FlowRefresh=False FlowRequestedAAL=aal1 SelfServiceFlowType=api
  kratos LoginFailed              ClientIP=203.0.113.7 ErrorReason=the provided credentials are invalid, ch... FlowID=07d53906... IdentityID=a0122a88... LoginRequestedAAL=aal1 LoginRequestedPrivilegedSession=False SelfServiceFlowName=login SelfServiceFlowType=api SelfServiceMethodUsed=password
  kratos LoginInitiated           ClientIP=127.0.0.1:<port> FlowID=67ce8c60... FlowRefresh=False FlowRequestedAAL=aal1 SelfServiceFlowType=api
  kratos LoginSucceeded           ClientIP=127.0.0.1:<port> FlowID=09c19549... IdentityID=a0122a88... LoginRequestedAAL= LoginRequestedPrivilegedSession=False SelfServiceFlowName=registration SelfServiceFlowType=api SelfServiceMethodUsed= SelfServiceSSOProviderUsed= SessionID=909e50e9...
  kratos LoginInitiated           ClientIP=127.0.0.1:<port> FlowID=0f32506f... FlowRefresh=False FlowRequestedAAL=aal1 SelfServiceFlowType=api
  kratos SessionIssued            ClientIP=127.0.0.1:<port> IdentityID=a0122a88... SelfServiceFlowName=login SessionAAL=aal1 SessionID=4921de34...
  kratos LoginSucceeded           ClientIP=127.0.0.1:<port> FlowID=0f32506f... IdentityID=a0122a88... LoginRequestedAAL=aal1 LoginRequestedPrivilegedSession=False SelfServiceFlowName=login SelfServiceFlowType=api SelfServiceMethodUsed=password SelfServiceSSOProviderUsed= SessionID=4921de34...
  kratos SessionChecked           ClientIP=127.0.0.1:<port> IdentityID=a0122a88... SessionID=4921de34...
  kratos IdentityUpdated          ClientIP=127.0.0.1:<port> IdentityID=a0122a88...
  kratos IdentityDeleted          ClientIP=127.0.0.1:<port> IdentityID=a0122a88...
  Kratos log lines for the three admin calls (the whole trail):
    info DELETE /admin/identities/<id>/sessions -> 204 | remote 127.0.0.1 | trace 43e8631a...
    info PATCH /admin/identities/<id> -> 200 | remote 127.0.0.1 | trace db0f8f2b...
    info DELETE /admin/identities/<id> -> 204 | remote 127.0.0.1 | trace becad446...
  /self-service/login counters:
    code=200 method=post count=1
    code=400 method=post count=3

== 3. Kratos with sampling_ratio 0: five failed logins, then five more with a sampled traceparent
  LoginFailed events without traceparent: 0
  LoginFailed events with a sampled traceparent from the client: 5

== 4. Hydra with sampling_ratio 1: a login and consent, a token, introspection, then revocation
  introspect: True
  revoke login sessions: HTTP 204
  revoke consent sessions: HTTP 204
  delete client: HTTP 204
  identity events received by the bridge:
  hydra  OAuth2ClientCreated      ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2ClientName=app
  hydra  OAuth2LoginAccepted      ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2Subject=asha
  hydra  OAuth2ConsentAccepted    ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2Subject=asha
  hydra  OIDCIdentityTokenIssued  ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2GrantType= OAuth2Subject=asha
  hydra  OAuth2AccessTokenIssued  ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2GrantType=authorization_code OAuth2Subject=asha
  hydra  OAuth2RefreshTokenIssued ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2GrantType=authorization_code OAuth2Subject=asha
  hydra  OAuth2AccessTokenInspected ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2Subject=asha
  hydra  OAuth2ConsentRevoked     ClientIP=127.0.0.1:<port> OAuth2Subject=asha
  hydra  OAuth2ClientDeleted      ClientIP=127.0.0.1:<port> OAuth2ClientID=4c928b4d... OAuth2ClientName=app

== 5. The same events, queried in VictoriaLogs with LogsQL
  query: event:LoginFailed | stats by (ClientIP) count() hits
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=127.0.0.1:<port>  hits=1
    ClientIP=203.0.113.7  hits=1
  query: service:kratos -event:exception | stats by (event) count() hits
    event=LoginFailed  hits=7
    event=LoginInitiated  hits=4
    event=LoginSucceeded  hits=2
    event=SessionIssued  hits=2
    event=IdentityCreated  hits=1
    event=IdentityDeleted  hits=1
    event=IdentityUpdated  hits=1
    event=RegistrationInitiated  hits=1
    event=RegistrationSucceeded  hits=1
    event=SessionChecked  hits=1
  query: event:~"Revoked|Deleted" | stats by (service, event) count() hits
    service=hydra  event=OAuth2ClientDeleted  hits=1
    service=hydra  event=OAuth2ConsentRevoked  hits=1
    service=kratos  event=IdentityDeleted  hits=1

== 6. Secrets in Kratos's own log, before and after the homelab's Fluent Bit build (v5.1.3) filters them
  recovery code requested for asha (SMTP server down): HTTP 200
  POST with a session cookie and no CSRF token to a non-flow path: HTTP 403
  Kratos stdout:         lines=1419 with a one-time code=12 {'error': 6, 'warning': 6} with the session cookie=1
  after Fluent Bit:      lines=1419 with a one-time code=0 {} with the session cookie=0
  a filtered courier line: {'level': 'error', 'msg': 'Unable to dial SMTP connection.', 'message_template_type': 'recovery_code_valid', 'message_subject': 'REDACTED-BY-FLUENT-BIT'}
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

**Block 1, metrics.** Besides 40 Go runtime, process and metrics-handler families, Kratos exports the six HTTP families and nothing identity-specific. The public port has no metrics endpoint (404), so a scraper needs to reach the admin port, which is also the unauthenticated admin API ([[10 - Admin APIs and Identity Management]]). At the end of block 2, the counters for `/self-service/login` show the three failed logins as `code=400` and the successful one as `code=200`. That is your failed-login rate metric, with no account, no source and no reason attached.

**Block 2, events at ratio 1.** The registration produced five events (initiated, identity created, session issued, registration succeeded, and a `LoginSucceeded` from the session hook). Each login produced `LoginInitiated` from the flow-creation request and then `LoginFailed` or `SessionIssued` plus `LoginSucceeded` from the submission. `LoginFailed` carries the target identity ID and the reason, not the identifier typed, so the stream holds no email addresses. The admin calls produced `IdentityUpdated` (with no hint of what changed) and `IdentityDeleted`, and the session revocation produced nothing, as [[07 - Audit Trails and Identity Events]] found. The Kratos log for the same three admin calls is three `info` lines: method, path, status, the proxy's address, and a trace ID.

**Block 2, the vanishing failed login.** Three wrong passwords were submitted, and only two `LoginFailed` events arrived. The missing one is the request that carried `traceparent: …-00`. Its `LoginInitiated` is there, because the flow was created by an earlier request without the header; the submission itself left no trace and no event. The HTTP metric still counted it as one of the three `code=400` responses, which is why metrics and events disagree in this run.

**Block 2, the client IP.** The failed login with `True-Client-IP: 203.0.113.7` is recorded with that address. The others show `127.0.0.1:<port>`: when no client-IP header is present, `ClientIP` returns the raw TCP peer, `r.RemoteAddr`, **including the source port** (`ClientIP` in `oryx/httpx/client_info.go`). Every connection has a new port, so in block 5 the query `stats by (ClientIP)` puts each attempt from the same machine in its own bucket. Per-source brute-force detection on this field fails twice: Mallory can choose her address, and honest addresses are split by port.

**Block 2, cost.** One successful API login exported 38 spans, nearly all database operations. At ratio 1 that is the price of a complete event stream: plan collector and storage capacity per login, not per request.

**Block 3, ratio 0.** Five failed logins produced no events. Five more, identical except for a `traceparent` with the sampled flag, produced five. The decision about whether a security event is recorded was made by the client in both directions.

**Block 4, Hydra.** Hydra recorded the client's creation and deletion, the login and consent acceptance with subject and client, the issue of the ID, access and refresh tokens, the introspection, and the consent revocation. Revoking Asha's Hydra login sessions (`DELETE /admin/oauth2/auth/sessions/login`) produced no event: `revokeOAuth2LoginSessions` in `consent/handler.go` has no `events.Trace` call. Every introspection is an event (`OAuth2AccessTokenInspected`), so an API that introspects on every request generates one event per API call.

**Block 5, LogsQL.** Once the bridge writes records to VictoriaLogs, the events are ordinary log fields: `event:LoginFailed | stats by (ClientIP) count()` and `event:~"Revoked|Deleted"` work as written. The `LoginFailed` count is 7 (two from block 2, five from block 3), not 13 submitted wrong passwords: the stream is exactly as complete as the sampling allowed.

**Block 6, secrets and Fluent Bit.** With the SMTP (mail) server down, one recovery request put the six-digit code into 12 log lines: six at `error` ("Unable to dial SMTP connection.") and six at `warning`, one per attempt including the five retries, all at Kratos's default `info` level. One POST with a cookie and no CSRF token put the session cookie into one line. After the homelab's Fluent Bit build with the two filters, both counts are 0, the line count is unchanged, and the courier line keeps every other field (`message_template_type: recovery_code_valid`) so delivery failures stay visible.

## How it looks in Ory

| Concern | Kratos v26.2.0 | Hydra v26.2.0 | What to add |
|---|---|---|---|
| Metrics endpoint | Admin port, `/admin/metrics/prometheus` | Admin port, `/admin/metrics/prometheus` and `/metrics/prometheus` | Scrape inside the cluster only; never route the admin port publicly |
| Identity metrics | HTTP status per endpoint only | HTTP status per endpoint only | Count events from the bridge if you need per-event rates |
| Logs | JSON, redacts headers and query strings; courier codes and CSRF cookies leak | JSON, redacts headers | Fluent Bit filters for `received_cookies` and `message_subject`; restricted read access |
| Identity events | 28 span events, client IP from headers | 15 span events | `sampling_ratio: 1`, strip trace headers at the edge, a bridge or collector to durable storage |
| Admin actor | None | None | The authenticating proxy in front of the admin APIs logs the principal ([[12 - Threat Model - Privileged and Admin Users]]) |
| Missing events | Admin session revocation | Login-session revocation | The caller records them |
| Courier | Its own process in Kubernetes, own log level (chart default `trace`) | Not applicable | Set `statefulSet.log.level: info` ([[14 - Running and Debugging Kratos]]) |

The official Helm charts can create Prometheus Operator `ServiceMonitor` objects (`serviceMonitor.enabled`), with `metricsPath: /admin/metrics/prometheus` on the admin service. That needs the Prometheus Operator's custom resources, which the homelab does not use.

> [!question] Verify against current documentation
> Ory Network has its own event and analytics features that are not part of the open-source v26.2.0 release. This chapter covers only what the open-source source code emits. If you ever compare with Ory Network, check its current documentation rather than assuming the same events, names or delivery.

## In the homelab

The homelab already has the three backends (`apps/homelab/monitoring/`): single-node VictoriaMetrics v1.157.0 that scrapes every target itself with 30 days of retention, VictoriaLogs v1.54.0 with 14 days or 10 GiB, and a Fluent Bit DaemonSet (chart 0.58.3, image v5.1.3) that tails every container log, merges JSON lines into top-level fields and posts them to VictoriaLogs. It has no trace backend and no alerting yet (`todo.md` lists "Alerting" as a platform phase). The read side of both stores has no login: `metrics.lab.sanskararora.in` and `logs.lab.sanskararora.in` are open to the LAN.

**Metrics: one annotation block.** The VictoriaMetrics scrape configuration keeps any pod annotated `prometheus.io/scrape: "true"` whose `prometheus.io/port` equals a declared `containerPort` (job `annotated-pods`). The Kratos chart 0.65.0 declares the admin port 4434 as a `containerPort` and puts `deployment.podMetadata.annotations` on the pod template. These values render the right annotations (checked with `helm template` against `kratos-0.65.0.tgz`):

```yaml
deployment:
  podMetadata:
    annotations:
      prometheus.io/scrape: "true"
      prometheus.io/port: "4434"
      prometheus.io/path: /admin/metrics/prometheus
```

Use `deployment.podMetadata`, not `global.podMetadata`, which also annotates the migration Job and the courier. Hydra needs the same block with port 4445. The scrape is plain HTTP inside the cluster, which matches the lab's convention.

**Logs: they already flow, and they need filters first.** Ory's JSON lines arrive in VictoriaLogs with `msg` as the message field and no extra configuration. Before Kratos runs there, add the two filters from the demo to the `filters` list in `fluent-bit.yaml`, after the `kubernetes` filter, with `match: kube.*`. The demo proved them on the same image (v5.1.3, digest `sha256:c5542543…`) with the `tail` input and the `json` parser. The homelab's input is `tail` with the `cri` multiline parser plus `merge_log`, so check one real Kratos line in VictoriaLogs after the first deploy. Oathkeeper's startup dump is easier to stop at the source with `LOG_LEVEL=warn` (Oathkeeper rejects `warning`) ([[06 - Reading Ory Logs and Errors]]).

**Identity events: a decision for you.** The homelab has nowhere to send traces today. The options:

| Option | What it is | Pros | Cons |
|---|---|---|---|
| A. Event bridge only | This chapter's bridge (or an OpenTelemetry Collector) receives OTLP and writes span events as records to VictoriaLogs | Small; events land next to the logs and are queried with LogsQL; no new storage | No trace view for latency debugging; events kept only 14 days unless retention changes; one more component to run |
| B. A trace store plus a bridge | A tracing backend for spans, and the bridge or collector copying events to VictoriaLogs | Full traces for debugging, durable events | Two new components and more storage; spans at ratio 1 are about 38 per login |
| C. No tracing | Logs and metrics only, actor and outcome recorded by the admin proxy and your own jobs | Nothing new to run | No login success or failure events with identity IDs; no record of self-service changes beyond request lines |

Whichever you pick, three things apply: strip trace-context headers at Envoy Gateway before Kratos and Hydra, strip and reset the client-IP headers (`True-Client-IP`, `Cf-Connecting-IP`, `X-Real-IP`, `X-Forwarded-For`) so `ClientIP` means something, and put `logs.lab.sanskararora.in` and `metrics.lab.sanskararora.in` behind the login wall before identity data lands there. Requests from the Cloudflare tunnel carry a genuine `Cf-Connecting-IP`; requests from the LAN straight to Envoy can carry any value, so the edge must overwrite it rather than pass it through. 14 days of log retention is short for an audit trail; if events go to VictoriaLogs, decide on retention and backups for them separately (the lab has no log backups today).

Nothing in the homelab was changed by this chapter.

## What to alert on

These expressions use the metric names and event fields shown above. The MetricsQL expressions were written for this chapter and not run against VictoriaMetrics. The LogsQL ones were run against VictoriaLogs v1.54.0, in block 5 and in a separate check of the `filter` pipe.

| Signal | Query (MetricsQL or LogsQL) | Suggests |
|---|---|---|
| Failed-login rate | `sum(rate(http_requests_total{app="kratos",endpoint="/self-service/login",method="post",code="400"}[5m]))` | Spraying or stuffing; compare with the success rate |
| Failures per targeted account | `event:LoginFailed \| stats by (IdentityID) count() hits \| filter hits:>20` | Guessing against one account |
| Login latency | `histogram_quantile(0.95, sum(rate(http_requests_duration_seconds_bucket{app="kratos",endpoint="/self-service/login"}[5m])) by (le))` | Hashing under load, database trouble |
| Server errors | `sum(rate(http_requests_total{app=~"kratos\|hydra",code=~"5.."}[5m]))` | Outage, broken secret rotation ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Wrong client secrets | `invalid_client` in Hydra's `error.message` per minute ([[06 - Reading Ory Logs and Errors]]) | A client with a stale secret, or guessing |
| Admin deletions | `event:IdentityDeleted OR event:OAuth2ClientDeleted` | Expected changes, or a compromised admin path |
| Courier abandoning messages | `event:CourierMessageAbandoned`, or the courier's error lines | Users not receiving codes |
| The event stream itself | No `LoginSucceeded` event for 30 minutes while the login counter rises | Broken exporter, sampling misconfiguration, or headers not stripped |

The last row matters most. Every identity event pipeline fails silently: the exporter drops spans if the collector is down, and nothing tells you.

## Failure modes

| Symptom | Likely cause | Where to look |
|---|---|---|
| No identity events at all | Tracing not configured, collector unreachable, or Zipkin provider with no ratio (defaults to 0) | Kratos startup line "OTLP tracer configured!"; collector logs |
| Some failed logins have no event | Sampling ratio below 1, or clients sending `traceparent` with flags `00` | Compare `LoginFailed` count with the `code="400"` counter |
| Tracing bill or storage spikes | Clients forcing sampling with flags `01`, or ratio 1 without capacity planning | Spans per login; trace headers at the edge |
| Every failed login has a different client IP | No proxy header, so `ClientIP` is `IP:port` | The edge must set the client-IP header |
| Failed logins come from one documentation-range address | Client-supplied `True-Client-IP` or `X-Forwarded-For` trusted | Edge header rewriting |
| No record of who revoked sessions | Kratos admin session revocation and Hydra login-session revocation emit no event; admin API unauthenticated | Admin proxy logs, offboarding job logs |
| One-time codes or cookies searchable in the log store | No Fluent Bit filters, courier at debug or trace, SMTP failures | `message_subject`, `received_cookies` |
| Metrics scrape returns 404 | Scraping the public port | Use the admin port |
| A hand-written test insert into VictoriaLogs returns 200 but no record appears | `curl --data-binary` sends `application/x-www-form-urlencoded`; in a test against v1.54.0 the same lines were stored only with `Content-Type: application/stream+json` | Set the content type; Fluent Bit and the bridge already do |
| Events kept 14 days, auditor asks about last quarter | Events stored with log retention | Separate retention for the event stream |

## Debugging

1. **Prove the event stream end to end.** Log in once and query for `LoginSucceeded` with the identity ID. Then submit one wrong password and check that exactly one `LoginFailed` arrives.
2. **Reconcile events with metrics.** The number of `LoginFailed` events per hour should equal the `code="400"` count on `POST /self-service/login`, minus validation errors. A gap means sampling or header influence.
3. **Send a forged `traceparent` with flags `00` through your real edge.** If the event disappears, the edge is not stripping trace headers.
4. **Send a forged `True-Client-IP` through your real edge.** If it appears in `ClientIP`, the edge is not rewriting client-IP headers.
5. **Grep the log store for the known leaks** after any change: `message_subject` containing `code`, `received_cookies`, `Loaded config` lines with `secret`.
6. **Join by trace ID.** Every bridged event has the `trace_id` of the request; Kratos's log lines carry the same value in `otel.trace_id`.

## When to use which signal

| Question | Signal |
|---|---|
| Is login slower or failing more than usual? | Metrics: rate and latency on `/self-service/login` and `/oauth2/token` |
| Why did this one request fail? | Logs: `error.reason`, `error.debug`, by request or trace ID |
| Where does a slow login spend its time? | Traces |
| Which accounts are being guessed at, and did any succeed? | Identity events: `LoginFailed` and `LoginSucceeded` by `IdentityID` |
| Who changed or deleted an identity? | Identity events for the what, admin proxy logs for the who |
| Did offboarding revoke everything? | The offboarding job's own records, because two of the revocations emit no event ([[06 - Offboarding Done Completely]]) |

## Key takeaways

- Ory gives you HTTP metrics on the admin port, JSON logs on stdout, OTLP traces, and identity events that exist only as span events inside the traces.
- There are no identity-specific metrics; failed logins are `code="400"` on `POST /self-service/login`.
- An unsampled span drops its events. Sampling below 1 loses identity events, and `ParentBased` lets a client's `traceparent` header switch them on or off in both directions.
- Strip trace-context and client-IP headers at the edge, and run tracing at ratio 1 if events feed your audit trail.
- `ClientIP` comes from client-supplied headers, and without them it includes the TCP source port.
- Admin session revocation in Kratos and login-session revocation in Hydra emit no event, and no admin call has an actor.
- Filter `received_cookies` and `message_subject` in Fluent Bit before Ory logs reach a shared store; both filters work on the homelab's v5.1.3 build.

## Common misconceptions

- **"Tracing is optional debugging infrastructure."** For Ory it is also the only carrier of identity events.
- **"Sampling 10% of traces is a harmless cost saving."** It deletes 90% of the login events.
- **"Trace headers are harmless metadata."** On a public endpoint they let the client decide what gets recorded.
- **"The client IP in Kratos's events is the user's address."** It is whatever the client or the nearest proxy put in a header, or the proxy's own address and port.
- **"If there is no `logins_failed_total`, Ory cannot be monitored for attacks."** The status-code counter gives the rate, and the events give the target accounts.
- **"Log redaction means logs are safe to share."** Two Kratos paths write codes and cookies past the redaction.

## Self-check questions

1. Why did one of the three wrong passwords in block 2 produce no `LoginFailed` event, and what did the metrics say about it?
2. What does `ParentBased(TraceIDRatioBased(0))` do with a request that carries a sampled `traceparent`, and why does that matter for a public login endpoint?
3. Why did `stats by (ClientIP)` give one bucket per attempt for requests from the same machine?
4. Which two revocation calls in Kratos and Hydra leave no event, and how do you record them anyway?
5. Where would you scrape Kratos's metrics in Kubernetes, and what is the security implication of that port?
6. What did the Fluent Bit filters change in block 6, and what did they deliberately leave in place?

> [!success]- Answers
> 1. The request carried `traceparent` with flags `00`. With a `ParentBased` sampler, a remote parent that is not sampled makes the server span unsampled, so it is not recorded and its events are dropped. The HTTP counter still counted the request as a `code=400` response, so metrics showed three failures and events showed two.
> 2. It follows the remote parent's decision, so the request is sampled and its events are exported, although the ratio is 0. On a public endpoint, any client can force tracing (cost, noise) or, at ratio 1, suppress it for its own requests by sending flags `00`.
> 3. With no client-IP header, Kratos's `ClientIP` returns `r.RemoteAddr`, which is `IP:port`. Each new connection used a new source port, so each attempt had a different value.
> 4. Kratos `DELETE /admin/identities/{id}/sessions` (and `DELETE /admin/sessions/{id}`) and Hydra `DELETE /admin/oauth2/auth/sessions/login`. The caller (an offboarding job or the admin proxy) writes its own record of the call, with the actor and the result.
> 5. On the admin port (4434 for Kratos, 4445 for Hydra) at `/admin/metrics/prometheus`. That port is also the unauthenticated admin API, so the scraper's network access is admin access unless something in between restricts paths.
> 6. They removed the `received_cookies` field and replaced `message_subject` with a fixed string. The number of lines stayed the same, and fields such as `msg`, `level` and `message_template_type` stayed, so delivery failures and CSRF rejections remain visible.

## Exercises

1. Rerun the demo with `sampling_ratio: 0.25` and 40 failed logins. Count the `LoginFailed` events over three runs. How would you explain the result to an auditor?
2. Put a tiny Go reverse proxy in front of Kratos's public port that deletes `traceparent`, `tracestate`, `uber-trace-id`, `b3` and `X-B3-*` and sets `X-Real-IP` from the TCP peer. Rerun block 2 through it and show that all three failed logins produce events with the proxy-set address.
3. Extend the bridge so it drops the `exception` events from database spans and adds a `actor` field: `self` for self-service events, `admin-api (unauthenticated)` for identity changes without a session.
4. Start VictoriaMetrics v1.157.0 in a container, scrape Kratos's admin port, and run the failed-login rate and latency expressions from the alert table. Fix anything that does not work as written.
5. Write the Fluent Bit filters for Oathkeeper's `Loaded config` lines that contain `secret`, test them on a real Oathkeeper log, and decide whether you would rather drop the lines or run Oathkeeper at `warn` (it rejects `warning`).

## What changed in your mental model?

Before: observability means a dashboard of request rates plus a log search, and tracing is an optional extra for latency work. After: for Ory, tracing is the transport for identity events, so its configuration is a security control. Sampling decides which logins are recorded, the edge decides whether clients can change that, and a proxy header decides what "source address" means. Metrics tell you that something is wrong, events tell you to whom, logs tell you why, and each needs its own protection because two of them can contain credentials.

## Can you explain this to a teammate?

A teammate proposes `sampling_ratio: 0.05` for Kratos "because traces are expensive". In two minutes, using blocks 2 and 3 of the demo, explain what that does to failed-login events, how a client can override it in either direction, and what you would configure instead. Mention the edge, the ratio, and the reconciliation check against the HTTP counter.

## Red-team this design

> The platform team enables Kratos and Hydra tracing with `sampling_ratio: 0.1` to an OTLP collector that forwards to a tracing backend with 3-day retention. They build the "login security" dashboard from `LoginFailed` span events grouped by `ClientIP` and alert when one IP fails more than 50 times in 10 minutes. Envoy forwards all request headers to Kratos unchanged. Kratos's admin port is scraped by a monitoring stack that every engineer can query, and the same stack holds Kratos's logs with no filters. The admin team's revocations are "visible in the traces".

What can go wrong?

> [!success]- Discussion
> - **Ratio 0.1:** nine in ten failed logins never become events. The alert threshold of 50 is really 500 attempts, on average, and varies randomly.
> - **Headers forwarded unchanged:** Mallory sends `traceparent …-00` and none of her attempts is recorded; or sends `…-01` on every request to flood the tracing backend. She also sets `True-Client-IP` to a different address per request, so no IP ever reaches 50.
> - **Grouping by `ClientIP`:** without a proxy header, honest clients are split by source port; with forged headers, attackers choose their buckets. Group by `IdentityID` for targeted guessing, and by a proxy-set address for spraying.
> - **3-day retention:** an incident found on day 4 has no events. Copy identity events to durable storage with their own retention.
> - **Revocations "visible in the traces":** Kratos admin session revocation and Hydra login-session revocation emit no events, and no admin call names its actor. The admin proxy and the revocation job must record them.
> - **Unfiltered logs in a widely readable store:** one-time codes from SMTP failures and session cookies from CSRF rejections are searchable by every engineer. Filter `message_subject` and `received_cookies`, restrict access, and rotate anything already exposed ([[12 - Incident Response for Identity]]).
> - **Admin port scraped broadly:** whoever can reach the scrape target can call the admin API. Scrape from inside the cluster with a network policy, or through a proxy that allows only the metrics path.

## Common interview and system-design question

*"How would you monitor an identity provider for credential-stuffing attacks?"* A strong answer separates rates from targets: a failed-login rate metric with a baseline, plus per-account failure counts from identity events, plus per-source counts only when the source address comes from a trusted proxy. It explains that events must be complete (no sampling, no client-controlled trace flags), durable, and free of credentials, and that the pipeline itself needs a heartbeat alert because exporters fail silently. With Ory specifically, it mentions that identity events are OpenTelemetry span events, that `ClientIP` is taken from headers, and that the response must link to the incident procedure: lock or step up the targeted accounts, block sources at the edge, and check for successful logins after a burst of failures.

## What to build next

Do exercise 2: the header-stripping proxy is the smallest change that makes every number in this chapter trustworthy, and the capstone's edge needs it anyway. Then read [[12 - Incident Response for Identity]], which uses these signals to decide what happened and these admin calls to contain it.

**Next:** [[12 - Incident Response for Identity]]
