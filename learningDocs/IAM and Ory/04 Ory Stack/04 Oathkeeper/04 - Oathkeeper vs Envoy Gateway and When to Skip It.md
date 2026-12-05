#iam-ory #ory-stack #oathkeeper

# Oathkeeper vs Envoy Gateway and when to skip it

> [!abstract] What you will learn
> - What Envoy Gateway v1.9.1's `SecurityPolicy` can do on its own: OpenID Connect login, JWT (JSON Web Token) validation, claim-based authorization, and external authorization.
> - How a `SecurityPolicy` with `extAuth` turns into Envoy's `ext_authz` filter, and how to wire it to Oathkeeper's decision API, run live with Envoy v1.39.1 (the proxy Envoy Gateway v1.9.1 ships).
> - Three traps found in that run: Oathkeeper's login redirect needs the `Accept` header forwarded, forwarding `X-Forwarded-*` headers lets a client choose which rule Oathkeeper evaluates, and Envoy's JWT filter as configured by Envoy Gateway accepts tokens without `exp`.
> - When Oathkeeper is the right tool, and when it is unnecessary complexity on top of the gateway you already run.
> - What this means for the homelab's vmui login wall.

## The problem

The homelab already runs Envoy Gateway v1.9.1 as its Kubernetes Gateway API implementation (`infrastructure/controllers/envoy-gateway.yaml` in the lab repository). Envoy Gateway has its own security features, configured with a `SecurityPolicy` custom resource. Adding Oathkeeper means another deployment, another configuration language and another hop. Sometimes that buys a lot; sometimes it buys nothing. This chapter compares them feature by feature and then runs the combination that makes most sense when you do want both.

**Envoy Gateway** is a controller that turns Gateway API resources (`Gateway`, `HTTPRoute`) and its own extensions (`SecurityPolicy`, `BackendTrafficPolicy` and others) into configuration for Envoy proxy instances. **Envoy** itself is the proxy; its features come as filters, for example `ext_authz` (external authorization), `jwt_authn` (JWT validation) and `oauth2` (an OAuth 2.0 and OpenID Connect login flow).

## What a SecurityPolicy can do

`SecurityPolicySpec` in `api/v1alpha1/securitypolicy_types.go` at `v1.9.1` has these security fields, attached to a `Gateway` or `HTTPRoute` through `targetRefs`:

| Field | What it does | Envoy filter |
|---|---|---|
| `oidc` | Runs the OpenID Connect authorization code flow itself, stores the tokens in encrypted cookies, refreshes them | `oauth2` |
| `jwt` | Validates bearer JWTs against a remote or local JWKS (JSON Web Key Set), issuer and audiences; copies claims into headers | `jwt_authn` |
| `authorization` | Allow or deny by client IP range, JWT claims and scopes, headers, methods and paths, CEL (Common Expression Language) expressions, or GeoIP | RBAC (role-based access control) |
| `extAuth` | Asks an external HTTP or gRPC service per request | `ext_authz` |
| `basicAuth`, `apiKeyAuth` | Static credentials from a Secret | basic auth, API key |
| `cors`, `csrf` | Browser protections | CORS, CSRF |

Notes from the type definitions (`api/v1alpha1/oidc_types.go`, `jwt_types.go`, `ext_auth_types.go`):

- **OIDC.** `refreshToken` defaults to `true`; `defaultRefreshTokenTTL` defaults to one week when the refresh token has no expiry of its own; tokens are encrypted in cookies unless `disableTokenEncryption`; the cookies are scoped to the request host unless `cookieDomain` is set; `logoutPath` (default `/logout`) is "The path to log a user out, clearing their credential cookies". The Envoy Gateway docs add: "EG OIDC authentication requires the redirect URL to be HTTPS" ([OIDC Authentication](https://gateway.envoyproxy.io/v1.9/tasks/security/oidc/), v1.9 docs in the `envoyproxy/gateway` repository at `v1.9.1`, read 2026-11-29).
- **JWT.** Providers have `issuer`, `audiences`, `remoteJWKS` or `localJWKS`, `claimToHeaders`, `extractFrom`. There is no field for Envoy's `require_expiration`, and the translator does not set it (no reference in `internal/` or `api/`). The Envoy proto says `require_expiration` "Requires that the credential contains an expiration" (`jwt_authn/v3/config.proto` at Envoy `v1.39.1`), so without it a token with no `exp` is accepted. The demo confirms this.
- **ExtAuth.** `headersToExtAuth`: "If not specified, … Only the following headers will be included in the check request to an HTTP authorization server: Host, Method, Path, Content-Length, and Authorization." `headersToBackend` copies named response headers from the authorization service into the upstream request ("coexisting headers will be overridden"). `failOpen` defaults to `false`. `statusOnError` defaults to `403` and accepts only `4xx` and `5xx`.

## How extAuth becomes ext_authz

`extAuthConfig` and `httpService` in `internal/xds/translator/extauth.go` map the fields one to one:

| SecurityPolicy | Envoy `ext_authz` |
|---|---|
| `extAuth.http.path` | `http_service.path_prefix` (the original path is appended) |
| `extAuth.headersToExtAuth` | `allowed_headers` (exact, case-insensitive) |
| `extAuth.http.headersToBackend` | `http_service.authorization_response.allowed_upstream_headers` |
| `extAuth.failOpen` | `failure_mode_allow` |
| `extAuth.timeout` (default 10 s) | `http_service.server_uri.timeout` |
| `extAuth.statusOnError` | `status_on_error` |

`allowed_client_headers` is not set, and Envoy's proto says that when it is not set, "all the authorization response headers, except `Authority (Host)`, will be in the response to the client" for denied requests. So Oathkeeper's `302 Location` and `WWW-Authenticate` reach the browser.

## Oathkeeper and Envoy Gateway compared

| Capability | Envoy Gateway v1.9.1 alone | Oathkeeper v26.2.0 |
|---|---|---|
| Browser login for apps that cannot do OIDC | `oidc`: the gateway is the OIDC client; tokens live in its cookies | Needs Kratos (or another session store); Oathkeeper only checks the session |
| Kratos session cookies | Only through `extAuth` (to Oathkeeper or your own service) | `cookie_session` |
| JWT validation | `jwt`: issuer, audiences, JWKS; no way to require `exp` | `jwt`: algorithms, issuers, audiences, scopes; `exp` optional |
| Opaque tokens (introspection) | Only through `extAuth` | `oauth2_introspection` with optional cache |
| Per-object permissions (Keto) | Only through `extAuth` | `remote_json` |
| Claim and scope rules | `authorization` with JWT claims, scopes and CEL | Scope checks; anything richer goes to a remote authorizer |
| Mint a signed identity token for upstreams | No equivalent | `id_token` mutator |
| Configuration | Kubernetes resources, validated by the API server | YAML rules file, hot-reloaded |
| Extra moving parts | None beyond the gateway | One more Deployment, rules repository, key set |

## Seeing it: Envoy ext_authz to Oathkeeper, and Envoy's JWT filter

The demo does not use a Kubernetes cluster. It runs the data plane directly: Envoy v1.39.1 (`docker.io/envoyproxy/envoy:distroless-v1.39.1`, the default proxy image in Envoy Gateway v1.9.1's `api/v1alpha1/shared_types.go`) with a hand-written configuration that mirrors what the translator above generates, Oathkeeper v26.2.0 in decision mode, Kratos v26.2.0 and an echo upstream. The Kubernetes manifests are validated separately against the v1.9.1 CRDs (custom resource definitions). Files: `demos/04-ory/04-04-envoy-ext-authz/`.

Four Envoy listeners, identical except for the filter configuration:

| Port | Listener | Filter |
|---|---|---|
| 21533 | `gateway` | `ext_authz`, `allowed_headers: [cookie]` (like `headersToExtAuth: ["cookie"]`) |
| 21534 | `gateway_accept` | the same plus `accept` |
| 21538 | `gateway_lax_headers` | the same plus `x-forwarded-uri` and `x-forwarded-host` |
| 21539 | `gateway_jwt` | `jwt_authn` with `issuer` and `audiences`, as a `jwt` provider generates |

The `ext_authz` part of `envoy.yaml` for the first listener:

```yaml
- name: envoy.filters.http.ext_authz
  typed_config:
    "@type": type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz
    transport_api_version: V3
    allowed_headers:
      patterns:
      - {exact: cookie, ignore_case: true}
    http_service:
      path_prefix: /decisions
      server_uri: {uri: "http://127.0.0.1:21535/decisions", cluster: oathkeeper, timeout: 10s}
      authorization_response:
        allowed_upstream_headers:
          patterns:
          - {exact: x-user-id, ignore_case: true}
          - {exact: x-user-email, ignore_case: true}
```

The JWT listener:

```yaml
- name: envoy.filters.http.jwt_authn
  typed_config:
    "@type": type.googleapis.com/envoy.extensions.filters.http.jwt_authn.v3.JwtAuthentication
    providers:
      partner:
        issuer: https://partner.example.net
        audiences: [https://api.example.com]
        local_jwks: {filename: /keys/partner-jwks.json}
    rules:
    - match: {prefix: "/"}
      requires: {provider_name: partner}
```

Oathkeeper's rules (glob matching; the `app` rule uses `cookie_session` with the Kratos settings from [[02 - Oathkeeper Rules]], a header mutator for `X-User-Id` and `X-User-Email`, and a `redirect` error handler for `Accept: text/html`):

```yaml
- id: public
  match: {url: "http://app.example.com/public/<**>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators: [{handler: noop}]
- id: app
  match: {url: "http://app.example.com/app/<**>", methods: [GET]}
  authenticators: [{handler: cookie_session}]
  authorizer: {handler: allow}
  mutators: [{handler: header}]
  errors: [{handler: redirect}]
```

The rules have no `upstream`: in decision mode Envoy routes. All curl requests send `Host: app.example.com`; Envoy passes the `Host` header to Oathkeeper, which matches on it.

Output (Envoy v1.39.1, Oathkeeper and Kratos v26.2.0, Go 1.27.4, containers under Podman 5.4.2, captured 2026-11-29). Two runs were identical except for the identity ID and cookie value:

```text
Asha's identity id: 604dc3d7-ff5b-48e3-84bf-fd0ab7d438bb

== Envoy v1.39.1 ext_authz -> Oathkeeper /decisions (allowed_upstream_headers: x-user-id, x-user-email)
-- 1. browser, no session
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorized"}}
-- 2. browser, no session, listener that also forwards the accept header
HTTP/1.1 302 Found
location: http://127.0.0.1:21530/self-service/login/browser?return_to=http%3A%2F%2Fapp.example.com%2Fapp%2Fprofile
<a href="http://127.0.0.1:21530/self-service/login/browser?return_to=http%3A%2F%2Fapp.example.com%2Fapp%2Fprofile">Found</a>.
-- 2b. API client, no session, same listener
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorized"}}

-- 3. Asha's session cookie, plus a forged X-User-Id
HTTP/1.1 200 OK
upstream saw GET /app/profile
  Host: app.example.com
  X-User-Id: 604dc3d7-ff5b-48e3-84bf-fd0ab7d438bb
  X-User-Email: asha@example.com
  Cookie: ory_kratos_session=MTc5NTkyMzM1NHxqUUk4e...VKJ-FQ8=
-- 4. public route (noop mutator), forged X-User-Id
HTTP/1.1 200 OK
upstream saw GET /public/hello
  Host: app.example.com
  X-User-Id: ravi
-- 5. Mallory adds X-Forwarded-Uri: /public/hello to a request for /app/profile
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorized"}}

-- 6. The same against a listener whose allowed_headers also lists x-forwarded-uri and x-forwarded-host
HTTP/1.1 200 OK
upstream saw GET /app/profile
  Host: app.example.com

== What Oathkeeper decided (its log)
granted=False http://app.example.com/app/profile
granted=False http://app.example.com/app/profile
granted=False http://app.example.com/app/profile
granted=True  http://app.example.com/app/profile
granted=True  http://app.example.com/public/hello
granted=False http://app.example.com/app/profile
granted=True  http://app.example.com/public/hello

== Envoy jwt_authn with issuer and audiences set (what a SecurityPolicy jwt provider generates)
valid      upstream saw GET /public/x Host: 127.0.0.1:21539 -> HTTP 200 
no exp     upstream saw GET /public/x Host: 127.0.0.1:21539 -> HTTP 200 
wrong aud  Audiences in Jwt are not allowed -> HTTP 403 
expired    Jwt is expired -> HTTP 401 
no token   Jwt is missing -> HTTP 401

== Oathkeeper stops; Envoy's behaviour with the default failure_mode_allow: false
HTTP/1.1 403 Forbidden
```

### Reading the output

- **Step 1:** a browser without a session got a JSON `401`, not the login redirect the Oathkeeper rule asks for. Envoy sends only `Host`, method, path, `Content-Length`, `Authorization` and the listed `cookie` to Oathkeeper, so Oathkeeper never saw `Accept: text/html` and its `redirect` handler's `when` did not match. **Add `accept` to `headersToExtAuth`** if you want Oathkeeper to redirect browsers.
- **Steps 2 and 2b:** with `accept` forwarded, the browser got the `302` to Kratos and the API client still got `401`. Envoy passed Oathkeeper's status, `Location` and body through, as the proto describes for an unset `allowed_client_headers`. The Envoy Gateway task page says unauthorized requests are "denied with a 403 (Forbidden) response"; that is the example service's behaviour, while Envoy relays whatever an HTTP authorization service returns. `return_to` uses `http://` because Oathkeeper reconstructs the scheme from its own connection; behind TLS you must forward `X-Forwarded-Proto` or write rules and redirect targets with that in mind.
- **Step 3:** Envoy replaced the forged `X-User-Id: ravi` with Oathkeeper's value (`allowed_upstream_headers` overrides). The Kratos session cookie still reached the upstream.
- **Step 4:** on a route whose Oathkeeper rule sets no `X-User-Id`, the forged header passed through untouched. `headersToBackend` only overwrites headers the authorization response actually contains. Either have every rule set the identity headers (to `guest` or empty), or strip them in the `HTTPRoute` with a `RequestHeaderModifier` filter, or use token injection ([[03 - Edge Authentication Patterns]]).
- **Steps 5 and 6, the bypass:** with the default header list, a client-supplied `X-Forwarded-Uri` never reached Oathkeeper. On the listener that forwards `x-forwarded-uri`, Mallory requested `/app/profile` without a session, Oathkeeper evaluated `/public/hello` (log line 7: granted), and Envoy forwarded her request for `/app/profile` to the upstream. Oathkeeper's decision API trusts those headers unconditionally ([[01 - What Oathkeeper Is]]), so **never list `x-forwarded-*` in `headersToExtAuth`**.
- **JWT listener:** issuer and audience were enforced (`403` for the wrong audience), expiry was enforced when present, and a token **without `exp` was accepted**. Envoy Gateway's `jwt` provider has no field to require it.
- **Last step:** with Oathkeeper stopped, Envoy failed closed with `403`, the default `statusOnError`. With `failOpen: true` it would have let the request through.

### The SecurityPolicy manifests

`k8s/securitypolicy-extauth-oathkeeper.yaml` is what steps 2 to 6 look like on a cluster, with the lessons applied:

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: app-oathkeeper
  namespace: app
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: app
  extAuth:
    http:
      backendRefs:
        - name: oathkeeper-api
          namespace: ory
          port: 4456
      path: /decisions
      headersToBackend: ["x-user-id", "x-user-email"]
    headersToExtAuth: ["cookie", "accept"]
    failOpen: false
    timeout: 2s
---
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: allow-app-securitypolicy
  namespace: ory
spec:
  from:
    - group: gateway.envoyproxy.io
      kind: SecurityPolicy
      namespace: app
  to:
    - group: ""
      kind: Service
      name: oathkeeper-api
```

The `ReferenceGrant` is needed because the policy in namespace `app` refers to a Service in namespace `ory`. The folder also has an OIDC policy with Hydra as provider (`securitypolicy-oidc-hydra.yaml`), a JWT policy for Hydra access tokens (`securitypolicy-jwt-hydra.yaml`) and one deliberately invalid policy. `k8s/validate.sh` downloads the v1.9.1 CRDs from the release (checking the SHA-256 published on the GitHub release, `613fac22…`) and validates each `SecurityPolicy` against the CRD's OpenAPI schema with Python `jsonschema`, offline (`validate.py` cuts each error message at 110 characters, which is why the second line stops mid-list):

```text
securitypolicy-extauth-oathkeeper.yaml: SecurityPolicy/app-oathkeeper: valid
securitypolicy-invalid-redirect-on-error.yaml: SecurityPolicy/app-oathkeeper-redirect: INVALID at spec.extAuth.statusOnError: 302 is not one of [400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 4
securitypolicy-jwt-hydra.yaml: SecurityPolicy/api-jwt: valid
securitypolicy-oidc-hydra.yaml: SecurityPolicy/app-oidc: valid
```

The schema check does not evaluate the CRD's CEL rules (`x-kubernetes-validations`); a real API server does. The invalid example shows why you cannot make Envoy Gateway itself redirect on an authorization failure: `statusOnError` cannot be a `3xx`. The redirect has to come from the authorization service, which is what Oathkeeper's `redirect` handler provides.

> [!question] Verify against current documentation
> Envoy Gateway's API is `v1alpha1` and changes between minor releases. Fields named here are from the `v1.9.1` tag; check the CRDs of the version you run.

## What each party trusts

| Party | Trusts | So |
|---|---|---|
| Envoy (ext_authz) | Oathkeeper's status code and listed response headers | Oathkeeper's API Service must be reachable only from the gateway |
| Oathkeeper (decision mode) | `Host`, path and any forwarded `X-Forwarded-*` | The gateway must not forward client `X-Forwarded-*` headers |
| Envoy (oidc) | The OIDC provider, and its own encrypted cookies | Protect the HMAC (message signing) and encryption secrets Envoy Gateway generates; logout clears only the gateway's cookies |
| Upstream | Headers named in `headersToBackend` | Every route must set or strip them |

## How it looks in Ory

- The decision endpoint and its header handling are in `api/decision.go` ([[01 - What Oathkeeper Is]]).
- Kratos is not an OpenID Connect provider. If you want Envoy Gateway's `oidc` in front of an app with Ory, the provider is Hydra, with Kratos as Hydra's login and consent app ([[09 - Hydra and Kratos Together]]). Each gateway-protected app then becomes a Hydra OAuth client, and the gateway holds Hydra tokens in its cookies.
- Hydra JWT access tokens carry `typ: JWT` and `scp` as a list ([[11 - JWT Anatomy]]); Envoy Gateway's `authorization` rules can match scopes, so a `jwt` plus `authorization` policy can replace an Oathkeeper `jwt` rule for APIs. Neither checks `typ`, and neither can require `exp`.

## In the homelab

The lab's `todo.md` lists "Login wall for vmui with an Envoy Gateway SecurityPolicy". vmui is published by the `victoria-metrics-single` chart's built-in route (`apps/homelab/monitoring/victoria-metrics.yaml`) on two hostnames: `metrics.lab.sanskararora.in` (HTTPS listener) and `metrics.sunny` (the plain-HTTP `http` listener). Three options, for you to choose; none is applied here:

| Option | How | Pros | Cons |
|---|---|---|---|
| A. `SecurityPolicy` `oidc` on the vmui route, provider Hydra (Kratos as login) | Hydra client for the gateway; Secret with its client secret | No Oathkeeper; Envoy Gateway does the flow | Needs Hydra in place; separate OIDC cookies per host; the docs require an HTTPS redirect URL, so `metrics.sunny` over plain HTTP cannot use it |
| B. `SecurityPolicy` `extAuth` to Oathkeeper, `cookie_session` against Kratos | Oathkeeper in decision mode; manifests like the demo's | One Kratos session across every tool; Keto checks later; instant revocation | One more Deployment and rule file; must get the header lists right |
| C. `SecurityPolicy` `extAuth` to a small service of your own that calls Kratos `whoami` | 50 lines of Go | No new Ory component | You maintain the security-critical code Oathkeeper already has |

Whichever you pick, the policy attaches to an `HTTPRoute`, and the vmui route covers both hostnames. Before adding a login wall, decide whether `metrics.sunny` (plain HTTP, no TLS) should keep serving vmui at all, because a session cookie sent over plain HTTP is readable on the LAN ([[03 - Cookies in Depth]]). The capstone develops this decision ([[02 - Capstone Architecture Options and Trust Boundaries]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Browsers get `401` JSON instead of the login page | `accept` not in `headersToExtAuth` |
| Requests are let in for the wrong path | `x-forwarded-uri` or `x-forwarded-host` listed in `headersToExtAuth` |
| Oathkeeper never sees the cookie | `cookie` missing from `headersToExtAuth` (HTTP ext auth sends no cookies by default) |
| Upstream receives a client-forged identity header | Rule for that path sets no header; `headersToBackend` only overwrites present headers |
| Every request `403` | Oathkeeper unreachable (Service name, port, missing `ReferenceGrant`); fail-closed default |
| Every request passes during an Oathkeeper outage | `failOpen: true` |
| JWTs without expiry accepted at the gateway | Envoy Gateway `jwt` provider cannot require `exp` |
| OIDC login loops on a plain-HTTP hostname | OIDC needs an HTTPS redirect URL and secure cookies |

## Debugging

- Run Envoy's configuration locally as the demo does (`envoy --mode validate -c envoy.yaml` checks it without serving).
- On a cluster, `egctl config envoy-proxy` dumps the generated configuration; look for the `ext_authz` filter and its `allowed_headers`.
- Watch Oathkeeper's log for the URL it evaluated (`http_url`) and compare it with the URL the client requested.
- Call Oathkeeper's `/decisions` directly with exactly the headers Envoy would send, from a pod in the gateway's namespace.

## When to skip Oathkeeper

| Situation | Choice |
|---|---|
| Apps speak OpenID Connect themselves (Grafana, Airflow) | No Oathkeeper for them; register them as Hydra clients |
| One app, no Kratos sessions, only "is this person logged in" | Envoy Gateway `oidc` with Hydra as provider |
| APIs with JWT access tokens and scope rules | Envoy Gateway `jwt` plus `authorization`; add Oathkeeper only if you need introspection or Keto |
| Several apps sharing one Kratos session, instant revocation wanted | Envoy Gateway `extAuth` to Oathkeeper `cookie_session` |
| Opaque tokens, per-object permissions with Keto, or signed identity tokens for upstreams | Oathkeeper, in decision mode behind the gateway |
| No gateway at all | Oathkeeper in proxy mode, or a gateway with these features |

## Key takeaways

- Envoy Gateway v1.9.1 can run OIDC login, validate JWTs and authorize by claims without Oathkeeper.
- Oathkeeper adds Kratos session checks, introspection, Keto authorization and signed identity tokens; you reach it through `SecurityPolicy` `extAuth`.
- `headersToExtAuth` must include `cookie`, and `accept` if Oathkeeper should redirect browsers. It must never include `x-forwarded-*`.
- `headersToBackend` overwrites only headers the authorization response contains; routes that do not set identity headers pass forged ones through.
- Envoy Gateway's `jwt` provider accepts tokens without `exp`; it cannot be configured to require it.
- `extAuth` fails closed by default with `403`, and `statusOnError` cannot be a redirect.

## Common misconceptions

- **"Envoy Gateway needs Oathkeeper to protect apps."** For OIDC login and JWT validation it does not.
- **"ext_authz sends the whole request to the authorizer."** HTTP ext auth sends five headers by default; everything else must be listed.
- **"Forwarding more headers to Oathkeeper is harmless."** Forwarding `X-Forwarded-Uri` lets clients choose the rule.
- **"A gateway's JWT filter is stricter than Oathkeeper."** Both accept tokens without `exp` in these configurations; neither checks `typ`.
- **"Logging out at the gateway logs the user out."** Envoy Gateway's `logoutPath` clears its own cookies; the provider's session survives unless `endSessionEndpoint` is used.

## Self-check questions

1. Which headers does Envoy send to an HTTP authorization service when `headersToExtAuth` is empty?
2. Why did step 1 return `401` instead of a redirect, and what fixed it?
3. Explain step 6: what did Oathkeeper evaluate, and what did the upstream receive?
4. Why did the forged `X-User-Id` survive in step 4 but not in step 3?
5. Which option in the homelab table cannot work for `metrics.sunny`, and why?
6. What happens to requests when Oathkeeper is down, by default, and which field changes it?

> [!success]- Answers
> 1. `Host`, method, path, `Content-Length` and `Authorization` (per `ext_auth_types.go` and Envoy's `ext_authz.proto`).
> 2. Oathkeeper never received the `Accept` header, so its `redirect` handler's `when` did not match and the JSON fallback answered. Adding `accept` to the allowed headers (listener on port 21534) fixed it.
> 3. Oathkeeper evaluated `http://app.example.com/public/hello` (taken from the client's `X-Forwarded-Uri`), matched the anonymous `public` rule and allowed it; Envoy then forwarded the original request for `/app/profile` to the upstream without any identity.
> 4. In step 3 Oathkeeper's response contained `X-User-Id`, and Envoy overwrites listed headers that are present in the response. In step 4 the `public` rule's `noop` mutator returned no such header, so there was nothing to overwrite.
> 5. Option A (gateway OIDC): Envoy Gateway requires an HTTPS redirect URL, and `metrics.sunny` is served on the plain-HTTP listener.
> 6. Envoy fails closed with `403` (`statusOnError` default, `failOpen: false`). `failOpen: true` lets requests through when the authorization service cannot be reached.

## Exercises

1. Add a `RequestHeaderModifier` filter to an `HTTPRoute` that removes `X-User-Id` and `X-User-Email` from client requests, and explain why it must run before `ext_authz` adds them (check the filter order in Envoy Gateway's generated configuration).
2. Change the demo's JWT listener to set `require_expiration: true` and confirm the `no exp` token fails. Then explain why you cannot do this through a `SecurityPolicy`.
3. Write a `SecurityPolicy` with `jwt` and `authorization` that admits only Hydra tokens with scope `reports.read`, validate it with `k8s/validate.sh`, and list which Oathkeeper `jwt` options it replaces.
4. Draft (do not apply) the vmui option you prefer for the homelab, with every resource it needs, and list what you would test before merging it.
5. Measure the latency added by the `ext_authz` hop in the demo with 1,000 sequential requests, with and without Oathkeeper's `cookie_session` call.

## What changed in your mental model?

Before: Oathkeeper or a gateway, pick one. After: the gateway already covers OIDC login and JWT checks, and Oathkeeper is worth adding when you need what only it has: Kratos sessions, introspection, Keto, or identity tokens minted at the edge. When the two are combined, the security of the setup lives in three short header lists, and getting one of them wrong either breaks browser logins or lets a client pick the rule that judges it.

## Can you explain this to a teammate?

A teammate added `x-forwarded-uri` to `headersToExtAuth` "so Oathkeeper sees the real path". Using steps 5 and 6, explain in two minutes why that is a bypass, and what Oathkeeper already uses to learn the path.

## Red-team this design

> An `HTTPRoute` for `admin.example.com` has a `SecurityPolicy` with `extAuth` to Oathkeeper, `headersToExtAuth: ["*"]` written as a list of every header the team could think of, including `x-forwarded-host` and `x-forwarded-uri`, `headersToBackend: ["x-user-id", "x-roles"]`, and `failOpen: true` "so an Oathkeeper upgrade doesn't take the admin panel down". Oathkeeper's API Service is a `LoadBalancer` so other clusters can use it. The admin panel trusts `x-roles`.

What can go wrong?

> [!success]- Discussion
> - **Forwarded `x-forwarded-*`:** clients pick the URL Oathkeeper evaluates, as in step 6, and reach admin pages under a public rule's decision.
> - **`failOpen: true`:** any Oathkeeper outage, restart or misconfiguration makes the admin panel public.
> - **Oathkeeper API as a `LoadBalancer`:** anyone who can reach it can query decisions and read identity headers; `/rules` reveals the rule set.
> - **`x-roles` trusted:** on any path whose rule does not set it, a client-supplied `x-roles: admin` passes through.
> - **Better design:** `headersToExtAuth: ["cookie", "accept"]` only; `failOpen: false`; Oathkeeper API as `ClusterIP` with a network policy allowing only the gateway; every rule sets identity headers or the route strips them; roles checked by Keto or carried in an Oathkeeper-signed token rather than a plain header.

## Common interview and system-design question

*"You run Envoy Gateway on Kubernetes. How would you add login and authorization for internal tools?"* A strong answer starts with what the gateway does natively (OIDC with a provider such as Hydra, JWT plus claim authorization), then explains when to add an external authorizer such as Oathkeeper (shared Kratos sessions, introspection, relationship-based permissions, signed identity tokens). It describes exactly which headers go to the authorizer and back, why forwarded headers are dangerous, fail-closed behaviour, and that the tools must be reachable only through the gateway. Strong candidates mention the `exp` gap in the JWT filter and logout semantics of gateway-held OIDC sessions.

## What to build next

Do exercise 1, then draft the vmui option you prefer (exercise 4) and keep it for the capstone. [[Lab 11 - Protecting an API with Oathkeeper]] builds a full Oathkeeper deployment, and [[08 - API Gateway Authorization]] turns this chapter into a reusable architecture pattern. Next in this module: enterprise SSO (single sign-on) through Ory Polis.

**Next:** [[01 - Ory Polis - Enterprise SSO as OAuth]]
