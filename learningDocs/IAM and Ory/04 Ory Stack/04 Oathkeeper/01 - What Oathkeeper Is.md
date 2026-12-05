#iam-ory #ory-stack #oathkeeper

# What Oathkeeper is

> [!abstract] What you will learn
> - What an identity and access proxy is, and which job Oathkeeper does that Kratos, Hydra and Keto do not.
> - The request pipeline every request goes through: match a rule, authenticate, authorize, mutate, then forward or handle the error.
> - Proxy mode (Oathkeeper forwards the request) versus decision mode (another proxy asks Oathkeeper "allow or deny?"), and when each fits.
> - The two listeners, their default ports, and why the API port must never be reachable from the internet.
> - A live run of Oathkeeper v26.2.0 in front of Kratos v26.2.0, in both modes, including what reaches the upstream and what happens when Mallory goes around the proxy.
> - The trust assumption that makes the whole design work, and how it fails.

## The problem

Kratos knows who is logged in ([[01 - What Kratos Is]]). Hydra issues OAuth tokens ([[01 - What Hydra Is]]). Keto answers "may this subject do this to that object?" ([[05 - Check, Expand, List and Graph Traversal]]). None of them stands in front of your applications and turns requests away. Every service would have to call Kratos, parse cookies or validate tokens, call Keto, and get all of it right in every language your team writes.

An **identity and access proxy** (sometimes called an identity-aware proxy, IAP) moves that work to the edge. It sits between clients and your services, checks the credential on every request, asks an authorizer, and only then forwards the request, adding headers that tell the service who the caller is. Google's BeyondCorp papers popularised the idea under the name "zero trust": decide on every request, based on identity, instead of trusting whatever is inside the network.

Ory Oathkeeper is Ory's identity and access proxy. Its documentation describes the role in two sentences: "It can be the Policy Enforcement Point in your cloud architecture, i.e. a reverse proxy in front of your upstream API or web server that rejects unauthorized requests and forwards authorized ones to your server. If you want to use another API Gateway (Kong, Nginx, Envoy, AWS API Gateway, ...), Oathkeeper can also plug into that and act as its Policy Decision Point" ([Oathkeeper introduction](https://www.ory.com/docs/oathkeeper), read 2026-11-29). A **policy enforcement point** (PEP) is the component that blocks or lets through; a **policy decision point** (PDP) is the component that decides. Oathkeeper can be either.

Oathkeeper is open source under the Apache 2.0 licence (`LICENSE` in the repository at `v26.2.0`), stateless (no database), and configured with a YAML file plus a set of **access rules**.

## What Oathkeeper does and does not do

| It does | It does not |
|---|---|
| Match each request to exactly one access rule | Store users, passwords or sessions (Kratos does) |
| Run authenticators: check a Kratos session, a JWT (JSON Web Token), an OAuth token through introspection, or let the request through anonymously | Issue OAuth tokens or run login pages (Hydra and Kratos do) |
| Run one authorizer: allow, deny, or ask a remote service such as Keto | Model permissions (Keto does) |
| Run mutators: add headers or cookies, or mint a short-lived JWT for the upstream | Terminate TLS for you in most deployments, load-balance, rate-limit or route by weight (your ingress or gateway does) |
| Forward allowed requests to an upstream URL, or answer "allow" or "deny" to another proxy | Protect a service that can be reached without going through it |

The last row is the one that matters most and is easiest to forget. It gets its own section below.

## The pipeline

Every request goes through the same five steps. The code is `proxy/request_handler.go` (`HandleRequest`) for steps 2 to 4 and `proxy/proxy.go` (`Rewrite`, `RoundTrip`) or `api/decision.go` (`DecisionHandler`) for the rest.

```mermaid
flowchart LR
    R["Request"] --> M{"Match exactly one rule"}
    M -->|"none"| E404["404 no rule"]
    M -->|"more than one"| E500["500 ambiguous"]
    M -->|"one"| AN["Authenticators, in order, until one is responsible"]
    AN -->|"fails"| EH["Error handler: JSON, redirect or WWW-Authenticate"]
    AN --> AZ["One authorizer"]
    AZ -->|"denies"| EH
    AZ --> MU["Mutators, all must succeed"]
    MU --> OUT["Proxy mode: forward to upstream. Decision mode: reply 200 with headers"]
```

1. **Match.** Oathkeeper builds `scheme://host/path` from the request and compares it, together with the HTTP method, against every rule. Exactly one rule must match. Zero matches is `404`; more than one is a `500` "Expected exactly one rule but found multiple rules" (`rule/repository_memory.go`, `Match`).
2. **Authenticate.** The rule lists authenticators. Oathkeeper tries them in order. An authenticator that finds no credential of its kind says "not responsible" and the next one runs; the first that succeeds sets the **subject** (who the caller is) and **extra** (any other facts, such as the whole Kratos session). An authenticator that finds a credential and rejects it stops the chain.
3. **Authorize.** One authorizer per rule: `allow`, `deny`, or a remote call (`remote`, `remote_json`) to a policy service such as Keto.
4. **Mutate.** Every mutator in the list runs and must succeed. Mutators add headers (`X-User-Id`), cookies, or a fresh JWT signed by Oathkeeper.
5. **Forward or answer.** In proxy mode, Oathkeeper forwards the mutated request to the rule's upstream URL. In decision mode, it replies `200` with the mutated headers and forwards nothing. On any error, the rule's error handlers (or the global fallback) shape the response.

[[02 - Oathkeeper Rules]] covers every handler; this chapter is about the shape of the system.

## Two listeners, two modes

Oathkeeper runs two HTTP servers (defaults from `spec/config.schema.json` at `v26.2.0`):

| Listener | Default port | Serves | Who may reach it |
|---|---|---|---|
| Proxy | `4455` (`serve.proxy.port`) | Every path: the pipeline, then forwarding to an upstream | Clients, through your ingress |
| API | `4456` (`serve.api.port`) | `/decisions/...` (decision mode), `/rules` (read the loaded rules), `/.well-known/jwks.json` (Oathkeeper's public signing keys), `/health/alive`, `/health/ready` | Only your gateway and your own services |

A third listener serves Prometheus metrics on `9000` by default (`serve.prometheus.port`).

### Proxy mode

Clients talk to Oathkeeper's proxy port; Oathkeeper talks to the upstream. This is the simplest deployment: one container in front of one or more services, no other gateway needed.

```mermaid
sequenceDiagram
    participant B as Browser
    participant O as Oathkeeper proxy (4455)
    participant K as Kratos public API
    participant U as Upstream app
    B->>O: GET /app/profile (Cookie: ory_kratos_session=...)
    O->>K: GET /sessions/whoami (Cookie forwarded)
    K-->>O: 200 session JSON
    O->>U: GET /app/profile + X-User-Id + X-User-Email
    U-->>O: 200 page
    O-->>B: 200 page
```

### Decision mode

Your existing gateway (Envoy, Envoy Gateway, Nginx, Traefik, Emissary) keeps routing traffic. For each request it first asks Oathkeeper's API port, sending the original method, host and path. Oathkeeper runs the same pipeline and answers `200` with headers to add, or `401`, `403` or a redirect. The gateway then forwards or rejects. [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] wires this up with Envoy.

```mermaid
sequenceDiagram
    participant B as Browser
    participant G as Gateway (Envoy)
    participant O as Oathkeeper API (4456)
    participant K as Kratos public API
    participant U as Upstream app
    B->>G: GET /app/profile (Cookie)
    G->>O: GET /decisions/app/profile (Host, Cookie)
    O->>K: GET /sessions/whoami
    K-->>O: 200 session JSON
    O-->>G: 200 + X-User-Id + X-User-Email
    G->>U: GET /app/profile + X-User-Id + X-User-Email
    U-->>G: 200
    G-->>B: 200
```

How decision mode learns the original request, from `api/decision.go` (`DecisionHandler.ServeHTTP`):

| Part of the URL Oathkeeper matches | Taken from | Fallback |
|---|---|---|
| Method | `X-Forwarded-Method` | The method of the request to `/decisions` |
| Scheme | `X-Forwarded-Proto` | `https` if the connection to Oathkeeper is TLS, else `http` |
| Host | `X-Forwarded-Host` | The `Host` header |
| Path | `X-Forwarded-Uri` (query part dropped) | Everything after `/decisions` |

> [!danger] Production-critical
> Decision mode believes these four headers from **anyone** who can reach the API port. There is no "trusted proxy" setting for `/decisions`. A client that can reach port 4456 can ask about any URL and read the headers Oathkeeper would inject. Keep the API port on an internal network, reachable only from the gateway, and make sure the gateway does not pass client-supplied `X-Forwarded-*` headers through to it. [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] shows the bypass when a gateway does.

The proxy port behaves differently: `Rewrite` in `proxy/proxy.go` deletes every incoming `X-Forwarded-*` and `Forwarded` header unless `serve.proxy.trust_forwarded_headers` is `true` (default `false`).

## Seeing it: one rule set, both modes

The demo runs Kratos v26.2.0 (password login, in-memory database), Oathkeeper v26.2.0 in a container, and a small Go upstream that prints what it receives. Two rules:

- `public`: `GET http://127.0.0.1:21503/public/<**>`, `anonymous` authenticator (subject `guest`), `allow`, header mutator.
- `app`: `GET|POST http://127.0.0.1:21503/app/<**>`, `cookie_session` against Kratos, `allow`, header mutator adding the identity ID and email, and a `redirect` error handler for browsers.

Files: `demos/04-ory/04-01-proxy-vs-decision/` (`run.sh`, `oathkeeper.yml`, `rules.yml`, `kratos.yml`, `upstream/main.go`). The containers run with host networking and bind only `127.0.0.1`; set `DOCKER=podman` to use Podman.

`oathkeeper.yml`:

```yaml
serve:
  proxy:
    host: 127.0.0.1
    port: 21503
  api:
    host: 127.0.0.1
    port: 21504
  prometheus:
    host: 127.0.0.1
    port: 21505
access_rules:
  matching_strategy: glob
  repositories:
    - file:///config/rules.yml
authenticators:
  anonymous:
    enabled: true
    config:
      subject: guest
  cookie_session:
    enabled: true
    config:
      check_session_url: http://127.0.0.1:21500/sessions/whoami
      preserve_path: true
      force_method: GET
      only: [ory_kratos_session]
      subject_from: identity.id
      extra_from: "@this"
authorizers:
  allow:
    enabled: true
mutators:
  noop:
    enabled: true
  header:
    enabled: true
    config:
      headers:
        X-User-Id: "{{ print .Subject }}"
errors:
  fallback: [json]
  handlers:
    json:
      enabled: true
      config:
        verbose: true
    redirect:
      enabled: true
      config:
        to: http://127.0.0.1:21500/self-service/login/browser
        return_to_query_param: return_to
        when:
          - error: [unauthorized]
            request:
              header:
                accept: [text/html]
log:
  level: info
  format: json
```

`rules.yml`:

```yaml
- id: public
  match:
    url: http://127.0.0.1:21503/public/<**>
    methods: [GET]
  authenticators:
    - handler: anonymous
  authorizer:
    handler: allow
  mutators:
    - handler: header
  upstream:
    url: http://127.0.0.1:21502
- id: app
  match:
    url: http://127.0.0.1:21503/app/<**>
    methods: [GET, POST]
  authenticators:
    - handler: cookie_session
  authorizer:
    handler: allow
  mutators:
    - handler: header
      config:
        headers:
          X-User-Id: "{{ print .Subject }}"
          X-User-Email: "{{ print .Extra.identity.traits.email }}"
  errors:
    - handler: redirect
  upstream:
    url: http://127.0.0.1:21502
```

The `cookie_session` settings `preserve_path`, `force_method`, `subject_from` and `extra_from` are all needed for Kratos; each is a trap explained in [[02 - Oathkeeper Rules]].

`run.sh` (the part that matters; the full script also builds the upstream, starts everything and cleans up):

```bash
echo "== 1. Proxy mode, public route, no credentials (anonymous authenticator)"
show $P/public/hello
echo "== 2. Proxy mode, protected route, no cookie, API client (Accept: application/json)"
show -H 'Accept: application/json' $P/app/profile
echo "== 3. Same request from a browser (Accept: text/html)"
show -H 'Accept: text/html' $P/app/profile
echo "== 4. Asha signs in through a Kratos browser login flow"
# GET /self-service/login/browser, then POST the password and csrf_token (see the full script)
echo "== 5. Proxy mode, protected route, with Asha's cookie"
show -b "$JAR" $P/app/profile
echo "== 6. Decision mode: the same question asked of the API port, nothing is forwarded"
show -b "$JAR" -H 'X-Forwarded-Method: GET' -H 'X-Forwarded-Proto: http' -H 'X-Forwarded-Host: 127.0.0.1:21503' -H 'X-Forwarded-Uri: /app/profile' $API/decisions
echo "== 7. Decision mode without a cookie"
show -H 'Accept: application/json' -H 'X-Forwarded-Host: 127.0.0.1:21503' $API/decisions/app/profile
echo "== 8. A path no rule matches"
show $P/admin/users
echo "== 9. Mallory skips Oathkeeper and calls the upstream directly with a forged header"
show -H "X-User-Id: $ASHA" -H 'X-User-Email: asha@example.com' http://127.0.0.1:21502/app/profile
echo "== 10. Ravi revokes all of Asha's sessions in Kratos, then her cookie is tried again"
curl -s -o /dev/null -w "DELETE /admin/identities/{id}/sessions -> HTTP %{http_code}\n" -X DELETE $KA/admin/identities/$ASHA/sessions
show -b "$JAR" -H 'Accept: application/json' $P/app/profile
```

Output (Ory Oathkeeper v26.2.0 image `oryd/oathkeeper:v26.2.0`, git hash `c84dbe07`; Ory Kratos v26.2.0 built from source; Go 1.27.4; run with Podman 5.4.2; captured 2026-11-29). Two consecutive runs were identical except for the identity ID and the cookie value, which are random:

```text
Asha's identity id: 90e1e03a-29de-4123-87fb-8429fbe7203a

== 1. Proxy mode, public route, no credentials (anonymous authenticator)
HTTP/1.1 200 OK
upstream saw GET /public/hello
  Host: 127.0.0.1:21502
  X-User-Id: guest
== 2. Proxy mode, protected route, no cookie, API client (Accept: application/json)
HTTP/1.1 401 Unauthorized
Content-Type: application/json
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}

== 3. Same request from a browser (Accept: text/html)
HTTP/1.1 302 Found
Location: http://127.0.0.1:21500/self-service/login/browser?return_to=http%3A%2F%2F127.0.0.1%3A21503%2Fapp%2Fprofile
<a href="http://127.0.0.1:21500/self-service/login/browser?return_to=http%3A%2F%2F127.0.0.1%3A21503%2Fapp%2Fprofile">Found</a>.

== 4. Asha signs in through a Kratos browser login flow
session active: True aal: aal1
cookie jar now holds: ory_kratos_session
== 5. Proxy mode, protected route, with Asha's cookie
HTTP/1.1 200 OK
upstream saw GET /app/profile
  Host: 127.0.0.1:21502
  X-User-Id: 90e1e03a-29de-4123-87fb-8429fbe7203a
  X-User-Email: asha@example.com
  Cookie: csrf_token_d38784002a3aea97a6c2686d1df9b...UXOOkcc=
== 6. Decision mode: the same question asked of the API port, nothing is forwarded
HTTP/1.1 200 OK
X-User-Email: asha@example.com
X-User-Id: 90e1e03a-29de-4123-87fb-8429fbe7203a
== 7. Decision mode without a cookie
HTTP/1.1 401 Unauthorized
Content-Type: application/json
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}

== 8. A path no rule matches
HTTP/1.1 404 Not Found
Content-Type: application/json
{"error":{"code":404,"status":"Not Found","message":"Requested url does not match any rules"}}

== 9. Mallory skips Oathkeeper and calls the upstream directly with a forged header
HTTP/1.1 200 OK
upstream saw GET /app/profile
  Host: 127.0.0.1:21502
  X-User-Id: 90e1e03a-29de-4123-87fb-8429fbe7203a
  X-User-Email: asha@example.com
== 10. Ravi revokes all of Asha's sessions in Kratos, then her cookie is tried again
DELETE /admin/identities/{id}/sessions -> HTTP 204
HTTP/1.1 401 Unauthorized
Content-Type: application/json
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}

== Requests that reached the upstream (its own log)
GET /public/hello
GET /app/profile
GET /app/profile
== Oathkeeper decision log
granted=True  GET    http://127.0.0.1:21502/public/hello
granted=False GET    http://127.0.0.1:21503/app/profile
granted=False GET    http://127.0.0.1:21503/app/profile
granted=True  GET    http://127.0.0.1:21502/app/profile
granted=True  GET    http://127.0.0.1:21503/app/profile
granted=False GET    http://127.0.0.1:21503/app/profile
granted=False GET    http://127.0.0.1:21503/admin/users
granted=False GET    http://127.0.0.1:21503/app/profile
```

### Reading the output

- **Step 1:** the `anonymous` authenticator gave the request the subject `guest`. The upstream still gets an `X-User-Id`, so it must treat `guest` as "nobody". The `Host` header became the upstream's own host because `preserve_host` defaults to `false`.
- **Steps 2 and 3:** the same unauthenticated request got a JSON `401` for an API client and a `302` to Kratos's login flow for a browser, with `return_to` pointing back to the page Asha wanted. The difference is only the `Accept` header, matched by the redirect handler's `when` clause. Had the rule listed both `redirect` and `json` as error handlers, `json`, with no `when`, would also match every error, and the browser request would fail with `500` "Found more than one error handlers to be responsible for this request" (`HandleError` in `proxy/request_handler.go` refuses when two rule-level handlers are responsible; `MatchesWhen` in `pipeline/errors/when.go` treats an empty `when` as a match). Rule-level error handlers must not overlap; leave the catch-all to `errors.fallback`.
- **Step 5:** Oathkeeper asked Kratos's `/sessions/whoami`, took the identity ID as subject and the whole session as `extra`, and added two headers. Notice the last line: **the browser's cookies, including the Kratos session cookie, were forwarded to the upstream** (the CSRF cookie happens to be printed first). Oathkeeper does not strip credentials. An upstream that logs request headers is logging live session cookies.
- **Step 6:** decision mode ran the identical pipeline and returned the headers in its `200` response; the upstream log shows no request for it. Here curl plays the gateway and supplies `X-Forwarded-*` itself, which is exactly what any client that can reach port 21504 could do.
- **Step 7:** decision mode can also take the path from the URL after `/decisions`.
- **Step 8:** no rule, no access. Oathkeeper denies by default, which is the safe failure.
- **Step 9:** the central lesson. Mallory reached the upstream on its own port and sent the same headers Oathkeeper would have sent. The upstream had no way to tell. The headers mean something only if the upstream can be reached **only** through Oathkeeper.
- **Step 10:** Kratos sessions are checked on every request, so revocation was effective immediately ([[10 - Tokens vs Sessions]]).
- **Decision log:** granted proxy requests are logged with the upstream URL, denied ones with the original URL. Use the `granted` field, not the URL, when you search logs.

## What each party trusts

| Party | Trusts | So it must make sure |
|---|---|---|
| Oathkeeper | Kratos's `/sessions/whoami`, Hydra's introspection, the JWKS (JSON Web Key Set) URLs it is given, the authorizer's answer | Those URLs are internal and correct; nobody can change its rules |
| Upstream service | That `X-User-Id` and friends were set by Oathkeeper | It cannot be reached except through Oathkeeper, or it verifies a signed token instead of headers ([[03 - Edge Authentication Patterns]]) |
| Gateway in decision mode | Oathkeeper's `200` | It overwrites, not appends, the identity headers, and never forwards client `X-Forwarded-*` headers to `/decisions` |
| Operator | The rule set | Rules are reviewed like code: a rule with `anonymous` and `allow` is an open door |

```mermaid
flowchart LR
    subgraph Internet["Untrusted: internet"]
        C["Browser or API client"]
    end
    subgraph Edge["Edge boundary"]
        O["Oathkeeper proxy 4455"]
    end
    subgraph Internal["Internal network, must be closed to the internet"]
        API["Oathkeeper API 4456"]
        K["Kratos"]
        U["Upstream services"]
    end
    C -->|"only path in"| O
    O --> K
    O -->|"adds X-User-Id"| U
    C -.->|"must be impossible"| U
    C -.->|"must be impossible"| API
```

## How it looks in Ory

- **Configuration** is one YAML file validated against `spec/config.schema.json`. Each handler is enabled globally (`authenticators.cookie_session.enabled: true`) with default configuration, and rules can override any handler's configuration per rule. A handler that is not enabled globally cannot be used in a rule.
- **Rules** come from one or more repositories in `access_rules.repositories`: local files (watched for changes), `http(s)://` URLs, `inline://` base64, or cloud buckets (`s3://`, `gs://`, `azblob://`), per `rule/fetcher_default.go`. [[02 - Oathkeeper Rules]] shows the hot reload.
- **gRPC.** Oathkeeper v26.2.0 also has a Go gRPC middleware (`middleware/grpc_middleware.go`) so a Go gRPC server can run the same pipeline in-process; rules then match `grpc://authority/full_method`.
- **Editions.** Oathkeeper is open source. Ory also ships it under the Ory Enterprise License (OEL), and Ory's documentation has an "Ory Oathkeeper for Ory Network" section. The open-source build is all this book uses ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).
- **No session state.** Oathkeeper keeps only caches (introspection results, hydrator results, minted JWTs) in memory. You can run several replicas behind a load balancer without coordination.

## In the homelab

The homelab already has an edge: Envoy Gateway v1.9.1 terminates TLS for `*.lab.sanskararora.in` (`infrastructure/configs/envoy-gateway-setup.yaml` in the lab repository). Putting Oathkeeper in proxy mode behind it would add a second proxy hop for every request. Decision mode fits better: Envoy Gateway keeps routing, and a `SecurityPolicy` with `extAuth` asks Oathkeeper. Whether to use Oathkeeper at all, or Envoy Gateway's own OIDC (OpenID Connect) support, is a capstone decision ([[02 - Capstone Architecture Options and Trust Boundaries]]); [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] gives the trade-offs. Either way, the upstream services (Grafana, vmui, Airflow) must not be reachable around the gateway; today vmui is also served on plain HTTP as `metrics.sunny` on the LAN listener, which would be a way around any login wall placed only on the HTTPS listener.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `404` "Requested url does not match any rules" for a page that should work | Rule URL has a different scheme, host or port than the request as Oathkeeper sees it (behind a TLS-terminating proxy the scheme is `http` unless forwarded headers are trusted) |
| `500` "Expected exactly one rule but found multiple rules" | Two rules match the same method and URL |
| `500` "Found more than one error handlers to be responsible" | Two rule-level error handlers match the same error, often a `json` handler without `when` next to a `redirect` |
| Every request with a valid Kratos cookie gets `401` | `cookie_session` without `preserve_path: true`, so Kratos is asked for the request path instead of `/sessions/whoami` |
| Upstream works when called directly, bypassing the login | Upstream reachable without Oathkeeper; no network policy |
| Anyone on the network can learn identity headers for any cookie | Oathkeeper API port exposed |
| Session cookies show up in upstream logs | Oathkeeper forwards all request headers; the upstream logs them |

## Debugging

- **Ask the API what is loaded:** `curl -s http://127.0.0.1:4456/rules | jq '.[].id'`. A rule that is missing here was rejected at load time; the log says why.
- **Ask the decision endpoint directly**, as step 6 did, with the exact method, host and path the gateway would send. It answers the same way as the proxy without involving the upstream.
- **Read the JSON log.** Each request logs `granted`, `http_method`, `http_url`, `subject`, and on denial a `reason_id` such as `authentication_handler_no_match`, `authentication_handler_error` or `authorization_handler_error`. [[06 - Reading Ory Logs and Errors]] goes further.
- **Turn on `verbose` for the JSON error handler in development only.** It adds the reason, and for some errors a full Go stack trace, to responses sent to clients.
- **Check what the upstream receives** with an echo service like the demo's before you put a real application behind a rule.

## When to use Oathkeeper

| Situation | Choice |
|---|---|
| Several internal web tools on one domain, Kratos sessions, no existing gateway | Oathkeeper in proxy mode in front of them |
| An existing gateway (Envoy Gateway, Nginx, Traefik) that you want to keep | Oathkeeper in decision mode behind the gateway's external-authorization hook |
| Only "is the user logged in" for apps that speak OpenID Connect | Possibly no Oathkeeper: the gateway's built-in OIDC or the apps themselves ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]) |
| APIs that accept JWTs, opaque tokens and sessions, and services that should see one uniform identity | Oathkeeper with an authenticator chain and the `id_token` mutator ([[03 - Edge Authentication Patterns]]) |
| A single application that already validates sessions itself | Skip Oathkeeper; one more hop and one more config language buy nothing |

## Key takeaways

- Oathkeeper is a stateless identity and access proxy: it matches a rule, authenticates, authorizes, mutates, and forwards or answers.
- Proxy mode forwards traffic itself; decision mode answers "allow or deny" to another gateway on the API port's `/decisions` endpoint. Both run the same pipeline.
- Decision mode trusts `X-Forwarded-Method`, `-Proto`, `-Host` and `-Uri` from whoever reaches the API port. Keep that port internal.
- Identity headers are only as trustworthy as the network around the upstream. If the upstream can be reached directly, headers prove nothing.
- Oathkeeper forwards the client's credentials, including Kratos cookies, to the upstream unless something removes them.
- No matching rule means `404`; two matching rules means `500`. Both are denials.

## Common misconceptions

- **"Oathkeeper is an API gateway."** It is a policy enforcement and decision point. It does not do routing by weight, retries, rate limiting or TLS management in the way a gateway does, and in decision mode it does not touch traffic at all.
- **"Oathkeeper logs users in."** It only checks credentials that Kratos or Hydra issued. Login pages live in Kratos and your UI.
- **"Decision mode is safer because Oathkeeper is not in the data path."** It moves the trust to the gateway: the gateway must send the right headers to Oathkeeper and must not let clients add their own.
- **"Upstreams behind Oathkeeper don't need to care about auth."** They must at least refuse traffic that did not come through Oathkeeper, and they decide what `guest` is allowed to see.
- **"Revoking a session in Kratos takes a while to reach Oathkeeper."** With `cookie_session`, every request asks Kratos; revocation is immediate. Caches only appear with introspection and hydrators.

## Self-check questions

1. Name the five pipeline steps in order, and say which one may run several handlers and which one runs exactly one.
2. In decision mode, where does Oathkeeper get the scheme, host and path it matches rules against?
3. Why did step 9 of the demo succeed, and what are two different ways to make it fail?
4. What happens when no rule matches, and when two rules match?
5. Why did the browser get a redirect while curl with `Accept: application/json` got a `401`?
6. Which listener must never be exposed to the internet, and what can an attacker learn from it?

> [!success]- Answers
> 1. Match, authenticate, authorize, mutate, forward or answer. Authenticators run in order until one is responsible (several handlers, first responsible one wins); mutators all run; exactly one authorizer runs.
> 2. From `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-Uri` (and `X-Forwarded-Method` for the method). Without them: `https` if the connection is TLS else `http`, the `Host` header, and the path after `/decisions` (`api/decision.go`).
> 3. The upstream listened on a port Mallory could reach and believed any `X-User-Id` header. Make the upstream unreachable except from Oathkeeper (network policy, binding to an internal interface, mutual TLS between Oathkeeper and upstream), or have the upstream verify a token signed by Oathkeeper instead of trusting plain headers.
> 4. No match is `404` "Requested url does not match any rules". Two matches is `500` "Expected exactly one rule but found multiple rules". Both deny the request.
> 5. The rule's `redirect` error handler had a `when` clause matching `unauthorized` errors for requests with `Accept: text/html`. The curl request did not match it, so the global fallback `json` handler answered.
> 6. The API port (default 4456). Anyone reaching `/decisions` can submit any cookie or token with any forwarded host and path and read back the identity headers Oathkeeper would inject; `/rules` reveals the whole rule set.

## Exercises

1. Remove `preserve_path: true` from the demo's `cookie_session` configuration and rerun. Then look at Kratos's request log to see which path Oathkeeper asked for.
2. Set `preserve_host: true` on the `app` rule's upstream and compare the `Host` line the upstream prints.
3. Change the `public` rule's mutator to `noop`, send a forged `X-User-Id: ravi` through the proxy, and see what the upstream receives. What does that tell you about routes that do not set identity headers?
4. Bind the upstream to a Unix socket or a different network namespace so that step 9 fails, and keep the other steps working.
5. Add a second Oathkeeper container with the same configuration and put both behind a simple load balancer. Confirm that a request succeeds whichever replica answers, and explain why no shared state is needed.

## What changed in your mental model?

Before: "auth" was something each service did, or something a magic gateway did. After: there is a pipeline with named stages and a single place that decides, but the decision is only as good as the boundary around it. Oathkeeper can forward traffic or merely judge it, and the judging mode moves trust to whoever asks the question. Headers such as `X-User-Id` are claims that mean something only on a network where nobody else can write them.

## Can you explain this to a teammate?

A teammate says: "We put Oathkeeper in front of the admin tool, so it's protected." Using steps 5, 6 and 9 of the demo, explain in two minutes what "in front of" has to mean on the network, why the cookie still reaches the tool, and what the API port must not be exposed to.

## Red-team this design

> Oathkeeper runs in decision mode behind a public Nginx. Both of its ports are published on the host with `-p 4455:4455 -p 4456:4456` so the operations team can check health from their laptops. The admin tool runs on the same host on port 8080, also published, "for debugging". It trusts `X-User-Id`. The `admin` rule uses `cookie_session` with default settings, and a catch-all rule `http://<.*>/<.*>` with `anonymous` and `allow` was added "so health checks don't 404".

What can go wrong?

> [!success]- Discussion
> - **API port published:** anyone can call `/decisions` with any `X-Forwarded-Host` and `X-Forwarded-Uri` and a stolen or guessed cookie, and read identity headers back; `/rules` publishes the rule set.
> - **Admin tool published on 8080:** Mallory skips Oathkeeper and sends `X-User-Id` herself, as in step 9.
> - **`cookie_session` with defaults:** `preserve_path` is unset, so Kratos is asked for the request path and every request fails, or worse, someone "fixes" it by switching the rule to `anonymous`.
> - **Catch-all anonymous rule:** it also matches `/admin/...`, so admin requests match two rules and fail with `500`; if someone then deletes the admin rule to fix the `500`, the admin tool is open to everyone as `anonymous`.
> - **Better design:** publish only Nginx; keep 4455, 4456 and 8080 on an internal network; health-check through `/health/ready` from inside; give health checks their own narrow rule (`GET /healthz` exactly); configure `cookie_session` with `preserve_path`, `force_method`, `only`, `subject_from` and `extra_from`; have the admin tool verify a token minted by Oathkeeper instead of trusting a bare header.

## Common interview and system-design question

*"How would you add single sign-on and access control to a dozen internal tools without changing them?"* A strong answer puts an identity-aware proxy at the edge, sessions in one identity service, and per-route rules that authenticate, authorize and inject identity. It names proxy versus decision mode and picks one based on whether a gateway already exists. It insists that the tools be unreachable except through the proxy, that the decision endpoint be internal, and that headers be overwritten rather than appended. Strong candidates mention credential leakage to upstreams, default-deny matching, and that tools speaking OpenID Connect may not need the proxy at all.

## What to build next

Run the demo, then do exercise 3, because the gap it shows comes back in every later chapter. Then read [[02 - Oathkeeper Rules]] for each handler and its traps.

**Next:** [[02 - Oathkeeper Rules]]
