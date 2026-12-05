#iam-ory #labs #oathkeeper

# Lab 11 - Protecting an API with Oathkeeper

> [!abstract] What you will learn
> - How to put Oathkeeper v26.2.0 in front of an API in both of its modes: as a reverse proxy, and as the decision service behind Envoy's external authorization filter (`ext_authz`).
> - How to configure the `jwt` authenticator so that it accepts only access tokens meant for this API: from the right issuer, for the right audience, with the right scope, and why "the signature is valid" is not enough.
> - How to ask Keto from a rule with `remote_json`, and why every value in its payload must go through `toJson` behind a narrow path pattern.
> - How the API behind the gateway refuses anything that did not come through it, by verifying a short-lived JWT (JSON Web Token) that Oathkeeper signs.
> - Which Envoy setting lets a caller choose the rule Oathkeeper evaluates, and why the API's own check still matters.
> - How to read Oathkeeper's errors and logs to tell an authentication failure from an authorization failure.

## Objective

The documents API (`api.example.com`) must accept only Hydra access tokens issued for it, ask Keto whether the caller may read the document, and refuse every request that did not pass that check. Asha owns `q3-plan`, Ravi may view it, Mallory may not. You build the rule that does this, then a "lax" twin of it configured the way many examples show, and fire six kinds of tokens and two kinds of tricks at both. Part 2 moves the same rules behind Envoy, the way an Envoy Gateway `SecurityPolicy` with external authorization would call Oathkeeper in Kubernetes.

The chapters behind this lab are [[01 - What Oathkeeper Is]], [[02 - Oathkeeper Rules]], [[03 - Edge Authentication Patterns]] and [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]; the pattern is [[08 - API Gateway Authorization]].

> [!warning] Lab configuration
> Hydra runs with `--dev` over plain HTTP so that the token script can use Hydra's CSRF (cross-site request forgery) cookies without TLS (`--dev` makes them non-`Secure`, `CookieSecure` in `driver/config/provider.go`). The Hydra admin APIs stand in for the login and consent app; [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] shows the real one. Oathkeeper's API port, Hydra's and Keto's admin ports have no authentication and listen on `127.0.0.1` only.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Hydra v26.2.0 binary from `demos/build-ory.sh` (or `ORY_BIN=/dir/with/hydra`), Docker or rootless Podman with `oryd/keto:v26.2.0`, `oryd/oathkeeper:v26.2.0` and `envoyproxy/envoy:distroless-v1.39.1`, Go 1.27, Python 3 and curl. No browser, no Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock`. All containers use host networking.
- Reading: the four Oathkeeper chapters above, [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] and [[03 - Resource Indicators and Audience]].
- Ports 23940 to 23953 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-11-oathkeeper-api/`.

## Architecture

```mermaid
flowchart LR
    C["Caller with a Hydra access token"]
    subgraph P1["Part 1: proxy mode"]
        OP["Oathkeeper proxy :23948"]
    end
    subgraph P2["Part 2: decision mode"]
        EV["Envoy gateway :23952 (gateway_lax :23953)"]
        OD["Oathkeeper API :23949 /decisions"]
    end
    H["Hydra production :23940 (JWKS)"]
    HS["Hydra staging :23942 (JWKS)"]
    K["Keto read :23944"]
    API["docs API :23951 (accepts only Oathkeeper's JWT)"]
    C --> OP
    C --> EV
    EV -->|"ext_authz: method, path, Authorization"| OD
    OP -->|"fetch keys"| H
    OP -->|"fetch keys"| HS
    OP -->|"remote_json check"| K
    OD --> K
    OP -->|"request + Oathkeeper JWT"| API
    EV -->|"request + Oathkeeper JWT"| API
    API -->|"own check"| K
    API -->|"Oathkeeper JWKS from :23949"| OD
```

What each component decides:

| Question | Decided by | With |
|---|---|---|
| Is this token genuine, for this API, from the right issuer, with the right scope? | Oathkeeper, `jwt` authenticator | Hydra's JWKS (JSON Web Key Set), `trusted_issuers`, `target_audience`, `required_scope` |
| May this subject view this document? | Keto, asked by Oathkeeper's `remote_json` authorizer | The relationship `Doc:q3-plan#owners@User:asha` and the model |
| Did this request pass the gateway? | The API | Oathkeeper's `id_token` mutator JWT (issuer `https://gateway.example.com/`, audience `docs-api`, 60 s) |
| May this subject view this document, again? | The API, before it answers | The same Keto check |
| Which rule applies (decision mode)? | Oathkeeper, from the method and path Envoy sends | Envoy's `allowed_headers` decide what Oathkeeper sees |

Two trust relationships matter most. Oathkeeper trusts every key in `jwks_urls`, here production's and staging's, because one gateway configuration serves both; only `trusted_issuers` tells them apart. The API trusts only Oathkeeper's key, so a valid Hydra token sent straight to it is worthless.

The request flow in proxy mode for Asha:

```mermaid
sequenceDiagram
    participant A as Asha's client
    participant O as Oathkeeper proxy
    participant H as Hydra JWKS
    participant K as Keto
    participant U as docs API
    A->>O: GET /docs/q3-plan, Host api.example.com, Authorization: Bearer Hydra JWT
    O->>H: GET /.well-known/jwks.json (cached)
    Note over O: signature, alg RS256, iss, aud, scope docs.read, exp
    O->>K: POST /relation-tuples/check {"object":"q3-plan","relation":"view","subject_set":{"object":"asha"}}
    K-->>O: 200 allowed
    O->>U: GET /docs/q3-plan, Authorization: Bearer Oathkeeper JWT (sub asha, aud docs-api)
    U->>K: own check
    U-->>A: 200
```

## Step 1: read the configuration

`hydra.yml` (production; `hydra-staging.yml` is the same with ports 23942 and 23943 and another system secret):

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 23940}
  admin: {host: 127.0.0.1, port: 23941}
urls:
  self:
    issuer: http://127.0.0.1:23940/
  login: http://127.0.0.1:23940/unused-login
  consent: http://127.0.0.1:23940/unused-consent
strategies:
  access_token: jwt
oauth2:
  pkce:
    enforced: true
secrets:
  system: ["lab-11-prod-system-secret-32-chars"]
log:
  level: warn
  format: json
```

`strategies.access_token: jwt` makes Hydra issue JWT access tokens instead of opaque ones, so the gateway can verify them offline ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

`namespaces.ts` and `keto.yml`:

```typescript
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Doc implements Namespace {
  related: {
    owners: User[]
    viewers: User[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) || this.related.owners.includes(ctx.subject),
  }
}
```

```yaml
dsn: memory
serve:
  read: {host: 127.0.0.1, port: 23944}
  write: {host: 127.0.0.1, port: 23945}
  metrics: {host: 127.0.0.1, port: 23946}
  opl: {host: 127.0.0.1, port: 23947}
namespaces:
  location: file:///config/namespaces.ts
  experimental_strict_mode: true
log:
  level: warn
  format: json
```

`oathkeeper.yml`:

```yaml
serve:
  proxy: {host: 127.0.0.1, port: 23948}
  api: {host: 127.0.0.1, port: 23949}
  prometheus: {host: 127.0.0.1, port: 23950}
access_rules:
  matching_strategy: regexp
  repositories: [file:///config/rules.yml]
authenticators:
  anonymous: {enabled: true, config: {subject: guest}}
  jwt:
    enabled: true
    config:
      # One Oathkeeper serving two environments: production Hydra and staging Hydra keys are both listed.
      jwks_urls:
        - http://127.0.0.1:23940/.well-known/jwks.json
        - http://127.0.0.1:23942/.well-known/jwks.json
      scope_strategy: exact
authorizers:
  allow: {enabled: true}
  remote_json:
    enabled: true
    config:
      remote: http://127.0.0.1:23944/relation-tuples/check
      payload: "{}"
mutators:
  id_token:
    enabled: true
    config:
      issuer_url: https://gateway.example.com/
      jwks_url: file:///keys/oathkeeper-jwks.json
      ttl: 60s
      claims: '{"aud": ["docs-api"]}'
errors:
  fallback: [json]
  handlers:
    json: {enabled: true, config: {verbose: true}}
log:
  level: warn
  format: json
```

`rules.yml`, the heart of the lab:

```yaml
# The rule this lab recommends: strict JWT checks, a narrow path regex, toJson in the Keto payload.
- id: docs-read
  match: {url: "http://api.example.com/docs/<[a-z0-9-]+>", methods: [GET]}
  authenticators:
    - handler: jwt
      config:
        allowed_algorithms: [RS256]
        trusted_issuers: ["http://127.0.0.1:23940/"]
        target_audience: ["https://api.example.com"]
        required_scope: [docs.read]
  authorizer:
    handler: remote_json
    config:
      payload: '{"namespace":"Doc","object":{{ printIndex .MatchContext.RegexpCaptureGroups 0 | toJson }},"relation":"view","subject_set":{"namespace":"User","object":{{ .Subject | toJson }},"relation":""}}'
  mutators: [{handler: id_token}]
  upstream: {url: "http://127.0.0.1:23951"}

# The same route configured the way many examples show it: keys only, any path, values pasted into JSON.
- id: lax-docs-read
  match: {url: "http://api.example.com/lax/docs/<.+>", methods: [GET]}
  authenticators: [{handler: jwt}]
  authorizer:
    handler: remote_json
    config:
      payload: '{"namespace":"Doc","relation":"view","subject_set":{"namespace":"User","object":"{{ print .Subject }}","relation":""},"object":"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}"}'
  mutators: [{handler: id_token}]
  upstream: {url: "http://127.0.0.1:23951"}

# A public page: anonymous callers get the subject "guest".
- id: public
  match: {url: "http://api.example.com/public/<[a-z]+>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators: [{handler: id_token}]
  upstream: {url: "http://127.0.0.1:23951"}
```

Compare the two document rules line by line:

| Setting | `docs-read` | `lax-docs-read` | What the difference allows |
|---|---|---|---|
| Path pattern | `<[a-z0-9-]+>` | `<.+>` | Any characters, including quotes, reach the Keto payload |
| `allowed_algorithms` | `[RS256]` | default | Algorithms the operator did not choose ([[12 - JWT Algorithms, Keys and JWKS]]) |
| `trusted_issuers` | production only | not set | Any issuer whose key is in `jwks_urls`, staging included |
| `target_audience` | `https://api.example.com` | not set | Tokens for other APIs, and ID tokens |
| `required_scope` | `docs.read` | not set | Tokens the user never consented to use for documents |
| Keto payload | `toJson` on both values | values pasted between quotes | JSON injection into the check request |

Oathkeeper's `jwt` authenticator checks `iss` and `aud` only when they are configured, treats `exp` as optional and never checks the JWT `typ` header ([[03 - Edge Authentication Patterns]] captured all three). Nothing in the lax rule is a typo; it is what "keys only" means.

`envoy.yaml`, the two Envoy listeners of Part 2. They differ only in `allowed_headers`, the headers Envoy copies from the caller's request into its check request to Oathkeeper's `/decisions`; `allowed_upstream_headers` copies Oathkeeper's `Authorization` (the `id_token` mutator's JWT) into the request to the API, and `failure_mode_allow: false` refuses the request when Oathkeeper cannot be reached:

```yaml
# What an Envoy Gateway v1.9.1 SecurityPolicy with extAuth to Oathkeeper generates, written by hand.
# gateway: headersToExtAuth [authorization], headersToBackend [authorization].
# gateway_lax: the same plus x-forwarded-uri, the mistake from 04-04-envoy-ext-authz.
static_resources:
  listeners:
  - name: gateway
    address: {socket_address: {address: 127.0.0.1, port_value: 23952}}
    filter_chains:
    - filters:
      - name: envoy.filters.network.http_connection_manager
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
          stat_prefix: gateway
          route_config:
            virtual_hosts:
            - name: api
              domains: ["*"]
              routes:
              - match: {prefix: "/"}
                route: {cluster: upstream}
          http_filters:
          - name: envoy.filters.http.ext_authz
            typed_config:
              "@type": type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz
              transport_api_version: V3
              failure_mode_allow: false
              allowed_headers:
                patterns:
                - {exact: authorization, ignore_case: true}
              http_service:
                path_prefix: /decisions
                server_uri: {uri: "http://127.0.0.1:23949/decisions", cluster: oathkeeper, timeout: 2s}
                authorization_response:
                  allowed_upstream_headers:
                    patterns:
                    - {exact: authorization, ignore_case: true}
          - name: envoy.filters.http.router
            typed_config: {"@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router}
  - name: gateway_lax
    address: {socket_address: {address: 127.0.0.1, port_value: 23953}}
    filter_chains:
    - filters:
      - name: envoy.filters.network.http_connection_manager
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
          stat_prefix: gateway_lax
          route_config:
            virtual_hosts:
            - name: api
              domains: ["*"]
              routes:
              - match: {prefix: "/"}
                route: {cluster: upstream}
          http_filters:
          - name: envoy.filters.http.ext_authz
            typed_config:
              "@type": type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz
              transport_api_version: V3
              failure_mode_allow: false
              allowed_headers:
                patterns:
                - {exact: authorization, ignore_case: true}
                - {exact: x-forwarded-uri, ignore_case: true}
              http_service:
                path_prefix: /decisions
                server_uri: {uri: "http://127.0.0.1:23949/decisions", cluster: oathkeeper, timeout: 2s}
                authorization_response:
                  allowed_upstream_headers:
                    patterns:
                    - {exact: authorization, ignore_case: true}
          - name: envoy.filters.http.router
            typed_config: {"@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router}
  clusters:
  - name: upstream
    type: STATIC
    load_assignment:
      cluster_name: upstream
      endpoints:
      - lb_endpoints:
        - endpoint: {address: {socket_address: {address: 127.0.0.1, port_value: 23951}}}
  - name: oathkeeper
    type: STATIC
    load_assignment:
      cluster_name: oathkeeper
      endpoints:
      - lb_endpoints:
        - endpoint: {address: {socket_address: {address: 127.0.0.1, port_value: 23949}}}
```

## Step 2: read the API, the token script and the run script

`upstream/main.go` is the API from [[08 - API Gateway Authorization]]'s demo, reduced to reads: it accepts a request only with an RS256 JWT signed by a key from Oathkeeper's `/.well-known/jwks.json`, with issuer `https://gateway.example.com/`, audience `docs-api` and an `exp` in the future, then asks Keto itself and fails closed on any Keto answer other than `200` or `403`.

`tokens.py` gets real tokens from Hydra with the authorization code flow and PKCE, playing the browser with a cookie jar and the login and consent app with Hydra's admin API (as Lab 08's curl probes did):

```python
"""Gets tokens from a Hydra with the authorization code flow and PKCE. The admin API plays the login and consent app
(Lab 09 has Kratos in that role). Prints one JSON object: access_token, id_token.

usage: tokens.py PUBLIC ADMIN CLIENT_ID CLIENT_SECRET SUBJECT SCOPE [AUDIENCE]"""
import base64
import hashlib
import json
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import CookieJar

public, admin, client_id, client_secret, subject, scope = sys.argv[1:7]
audience = sys.argv[7] if len(sys.argv) > 7 else ""
redirect_uri = "https://app.example.com/callback"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()), NoRedirect)


def location(url):
    try:
        browser.open(url)
    except urllib.error.HTTPError as e:
        return e.headers["Location"]
    raise SystemExit("expected a redirect from " + url)


def accept(kind, challenge, body):
    req = urllib.request.Request(f"{admin}/admin/oauth2/auth/requests/{kind}/accept?{kind}_challenge={challenge}",
                                 data=json.dumps(body).encode(), method="PUT", headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req))["redirect_to"]


def param(url, name):
    return urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)[name][0]


verifier = secrets.token_urlsafe(32)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
q = {"client_id": client_id, "response_type": "code", "scope": scope, "redirect_uri": redirect_uri,
     "state": secrets.token_urlsafe(16), "nonce": secrets.token_urlsafe(16), "code_challenge": challenge, "code_challenge_method": "S256"}
if audience:
    q["audience"] = audience
loc = location(f"{public}/oauth2/auth?" + urllib.parse.urlencode(q))
loc = location(accept("login", param(loc, "login_challenge"), {"subject": subject}))
consent = param(loc, "consent_challenge")
loc = location(accept("consent", consent, {"grant_scope": scope.split(), "grant_access_token_audience": [audience] if audience else []}))
code = param(loc, "code")
auth = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
req = urllib.request.Request(f"{public}/oauth2/token", method="POST", headers={"Authorization": f"Basic {auth}"},
                             data=urllib.parse.urlencode({"grant_type": "authorization_code", "code": code,
                                                          "redirect_uri": redirect_uri, "code_verifier": verifier}).encode())
t = json.load(urllib.request.urlopen(req))
print(json.dumps({"access_token": t["access_token"], "id_token": t.get("id_token", "")}))
```

`run.sh` registers one client per Hydra (scopes `openid docs.read`, allowed audience `https://api.example.com`) and asks for six tokens:

| Token | Issuer | Audience | Scope | Represents |
|---|---|---|---|---|
| `asha` | production | `https://api.example.com` | `openid docs.read` | The correct token |
| `mallory` | production | the API | the same | A valid token for a user without access |
| `asha-no-audience` | production | none | the same | A token minted for another purpose |
| `asha-no-docs.read` | production | the API | `openid` | A token without the API scope |
| `asha-staging` | staging | the API | `openid docs.read` | A token from another environment; staging users choose their own subjects |
| `asha-id-token` | production | the client ID | | An ID token sent as if it were an access token |

```bash
#!/usr/bin/env bash
# Lab 11: protecting an API with Oathkeeper v26.2.0. Hydra v26.2.0 (production and staging) issues JWT access tokens,
# Oathkeeper checks them and asks Keto v26.2.0, the API verifies Oathkeeper's own JWT. Part 1: Oathkeeper as a
# reverse proxy. Part 2: Envoy in front, asking Oathkeeper's decision API (ext_authz).
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
export SQA_OPT_OUT=true PYTHONDONTWRITEBYTECODE=1
H=http://127.0.0.1:23940 HA=http://127.0.0.1:23941 S=http://127.0.0.1:23942 SA=http://127.0.0.1:23943
KR=http://127.0.0.1:23944 KW=http://127.0.0.1:23945 PROXY=http://127.0.0.1:23948 OK_API=http://127.0.0.1:23949
UP=http://127.0.0.1:23951 GW=http://127.0.0.1:23952 LAX=http://127.0.0.1:23953 AUD=https://api.example.com
IMG=docker.io/oryd/oathkeeper:v26.2.0
PIDS=()
KEYS=$(mktemp -d -p . tmp.XXXX); chmod 755 "$KEYS"
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null
  docker rm -f u34-lab11-keto u34-lab11-oathkeeper u34-lab11-envoy >/dev/null 2>&1
  rm -rf "$KEYS" bin
}
trap cleanup EXIT
wait_http() { for _ in $(seq 1 120); do curl -sf -o /dev/null "$1" && return; sleep 0.5; done; echo "timeout waiting for $1"; exit 1; }
j() { python3 -I -c "import sys,json; d=json.load(sys.stdin); print($1)"; }

go build -o bin/upstream ./upstream || exit 1
docker rm -f u34-lab11-keto u34-lab11-oathkeeper u34-lab11-envoy >/dev/null 2>&1
docker run --rm $IMG credentials generate --alg RS256 > "$KEYS/oathkeeper-jwks.json"; chmod 644 "$KEYS/oathkeeper-jwks.json"
"$BIN/hydra" serve all --dev --sqa-opt-out -c hydra.yml > "$KEYS/hydra.log" 2>&1 & PIDS+=($!)
"$BIN/hydra" serve all --dev --sqa-opt-out -c hydra-staging.yml > "$KEYS/hydra-staging.log" 2>&1 & PIDS+=($!)
docker run -d --name u34-lab11-keto --network host -v "$PWD:/config:ro" -e SQA_OPT_OUT=true docker.io/oryd/keto:v26.2.0 serve -c /config/keto.yml >/dev/null
docker run -d --name u34-lab11-oathkeeper --network host -v "$PWD:/config:ro" -v "$PWD/$KEYS:/keys:ro" $IMG serve --config /config/oathkeeper.yml >/dev/null
docker run -d --name u34-lab11-envoy --network host -v "$PWD:/config:ro" docker.io/envoyproxy/envoy:distroless-v1.39.1 -c /config/envoy.yaml --use-dynamic-base-id >/dev/null
./bin/upstream 127.0.0.1:23951 $OK_API/.well-known/jwks.json https://gateway.example.com/ docs-api $KR > "$KEYS/upstream.log" 2>&1 & PIDS+=($!)
wait_http $HA/health/ready; wait_http $SA/health/ready; wait_http $KR/health/ready; wait_http $OK_API/health/ready
for _ in $(seq 1 60); do curl -s -o /dev/null $GW/ && break; sleep 0.5; done
echo "hydra $("$BIN/hydra" version | awk '/^Version/{print $2}') (two instances), keto $(curl -s $KR/version | j 'd["version"]'), oathkeeper $(docker exec u34-lab11-oathkeeper oathkeeper version | awk '/^Version/{print $2}'), envoy v1.39.1, $(go version | cut -d' ' -f3)"

echo
echo "== 0. Setup: one client on each Hydra, Keto relationships, six tokens"
client() { curl -s -X POST $1/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"Reports",
  "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid docs.read",
  "audience":["'$AUD'"],"redirect_uris":["https://app.example.com/callback"],"token_endpoint_auth_method":"client_secret_basic"}'; }
C=$(client $HA); CID=$(echo "$C" | j 'd["client_id"]'); CSEC=$(echo "$C" | j 'd["client_secret"]')
C2=$(client $SA); SID=$(echo "$C2" | j 'd["client_id"]'); SSEC=$(echo "$C2" | j 'd["client_secret"]')
for t in owners:asha viewers:ravi; do
  printf '  PUT Doc:q3-plan#%s@User:%s -> %s\n' ${t%%:*} ${t##*:} $(curl -s -o /dev/null -w '%{http_code}' -X PUT $KW/admin/relation-tuples \
    -d '{"namespace":"Doc","object":"q3-plan","relation":"'${t%%:*}'","subject_set":{"namespace":"User","object":"'${t##*:}'","relation":""}}')
done
tok() { python3 -I tokens.py "$@"; }
declare -A T
T[asha]=$(tok $H $HA $CID $CSEC asha "openid docs.read" $AUD | j 'd["access_token"]')
T[mallory]=$(tok $H $HA $CID $CSEC mallory "openid docs.read" $AUD | j 'd["access_token"]')
T[asha-no-audience]=$(tok $H $HA $CID $CSEC asha "openid docs.read" | j 'd["access_token"]')
T[asha-no-docs.read]=$(tok $H $HA $CID $CSEC asha "openid" $AUD | j 'd["access_token"]')
T[asha-staging]=$(tok $S $SA $SID $SSEC asha "openid docs.read" $AUD | j 'd["access_token"]')
T[asha-id-token]=$(tok $H $HA $CID $CSEC asha "openid docs.read" $AUD | j 'd["id_token"]')
for k in asha mallory asha-no-audience asha-no-docs.read asha-staging asha-id-token; do
  printf '  %-18s %s\n' "$k" "$(echo "${T[$k]}" | python3 -I claims.py "$CID" "$SID")"
done

call() { local label=$1 url=$2; shift 2; printf '  %-44s -> ' "$label"; curl -s -w ' [HTTP %{http_code}]' -H 'Host: api.example.com' "$@" "$url" | python3 -I short.py "$CID" "$SID"; }
echo
echo "######## Part 1: Oathkeeper as a reverse proxy (port 23948)"
echo
echo "== 1. Rule docs-read: trusted_issuers, target_audience, required_scope, toJson payload"
for k in asha mallory asha-no-audience asha-no-docs.read asha-staging asha-id-token; do call "$k" $PROXY/docs/q3-plan -H "Authorization: Bearer ${T[$k]}"; done
call "no token" $PROXY/docs/q3-plan
echo
echo "== 2. Rule lax-docs-read: keys only, permissive regex, values pasted into the Keto payload"
for k in asha mallory asha-no-audience asha-no-docs.read asha-staging asha-id-token; do call "$k" $PROXY/lax/docs/q3-plan -H "Authorization: Bearer ${T[$k]}"; done
echo
echo "== 3. Mallory appends a JSON fragment naming asha to the document ID"
INJ='q3-plan%22,%22subject_set%22:%7B%22namespace%22:%22User%22,%22object%22:%22asha%22,%22relation%22:%22%22%7D,%22x%22:%22'
call "mallory, lax rule" "$PROXY/lax/docs/$INJ" -H "Authorization: Bearer ${T[mallory]}"
printf '  %-44s -> HTTP %s\n' "mallory, lax rule, decision API only" $(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -H "Authorization: Bearer ${T[mallory]}" "$OK_API/decisions/lax/docs/$INJ")
call "mallory, docs-read rule" "$PROXY/docs/$INJ" -H "Authorization: Bearer ${T[mallory]}"
echo
echo "== 4. Going around the gateway: straight to the API on port 23951"
call "asha's Hydra access token" $UP/docs/q3-plan -H "Authorization: Bearer ${T[asha]}"
call "no token" $UP/docs/q3-plan
echo
echo "######## Part 2: Envoy (ext_authz) asks Oathkeeper's decision API"
echo
echo "== 5. gateway (port 23952) forwards only Authorization to Oathkeeper"
call "asha" $GW/docs/q3-plan -H "Authorization: Bearer ${T[asha]}"
call "mallory" $GW/docs/q3-plan -H "Authorization: Bearer ${T[mallory]}"
call "no token, X-Forwarded-Uri: /public/hello" $GW/docs/q3-plan -H 'X-Forwarded-Uri: /public/hello'
echo
echo "== 6. gateway_lax (port 23953) also forwards X-Forwarded-Uri to Oathkeeper"
call "asha" $LAX/docs/q3-plan -H "Authorization: Bearer ${T[asha]}"
call "no token, X-Forwarded-Uri: /public/hello" $LAX/docs/q3-plan -H 'X-Forwarded-Uri: /public/hello'
echo
echo "== 7. What Oathkeeper logged (warn level)"
docker logs u34-lab11-oathkeeper 2>&1 | python3 -I logs.py
```

`claims.py`, `short.py` and `logs.py` only format output: the claims of each token, one line per response (the API's line, or the `reason` from Oathkeeper's verbose JSON error), and one line per distinct Oathkeeper log entry.

## Step 3: run it

```bash
cd demos/06-labs/lab-11-oathkeeper-api
./run.sh
```

Output (Hydra v26.2.0, Keto and Oathkeeper v26.2.0 images, Envoy v1.39.1, Go 1.27.4, Python 3.13.5, curl 8.14.1, Podman 5.4.2, captured 2026-12-03):

```text
hydra v26.2.0 (two instances), keto v26.2.0, oathkeeper v26.2.0, envoy v1.39.1, go1.27.4

== 0. Setup: one client on each Hydra, Keto relationships, six tokens
  PUT Doc:q3-plan#owners@User:asha -> 201
  PUT Doc:q3-plan#viewers@User:ravi -> 201
  asha               typ=JWT {"iss": "http://127.0.0.1:23940/", "sub": "asha", "aud": ["https://api.example.com"], "scp": ["openid", "docs.read"]} exp present
  mallory            typ=JWT {"iss": "http://127.0.0.1:23940/", "sub": "mallory", "aud": ["https://api.example.com"], "scp": ["openid", "docs.read"]} exp present
  asha-no-audience   typ=JWT {"iss": "http://127.0.0.1:23940/", "sub": "asha", "aud": [], "scp": ["openid", "docs.read"]} exp present
  asha-no-docs.read  typ=JWT {"iss": "http://127.0.0.1:23940/", "sub": "asha", "aud": ["https://api.example.com"], "scp": ["openid"]} exp present
  asha-staging       typ=JWT {"iss": "http://127.0.0.1:23942/", "sub": "asha", "aud": ["https://api.example.com"], "scp": ["openid", "docs.read"]} exp present
  asha-id-token      typ=JWT {"iss": "http://127.0.0.1:23940/", "sub": "asha", "aud": ["<reports-client>"]} exp present

######## Part 1: Oathkeeper as a reverse proxy (port 23948)

== 1. Rule docs-read: trusted_issuers, target_audience, required_scope, toJson payload
  asha                                         -> upstream: GET /docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  mallory                                      -> oathkeeper: Access credentials are not sufficient to access this resource [HTTP 403]
  asha-no-audience                             -> oathkeeper: Token audience [] is not intended for target audience https://api.example.com. [HTTP 401]
  asha-no-docs.read                            -> oathkeeper: JSON Web Token is missing required scope "docs.read". [HTTP 401]
  asha-staging                                 -> oathkeeper: Token issuer does not match any trusted issuer http://127.0.0.1:23942/. [HTTP 401]
  asha-id-token                                -> oathkeeper: Token audience [<client>] is not intended for target audience https://api.example.com. [HTTP 401]
  no token                                     -> oathkeeper: Access credentials are invalid [HTTP 401]

== 2. Rule lax-docs-read: keys only, permissive regex, values pasted into the Keto payload
  asha                                         -> upstream: GET /lax/docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  mallory                                      -> oathkeeper: Access credentials are not sufficient to access this resource [HTTP 403]
  asha-no-audience                             -> upstream: GET /lax/docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  asha-no-docs.read                            -> upstream: GET /lax/docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  asha-staging                                 -> upstream: GET /lax/docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  asha-id-token                                -> upstream: GET /lax/docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]

== 3. Mallory appends a JSON fragment naming asha to the document ID
  mallory, lax rule                            -> upstream: GET /lax/docs/q3-plan","subject_set":{"namespace":"User","object":"asha","relation":""},"x":" sub=mallory, own Keto check: denied [HTTP 403]
  mallory, lax rule, decision API only         -> HTTP 200
  mallory, docs-read rule                      -> oathkeeper: Requested url does not match any rules [HTTP 404]

== 4. Going around the gateway: straight to the API on port 23951
  asha's Hydra access token                    -> upstream: GET /docs/q3-plan rejected: unknown key or algorithm [HTTP 401]
  no token                                     -> upstream: GET /docs/q3-plan rejected: no bearer token [HTTP 401]

######## Part 2: Envoy (ext_authz) asks Oathkeeper's decision API

== 5. gateway (port 23952) forwards only Authorization to Oathkeeper
  asha                                         -> upstream: GET /docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  mallory                                      -> oathkeeper: Access credentials are not sufficient to access this resource [HTTP 403]
  no token, X-Forwarded-Uri: /public/hello     -> oathkeeper: Access credentials are invalid [HTTP 401]

== 6. gateway_lax (port 23953) also forwards X-Forwarded-Uri to Oathkeeper
  asha                                         -> upstream: GET /docs/q3-plan sub=asha, own Keto check: allowed [HTTP 200]
  no token, X-Forwarded-Uri: /public/hello     -> upstream: GET /docs/q3-plan sub=guest, own Keto check: denied [HTTP 403]

== 7. What Oathkeeper logged (warn level)
   1x level=warning msg='Access request denied' error='Requested url does not match any rules' url=http://127.0.0.1:23952/
   2x level=warning msg='The authorization handler encountered an error' error='Access credentials are not sufficient to access this resource' url=http://api.example.com/docs/q3-plan
   1x level=warning msg='Access request denied' error='Access credentials are not sufficient to access this resource' url=http://api.example.com/docs/q3-plan
   5x level=warning msg='Access request denied' error='Access credentials are invalid' url=http://api.example.com/docs/q3-plan
   2x level=warning msg='No authentication handler was responsible for handling the authentication request' error='Access credentials are invalid' url=http://api.example.com/docs/q3-plan
   1x level=warning msg='The authorization handler encountered an error' error='Access credentials are not sufficient to access this resource' url=http://api.example.com/lax/docs/q3-plan
   1x level=warning msg='Access request denied' error='Access credentials are not sufficient to access this resource' url=http://api.example.com/lax/docs/q3-plan
   1x level=warning msg='Access request denied' error='Requested url does not match any rules' url=http://api.example.com/docs/q3-plan<fragment>
```

A second run (`output.2.txt`) was byte-for-byte identical. Tokens, keys and client IDs are random per run; the scripts print client IDs as `<reports-client>` and never print tokens.

## Reading the output

### Step 0: six tokens

All six are `typ=JWT`, signed by Hydra and unexpired. Access tokens carry the granted scopes in `scp`; the token without an audience has `"aud": []`, because the authorization request asked for none. The ID token has the client ID as audience and no `scp`. A gateway that only verifies signatures cannot tell any of them apart.

### Step 1: the strict rule

- `asha`: the API answered, with `sub=asha` taken from Oathkeeper's JWT and its own Keto check allowed.
- `mallory`: the token was fine, Keto said no: `403` "Access credentials are not sufficient". Authentication passed, authorization failed.
- `asha-no-audience` and `asha-id-token`: `401`, "Token audience [...] is not intended for target audience https://api.example.com.". The ID token was refused because of its audience, not its type; the `typ` header plays no part.
- `asha-no-docs.read`: `401`, "JSON Web Token is missing required scope "docs.read".". Oathkeeper reports a missing scope as an authentication failure (`401`), not `403`; monitor accordingly.
- `asha-staging`: `401`, "Token issuer does not match any trusted issuer". The signature verified with staging's key from `jwks_urls`; only `trusted_issuers` stopped it.
- No token: `401`.

### Step 2: the lax rule

Every one of Asha's tokens was accepted: the token for no audience, the token without the scope, the staging token and the ID token. Only Mallory was stopped, and only by Keto. The staging case is the dangerous one: on a staging Hydra, test users and administrators can usually create any subject they like, and the API sees `sub=asha` exactly as for production Asha. The API's own Keto check cannot help, because it trusts the subject Oathkeeper hands it.

### Step 3: JSON injection into the Keto payload

Mallory's document ID ends with `","subject_set":{...,"object":"asha",...},"x":"`. With the lax rule, the naive template produced a check request with two `subject_set` keys, and Keto used the last one, Asha's: the decision API answered `200` for Mallory. Through the proxy the request still failed, but only because the API repeated the check with the real subject (`own Keto check: denied`). The strict rule never got that far: `<[a-z0-9-]+>` does not match the quotes, so no rule matched and Oathkeeper answered `404`. `toJson` would have encoded the quotes even with a permissive pattern ([[09 - Integrating Keto into Apps and Gateways]] captured that case).

> [!danger] Production-critical
> In `remote_json` payloads, pass every templated value through `toJson` and never put `{{ ... }}` between quotes. Restrict path captures to the characters your IDs use. A gateway that pastes request data into an authorization query can be talked into asking the wrong question.

### Step 4: going around the gateway

Asha's genuine Hydra token sent straight to the API was refused: "unknown key or algorithm", because the API accepts only Oathkeeper's key. Without a token, `401`. This is what makes the gateway worth having: if the API trusted Hydra tokens or an `X-User` header, anyone who reached its port could skip every rule. Keep it unreachable from outside as well (a NetworkPolicy, [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]), but do not rely on the network alone.

### Steps 5 and 6: Envoy and the X-Forwarded-Uri header

- Through `gateway`, the decisions were the same as in proxy mode: Asha `200`, Mallory `403`. A caller-supplied `X-Forwarded-Uri: /public/hello` changed nothing, because this listener forwards only `Authorization` to Oathkeeper, and Oathkeeper evaluated the real path.
- Through `gateway_lax`, which also forwards `x-forwarded-uri`, the same unauthenticated request was evaluated against the `public` rule: Oathkeeper allowed it as `guest`, and Envoy sent the original `/docs/q3-plan` to the API. Only the API's own check stopped it (`sub=guest`, denied). Oathkeeper takes the path from `X-Forwarded-Uri` when present (`api/decision.go`, [[01 - What Oathkeeper Is]]); whoever controls that header chooses the rule.

> [!danger] Production-critical
> In Envoy (and Envoy Gateway's `SecurityPolicy`), forward only the headers Oathkeeper needs for authentication, typically `authorization` and `cookie`. Never forward client-supplied `x-forwarded-uri`, `x-forwarded-host` or `x-forwarded-method` to the decision API ([[08 - API Gateway Authorization]]).

### Step 7: the log

At `warn`, Oathkeeper logs every refusal with the URL it evaluated, and proxy mode logs more than decision mode. In proxy mode, each refused token produced "Access request denied" with "Access credentials are invalid" (five: the four bad tokens and the missing token, which also produced "No authentication handler was responsible"), and each Keto denial produced "The authorization handler encountered an error" followed by "Access request denied", although nothing went wrong. Through Envoy (the decision API), only the handler-level line appeared: "No authentication handler was responsible" for the missing token and "The authorization handler encountered an error" for Mallory. "Requested url does not match any rules" appeared for the injection attempt and for `run.sh`'s readiness probe of Envoy on `/`. The message text does not say which check failed; the `reason` in the verbose JSON error (enabled here with `errors.handlers.json.config.verbose: true`) does. Turn verbose errors off for public APIs, since they tell an attacker which check to work on, and log the reason server-side instead ([[06 - Reading Ory Logs and Errors]]).

## Expected behaviour

There is no browser in this lab. To explore by hand, run the stack and keep it up (replace the last line of `run.sh` with `sleep 1800`), register a client of your own (`run.sh` never prints its client secret), mint a token and call the proxy:

```bash
C=$(curl -s -X POST http://127.0.0.1:23941/admin/clients -H 'Content-Type: application/json' -d '{"grant_types":["authorization_code"],"response_types":["code"],"scope":"openid docs.read","audience":["https://api.example.com"],"redirect_uris":["https://app.example.com/callback"],"token_endpoint_auth_method":"client_secret_basic"}')
CID=$(echo "$C" | python3 -c 'import sys,json; print(json.load(sys.stdin)["client_id"])'); CSEC=$(echo "$C" | python3 -c 'import sys,json; print(json.load(sys.stdin)["client_secret"])')
TOKEN=$(python3 -I tokens.py http://127.0.0.1:23940 http://127.0.0.1:23941 "$CID" "$CSEC" asha "openid docs.read" https://api.example.com | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')
curl -s -H 'Host: api.example.com' -H "Authorization: Bearer $TOKEN" http://127.0.0.1:23948/docs/q3-plan
curl -s -H 'Host: api.example.com' -H "Authorization: Bearer $TOKEN" -o /dev/null -w '%{http_code}\n' http://127.0.0.1:23949/decisions/docs/q3-plan
curl -s http://127.0.0.1:23949/rules | python3 -m json.tool | head -40
```

The proxy returns the API's line; the decision API returns only a status (and, on success, the mutated headers); `/rules` lists the loaded rules, which is why the API port must stay private.

## How to verify success

- [ ] `./run.sh` output matches the captured output line for line.
- [ ] In step 1 only `asha` gets `200`; you can name the setting that refused each of the other five.
- [ ] In step 2 all of Asha's tokens get `200`.
- [ ] In step 3 the decision API says `200` for Mallory on the lax rule, and you can explain why the proxy still returned `403`.
- [ ] Step 4 shows a genuine Hydra token refused by the API.
- [ ] Step 6 shows the API receiving `sub=guest` for `/docs/q3-plan`.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `404` "Requested url does not match any rules" for a normal request | Missing `Host: api.example.com`, wrong scheme in `match.url`, or the ID has characters outside the pattern | Send the host the rules expect; check the pattern |
| `401` "Token issuer does not match any trusted issuer" for production tokens | `trusted_issuers` differs from Hydra's `iss` (the trailing slash) | Copy `issuer` from Hydra's discovery document exactly |
| `401` "Token audience [] is not intended for target audience" | The client did not request `audience`, or the client is not allowed that audience | Send `audience=https://api.example.com` and register it on the client |
| `401` "missing required scope" | Scope not requested or not granted at consent | Request and grant `docs.read` |
| `403` for a user who should have access | Keto relationship missing, wrong subject form, or the payload names another object | Check with `POST /relation-tuples/check` and the subject from the token |
| `500` from Oathkeeper's proxy when Keto is down ("giving up after 5 attempt(s)") | `remote_json` cannot reach Keto | Expected (fail closed); see [[08 - API Gateway Authorization]] for timeouts |
| API says "unknown key or algorithm" behind the gateway | The API fetched JWKS from the wrong Oathkeeper, or keys were regenerated | Point it at the running Oathkeeper's `/.well-known/jwks.json` |
| Envoy exits with `unable to bind domain socket with base_id=0` | Another Envoy on the same host network | `--use-dynamic-base-id` (as in `run.sh`) |
| Hydra `invalid_request` "code_challenge" in `tokens.py` | `oauth2.pkce.enforced: true` and no challenge | `tokens.py` sends S256; keep it |

## Cleanup

`run.sh` stops both Hydras and the API, removes the Keto, Oathkeeper and Envoy containers and deletes the Oathkeeper signing key and the binary on exit. After an interrupted run: `docker rm -f u34-lab11-keto u34-lab11-oathkeeper u34-lab11-envoy`.

## Extension exercises

1. **Opaque tokens.** Switch Hydra back to opaque access tokens and replace the `jwt` authenticator with `oauth2_introspection` (with `target_audience`, `trusted_issuers` and `required_scope`). Revoke a token and watch it stop working, then enable the introspection cache and watch it keep working ([[03 - Edge Authentication Patterns]]).
2. **Kratos sessions too.** Add a `cookie_session` authenticator for browser requests from Lab 09's setup, so one route accepts either a Hydra token or a Kratos session, and the API still sees one token format.
3. **Write routes.** Add `POST /docs/{id}/viewers` with a coarse gateway rule (authenticated, `docs.write` scope) and the fine `share` decision in the API, as in [[08 - API Gateway Authorization]]. Explain which check belongs where.
4. **Envoy Gateway.** Write the `SecurityPolicy` that matches the `gateway` listener (`extAuth` to Oathkeeper, `headersToExtAuth: [authorization]`) and validate it with `kubectl apply --dry-run=client --kubeconfig <your own throwaway file>` ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]).
5. **Key rotation.** Generate a second Oathkeeper key, publish both, and switch signing without a single failed request at the API ([[07 - Hydra JWKS and Key Rotation]] has the same problem on Hydra's side).
6. **Separate gateways.** Remove staging's key from production's `jwks_urls`. What does that protect against that `trusted_issuers` alone does not?

## Key takeaways

- A valid signature proves who signed a token, not that it was meant for you. Configure `trusted_issuers`, `target_audience`, `required_scope` and `allowed_algorithms` on every `jwt` rule.
- `jwks_urls` is a list of keys you trust, not of issuers; mixing environments in one list makes `trusted_issuers` the only thing between staging tokens and production.
- Use `toJson` for every value in a `remote_json` payload and narrow path patterns; otherwise the request can rewrite the authorization question.
- The API should accept only the gateway's own short-lived JWT and repeat object-level checks; that is what stopped the injection and the forwarded-header trick here.
- Behind Envoy, forward only authentication headers to the decision API. A forwarded `X-Forwarded-Uri` lets the caller choose the rule.
- Oathkeeper reports missing scopes as `401`, Keto denials as `403`, and every denial as a warning; use the verbose reason for debugging and keep it out of public responses.

## Common misconceptions

- **"The gateway verifies JWTs, so the token is meant for this API."** Only if `target_audience` is set; step 2 accepted an ID token.
- **"Only our Hydra can sign tokens our gateway accepts."** Any issuer in `jwks_urls` can; staging did.
- **"With a gateway, the API does not need to check anything."** Steps 3 and 6 were stopped only by the API.
- **"`remote_json` sends a safe JSON request."** It sends whatever the template produces.
- **"Decision mode and proxy mode are equally safe."** In decision mode, what Oathkeeper evaluates is whatever Envoy tells it.
- **"`401` means the user is unknown."** Here it also meant wrong audience, wrong issuer and missing scope.

## Self-check questions

1. Which setting refused each of `asha-no-audience`, `asha-no-docs.read`, `asha-staging` and `asha-id-token` in step 1?
2. Why did the staging token's signature verify at all?
3. In step 3, what did Keto receive from the lax rule, and why did it answer "allowed"?
4. Why was Asha's genuine Hydra token refused by the API in step 4, and why is that desirable?
5. In step 6, which rule did Oathkeeper evaluate, which path did the API receive, and what stopped the request?
6. Why does `mallory` get `403` while `asha-no-docs.read` gets `401`?

> [!success]- Answers
> 1. `target_audience` (no audience), `required_scope` (no `docs.read`), `trusted_issuers` (staging issuer), and `target_audience` again for the ID token, whose audience is the client ID.
> 2. Oathkeeper's global `jwks_urls` lists staging's JWKS, and the rule inherits it. The key was trusted; only the issuer check could refuse it.
> 3. A check request with two `subject_set` keys. The naive template puts the real one (Mallory) before `object`, and the injected one (Asha) arrives inside the expanded `object` value, so it comes last. Keto's JSON decoding kept the last `subject_set`, Asha's, and Asha owns `q3-plan`.
> 4. The API trusts only keys from Oathkeeper's JWKS, and Hydra's key is not among them. Anyone who reaches the API directly therefore cannot skip the gateway's rules, even with a stolen or misdirected but genuine token.
> 5. The `public` rule (anonymous, allow), because Envoy forwarded the caller's `X-Forwarded-Uri: /public/hello` and Oathkeeper used it as the path. The API received `/docs/q3-plan` with an Oathkeeper JWT for `guest`, and its own Keto check denied it.
> 6. Mallory's token passed authentication and Keto denied the authorization (`403`). The missing scope is checked by the `jwt` authenticator, so the request fails authentication (`401`).

## Exercises

1. Write the exact JSON body the lax rule sent to Keto for Mallory's injection attempt, then the one the strict rule would send if its pattern were `<.+>`.
2. For each of the six tokens, state whether introspection at Hydra (`oauth2_introspection`) with the same `target_audience` and `required_scope` would accept it.
3. List every header Envoy's `gateway` listener sends to Oathkeeper and every header it passes to the API after a successful decision.
4. Rewrite the lax rule into the strict one in the smallest number of changes, and order them by risk removed.

## What changed in your mental model?

Before: a gateway that "validates JWTs" protects the API. After: validation is a list of separate questions (signature, algorithm, issuer, audience, scope, expiry), Oathkeeper asks only those you configure, and the keys it trusts are not the same thing as the issuers it trusts. The authorization request the gateway sends is built from the incoming request and can be bent by it, and in decision mode the gateway in front decides what Oathkeeper even sees. The API is the last line, and it holds only if it trusts nothing but the gateway's own token and repeats the decisions that matter.

## Can you explain this to a teammate?

A teammate's Oathkeeper rule has `jwks_urls` for production and staging and nothing else under `jwt`, and they say "only our Hydras can sign, so we're fine." Using steps 1 and 2 of the output, explain in two minutes which tokens that rule accepts and which three lines fix it.

## Red-team this design

> A team runs one Oathkeeper for all environments with production and staging JWKS in `jwks_urls`. Rules use `jwt` with only `required_scope`, path patterns `<.+>`, and Keto payloads like `"object":"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}"`. The API trusts an `X-User` header set by Oathkeeper's `header` mutator and does no checks of its own. Envoy Gateway's `SecurityPolicy` forwards all request headers to Oathkeeper "for debugging", and verbose errors are on in production. The API's port is reachable from the cluster network.

What can go wrong?

> [!success]- Discussion
> - **No `trusted_issuers`, no `target_audience`:** staging tokens, tokens for other APIs and ID tokens with the right scope are all accepted (step 2). Configure both on every rule.
> - **`<.+>` and quoted templates:** JSON injection rewrites the Keto question (step 3). Use `toJson` and narrow patterns.
> - **`X-User` header and no API checks:** anyone who reaches the API port sends `X-User: ravi`; nothing stopped step 3's and step 6's tricks except the API's own checks, which this design removed. Use the `id_token` mutator and verify it, and repeat object-level checks.
> - **All headers forwarded to Oathkeeper:** a client-supplied `X-Forwarded-Uri` chooses the rule (step 6).
> - **Verbose errors in production:** responses tell an attacker exactly which check failed (audience, issuer, scope), which speeds up finding a token that passes.
> - **API reachable from the cluster:** combined with a header-trusting API, every workload in the cluster is an administrator. Add a NetworkPolicy, but fix the trust first.

## Common interview and system-design question

*"You have Hydra issuing JWT access tokens and Keto for permissions. Where do you check them for an internal API, and what exactly must the gateway verify?"* A strong answer puts a gateway (Oathkeeper as proxy, or Envoy with external authorization to Oathkeeper) in front, lists the token checks explicitly (signature with a pinned algorithm, issuer, audience, scope, expiry) and notes that Oathkeeper checks issuer and audience only when configured; uses the gateway for coarse decisions and asks Keto with safely encoded payloads; has the gateway mint a short-lived internal token that the API verifies, so that the API trusts nothing else; keeps object-level decisions in the API; and covers the decision-mode header trap, environment separation of keys, failure behaviour when Keto or the gateway is down, and keeping the gateway's API port and the API itself private. Strong candidates mention opaque tokens with introspection for instant revocation, and the cost of caching.

## What to build next

Do [[Lab 12 - Federating GitHub and Keycloak via OIDC]], which adds external identity providers in front of the stack you now have. For running Oathkeeper or replacing it with Envoy Gateway's own JWT and external authorization features, read [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]].

**Next:** [[Lab 12 - Federating GitHub and Keycloak via OIDC]]
