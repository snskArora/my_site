#iam-ory #ory-stack #kratos

# Running and debugging Kratos

> [!abstract] What you will learn
> - The processes a Kratos deployment consists of: the server, the courier, the migration job and the cleanup job, and how each is started.
> - A complete Docker Compose deployment (PostgreSQL, migrations, Kratos, a mail catcher, Jaeger), started and exercised end to end.
> - How to read Kratos's JSON logs: request logs, redaction, flow and hook lines, and the trace ID that links a log line to a trace.
> - How to trace one registration through 62 spans with OpenTelemetry and see where the time goes.
> - What the official Helm chart (`ory/kratos` 0.65.0) renders, and three of its defaults that bite: secrets regenerated on every render, `optional` secret references, and a courier logging at `trace`.
> - Why one-time codes end up in Kratos's logs, at debug level always and at error level whenever mail delivery fails.

## The problem

So far Kratos has run as one binary on a laptop. In production it is several processes, a database, a mail server and a log pipeline, deployed by Compose or Kubernetes, and when a user says "I never got the code" or "I keep getting logged out" you have to find the answer in that system. This chapter deploys Kratos the two common ways, then follows one registration through every place that records it: the HTTP response, the mailbox, the logs, the trace and the courier's queue.

## The processes

| Process | Command (v26.2.0) | Runs | Notes |
|---|---|---|---|
| Server | `kratos serve -c kratos.yml` | Always | Public API (default 4433) and admin API (4434) in one process. `--watch-courier` also runs the courier inside it |
| Courier | `kratos courier watch -c kratos.yml` | When not using `--watch-courier` | Pulls queued messages from the database and sends them. Run exactly one in simple setups; the Helm chart runs it as a one-replica StatefulSet |
| Migrations | `kratos migrate sql up -e --yes -c kratos.yml` | Before every new version starts | A Compose one-shot service or a Kubernetes Job ([[12 - Kratos Persistence and Database Model]]) |
| Cleanup | `kratos cleanup sql -e --keep-last 6h -c kratos.yml` | On a schedule | Deletes expired flows and sessions, one batch per table per run |

Every process reads the same configuration ([[11 - Kratos Configuration Walkthrough]]) and connects to the same database. The courier talks to Kratos only through that database: the server inserts a row into `courier_messages`, the courier picks it up.

Health endpoints exist on both ports: `/health/alive` (the process is up) and `/health/ready` (it can reach the database). The admin port also serves `/version` (in the demo, `{"version":"v26.2.0"}`) and `/health/config` (the configuration hash).

## Seeing it, part 1: a Compose deployment

`demos/04-ory/01-14-running/compose/` runs five services (Kratos sends mail over SMTP, the Simple Mail Transfer Protocol, and traces over OTLP, the OpenTelemetry protocol):

```mermaid
flowchart LR
    C["curl as the client"] -->|"4433 published on 127.0.0.1:21130"| K["kratos<br>serve --watch-courier"]
    C -->|"4434 on 21131"| K
    M["kratos-migrate<br>migrate sql up"] --> P[("postgres 18.7")]
    K --> P
    K -->|"SMTP 1025"| MP["mailpit<br>UI and API on 21132"]
    K -->|"OTLP HTTP 4318"| J["jaeger 2.23.0<br>UI and API on 21133"]
```

`compose.yml`:

```yaml
name: u11-kratos

services:
  postgres:
    image: docker.io/library/postgres:18.7-alpine
    environment:
      POSTGRES_USER: kratos
      POSTGRES_PASSWORD: demo-only-password
      POSTGRES_DB: kratos
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "kratos"]
      interval: 2s
      retries: 30

  kratos-migrate:
    image: docker.io/oryd/kratos:v26.2.0
    command: migrate sql up -e --yes -c /etc/config/kratos/kratos.yml
    environment: &kratos-env
      DSN: postgres://kratos:demo-only-password@postgres:5432/kratos?sslmode=disable&max_conns=20&max_idle_conns=4
      SECRETS_COOKIE: demo-cookie-secret-0123456789abcdef
      SECRETS_CIPHER: demo-cipher-secret-0123456789abc
      COURIER_SMTP_CONNECTION_URI: smtp://mailpit:1025/?disable_starttls=true
      SQA_OPT_OUT: "true"
    volumes:
      - ./config:/etc/config/kratos:ro
    depends_on:
      postgres:
        condition: service_healthy

  kratos:
    image: docker.io/oryd/kratos:v26.2.0
    command: serve -c /etc/config/kratos/kratos.yml --watch-courier
    environment: *kratos-env
    volumes:
      - ./config:/etc/config/kratos:ro
    ports:
      - "127.0.0.1:21130:4433"
      - "127.0.0.1:21131:4434"
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:4434/health/ready"]
      interval: 2s
      retries: 30
    depends_on:
      kratos-migrate:
        condition: service_completed_successfully
      jaeger:
        condition: service_started

  mailpit:
    image: docker.io/axllent/mailpit:v1.33.1
    ports:
      - "127.0.0.1:21132:8025"

  jaeger:
    image: docker.io/jaegertracing/jaeger:2.23.0
    ports:
      - "127.0.0.1:21133:16686"
```

The points of the design:

- **Migrations gate the server.** `kratos` starts only after `kratos-migrate` exits successfully (`service_completed_successfully`), which in turn waits for a healthy database. Without this ordering Kratos starts first and loops on "Unable to determine network, retrying".
- **Secrets and URLs come from the environment**, the configuration file holds none. In real use they come from an `.env` file outside version control or a secret store; here they are visible demo values.
- **No `--dev`.** Cookies are `Secure` and bcrypt runs at cost 12, so the trace below shows realistic hashing time. The demo uses only API flows over plain HTTP, which do not need cookies.
- **The admin port is published only on `127.0.0.1`.** It has no authentication.

`config/kratos.yml` (the parts that differ from earlier chapters):

```yaml
serve:
  public:
    base_url: http://127.0.0.1:21130/
    request_log:
      disable_for_health: true
  admin:
    base_url: http://kratos:4434/
    request_log:
      disable_for_health: true

selfservice:
  flows:
    verification:
      enabled: true
      ui_url: http://127.0.0.1:21135/verification

courier:
  smtp:
    from_address: no-reply@auth.example.com

ciphers:
  algorithm: xchacha20-poly1305

log:
  level: debug
  format: json

tracing:
  provider: otel
  service_name: kratos
  providers:
    otlp:
      server_url: jaeger:4318
      insecure: true
      sampling:
        sampling_ratio: 1.0
```

`log.level: debug` is set on purpose, to show what debug logging contains.

`run.sh` brings the stack up, registers Asha through an API flow, reads the mail catcher's API, logs in, calls `whoami` twice, filters the Kratos logs, fetches the registration's trace from Jaeger's API by the trace ID found in the log, then stops the mail catcher and asks for a verification code. Its core, condensed (output formatting, the login step and the helper code are left out; `…` marks omitted parts):

```bash
docker compose up -d --wait
FLOW=$(curl -s $PUB/self-service/registration/api | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
curl -s -H 'Content-Type: application/json' \
  -d '{"method":"password","traits":{"email":"asha@example.com"},"password":"correct-horse-battery-staple"}' \
  "$PUB/self-service/registration?flow=$FLOW"
curl -s http://127.0.0.1:21132/api/v1/messages                      # mailpit
curl -s -H "X-Session-Token: $TOKEN" $PUB/sessions/whoami
curl -s -H "X-Session-Token: $TOKEN" -H "Cookie: ory_kratos_session=garbage" $PUB/sessions/whoami
docker compose logs --no-log-prefix kratos | python3 -c '…'         # pick the registration's log lines
curl -s "http://127.0.0.1:21133/api/v3/traces/$TRACE_ID"            # Jaeger API v3
docker compose stop mailpit
# … start a verification flow and submit {"method":"code","email":"asha@example.com"}
curl -s $ADM/admin/courier/messages
docker compose down -v
```

With Podman, export `DOCKER_HOST` pointing at Podman's socket (for example `unix:///run/user/1000/podman/podman.sock`) and the same `docker compose` commands work.

Output (images `oryd/kratos:v26.2.0`, `postgres:18.7-alpine`, `axllent/mailpit:v1.33.1`, `jaegertracing/jaeger:2.23.0`; Docker Compose v5.2.0 against rootless Podman 5.4.2's Docker-compatible API, captured 2026-11-29; two runs differed only in the trace ID, the span durations and the code inside the email):

```text
== 1. Start the stack
jaeger: running docker.io/jaegertracing/jaeger:2.23.0
kratos-migrate: exited docker.io/oryd/kratos:v26.2.0
kratos: running docker.io/oryd/kratos:v26.2.0
mailpit: running docker.io/axllent/mailpit:v1.33.1
postgres: running docker.io/library/postgres:18.7-alpine
kratos-migrate: Successfully applied 338 migrations
kratos version: {"version":"v26.2.0"}

== 2. Register, receive the verification email, log in
registration: HTTP 200
mailpit received: Use code <6-digit code> to verify your account -> asha@example.com
whoami with the session token: HTTP 200
whoami with the token and a broken session cookie: HTTP 500 - securecookie: base64 decode failed - caused by: illegal base64 data at input byte 4

== 3. What the logs say about the registration request
request log: POST /self-service/registration status 200 | query: Value is sensitive and has been redacted...
trace id in the log line: 09c2dac4daf8da86590fb6af2adc0251
courier debug line, message_subject contains a 6-digit code: True | level: debug
whoami request log, x-session-token header: Value is sensitive and has been redacted...

== 4. The same registration as a trace (Jaeger API v3)
62 spans; tree to depth 2:
  POST /self-service/registration
    sessions.ManagerHTTP.FetchFromRequest
      sessions.ManagerHTTP.extractToken
    persistence.sql.GetRegistrationFlow
      sql.conn.reset_session
      sql.conn.query
    sessions.ManagerHTTP.FetchFromRequest
      sessions.ManagerHTTP.extractToken
    selfservice.strategy.profile.Strategy.Register
    selfservice.strategy.password.Strategy.Register
      selfservice.strategy.password.Strategy.validateCredentials
      hash.Generate
    HookExecutor.PostRegistrationHook
      identity.Validator.Validate
      identity.Manager.Create
      sessions.ManagerHTTP.ActivateSession
      persistence.sql.UpsertSession
      selfservice.hook.Verifier.ExecutePostRegistrationPostPersistHook
      selfservice.hook.SessionIssuer.ExecutePostRegistrationPostPersistHook
request 226 ms; slowest spans: selfservice.strategy.password.Strategy.Register 178 ms, hash.Generate 178 ms, HookExecutor.PostRegistrationHook 45 ms
db.statement uses placeholders: True

== 5. Mail server down: what the courier logs and stores
verification code requested: HTTP 200
level=error msg='Unable to dial SMTP connection.' subject contains a 6-digit code: True
level=warning msg='Unable to dispatch message.' subject contains a 6-digit code: True
level=warning msg='Message was abandoned because it did not deliver after 6 attempts' subject contains a 6-digit code: True
admin API: status=sent      send_count=1 template=verification_code_valid subject=<redacted-unless-dev-mode>
admin API: status=abandoned send_count=6 template=verification_code_valid subject=<redacted-unless-dev-mode>
```

### Reading the output

**Block 1: start-up order worked.** The migration container exited after applying 338 migrations (the PostgreSQL count from [[12 - Kratos Persistence and Database Model]]), and only then did Kratos start. The official image reports `v26.2.0`, so the version warning seen with the locally built binary in earlier chapters is gone.

**Block 2: the happy path, and one odd failure.** Registration returned a session, the courier delivered the verification email to Mailpit within three seconds, and the session token worked. Then the same valid token sent together with an undecodable `ory_kratos_session` cookie produced a 500. `extractToken` prefers the `X-Session-Token` header, so the session was found, but `whoami` then calls `RefreshCookie`, which tries to decode any session cookie present and returns the decode error (`session/manager_http.go`). Alone, the same broken cookie gives 401. A native app inside a webview that has picked up a stale cookie from another deployment will see this.

**Block 3: logs.** Every request produces a "started handling request" line and a completion line with the status. The query string (which carries the flow ID), the `Cookie` header and the `X-Session-Token` header are replaced with "Value is sensitive and has been redacted. To see the value set config key "log.leak_sensitive_values = true" …". Every line written while handling a traced request carries `otel.trace_id` and `otel.span_id`, which is how you jump from a log line to the trace. Between them are lines from the flow itself, including each hook as it runs (`executor: *hook.Verifier`, then `*hook.SessionIssuer`), the verification code being created ("Sending out verification email with verification code", with the email address redacted), and the `two_step_registration` warning explained in [[11 - Kratos Configuration Walkthrough]].

The courier's success line at debug level is the exception to the redaction: it logs `message_subject` in full, and the subject of a verification email is "Use code 123456 to verify your account". The demo checks only that a six-digit number is present, but the real log line contains the code.

**Block 4: the trace.** One registration is 62 spans. The tree shows Kratos's own structure: load the flow, run the profile and password strategies, then the post-registration hooks, which create the identity (in one transaction, with its addresses and credentials), upsert the session, create the verification flow and code and queue the email. Out of 226 ms, `hash.Generate` (bcrypt at cost 12) took 178 ms. Most "registration is slow" investigations end here. The SQL spans carry `db.statement`, and the demo checked that every statement uses `$1`-style placeholders, so traces hold the SQL shape but not the values.

**Block 5: when mail fails.** With Mailpit stopped, the API still answered 200: the email was only queued. The courier then tried and failed six times (one attempt plus `courier.message_retries` 5) and marked the message `abandoned`. Each failure logged `message_subject`, and the first one at **error** level ("Unable to dial SMTP connection.", `courier/smtp_channel.go`). Error lines are kept at every log level, so a production Kratos at the default `info` level writes one-time codes into its logs whenever the mail server is unreachable. The admin API (`GET /admin/courier/messages`) shows the status and attempt count and, outside `--dev`, redacts the subject (`courier/handler.go`).

> [!danger] Production-critical: one-time codes leak into Kratos logs
> In v26.2.0 the courier logs `message_subject` on success at debug level (`courier_dispatcher.go`, `smtp_channel.go`) and on delivery failure at error and warning level. The built-in subjects for verification, recovery, login and registration codes include the code (for example "Use code {{ .RecoveryCode }} to recover access to your account", `courier/template/courier/builtin/templates/recovery_code/valid/email.subject.gotmpl`). Anyone who can read the logs while a code is valid can verify an address or recover an account. Keep the courier at `info` or above, treat Kratos logs as secrets, drop or mask the `message_subject` field in your log pipeline, or override the subject templates so they do not contain the code ([[06 - Recovery and Verification]]).

Combined with the CSRF (cross-site request forgery) failure log line that contains session cookies ([[06 - CSRF]]), the lesson is that Kratos's log redaction covers headers and selected fields, not everything sensitive.

## Seeing it, part 2: the Helm chart, rendered

`demos/04-ory/01-14-running/helm/` renders Ory's chart without installing it. It downloads `kratos-0.65.0.tgz` from Ory's chart repository (`https://k8s.ory.sh/helm/charts`, which in 2026-11 redirects to `k8s.ory.com`) and verifies its SHA-256, renders it with `helm template`, inspects the result, and finally runs `kubectl apply --dry-run=server` against a throwaway k3s API server in a container, so the Kubernetes API validates every object without anything being created.

> [!warning] Trap: pin the kubeconfig in scripts
> The script exports `KUBECONFIG` to its own throwaway file before the first `kubectl` call. On a machine whose default context is a real cluster (the author's points at the homelab), a dry-run script without that line would talk to production.

`values.yaml` (abridged; the identity schema is inline in the file):

```yaml
kratos:
  automigration:
    enabled: true
    type: job
  config:
    dsn: postgres://kratos:CHANGE-ME@kratos-db-rw.auth.svc:5432/kratos?sslmode=require
    serve:
      public:
        base_url: https://auth.example.com/
      admin:
        base_url: http://kratos-admin.auth.svc/
    identity:
      default_schema_id: person
      schemas:
        - id: person
          url: file:///etc/config/person.schema.json
    selfservice:
      default_browser_return_url: https://app.example.com/
      allowed_return_urls:
        - https://app.example.com/
      flows:
        login:
          ui_url: https://app.example.com/login
        registration:
          ui_url: https://app.example.com/registration
        error:
          ui_url: https://app.example.com/error
    courier:
      smtp:
        connection_uri: smtps://kratos:CHANGE-ME@smtp.example.com:465/
cleanup:
  enabled: true
```

`values-existing-secret.yaml`:

```yaml
secret:
  enabled: false
  nameOverride: kratos-secrets
```

Output (Helm v4.2.3, chart `kratos` 0.65.0 with `appVersion` v26.2.0, kubectl client 1.37 against k3s v1.35.10+k3s1, captured 2026-11-29; two runs differed only in the random secret hashes in block 2, which is the point of that block):

```text
chart kratos-0.65.0.tgz: sha256 verified
throwaway API server: https://127.0.0.1:21140, v1.35.10+k3s1

== 1. What helm template renders from values.yaml
  ServiceAccount  kratos                   
  ConfigMap       kratos-config            
  Service         kratos-admin             
  Service         kratos-public            
  Service         kratos-courier           
  Deployment      kratos                   
  StatefulSet     kratos-courier           
  CronJob         kratos-cleanup           
  ServiceAccount  kratos-cleanup           hook: pre-install, pre-upgrade
  ServiceAccount  kratos-job               hook: pre-install, pre-upgrade
  Secret          kratos                   hook: pre-install, pre-upgrade
  ConfigMap       kratos-migrate           hook: pre-install, pre-upgrade
  Job             kratos-automigrate       hook: pre-install, pre-upgrade
migration job args: ['migrate', 'sql', '-e', '--yes', '--config', '/etc/config/kratos.yaml']
deployment args:    ['serve', 'all', '--config', '/etc/config/kratos.yaml']
courier args:       ['courier', 'watch', '--config', '/etc/config/kratos.yaml', '--expose-metrics-port', '4434'] LOG_LEVEL=trace LOG_FORMAT=json
cleanup cronjob:    '0 */1 * * *' ['cleanup', 'sql', '--database.cleanup.batch_size', '100', '--database.cleanup.sleep.tables', '1m0s', '--keep-last', '6h', '--config', '/etc/config/kratos.yaml']

== 2. No secrets in values: every render invents new ones
tmp.r1.json Deployment checksum/kratos-secrets: 0b62b12746804707
tmp.r1.json StatefulSet checksum/kratos-secrets: 40eb9c0083bc724a
tmp.r1.json Secret secretsCookie sha256: fcbee20112c891c6
tmp.r2.json Deployment checksum/kratos-secrets: 2d48450fd24c0835
tmp.r2.json StatefulSet checksum/kratos-secrets: a19c7a654d0e2119
tmp.r2.json Secret secretsCookie sha256: 6c7e72d80cc548bf
Secret annotations: {'helm.sh/hook': 'pre-install, pre-upgrade', 'helm.sh/hook-delete-policy': 'before-hook-creation', 'helm.sh/hook-weight': '0', 'helm.sh/resource-policy': 'keep'}

== 3. With an existing Secret (values-existing-secret.yaml)
Secret objects rendered: 0
  env DSN <- secret kratos-secrets/dsn
  env SECRETS_DEFAULT <- secret kratos-secrets/secretsDefault
  env SECRETS_COOKIE <- secret kratos-secrets/secretsCookie
  env SECRETS_CIPHER <- secret kratos-secrets/secretsCipher
  env COURIER_SMTP_CONNECTION_URI <- secret kratos-secrets/smtpConnectionURI
two renders are identical: yes

== 4. Server-side dry run of that render
  serviceaccount/kratos created (server dry run)
  configmap/kratos-config created (server dry run)
  service/kratos-admin created (server dry run)
  service/kratos-public created (server dry run)
  service/kratos-courier created (server dry run)
  deployment.apps/kratos created (server dry run)
  statefulset.apps/kratos-courier created (server dry run)
  cronjob.batch/kratos-cleanup created (server dry run)
  serviceaccount/kratos-cleanup created (server dry run)
  serviceaccount/kratos-job created (server dry run)
  configmap/kratos-migrate created (server dry run)
  job.batch/kratos-automigrate created (server dry run)
```

### Reading the output

**Block 1: the shape.** The chart splits Kratos the same way as the process table: a Deployment for the server, a one-replica StatefulSet for the courier (`courier.enabled` defaults to `true`), a migration Job and a cleanup CronJob (enabled in these values). The Secret, the migration ConfigMap, the migration Job and their service accounts are Helm **hooks** that run `pre-install, pre-upgrade`, so migrations finish before the new Deployment rolls. The Deployment runs `serve all`; v26.2.0's `serve` has no subcommands and the extra word is ignored (the server starts normally with it, checked while writing). The migration Job uses the deprecated `migrate sql` spelling, which works and prints a warning ([[12 - Kratos Persistence and Database Model]]).

The courier StatefulSet sets `LOG_LEVEL=trace` from the chart default `statefulSet.log.level: trace`, whatever `log.level` says in your Kratos configuration, because environment variables win ([[11 - Kratos Configuration Walkthrough]]). Combined with block 5 of the Compose demo, **the chart's default courier logs every one-time code it sends**. Set `statefulSet.log.level: info` (or higher) in your values.

The cleanup CronJob runs hourly with batch size 100, a one-minute pause between tables and `--keep-last 6h`: at most 2,400 rows per table per day ([[12 - Kratos Persistence and Database Model]]).

**Block 2: random secrets.** With no `kratos.config.secrets` in the values, the chart fills `secretsDefault`, `secretsCookie` and `secretsCipher` with `randAlphaNum 32` (`templates/secrets.yaml`). Two renders of the same values produced different cookie secrets. Within one render, the Deployment's and the StatefulSet's `checksum/kratos-secrets` annotations differ from each other, because each template re-evaluates the random function. The Secret is a `pre-upgrade` hook with `before-hook-creation` delete policy, so every `helm upgrade` deletes it and creates a new one with new random values; `resource-policy: keep` only protects it from `helm uninstall`. The checksum annotations change on every render too, so the pods roll. Every upgrade therefore logs every user out, and invalidates in-flight recovery and verification codes, exactly as block 5 of [[11 - Kratos Configuration Walkthrough]] showed for a changed `secrets.cookie`. With GitOps tools that render templates on every reconcile, it can happen without anyone running an upgrade.

> [!danger] Production-critical: always provide Kratos's secrets to the chart
> Either put them in `kratos.config.secrets` (then they are in your values, so encrypt the values file) or, better, create the Secret yourself and set `secret.enabled: false` with `secret.nameOverride` (block 3). Never rely on the generated ones.

**Block 3: an existing Secret.** With `secret.enabled: false` no Secret is rendered, the pods read `DSN`, `SECRETS_DEFAULT`, `SECRETS_COOKIE`, `SECRETS_CIPHER` and `COURIER_SMTP_CONNECTION_URI` from `kratos-secrets`, and two renders are byte-identical. Your Secret must use exactly those key names (`dsn`, `secretsDefault`, `secretsCookie`, `secretsCipher`, `smtpConnectionURI`). Two traps in the template (`templates/deployment-kratos.yaml`):
- The three secret references are marked `optional: true`. If your Secret lacks `secretsCookie`, the pod starts anyway, without cookie secrets, and Kratos falls back to a random key per pod.
- `COURIER_SMTP_CONNECTION_URI` is wired only if `kratos.config.courier.smtp.connection_uri` is non-empty in the values, so keep a placeholder there even though the real value comes from the Secret.

**Block 4: the API server accepted every object.** A server-side dry run validates against the real Kubernetes schemas and admission, which is stronger than `helm lint`. It does not prove Kratos will start; the configuration is only validated when Kratos reads it.

## Tracing a flow end to end

When a user reports a problem with a flow, work outward from the flow ID:

```mermaid
flowchart LR
    U["User report:<br>time, email,<br>screenshot with flow ID"] --> L["Kratos logs:<br>request lines for that path,<br>flow ID, error ID"]
    L --> T["otel.trace_id<br>in the log line"]
    T --> J["Trace in Jaeger:<br>which span failed or was slow"]
    L --> C["Courier lines and<br>GET /admin/courier/messages:<br>was the email sent?"]
    L --> D["Database, read-only:<br>flow and session rows"]
```

1. **Get the flow ID** from the URL the user saw (`?flow=…`) or from your UI's logs. Kratos's own request logs redact the query string, so the flow ID is easier to find in the UI's logs than in Kratos's ([[13 - Building a Frontend for Kratos]] logs it).
2. **Find the request lines** around the reported time by path and status. A 4xx with an error ID (`security_csrf_violation`, `self_service_flow_expired`) usually explains itself ([[07 - Identity Errors and Status Codes]]).
3. **Follow `otel.trace_id`** into the tracing backend to see which step failed or took long: hashing, a hook calling your web hook, the database.
4. **For missing emails**, check the courier lines and `GET /admin/courier/messages` for `queued`, `abandoned` or `sent`, then the mail server's own logs.
5. **For sessions**, use the admin API (`GET /admin/identities/{id}/sessions`) rather than the database.

Request logging, redaction and trace propagation behave the same in Hydra; [[06 - Reading Ory Logs and Errors]] and [[11 - Observability for Identity]] cover both services together.

## How it looks in Ory

- **Hydra** has the same deployment shape (server, migration job, `janitor` instead of `cleanup`) and its own chart in the same repository, version 0.65.0 ([[10 - Hydra Configuration, Database and Deployment]]).
- **Ory Network** runs all of these processes for you and gives you its own logs and webhooks for courier events; you do not see Kratos's raw logs there.
- The chart's `watcher` option (`oryd/k8s-toolbox`, which rolls the Deployment and StatefulSet when a mounted file it watches changes, `files/watch.sh`) is disabled by default in 0.65.0 and is not used here.

## In the homelab

The homelab ships every container's logs to VictoriaLogs: Fluent Bit tails `/var/log/containers/*.log` on every node and posts them to `victoria-logs.monitoring.svc.cluster.local` (`apps/homelab/monitoring/fluent-bit.yaml`), and the VictoriaLogs UI is served at `logs.lab.sanskararora.in` (`apps/homelab/monitoring/victoria-logs.yaml`) on the LAN without a login. If Kratos ran there today, its courier lines (codes), CSRF-failure lines (session cookies) and everything else it logs would be readable by anyone on the LAN.

Before Kratos goes live in the capstone, that suggests two things, both decisions for the user:

| Option | Pros | Cons |
|---|---|---|
| Put the login wall in front of VictoriaLogs and vmui first ([[08 - Login Wall for vmui and VictoriaLogs]]) | Fixes the exposure for every app's logs | Chicken and egg: the wall depends on Kratos, so there is a window where Kratos runs before the wall exists |
| Filter Kratos's sensitive fields in Fluent Bit (drop or mask `message_subject`, `received_cookies`) | Protects even before the wall | Field names can change between Kratos versions; another filter to maintain |
| Both | Defence in depth | Most work |

Also, when the capstone deploys the chart with Flux ([[06 - Deploying Kratos and Hydra with Flux]]): provide the Secret yourself, set `statefulSet.log.level`, and size the cleanup CronJob. Nothing has been changed in the homelab.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Kratos never ready; logs repeat "Unable to determine network, retrying" | Migrations did not run; the Compose dependency or Helm hook is missing or failed |
| Everyone logged out after every `helm upgrade` | Chart-generated random secrets, regenerated by the `pre-upgrade` hook |
| Some pods log users out, others not | Secret key missing and referenced `optional: true`, or replicas with different secrets |
| Emails never arrive, API returned 200 | Courier not running (no `--watch-courier`, no courier StatefulSet), or SMTP unreachable; check `GET /admin/courier/messages` for `queued` or `abandoned` |
| One-time codes visible in the log store | Courier at `debug` or `trace` (the chart's default), or SMTP failures at any level |
| `whoami` returns 500 "securecookie: base64 decode failed" for a valid token | A stale or foreign `ory_kratos_session` cookie sent alongside `X-Session-Token` |
| Registration or login takes ~200 ms or more | Password hashing (bcrypt cost 12 or argon2), visible as `hash.Generate` in the trace; expected |
| No traces in Jaeger | `tracing.provider` unset, wrong `server_url`, or `insecure: true` missing for a plain-HTTP collector |
| Pods restart on every Flux reconcile | Random secret checksums change on every render |

## Debugging

- **Start with the status of each process**: `docker compose ps -a` (is `kratos-migrate` `exited` with code 0?) or `kubectl get jobs,pods` (did the migration hook complete?).
- **Read Kratos's own logs as JSON.** `docker compose logs --no-log-prefix kratos | jq 'select(.http_request.path=="/self-service/registration")'` selects one endpoint; add `.otel.trace_id` to jump to the trace.
- **Turn on `log.leak_sensitive_values` only on a disposable local stack**, never in shared environments; the redaction is there for a reason.
- **Use the courier admin API** for "I never got the email": status and `send_count` per message.
- **Use traces for "slow"**: the slowest span almost always names the cause.
- **Compare configuration across pods** with `GET /health/config` on each admin port ([[11 - Kratos Configuration Walkthrough]]).
- **Validate manifests against a real API server**, as in Helm block 4, before they reach a real cluster, and pin `KUBECONFIG` in every script.

## When to use which deployment

| Situation | Choice |
|---|---|
| A laptop experiment | The binary with `dsn: memory` and `--dev` |
| A single small server | Compose like this chapter's, with a real certificate in front, secrets in an `.env` file outside Git, and `--watch-courier` |
| Kubernetes | The Helm chart with your own Secret, `statefulSet.log.level` set, cleanup sized to traffic, and migrations as the chart's hook Job |
| GitOps (Flux, Argo CD) | As Kubernetes, and never chart-generated secrets |
| Need for traces | `tracing.provider: otel` to an OpenTelemetry collector or Jaeger, sampling ratio below 1.0 in busy production |

## Key takeaways

- A Kratos deployment is a server, a courier, a migration job and a cleanup job, all sharing one configuration and one database; the courier talks to the server only through the database.
- Gate the server on migrations (Compose `service_completed_successfully`, Helm `pre-install, pre-upgrade` hook).
- Kratos's JSON logs redact cookies, session tokens and query strings and carry `otel.trace_id` for jumping to traces, but the courier logs email subjects, which contain one-time codes, at debug level and on every delivery failure.
- One registration is 62 spans; bcrypt hashing dominates its latency.
- The Helm chart 0.65.0 regenerates random secrets on every render and upgrade unless you provide them, references secret keys as `optional`, and runs the courier at `trace`.
- Validate rendered manifests with a server-side dry run against a throwaway API server, never against whatever cluster your default context points at.

## Common misconceptions

- **"Kratos redacts everything sensitive in logs."** It redacts headers and some fields; courier subjects and CSRF-failure cookies are not redacted.
- **"`helm template` output is stable."** Not with generated secrets.
- **"`resource-policy: keep` keeps the Secret across upgrades."** It only prevents deletion on uninstall; the hook recreates it on every upgrade.
- **"A 200 from the verification endpoint means the email was sent."** It means the message was queued.
- **"Tracing exposes user data."** Kratos's SQL spans use placeholders; but span attributes include identity IDs, so treat traces as internal data too.
- **"The courier uses the same log level as Kratos."** In the chart it has its own, defaulting to `trace`.

## Self-check questions

1. Why does the Compose file make `kratos` depend on `kratos-migrate` with `service_completed_successfully`, and what happens without it?
2. In Compose block 5, the API returned 200 but no email arrived. Where would you look to confirm what happened, and what did it say?
3. Which log lines in the demo contained a one-time code, at which levels, and why does that matter even at the default `info` level?
4. What took most of the 226 ms registration, and how did you find out?
5. Explain why every `helm upgrade` of the chart with default secret values logs all users out.
6. Your existing Secret is missing `secretsCookie`. What does the chart do, and what does Kratos do?
7. Why does the Helm demo set `KUBECONFIG` before calling `kubectl`?

> [!success]- Answers
> 1. So the server starts only after migrations have finished; otherwise Kratos starts against an empty or outdated schema and loops on "Unable to determine network, retrying" or fails on missing columns.
> 2. `GET /admin/courier/messages` (status `abandoned`, `send_count` 6) and the courier's log lines ("Unable to dial SMTP connection." at error, then warnings ending with "Message was abandoned because it did not deliver after 6 attempts").
> 3. The courier's debug success line, and on failure one error line and two warning lines, all with `message_subject` containing the verification code. Error and warning lines are written at the default `info` level, so any SMTP outage puts valid codes into the logs.
> 4. Password hashing: `hash.Generate` took about 178 ms of 226 ms, found by fetching the request's trace from Jaeger using the `otel.trace_id` in its log line.
> 5. Without secrets in the values, `templates/secrets.yaml` fills them with `randAlphaNum 32` on each render, and the Secret is a `pre-upgrade` hook with `before-hook-creation`, so each upgrade replaces it with new random values; the checksum annotations change too, so pods restart with keys that cannot decrypt existing cookies.
> 6. The chart's reference is `optional: true`, so the pod starts without `SECRETS_COOKIE`; Kratos then falls back to `secrets.default` or, if that is also empty, a random key per process, and users are logged out on restarts and between pods.
> 7. So that every `kubectl` call goes to the throwaway k3s API server and never to the machine's default context, which may be a real cluster.

## Exercises

1. Add the reference UI or the Go UI from [[13 - Building a Frontend for Kratos]] to the Compose file and repeat the registration through a browser. Find the browser flow's trace.
2. Override the verification code email subject with a template that does not contain the code, rerun Compose block 5, and confirm the logs no longer contain a six-digit number.
3. Set `statefulSet.log.level: info` and `kratos.config.secrets` in the Helm values, render twice, and show that the output is stable and the courier's `LOG_LEVEL` changed.
4. Change `hashers.bcrypt.cost` to 13 in the Compose config and compare the `hash.Generate` span. Then switch to `argon2` with the defaults and compare again.
5. Write a Fluent Bit filter (or a `jq` one-liner over `docker compose logs`) that masks `message_subject` and `received_cookies`, and test it against this chapter's logs.

## What changed in your mental model?

Before: running Kratos means running `kratos serve`, and debugging means reading its log. After: it is four processes coordinated through a database, deployed with an ordering that matters; logs, traces, the courier queue and the mail server each hold part of the story, joined by flow IDs and trace IDs; and the convenient defaults (generated secrets, verbose courier logging) are exactly the ones that cause outages and leaks.

## Can you explain this to a teammate?

A teammate says users "keep getting logged out after deploys" and "the codes in the logs are fine because logs are internal". Using Helm block 2 and Compose block 5, explain in two minutes why both statements describe real problems and what to change in the values file.

## Red-team this design

> Kratos is deployed with the Helm chart using its defaults for secrets and the courier. Logs from all pods go to a shared log store that every engineer and two contractors can search. The admin Service is exposed through the ingress at `auth.example.com/admin` "for the support dashboard", protected by nothing. Traces are sampled at 100% and kept for a year. SMTP credentials are in the values file in Git.

What can go wrong?

> [!success]- Discussion
> - **Generated secrets:** every upgrade or re-render logs all users out and invalidates codes; pods may disagree.
> - **Courier at `trace` plus a shared log store:** anyone who can search logs can read live verification, recovery and login codes, and take over accounts during the code's lifetime. SMTP outages do the same even at `info`.
> - **Public admin API:** unauthenticated identity management, including exporting credentials and deleting users ([[10 - Admin APIs and Identity Management]]). Keep it on a private network and put any support tool behind its own authentication.
> - **100% traces kept a year:** identity IDs and request metadata for every login retained far longer than needed; sample and expire.
> - **SMTP credentials in Git:** anyone with repository access can send mail as your domain, including convincing phishing. Move them to the Secret.

## Common interview and system-design question

*"How would you deploy and operate a self-hosted identity service on Kubernetes?"* A strong answer separates the long-running server from the message worker, runs schema migrations as a gated pre-upgrade job with a backup, schedules cleanup sized to traffic, supplies secrets from a secret store with explicit rotation, keeps the admin API private, exports structured logs and traces with correlation IDs, and treats logs as sensitive (codes, tokens and cookies leak into them more easily than people think). Strong candidates mention validating manifests against a real API server and the danger of chart-generated secrets under GitOps.

## What to build next

Run [[Lab 07 - Kratos End to End]] on the Compose stack from this chapter, with tracing on. Then move to Hydra: [[01 - What Hydra Is]] starts the next sub-module, and [[09 - Hydra and Kratos Together]] reuses this deployment with Hydra added.

**Next:** [[01 - What Hydra Is]]
