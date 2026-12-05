#iam-ory #capstone #oathkeeper

# Login wall for vmui and VictoriaLogs

> [!abstract] What you will learn
> - Why vmui (VictoriaMetrics' web UI) and the VictoriaLogs UI are the capstone's riskiest open doors, and why a wall at the gateway protects them only if the gateway is the only way in.
> - The three wall designs of chapter 02 D1 written as Flux manifests for the homelab: Envoy Gateway as Hydra's OpenID Connect (OIDC) client (A), Envoy external authorization (ext_authz) to Oathkeeper (B), and ext_authz to a small authorizer of your own (C).
> - How the manifests were checked: a server-side dry run against a throwaway Kubernetes API server, then Envoy Gateway's own translation (`egctl x translate`) of the lab's Gateway, the chart-generated HTTPRoutes and each policy into Envoy configuration.
> - What the three walls did when that configuration ran in Envoy v1.39.1 in front of real VictoriaMetrics v1.157.0 and VictoriaLogs v1.54.0, with Kratos, Hydra and Oathkeeper v26.2.0: logins, groups, logout, forged cookies and headers, the plain-HTTP hostname, and a request that skips the gateway.
> - Three traps the run found: two Oathkeeper error handlers that both match, two Oathkeeper rules that both match, and one extra header (`x-forwarded-uri`) that lets anyone through.
> - The wall, group, hostname, network and API-client decisions that remain yours, mapped to chapters 01 to 06.

## The problem

The lab's `decision.md` records vmui (`metrics.lab.sanskararora.in` and `metrics.sunny`) and the VictoriaLogs UI (`logs.lab.sanskararora.in`) as exposed with no authentication. Its `todo.md` has "Login wall for vmui with an Envoy Gateway SecurityPolicy", and its `pad.md` weighed "basic auth or OIDC". Chapter 01 lists this as gap G6 and chapter 02 D1 offers three architectures.

Neither tool has a login of its own. Behind each hostname is the tool's whole HTTP API, not just a UI:

- `metrics.lab` routes `/` (everything) to VictoriaMetrics on port 8428: queries, but also the import, delete and snapshot endpoints.
- `logs.lab` routes `/select` to VictoriaLogs on port 9428, and once Ory runs, that includes Kratos's and Hydra's logs ([[06 - Reading Ory Logs and Errors]] is why chapter 01 marks this gap as a go-live blocker, for you to weigh in its D5).

A wall has two jobs. It must stop everyone without a valid session at the gateway, and it must make sure there is no way around the gateway. This chapter writes both for each option, runs them, and leaves the choice to you.

## Three walls, one picture

```mermaid
flowchart LR
    B[Browser] -->|HTTPS metrics.lab, logs.lab| GW[Envoy Gateway]
    subgraph A [Option A]
      GW -->|oauth2 filter: code flow| H[Hydra]
      H --> K1[Kratos login]
    end
    subgraph BC [Options B and C]
      GW -->|ext_authz: Cookie, Accept| D{Oathkeeper or authorizer}
      D -->|GET /sessions/whoami| K2[Kratos]
    end
    GW -->|allowed| VM[VictoriaMetrics 8428]
    GW -->|allowed| VL[VictoriaLogs 9428]
    X[Anything else in the cluster] -.->|NetworkPolicy blocks| VM
```

- **A, Envoy Gateway `oidc`.** Envoy itself runs the authorization code flow against Hydra and keeps its own session in cookies (`AccessToken-…`, `IdToken-…`, `OauthHMAC-…`). Kratos is only involved while Hydra needs a login.
- **B, `extAuth` to Oathkeeper.** For every request Envoy asks Oathkeeper's decision API (`/decisions`). Oathkeeper's `cookie_session` authenticator asks Kratos `whoami` with the browser's cookie. Rules select per URL ([[02 - Oathkeeper Rules]]).
- **C, `extAuth` to your own authorizer.** The same question to about 100 lines of Go in `demos/10-capstone/08-login-wall/authorizer/main.go`, which also checks a group per host.

B and C need the Kratos cookie to reach `metrics.lab` and `logs.lab`: chapter 02 D3 B, which is chapter 06's `auth-host-b-lab-cookie` component. A works with any auth host.

## The Flux changes

All files are in `demos/10-capstone/08-login-wall/manifests/`. Each folder is a Kustomization you add to the homelab next to what it protects. Every value you still have to decide carries a `DECISION` comment.

### Common to every option: the gateway must be the only way in

`common/networkpolicy-monitoring.yaml` lets only Envoy's data plane (namespace `envoy-gateway-system`) and pods in `monitoring` reach ports 8428 and 9428. The lab repo has two in-cluster callers, both in `monitoring`: Grafana's datasources and Fluent Bit's inserts.

```yaml
spec:
  podSelector:
    matchExpressions:
      - { key: app.kubernetes.io/name, operator: In, values: [victoria-metrics-single, victoria-logs-single] }
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: envoy-gateway-system }
        - podSelector: {}
      ports:
        - { port: 8428, protocol: TCP }
        - { port: 9428, protocol: TCP }
```

### Option A: `wall-a-envoy-oidc`

Two SecurityPolicies, one per HTTPRoute, each with its own Hydra client (`gateway-metrics`, `gateway-logs`):

```yaml
  oidc:
    provider:
      issuer: https://auth.lab.sanskararora.in/
      authorizationEndpoint: https://auth.lab.sanskararora.in/oauth2/auth
      tokenEndpoint: https://auth.lab.sanskararora.in/oauth2/token
    clientID: gateway-metrics
    clientSecret: { name: gateway-metrics-oidc }
    redirectURL: https://metrics.lab.sanskararora.in/oauth2/callback
    logoutPath: /oauth2/logout
    scopes: [openid, email]
```

The `victoria-logs` route matches only `/` and `/select`, so its policy uses `redirectURL: https://logs.lab.sanskararora.in/select/oauth2/callback` and `logoutPath: /select/oauth2/logout`. The run used those paths. The reason for them, that a callback path outside the route's matches gets no route at all, is a reading of how Envoy applies per-route filters and was not tested separately.

`scripts/18-gateway-oidc-clients.sh` registers both Hydra clients (confidential with `client_secret_basic`, chapter 03 D7 A; `skip_consent: true`, chapter 05 D3 A) and writes their secrets to the Secrets the policies read. It does not use `passwords.json`: a rerun rotates the secret.

### Option B: `wall-b-oathkeeper`

- `oathkeeper-helmrelease.yaml`: chart `ory/oathkeeper` 0.65.0, image `v26.2.0` pinned by digest, two replicas (chapter 06 D5), Maester off, log level `warn` (at `info` Oathkeeper logs its whole configuration on startup).
- Two access rules, one per host, `cookie_session` to `http://kratos-public.identity.svc.cluster.local/sessions/whoami`, `allow` authorizer, `noop` mutator, and `errors: [{ handler: redirect }]` so that browsers (`Accept: text/html`) go to the Kratos login and everything else falls back to a JSON `401`.
- `securitypolicy.yaml`: `extAuth` with `headersToExtAuth: [cookie, accept, x-forwarded-proto]`, `failOpen: false`, backend `oathkeeper-api.identity:4456`, path `/decisions`.
- `referencegrant.yaml`: lets SecurityPolicies in `monitoring` use the Service in `identity`.
- `networkpolicy.yaml`: Oathkeeper's port 4456 only from `envoy-gateway-system`. Oathkeeper's own call to Kratos is already allowed by chapter 06's placeholder label `oathkeeper` in `public-apis-from-gateway`.

> [!danger] Never forward `x-forwarded-uri` or `x-forwarded-host`
> Oathkeeper builds the URL it matches from `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-Uri` when they are present. If Envoy passes a client's value through, the client chooses the rule. [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] and [[08 - API Gateway Authorization]] showed this on hand-written Envoy configuration; the run below shows it again on Envoy Gateway's translation of the homelab policy.

### Option C: `wall-c-authorizer`

- `authorizer.yaml`: a Deployment of the Go authorizer (image you build from `authorizer/` with its Dockerfile and push; `ghcr.io/REPLACE-ME/...` until then), non-root, read-only root filesystem, no service account token. `REQUIRE_GROUP=logs.lab.sanskararora.in=platform-admins` is a `DECISION` (D2): which group may open which tool, read from `metadata_public.groups` (chapter 03 D2 A).
- `securitypolicy.yaml`: `headersToExtAuth: [cookie, accept]` and `headersToBackend: [x-auth-user]`. The authorizer always builds `https://<routed host><path>` for `return_to`, so it needs no forwarded header at all.
- `referencegrant.yaml` and `networkpolicy.yaml` as for B.

The authorizer's whole contract: `200` plus `X-Auth-User` for a valid session (and the group, if one is required for the host), `302` to the Kratos login for browsers without a session, `401` for other clients, `403` without the group, and `503` if Kratos does not answer, which Envoy turns into a refusal because `failOpen` is false.

### What about basic auth?

The lab's `pad.md` also considered basic auth. Envoy Gateway's SecurityPolicy has a `basicAuth` field that reads an `.htpasswd` Secret. It is not part of chapter 02 D1 because it is a second credential system outside Ory: no Kratos session, no groups, no logout, and the password crosses the network on every request. It is listed as option D in D1 below so you can compare it.

## Seeing it: the manifests validated, translated and run

`demos/10-capstone/08-login-wall/run.sh` never touches the homelab, Cloudflare or any real cluster:

1. **Dry run.** A throwaway k3s v1.35 API server (no nodes) gets the Flux, CloudNativePG, Gateway API and Envoy Gateway v1.9.1 custom resource definitions (CRDs). Chapter 06's identity overlay (`auth-host-b-lab-cookie`, `schema-s1-email`) and each wall folder are applied with `--dry-run=server`. Kratos's and Oathkeeper's charts are rendered from the HelmRelease values exactly as Flux would.
2. **Translation.** `egctl x translate` (Envoy Gateway's CLI) runs the controller's translator over the lab's Gateway (copied from `envoy-gateway-setup.yaml`), the two HTTPRoutes rendered by the `victoria-metrics-single` 0.52.0 and `victoria-logs-single` 0.13.13 charts with the lab's values, and each policy. `tools/xds2static.py` turns its output into a static Envoy configuration: listeners, routes, filters and clusters as translated; only addresses, ports and the TLS certificate become local.
3. **The run.** Envoy v1.39.1 runs that configuration in front of real VictoriaMetrics and VictoriaLogs. Kratos runs the rendered `kratos.yaml`; Hydra and Oathkeeper (configuration from the rendered chart) run beside it. A Go program (`e2e/main.go`) plays the auth host's front, a minimal login and consent app for Hydra, and a scripted browser.

People: Asha (`platform-users`) and Ravi (`platform-users`, `platform-admins`), both with passwords in Kratos. Mallory has nothing.

> [!warning] Toy code and stand-ins
> `e2e/main.go` is a test harness, not a login UI. The TLS certificate is self-signed for `*.lab.sanskararora.in` and the browser and Envoy trust it explicitly. For option A, `egctl` 1.9.1 cannot produce the configuration (section 2 of the output), so `tools/oidc-static.py` writes the oauth2 filter by following Envoy Gateway's translator (`internal/xds/translator/oidc.go`, functions `oauth2Config` and `buildCookieConfigs`) field by field. The NetworkPolicies are validated by the API server only: rootless Podman here cannot run pods, so nothing enforces them in this run.

For the option B checks, the run adds an anonymous `/health` rule and narrows the `vmui` rule to `/vmui` and `/api/` (two Oathkeeper glob rules may not overlap, see Failure modes), so that the `X-Forwarded-Uri` trick has a public rule to aim at.

Run it with `demos/10-capstone/08-login-wall/run.sh` (Podman users set `DOCKER_HOST` to the Podman socket; it needs `kratos` and `hydra` from `demos/build-ory.sh` or `ORY_BIN`, plus `helm`, `kubectl`, `flux`, `jq`, `go`, `python3` and `openssl`; `CACHE=<dir>` reuses downloaded charts, checked against the same SHA-256 sums). Output, captured on the date in its first line, with Kratos and Hydra built from the v26.2.0 tag. A second run produced identical output; the session cookie values, flow IDs and tokens are random but are never printed:

```text
run on 2026-12-03
tools: helm v4.2.3+g43e8b7f, egctl v1.9.1, kratos and hydra built from the v26.2.0 tag, go1.27.4
throwaway API server https://127.0.0.1:24850 (v1.35.10+k3s1, no nodes)

== 1. Server-side dry run: chapter 06 identity overlay plus each wall
  chapter 06 overlay (auth-host-b-lab-cookie, schema-s1-email): accepted; kratos.yaml rendered from the Kratos chart
  common: accepted: NetworkPolicy/victoria-from-gateway-and-monitoring 
  wall-a-envoy-oidc: accepted: SecurityPolicy/logs-login-wall SecurityPolicy/vmui-login-wall 
  wall-b-oathkeeper: accepted: HelmRelease/oathkeeper NetworkPolicy/oathkeeper-api-from-gateway ReferenceGrant/monitoring-policies-to-oathkeeper SecurityPolicy/logs-login-wall SecurityPolicy/vmui-login-wall 
  wall-c-authorizer: accepted: Deployment/identity-authorizer NetworkPolicy/authorizer-from-gateway ReferenceGrant/monitoring-policies-to-authorizer SecurityPolicy/logs-login-wall SecurityPolicy/vmui-login-wall Service/identity-authorizer 
  Oathkeeper chart 0.65.0 from the HelmRelease values: ConfigMap/oathkeeper-config ConfigMap/oathkeeper-rules Deployment/oathkeeper ServiceAccount/oathkeeper Service/oathkeeper-api Service/oathkeeper-metrics Service/oathkeeper-proxy 
    image: docker.io/oryd/oathkeeper:v26.2.0@sha256:467329abde34feefca217b7af76fff59e77fe1795a19376e9d479f33c7c198fc
    rules: [{"id":"vmui","url":"https://metrics.lab.sanskararora.in/<**>"},{"id":"victorialogs","url":"https://logs.lab.sanskararora.in/<**>"}]

== 2. Envoy Gateway's translation (egctl x translate) of the lab Gateway, the chart HTTPRoutes and each policy
-- option B (Oathkeeper):
  logs-login-wall: Accepted=True Policy has been accepted.
  vmui-login-wall: Accepted=True Policy has been accepted.
    static config: 2 listeners, 4 clusters, routes inlined: ['envoy-gateway-system/envoy-homelab-gateway/http', 'envoy-gateway-system/envoy-homelab-gateway/https']
    ext_authz: allowed headers cookie, accept, x-forwarded-proto, path prefix /decisions, http://oathkeeper-api.identity:4456/decisions, failure_mode_allow false
-- option C (own authorizer):
  logs-login-wall: Accepted=True Policy has been accepted.
  vmui-login-wall: Accepted=True Policy has been accepted.
    static config: 2 listeners, 4 clusters, routes inlined: ['envoy-gateway-system/envoy-homelab-gateway/http', 'envoy-gateway-system/envoy-homelab-gateway/https']
-- option A (Envoy as Hydra's OIDC client):
  logs-login-wall: Accepted=False OIDC: HMAC secret /envoy-oidc-hmac not found.
  vmui-login-wall: Accepted=False OIDC: HMAC secret /envoy-oidc-hmac not found.
    (the controller creates envoy-oidc-hmac in its own namespace; egctl 1.9.1 has no controller namespace, so no Secret satisfies it)
    built from EG source instead: oauth2 per-route config for ['logs-login-wall', 'vmui-login-wall']; secrets 4
-- a mistake, for contrast (b-lax: x-forwarded-uri added to headersToExtAuth):
  logs-login-wall: Accepted=True Policy has been accepted.
  vmui-login-wall: Accepted=True Policy has been accepted.
    static config: 2 listeners, 4 clusters, routes inlined: ['envoy-gateway-system/envoy-homelab-gateway/http', 'envoy-gateway-system/envoy-homelab-gateway/https']

== 3. The walls, end to end (Envoy v1.39.1, VictoriaMetrics v1.157.0, VictoriaLogs v1.54.0, Kratos, Hydra, Oathkeeper v26.2.0)
  images: victoriametrics/victoria-metrics:v1.157.0 victoriametrics/victoria-logs:v1.54.0 oryd/oathkeeper:v26.2.0 envoyproxy/envoy:distroless-v1.39.1 
  identity asha@example.com groups ["platform-users"]: HTTP 201
  identity ravi@example.com groups ["platform-users","platform-admins"]: HTTP 201
  Hydra client gateway-metrics: HTTP 201
  Hydra client gateway-logs: HTTP 201
  Oathkeeper rules for this run: [{"id":"vmui","url":"https://metrics.lab.sanskararora.in/<{vmui**,api/**}>","auth":"cookie_session"},{"id":"victorialogs","url":"https://logs.lab.sanskararora.in/<**>","auth":"cookie_session"},{"id":"health","url":"https://metrics.lab.sanskararora.in/health","auth":"anonymous"}]
-- option B: ext_authz to Oathkeeper, Oathkeeper to Kratos
  1. Asha, no session, opens vmui: HTTP 302 -> auth.lab.sanskararora.in/self-service/login/browser
     API client, no session, /api/v1/query: 401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
  2. Asha logs in through the wall:
     hops: metrics/vmui/(302) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> metrics/vmui(302) -> metrics/vmui/(200)
     result: 200, page title "vmui"
     cookies her browser now sends to metrics.lab: ory_kratos_session
     /api/v1/query with her cookies: 200 {"status":"success","data":{"resultType":"vector","result":[]},"stats":{"seriesFetched": "...
  3. Asha (platform-users) opens the VictoriaLogs UI:
     hops: logs/select/vmui/(200)
     result: 200, page title "UI for VictoriaLogs"
     LogsQL query with her cookies: 200 {"_msg":"capstone 08 test line","_stream":"{app=\"login-wall\"}","_stream_id":"00000000000...
     Ravi (platform-admins) opens the VictoriaLogs UI: 200, page title "UI for VictoriaLogs"
  4. Asha, logged in, opens http://metrics.sunny/vmui/: HTTP 404 
  5. Kratos logout: HTTP 303
     Asha reopens vmui after Kratos logout: 200 login form (the browser script reads the flow JSON) (hops metrics/vmui/(302) -> auth/self-service/login/browser(303) -> auth/ui/login(200))
     /api/v1/query after Kratos logout: 401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
  6. Mallory, forged Cookie ory_kratos_session=forged: 401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
     Mallory, same query plus X-Forwarded-Uri: /health: 401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
     Mallory, same query plus X-Forwarded-Proto: http: 401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
  7. Mallory straight to the VictoriaMetrics port (no gateway): HTTP 200
-- option C: ext_authz to the authorizer (Go), authorizer to Kratos; logs require platform-admins
  1. Asha, no session, opens vmui: HTTP 302 -> auth.lab.sanskararora.in/self-service/login/browser
     API client, no session, /api/v1/query: 401 login required
  2. Asha logs in through the wall:
     hops: metrics/vmui/(302) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> metrics/vmui/(200)
     result: 200, page title "vmui"
     cookies her browser now sends to metrics.lab: ory_kratos_session
     /api/v1/query with her cookies: 200 {"status":"success","data":{"resultType":"vector","result":[]},"stats":{"seriesFetched": "...
  3. Asha (platform-users) opens the VictoriaLogs UI:
     hops: logs/select/vmui/(403)
     result: 403 not allowed
     LogsQL query with her cookies: 403 not allowed
     Ravi (platform-admins) opens the VictoriaLogs UI: 200, page title "UI for VictoriaLogs"
  4. Asha, logged in, opens http://metrics.sunny/vmui/: HTTP 302 https://auth.lab.sanskararora.in/self-service/login/browser?return_to=...
  5. Kratos logout: HTTP 303
     Asha reopens vmui after Kratos logout: 200 login form (the browser script reads the flow JSON) (hops metrics/vmui/(302) -> auth/self-service/login/browser(303) -> auth/ui/login(200))
     /api/v1/query after Kratos logout: 401 login required
  6. Mallory, forged Cookie ory_kratos_session=forged: 401 login required
  7. Mallory straight to the VictoriaMetrics port (no gateway): HTTP 200
-- option A: Envoy Gateway OIDC (Envoy oauth2 filter) with Hydra
  1. Asha, no session, opens vmui: HTTP 302 -> auth.lab.sanskararora.in/oauth2/auth
     API client, no session, /api/v1/query: 302 -> auth/oauth2/auth
  2. Asha logs in through the wall:
     hops: metrics/vmui/(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> metrics/oauth2/callback(302) -> metrics/vmui/(200)
     result: 200, page title "vmui"
     cookies her browser now sends to metrics.lab: ory_kratos_session OauthHMAC-03d42f1b OauthExpires-03d42f1b AccessToken-03d42f1b IdToken-03d42f1b
     /api/v1/query with her cookies: 200 {"status":"success","data":{"resultType":"vector","result":[]},"stats":{"seriesFetched": "...
  3. Asha (platform-users) opens the VictoriaLogs UI:
     hops: logs/select/vmui/(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> logs/select/oauth2/callback(302) -> logs/select/vmui/(200)
     result: 200, page title "UI for VictoriaLogs"
     LogsQL query with her cookies: 200 {"_msg":"capstone 08 test line","_stream":"{app=\"login-wall\"}","_stream_id":"00000000000...
     Ravi (platform-admins) opens the VictoriaLogs UI: 200, page title "UI for VictoriaLogs"
  4. Asha, logged in, opens http://metrics.sunny/vmui/: HTTP 302 https://auth.lab.sanskararora.in/oauth2/auth?client_id=gateway-metrics...
  5. Kratos logout: HTTP 303
     Asha reopens vmui after Kratos logout: 200, page title "vmui" (hops metrics/vmui/(200))
     /api/v1/query after Kratos logout: 200 {"status":"success","data":{"resultType":"vector","result":[]},"stats":{"seriesFetched": "...
     after the gateway's own logoutPath (HTTP 302): /api/v1/query 302 -> auth/oauth2/auth
  6. Mallory, forged Cookie ory_kratos_session=forged: 302 -> auth/oauth2/auth
  7. Mallory straight to the VictoriaMetrics port (no gateway): HTTP 200
-- a mistake, for contrast: option B with x-forwarded-uri in headersToExtAuth (same rules as option B above)
  Mallory, no session, GET /api/v1/query:                              401 {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorize...
  Mallory, no session, same request plus X-Forwarded-Uri: /health:    200 {"status":"success","data":{"resultType":"vector","result":[]},"stats":{"seriesFetched": "...
-- logs
  Oathkeeper log lines at warn: 13, of which contain a session cookie value: 0
  authorizer: 2 x 'deny 403 ... not in platform-admins'
```

### Reading the output

- **Section 1, the manifests.** The API server accepted every object of all four folders, including the SecurityPolicies against Envoy Gateway v1.9.1's CRDs and the Oathkeeper HelmRelease. The Oathkeeper chart rendered from the HelmRelease values produced the pinned image and the two rules.
- **Section 2, Envoy Gateway's translation.** For B, Envoy Gateway turned each policy into its own `ext_authz` filter, disabled on the listener and enabled only on that route. Envoy sends exactly `cookie`, `accept` and `x-forwarded-proto` to `http://oathkeeper-api.identity:4456/decisions`, and `failure_mode_allow` is false. For A, the translator refused both policies: it reads the HMAC Secret `envoy-oidc-hmac` from the controller's namespace (`internal/gatewayapi/securitypolicy.go`), and `egctl` builds its translator without a controller namespace (`internal/cmd/egctl/translate.go`), so no Secret can satisfy it. The real controller creates that Secret with its certgen job. This is a limit of the CLI, not of the policy.
- **Option B, steps 1 to 3.** Without a session, a browser got a `302` to the Kratos login and an API client a JSON `401`. After Asha logged in, her browser held only `ory_kratos_session`, scoped to `lab.sanskararora.in`, and both vmui and the query API answered. One extra hop, `metrics/vmui(302)`, appears because Oathkeeper's `return_to` dropped the trailing slash and vmui redirected. The same cookie opened the VictoriaLogs UI and its LogsQL API with no second login. B as written does not check groups.
- **Option B, step 4.** `http://metrics.sunny/vmui/` answered `404`: no Oathkeeper rule matches that host, so Oathkeeper refused and Envoy passed the refusal on. The HTTP listener is walled too, but nobody can ever log in there, because a cookie for `lab.sanskararora.in` never reaches `.sunny` (chapter 02 D7).
- **Option B, steps 5 and 6.** After the Kratos logout the next request went back to the login page: the wall asks Kratos on every request, so logout is immediate. A forged `ory_kratos_session` got `401`. `X-Forwarded-Uri: /health` was dropped by Envoy because it is not in `headersToExtAuth`, so Oathkeeper still evaluated `/api/v1/query`. A forged `X-Forwarded-Proto: http` changed nothing either: the translated listener has `useRemoteAddress: true`, and Envoy set the header from the real connection.
- **Step 7, in every option.** A request straight to VictoriaMetrics' port answered `200`. In this run nothing sits between the test and that port. In the homelab, `common/networkpolicy-monitoring.yaml` is what stops it, which is why it belongs to every option.
- **Option C.** Same flow as B, with `return_to` built by the authorizer, so there is no extra hop. Asha (no `platform-admins`) got `403 not allowed` on the logs UI and on LogsQL, and Ravi got in. The authorizer logged two `deny 403` lines. `metrics.sunny` sent the browser to the login page instead of `404`: the authorizer redirects for every host, and returning to `https://metrics.sunny/...` would still never work.
- **Option A.** The gateway sent Asha to Hydra, Hydra to the login UI, the login UI to Kratos with the `login_challenge`, and back through consent to `/oauth2/callback`. The gateway then set its own cookies: `OauthHMAC`, `OauthExpires`, `AccessToken` and `IdToken`, each with a per-policy suffix. On `logs.lab` there was no password prompt: Hydra's login request was answered from the existing Kratos session, but the gateway ran a second code flow and set a second set of cookies for that host. A lets every logged-in person in, Asha included: no group check exists in this configuration.
- **Option A, steps 5 and 6.** After the Kratos logout, vmui and its API still answered `200`: the gateway's own cookies stay valid until the access token expires. Only the gateway's `logoutPath` ended it. API clients without a session got a `302` to Hydra instead of a `401`, which scripts handle badly (Envoy Gateway's `denyRedirect` setting changes that per header and was not tested). A forged Kratos cookie is irrelevant to A. `http://metrics.sunny` redirected to Hydra with a `redirect_uri` on `metrics.lab`, so a login could never complete there.
- **The mistake.** With `x-forwarded-uri` added to `headersToExtAuth`, Mallory's request for `/api/v1/query` with `X-Forwarded-Uri: /health` was evaluated as `/health`, matched the anonymous rule, and VictoriaMetrics answered `200` with no session.
- **Logs.** Oathkeeper at `warn` wrote no line containing a session cookie value.

## How it looks in Ory

- **Oathkeeper's decision API.** `GET /decisions/<path>` evaluates the rule for `scheme://host/path`. The scheme comes from `X-Forwarded-Proto` (else the connection, which is plain HTTP inside the cluster), the host from `X-Forwarded-Host` or `Host`, the path from `X-Forwarded-Uri` or the request path after `/decisions`, and the method from `X-Forwarded-Method` or the request's own (`api/decision.go`, `ServeHTTP`). That is why `x-forwarded-proto` is in `headersToExtAuth` (rules use `https://`) and why the others must never be ([[01 - What Oathkeeper Is]]).
- **Rule matching.** With `matching_strategy: glob`, exactly one rule must match. If none matches the answer is `404`; if two match, Oathkeeper answers `500` with "Expected exactly one rule but found multiple rules" (seen while building this run).
- **Error handlers.** A rule's `errors` list is checked against each handler's `when`. A handler without `when` matches everything, so `[redirect, json]` makes two handlers match a browser request, and Oathkeeper answers `500` with "Found more than one error handlers to be responsible for this request". Envoy then refuses with `403`, because a failed check is an error, not a decision. List only `redirect` and let `errors.fallback: [json]` handle the rest.
- **`cookie_session`.** `preserve_path: true` keeps Kratos's `/sessions/whoami` path, `only: [ory_kratos_session]` forwards only that cookie, and `subject_from: identity.id` sets the subject.
- **Kratos.** Unchanged from chapter 06 with `auth-host-b-lab-cookie`: `session.cookie.domain: lab.sanskararora.in` and `https://metrics.lab.sanskararora.in/` and `https://logs.lab.sanskararora.in/` already in `allowed_return_urls`.
- **Hydra (option A).** Two clients; their callbacks are the gateway's paths. The gateway's session is the access token in a cookie, checked by the HMAC cookie, not by Hydra. The ID token is not validated by Envoy's oauth2 filter.

## In the homelab

Nothing has been applied. These are your steps, each also an action item.

1. **Decide** D1 to D6 below. B and C also need chapter 02 D3 B (`auth-host-b-lab-cookie`).
2. **Apply the common NetworkPolicy first**, alone, and check Grafana's dashboards and Fluent Bit's shipping still work. It closes the direct-port path for every option, and it is the only file with a chance of breaking something that works today.
3. **Option A:** run `KUBE_CONTEXT=<your context> scripts/18-gateway-oidc-clients.sh` after Hydra is up, then add `wall-a-envoy-oidc`. Check from inside an Envoy pod that `auth.lab.sanskararora.in` resolves and is reachable: Envoy calls the token endpoint by that name. This was not verifiable here.
4. **Option B:** add `wall-b-oathkeeper` to the `identity` Kustomization (the HelmRelease, ReferenceGrant and NetworkPolicy live in `identity`) and point the SecurityPolicies at `monitoring`.
5. **Option C:** build and push the authorizer image, pin it by digest, set the image in `authorizer.yaml`, then add `wall-c-authorizer`.
6. **D3:** if you remove `metrics.sunny`, change `hostnames` in `apps/homelab/monitoring/victoria-metrics.yaml` (chart value `server.route.hostnames`).
7. **Test** from a private window: no session means the login page, a session gets in, logout locks you out (B and C) or the gateway's `logoutPath` does (A). Then from a pod in another namespace, `curl victoria-metrics.monitoring:8428/health` must time out.
8. **Update** the lab's `decision.md` rows that say vmui and VictoriaLogs have no authentication.

> [!warning] Trap
> Grafana's datasources call `victoria-metrics.monitoring.svc` and `victoria-logs.monitoring.svc` directly, not through the gateway. That is why the wall does not break dashboards, and also why anything that can reach those Services bypasses the wall. The NetworkPolicy, not the SecurityPolicy, protects that path.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every request to the tool gets `403` with an empty body (B) | Oathkeeper answered `500`: two error handlers or two rules match. Check its log for "more than one error handlers" or "multiple rules" |
| `404` JSON for a page you expect to work (B) | No rule matches: host, scheme (`x-forwarded-proto` missing) or path outside the glob |
| Login loop: login succeeds, the tool sends you back to login (B, C) | Kratos cookie does not reach the tool's host: cookie domain not `lab.sanskararora.in` |
| Anyone gets in with a header trick | `x-forwarded-uri` or `x-forwarded-host` in `headersToExtAuth` |
| Still logged into vmui after logging out (A) | Expected: the gateway's cookies live until the access token expires; use its `logoutPath` |
| Scripts that query the API now get HTML or a redirect | The wall works; the script needs a session or a token (D5) |
| Dashboards empty after the NetworkPolicy | A datasource or shipper outside `monitoring`, or labels differ from the chart's `app.kubernetes.io/name` |
| SecurityPolicy `Accepted=False` with "HMAC secret … not found" | Normal for `egctl` offline; in the cluster, Envoy Gateway's certgen job did not run |
| All requests refused after Oathkeeper or authorizer restarts | `failOpen: false` doing its job; check replicas and readiness (chapter 06 D5) |

## Debugging

- **SecurityPolicy status.** `kubectl --kubeconfig <file> -n monitoring get securitypolicy -o yaml` shows `Accepted` and the reason on each policy.
- **Envoy's translated configuration.** `egctl config envoy-proxy listener -n envoy-gateway-system` (against the cluster) or `egctl x translate` offline with the files from `tools/egctl-input.sh`, as in section 2.
- **Oathkeeper's view.** Its log at `warn` shows errors with the rule ID, and at `info` the `http_request` it evaluated, including host and path. If the path there is not the one the browser requested, a forwarded header is leaking through.
- **Replay the decision.** `curl -H 'Host: metrics.lab.sanskararora.in' -H 'X-Forwarded-Proto: https' -H 'Cookie: ory_kratos_session=…' http://oathkeeper-api.identity:4456/decisions/vmui/` from a debug pod in `envoy-gateway-system`.
- **Run the demo with your change.** Edit any file under `manifests/` and rerun `run.sh`; it validates, translates and exercises your version.

## When to use which wall

| Situation | Wall | Why |
|---|---|---|
| You want no new component and accept slower logout | A | Only Envoy Gateway and Hydra; one session per host |
| You want logout to take effect at once and may add Keto later | B | Kratos is asked on every request; rules per URL |
| You want group checks per tool today and few moving parts | C | One small service you can read fully; groups from `metadata_public` |
| Tools must also work for scripts and the command line | B or C plus tokens | See D5 and [[10 - Securing Your Own Tools, APIs and CLIs]] |
| A single person and no Ory yet | D (basic auth) | Stopgap only; replace when Kratos runs |

## Decisions for you

None of these has been made for you. Each lists its options, the trade-offs, and the earlier decisions it depends on or closes.

### D1. Which wall (closes chapter 02 D1)

| Option | Pros | Cons |
|---|---|---|
| A. Envoy `oidc` with Hydra | No new Deployment; works with any auth host | A gateway session per host; Kratos logout does not end it; API clients get redirects; Envoy must reach the auth host by name; offline translation impossible with `egctl` 1.9.1 |
| B. `extAuth` to Oathkeeper | One Kratos session for all tools; immediate logout; rules per URL; Keto later | One more component on every request; the header and rule traps above; needs the shared cookie domain |
| C. `extAuth` to the authorizer | Smallest runtime; groups per host already; nothing hidden | You own and patch security-critical code and an image; needs the shared cookie domain |
| D. Envoy `basicAuth` | Trivial | A second credential system outside Ory; no logout, no groups, password on every request |

### D2. Who may open which tool (depends on chapter 03 D2, chapter 01 D2)

| Option | Pros | Cons |
|---|---|---|
| A. Any Kratos session | Simple; matches "only you" (chapter 01 D2 A) | Every household member reads every log line, Kratos's included |
| B. A group per tool (`platform-admins` for logs, as C does) | Logs, which hold identity events, stay with admins | Needs C, or an Oathkeeper authorizer that reads `metadata_public`, or Keto (chapter 03 D6) |
| C. Keto relations per tool | Fine-grained, one check API | Keto runs on every request ([[09 - Integrating Keto into Apps and Gateways]]) |

### D3. `metrics.sunny` (closes chapter 02 D7)

| Option | Pros | Cons |
|---|---|---|
| A. Remove it from the vmui route | No plain-HTTP path; no confusing dead end | `.sunny` users switch names |
| B. Keep it behind the same wall | Nothing to change in the chart values | Nobody can ever log in there (output, step 4), so it is a dead end anyway |
| C. Keep it open | Nothing breaks | An unauthenticated path to the whole VictoriaMetrics API |

### D4. How tight the network side is

| Option | Pros | Cons |
|---|---|---|
| A. `common/networkpolicy-monitoring.yaml` as written (gateway plus all of `monitoring`) | Matches today's callers; one file | Any pod you add to `monitoring` can read everything |
| B. A, with named pods only (Grafana, Fluent Bit, VictoriaMetrics' scraper) | Least privilege | Breaks when a chart changes labels; more to maintain |
| C. No NetworkPolicy | Nothing to maintain | The wall is optional for anything in the cluster (step 7) |

### D5. Scripts and API clients

| Option | Pros | Cons |
|---|---|---|
| A. Browser only; scripts run inside `monitoring` | Nothing new to build | Laptop scripts lose access |
| B. Tokens from Hydra for scripts, checked at the gateway (Envoy `jwt` or Oathkeeper `oauth2_introspection`) | Proper machine access with expiry | Needs chapter 04's token decisions and [[10 - Securing Your Own Tools, APIs and CLIs]] |
| C. A separate LAN-only route without the wall | Easy | A second, unprotected way in |

### D6. Logout behaviour for the wall (depends on chapter 05 D1)

| Option | Pros | Cons |
|---|---|---|
| A. Accept A's gateway session until the token expires (default Hydra access token lifetime, one hour) | No extra work | Logout from Kratos does not lock vmui |
| B. Shorten the access token lifetime of the gateway clients | Smaller window | More round trips to Hydra |
| C. Choose B or C for D1 | Logout is immediate | See D1 |

### Summary list

- [ ] D1: wall (A Envoy OIDC, B Oathkeeper, C own authorizer, D basic auth).
- [ ] D2: who may open which tool (A any session, B group per tool, C Keto).
- [ ] D3: `metrics.sunny` (A remove, B keep behind the wall, C keep open).
- [ ] D4: network side (A gateway plus `monitoring`, B named pods, C none).
- [ ] D5: scripts and API clients (A in-cluster only, B Hydra tokens, C separate route).
- [ ] D6: logout behaviour (A accept, B shorter tokens, C pick B or C in D1).

## Key takeaways

- A gateway wall protects only the gateway path; a NetworkPolicy on the tools' ports is part of every option.
- Envoy Gateway's ext_authz filter sends only the headers you list; `cookie`, `accept` and `x-forwarded-proto` are enough, and `x-forwarded-uri` or `x-forwarded-host` let the client choose Oathkeeper's rule.
- B and C ask Kratos on every request, so logout is immediate; A keeps its own session cookies and survives a Kratos logout.
- Oathkeeper fails closed with `500`, which Envoy shows as `403`, when two error handlers or two glob rules match; list only `redirect` in a rule's errors and keep rules disjoint.
- The plain-HTTP `metrics.sunny` can be walled but never logged into.
- `egctl x translate` validates extAuth policies offline, but cannot translate OIDC policies in v1.9.1.

## Common misconceptions

- **"The login wall protects vmui."** It protects one path to vmui. The Service is still reachable from inside the cluster until a NetworkPolicy says otherwise.
- **"Logging out of Kratos logs me out everywhere."** Not from an Envoy OIDC session (A) or from any OIDC tool's own session.
- **"Forwarding more headers to the authorizer is harmless."** One header made the wall optional for everyone.
- **"A `403` from Envoy means the authorizer said no."** It can also mean the authorizer failed (`500`) and Envoy refused on its behalf.
- **"Basic auth is a simple version of the same thing."** It is a separate credential system without logout, groups or audit in Kratos.

## Self-check questions

1. Why does option B need chapter 02 D3 B, and option A does not?
2. Which three headers does the B policy send to Oathkeeper, and why is each needed?
3. Why did vmui still open for Asha after she logged out of Kratos in option A?
4. Every browser request to vmui returns `403` with an empty body after you change the rules. What do you check first?
5. What did step 7 show, and which file deals with it in the homelab?
6. Why is `metrics.sunny` a dead end under every wall?

> [!success]- Answers
> 1. B checks the Kratos cookie on `metrics.lab` and `logs.lab`; the browser sends it there only if its domain is `lab.sanskararora.in`. In A the gateway is an OIDC client and uses its own cookies; only the auth host needs Kratos's cookie.
> 2. `cookie` (the Kratos session), `accept` (so browsers get a redirect and other clients a `401`), and `x-forwarded-proto` (the rules match `https://` URLs, and inside the cluster the decision request is plain HTTP). Envoy sets `x-forwarded-proto` from the real connection, so a client cannot choose it.
> 3. The gateway's session is its own `AccessToken`, `IdToken` and HMAC cookies, valid until the access token expires. Kratos is not asked again, so only the gateway's `logoutPath` or expiry ends it.
> 4. Oathkeeper's log for "Found more than one error handlers" or "Expected exactly one rule but found multiple rules": a `500` from the decision API reaches the browser as Envoy's `403`.
> 5. A request straight to VictoriaMetrics' port succeeded without any session. `common/networkpolicy-monitoring.yaml` limits that port to the gateway and the `monitoring` namespace.
> 6. The Kratos cookie (B, C) and the OIDC callback (A) are on `*.lab.sanskararora.in`; a browser never sends a `lab.sanskararora.in` cookie to `.sunny`, and the callback returns to `metrics.lab`. And `metrics.sunny` is plain HTTP, where cookies marked `Secure` are never sent.

## Exercises

1. Give option B group checks: add a `remote_json` authorizer or Keto check for `logs.lab` and rerun; Asha should get `403` as in C.
2. Rerun option A with `denyRedirect` for requests with `Accept: application/json` and check that API clients get `401`.
3. Add the anonymous `/health` rule to the manifest instead of the run, with the narrowed `vmui` rule, and decide whether `/health` should be public at all.
4. Write the named-pod NetworkPolicy of D4 B using the labels the Grafana and Fluent Bit charts in the lab repo set.
5. Change `metrics.sunny` handling per D3 A in a copy of the lab's `victoria-metrics.yaml` values and render the chart to check the route has one hostname.

## What changed in your mental model?

Before: a login wall is a SecurityPolicy on a route. After: it is three things that must all hold. A policy decides at the gateway, using only the headers you allow it to see. A session source (Kratos, or the gateway's own OIDC session) determines how fast logout takes effect. And a network rule makes the gateway the only door. Leave out any one of them and the other two give a false sense of safety.

## Can you explain this to a teammate?

A teammate proposes: "Envoy Gateway SecurityPolicy with extAuth to Oathkeeper, and forward all `x-forwarded-*` headers so Oathkeeper sees the real URL." Using the last section of the run, explain in two minutes why that makes the wall optional, and which headers Oathkeeper actually needs.

## Red-team this design

> vmui and the logs UI are behind option B. The SecurityPolicy forwards `cookie`, `accept`, `x-forwarded-proto`, `x-forwarded-host` and `x-forwarded-uri`. Rules: `https://metrics.lab.sanskararora.in/<**>` (cookie_session) and `https://metrics.lab.sanskararora.in/health` (anonymous). Errors: `[redirect, json]`. `failOpen: true` "so monitoring keeps working if Oathkeeper is down". No NetworkPolicy in `monitoring`; Grafana and a new backup job in namespace `backup` read VictoriaMetrics directly.

What can go wrong?

> [!success]- Discussion
> - **Forwarded headers:** with `x-forwarded-uri` the client picks `/health` and gets everything (the run's last section); with `x-forwarded-host` it can pick another host's rules.
> - **Overlapping rules:** `/health` matches both rules, so Oathkeeper answers `500` for health checks, which makes the health check useless and tempts someone to "fix" it by loosening the policy.
> - **Two error handlers:** every browser request without a session fails with `500`, shown as `403`; no login redirect ever happens.
> - **`failOpen: true`:** any Oathkeeper outage, or every `500` above, lets requests through with no session.
> - **No NetworkPolicy:** the backup job, or anything compromised in any namespace, reads and deletes metrics without the wall.
> - **Better design:** `[cookie, accept, x-forwarded-proto]` only, disjoint rules, `errors: [redirect]` with a `json` fallback, `failOpen: false` with two replicas, and the `monitoring` NetworkPolicy listing the backup job's namespace explicitly.

## Common interview and system-design question

*"Put SSO in front of an internal tool that has no authentication of its own."* A strong answer compares gateway OIDC (simple, but a separate session per host and delayed logout) with forward-auth to the identity provider's session (one session, immediate logout, but needs a shared cookie domain and careful header handling). It names the header trap: the authorizer must see only gateway-controlled values for scheme, host and path. It fails closed and makes the authorizer highly available. It handles non-browser clients with tokens rather than redirects. It makes the gateway the only network path to the tool, because a wall with a side door is not a wall.

## What to build next

Pick D1 and apply the common NetworkPolicy first. Then [[09 - Grafana and Airflow via OIDC]] moves the two tools that have their own login to Hydra, where the wall is not needed because the tools check sessions themselves.

**Next:** [[09 - Grafana and Airflow via OIDC]]
