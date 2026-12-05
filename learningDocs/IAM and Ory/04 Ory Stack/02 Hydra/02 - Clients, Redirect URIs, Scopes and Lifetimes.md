#iam-ory #ory-stack #hydra

# Clients, redirect URIs, scopes and lifetimes

> [!abstract] What you will learn
> - What a Hydra client record contains, which fields decide security, and what Hydra fills in when you leave them out.
> - Exactly how Hydra v26.2.0 matches redirect URIs, including the loopback exception from RFC 8252 and a plain-HTTP check that only fires after the user has logged in.
> - How the default `wildcard` scope strategy matches scopes, and why a client can request the literal scope `reports.*`.
> - How `audience` is matched (scheme and host exact, path by prefix), and how it differs from RFC 8707 resource indicators.
> - The global `ttl.*` settings and the per-client lifespan overrides, including the trap that one `PUT` resets every other override.
> - How clients get created (admin API, CLI, dynamic registration) and how to register a real client such as Grafana.

## The problem

In OAuth 2.0 a client is any application that asks for tokens ([[02 - Roles, Clients and Client Authentication]]). The authorization server's client record is the security policy for that application: where codes may be sent, how the client proves its identity, which grants it may use, which scopes and audiences it may ask for, and how long its tokens live. Every field you get wrong is a hole: a loose redirect URI leaks authorization codes, a broad scope list lets one compromised client act far beyond its purpose, a long refresh lifetime turns one stolen token into months of access.

Hydra exposes about forty client fields. This chapter goes through the ones that matter, tests how Hydra v26.2.0 actually enforces each, and ends with a working registration for a real application.

## The client record

The fields come from `client/client.go` at v26.2.0. Grouped by what they control:

| Field | Controls | Default when omitted |
|---|---|---|
| `client_id` | The client's public identifier. The admin API lets you choose it (for example `grafana`); dynamic registration always generates a UUID | Random UUID |
| `client_secret` | Shared secret for confidential clients. Returned once at creation, stored as a PBKDF2 hash ([[15 - API Keys and Service Credentials]]) | 26 random characters |
| `token_endpoint_auth_method` | How the client authenticates at the token endpoint: `client_secret_basic`, `client_secret_post`, `private_key_jwt`, or `none` for public clients | `client_secret_basic` |
| `jwks`, `jwks_uri`, `token_endpoint_auth_signing_alg` | The client's public keys for `private_key_jwt` | none (required for that method) |
| `grant_types` | Grants the client may use at the token endpoint | Treated as `["authorization_code"]` |
| `response_types` | Response types at the authorization endpoint | Treated as `["code"]` |
| `redirect_uris` | Where Hydra may send codes and tokens | none |
| `scope` | Space-separated scopes the client may request | `offline_access offline openid` |
| `audience` | Audiences the client may request for access tokens | `[]` |
| `post_logout_redirect_uris`, `frontchannel_logout_uri`, `backchannel_logout_uri` | Logout behaviour ([[08 - Logout in Hydra]]) | none |
| `skip_consent`, `skip_logout_consent` | Hints to *your* consent and logout apps; admin API only | `false`, `null` |
| `access_token_strategy` | `opaque` or `jwt` for this client, overriding `strategies.access_token` | server default |
| `subject_type` | `public` or `pairwise` subject identifiers | `public` |
| `allowed_cors_origins` | Origins allowed to call the token, revocation and userinfo endpoints from browsers ([[05 - CORS]]) | none |
| `metadata`, `owner`, `client_name`, `logo_uri`, `tos_uri`, `policy_uri` | Descriptive data your consent screen can show | empty |
| Per-grant lifespans (see below) | Token lifetimes for this client | server `ttl.*` |

A **public client** is one with `token_endpoint_auth_method: none`: it has no secret because it runs where a secret cannot be kept (a browser, a phone, a laptop). Everything else is **confidential**. Hydra treats public clients differently in two places: PKCE can be enforced for them alone ([[04 - Authorization Code with PKCE in Hydra]]), and remembered consent is ignored for them unless their redirect URI is `https` or an `http` URI on `localhost`, `*.localhost` or a loopback IP ([[03 - The Login and Consent Challenge Flow]]).

> [!info] Standard versus implementation
> The defaults for `grant_types` (`authorization_code`) and `response_types` (`code`) come from [OpenID Connect Dynamic Client Registration 1.0 §2](https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata), which Hydra cites in `GetGrantTypes` and `GetResponseTypes`. The default scope list (`offline_access offline openid`) is Hydra's own: it is the value of `oidc.dynamic_client_registration.default_scope`, applied to every client created without a scope, including admin-created ones (`client/validator.go`, `DefaultClientScope`).

## Redirect URIs

The redirect URI is where the authorization code goes. If an attacker can make Hydra send a code to a URI they control, they get the code. RFC 9700 (the OAuth 2.0 Security Best Current Practice) settles the rule: the authorization server "MUST ensure that the two URIs are equal; see Section 6.2.1 of [RFC3986], Simple String Comparison", with one exception: "native apps using a localhost URI: In this case, the authorization server MUST allow variable port numbers as described in Section 7.3 of [RFC8252]" ([RFC 9700 §4.1.3](https://www.rfc-editor.org/rfc/rfc9700#section-4.1.3)).

Hydra's matching is in fosite's `MatchRedirectURIWithClientRedirectURIs` and `isMatchingAsLoopback` (`fosite/authorize_helper.go`):

1. **Exact string match** against each registered URI. No normalisation: case, trailing slashes, query strings and `..` segments all count.
2. **Loopback exception:** if the requested URI uses `http`, its host parses as a loopback IP address (`127.0.0.1`, `::1`), and host, path and query equal a registered URI's, any port is accepted. The host name `localhost` is not an IP address, so it gets no port flexibility. RFC 8252 §8.3 calls `localhost` "NOT RECOMMENDED" for exactly this kind of reason ([RFC 8252 §8.3](https://www.rfc-editor.org/rfc/rfc8252#section-8.3)).
3. **Omitted `redirect_uri`:** allowed only when the client has exactly one registered URI and the request is not OpenID Connect; with `scope=openid` the parameter is required (`validateAuthorizeRedirectURI`).
4. **Registration checks** (`client/validator.go`): no fragment (`#`), and the value must parse as a request URI. That is all. Relative paths, custom schemes and plain-HTTP URIs on public hosts are accepted at registration.
5. **The plain-HTTP check runs late.** `http` is allowed only for `localhost`, `*.localhost` and loopback IPs (`IsRedirectURISecure`), but that check lives in the authorization code handler, which runs when Hydra builds the response. A request with a registered `http://app.example.com/...` URI is accepted, the user logs in and consents, and only then does Hydra refuse, sending the error to that same insecure URI. In `--dev` mode the check is skipped entirely (`x/redirect_uri.go`).

When the redirect URI itself is invalid, Hydra cannot safely redirect to it, so it sends the browser to its own error page (`urls.error`, or the built-in fallback). Errors that occur after the redirect URI is known to be valid (bad scope, bad PKCE method) go back to the client with `error=` in the query.

## Scopes

A scope is a string naming a permission ([[04 - Scopes, Consent and Grants]]). The client's `scope` field is the set it may request; the user's consent decides which of those it gets. Hydra checks each requested scope against the client's list with the strategy in `strategies.scope`, whose default is `wildcard` (`.schema/config.schema.json`; `exact` is the alternative). The wildcard matcher (`WildcardScopeStrategy`, `fosite/scope_strategy.go`) splits scopes on dots:

- `reports.*` matches `reports.read` and also `reports.read.all`: a `*` in the last position matches one or more further segments.
- `reports.*` does not match `reports`.
- A client allowed `reports.*` may request the literal string `reports.*`, and a consent app that grants "whatever was requested" will put `reports.*` into the token. A resource server that interprets `*` in tokens would then grant everything under `reports`.

Hydra itself understands only three scopes: `openid` (issue an ID token), and `offline` and `offline_access` (issue a refresh token; either one works, `GetRefreshTokenScopes` in `fositex/config.go`). Every other scope is an opaque string that your consent app and your APIs give meaning to.

> [!warning] Trap
> Prefer `strategies.scope: exact` unless you have designed your scope names around the wildcard rules. With `wildcard`, a registration of `reports.*` means "any scope under reports, at any depth, including a literal star", which is rarely what the person who typed it meant.

## Audience

`audience` lists the APIs the client's access tokens may be addressed to. A client sends `audience=https://api.example.com` (space-separated or repeated) at the authorization or token endpoint, and the consent app grants it with `grant_access_token_audience`. Hydra's matcher (`DefaultAudienceMatchingStrategy`, `fosite/audience_strategy.go`) parses both values as URLs and requires the same scheme and host, then accepts the requested path if it equals the registered path or extends it at a `/` boundary. A registered `https://api.example.com` therefore admits `https://api.example.com/admin` and any other path on that host, but not `https://api.example.com.evil.example` or `http://api.example.com`.

This is Hydra's own `audience` parameter. RFC 8707 defines a different parameter, `resource`, for the same purpose ([[03 - Resource Indicators and Audience]]); fosite at v26.2.0 reads only `audience` (`GetAudiences`). Clients written for RFC 8707 must be told to send `audience` instead.

## Lifetimes

Global lifetimes come from `ttl.*` in the configuration, with these defaults at v26.2.0:

| Setting | Default | Meaning |
|---|---|---|
| `ttl.access_token` | `1h` | Access tokens |
| `ttl.refresh_token` | `720h` | Refresh tokens; `-1` means they never expire |
| `ttl.id_token` | `1h` | ID tokens |
| `ttl.auth_code` | `10m` | Authorization codes |
| `ttl.device_user_code` | `10m` | Device and user codes |
| `ttl.login_consent_request` | `30m` | Login and consent challenges |
| `ttl.authentication_session` | `720h` | Hydra's remembered-login cookie |

Each client can override token lifetimes per grant with `PUT /admin/clients/{id}/lifespans`. The fields are `authorization_code_grant_{access,id,refresh}_token_lifespan`, `client_credentials_grant_access_token_lifespan`, `implicit_grant_{access,id}_token_lifespan`, `jwt_bearer_grant_access_token_lifespan`, `refresh_token_grant_{access,id,refresh}_token_lifespan` and `device_authorization_grant_{access,id,refresh}_token_lifespan`. The handler replaces the client's whole lifespan block with the request body (`setOAuth2ClientLifespans`, `client/handler.go`), so a `PUT` that names one field clears every other override.

> [!warning] Trap
> Always send the complete set of lifespans you want in one `PUT .../lifespans`. Sending only `client_credentials_grant_access_token_lifespan` silently resets, for example, a shortened `refresh_token_grant_refresh_token_lifespan` back to the server default.

## Seeing it: what Hydra accepts and refuses

The script runs Hydra v26.2.0 in production mode (TLS public listener for `auth.example.com`, no `--dev`, in-memory database) and probes each rule above. `probe` sends one authorization request and reports where the browser is sent; `complete` follows a request through login and consent (accepted through the admin API, as in [[01 - What Hydra Is]]). `where.py` (in the demo folder) turns a redirect or a JSON error into one line and strips the generic RFC 6749 sentence from `error_description`, leaving Hydra's specific hint. `hydra.yml` is the same as in the previous chapter with ports `21211`/`21212`, `dsn: memory` and `strategies.scope: wildcard` (the default, set explicitly for clarity).

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
PUB=https://auth.example.com:21211 ADM=http://127.0.0.1:21212
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=auth.example.com \
  -addext subjectAltName=DNS:auth.example.com -keyout tls.key -out tls.crt 2>/dev/null
browser() { curl -s --cacert tls.crt --resolve auth.example.com:21211:127.0.0.1 "$@"; }
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
mk() { curl -s -o resp.json -w '%{http_code}' -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d "$1"; }
probe() { # $1 label, $2 client_id, $3 extra query
  local out; out=$(browser -o /dev/null -w '%{http_code} %{redirect_url}' "$PUB/oauth2/auth?client_id=$2&response_type=code&state=st-12345678$3")
  printf '  %-44s %s\n' "$1" "$(python3 -I where.py "${out%% *}" "${out#* }")"; }
qp() { python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query).get(sys.argv[2],[""])[0])' "$1" "$2"; }
complete() { # follow one authorization request through login and consent, print where the browser ends up
  local jar; jar=$(mktemp -p .); local b="browser -b $jar -c $jar"
  local L; L=$($b -o /dev/null -w '%{redirect_url}' "$1")
  local R; R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$(qp "$L" login_challenge)" -d '{"subject":"asha"}' | j 'd["redirect_to"]')
  L=$($b -o /dev/null -w '%{redirect_url}' "$R")
  R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(qp "$L" consent_challenge)" -d '{"grant_scope":["openid"]}' | j 'd["redirect_to"]')
  local out; out=$($b -o /dev/null -w '%{http_code} %{redirect_url}' "$R"); rm -f "$jar"
  python3 -I where.py "${out%% *}" "${out#* }"; }
$HYDRA serve all --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
HPID=$!
until curl -sf $ADM/health/ready >/dev/null && browser -f $PUB/health/ready >/dev/null; do sleep 0.2; done

echo "== 1. A client created with an empty body: the defaults Hydra fills in"
mk '{}' >/dev/null
python3 -c '
import json; d=json.load(open("resp.json"))
for k in ["client_id","grant_types","response_types","scope","audience","redirect_uris","token_endpoint_auth_method","subject_type","access_token_strategy","skip_consent"]:
    print(f"  {k}: {json.dumps(d.get(k))}")
print("  client_secret:", len(d["client_secret"]), "characters, returned once")
print("  registration_access_token returned:", "registration_access_token" in d)'

echo
echo "== 2. What client registration validates (POST /admin/clients)"
while IFS='|' read -r label body; do
  code=$(mk "$body")
  printf '  %-48s HTTP %s %s\n' "$label" "$code" "$(python3 -I where.py json < resp.json)"
done <<'CASES'
redirect URI with a fragment|{"redirect_uris":["https://app.example.com/cb#x"]}
relative redirect URI|{"redirect_uris":["/callback"]}
plain-HTTP redirect URI on a public host|{"redirect_uris":["http://app.example.com/callback"]}
custom-scheme redirect URI|{"redirect_uris":["com.example.app:/callback"]}
private_key_jwt without keys|{"token_endpoint_auth_method":"private_key_jwt"}
post_logout_redirect_uri on another host|{"redirect_uris":["https://app.example.com/cb"],"post_logout_redirect_uris":["https://evil.example/"]}
subject_type pairwise (not enabled)|{"subject_type":"pairwise"}
unknown access_token_strategy|{"access_token_strategy":"paseto"}
grant type Hydra does not implement|{"grant_types":["password"]}
CASES

echo
echo "== 3. Redirect URI matching at /oauth2/auth (production mode, no --dev)"
mk '{"redirect_uris":["https://app.example.com/callback","http://127.0.0.1/callback","http://localhost:8080/callback","http://app.example.com/callback"],"scope":"openid"}' >/dev/null
C=$(j 'd["client_id"]' < resp.json)
probe "exact match" "$C" "&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback"
probe "trailing slash added" "$C" "&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%2F"
probe "upper-case host" "$C" "&redirect_uri=https%3A%2F%2FAPP.example.com%2Fcallback"
probe "extra query parameter" "$C" "&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Fnext%3D%2Fadmin"
probe "path traversal" "$C" "&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%2F..%2Flogout"
probe "loopback IP, any port (RFC 8252)" "$C" "&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback"
probe "localhost name, different port" "$C" "&redirect_uri=http%3A%2F%2Flocalhost%3A9999%2Fcallback"
probe "registered plain-HTTP public host" "$C" "&redirect_uri=http%3A%2F%2Fapp.example.com%2Fcallback"
printf '  %-44s %s\n' "  ... same, after login and consent" "$(complete "$PUB/oauth2/auth?client_id=$C&response_type=code&state=st-12345678&redirect_uri=http%3A%2F%2Fapp.example.com%2Fcallback")"
probe "redirect_uri omitted, 4 registered" "$C" ""
mk '{"redirect_uris":["https://app.example.com/callback"],"scope":"openid"}' >/dev/null
C1=$(j 'd["client_id"]' < resp.json); S1=$(j 'd["client_secret"]' < resp.json)
probe "redirect_uri omitted, 1 registered" "$C1" ""
probe "redirect_uri omitted, 1 registered, openid" "$C1" "&scope=openid"

echo
echo "== 4. Scopes (strategies.scope: wildcard); client scope = \"openid offline_access reports.*\""
mk '{"redirect_uris":["https://app.example.com/callback"],"scope":"openid offline_access reports.*"}' >/dev/null
C=$(j 'd["client_id"]' < resp.json)
R="&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback"
for s in "openid" "reports.read" "reports.read.all" "reports.*" "reports" "billing.read" "openid+profile"; do
  probe "scope=$s" "$C" "$R&scope=$s"
done

echo
echo "== 5. Audience: client audience = [\"https://api.example.com\"], client_credentials grant"
mk '{"grant_types":["client_credentials"],"audience":["https://api.example.com"],"scope":"reports.read"}' >/dev/null
CID=$(j 'd["client_id"]' < resp.json); CSEC=$(j 'd["client_secret"]' < resp.json)
for a in "https://api.example.com" "https://api.example.com/admin" "https://api.example.com.evil.example" "http://api.example.com" "https://billing.example.com"; do
  printf '  audience=%-40s %s\n' "$a" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials --data-urlencode "audience=$a" $PUB/oauth2/token \
    | python3 -I where.py json | sed 's/^$/token issued/')"
done

echo
echo "== 6. Grant types and lifespans on the same client"
printf '  %-48s %s\n' "client_credentials on an authorization_code client" "$(browser -u "$C1:$S1" -d grant_type=client_credentials $PUB/oauth2/token | python3 -I where.py json)"
printf '  %-48s expires_in=%s\n' "client_credentials token, global ttl (1h)" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials $PUB/oauth2/token | j 'd["expires_in"]')"
curl -s -o /dev/null -X PUT $ADM/admin/clients/$CID/lifespans -H 'Content-Type: application/json' -d '{"client_credentials_grant_access_token_lifespan":"5m"}'
printf '  %-48s expires_in=%s\n' "after PUT .../lifespans (5m)" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials $PUB/oauth2/token | j 'd["expires_in"]')"

kill $HPID; wait $HPID 2>/dev/null; rm -f resp.json
```

Output (Hydra v26.2.0 built from source, curl 8.14.1, captured 2026-11-29; two consecutive runs were identical apart from the generated `client_id`; `expires_in` is computed from the current second, so 3599 or 3600 and 299 or 300 can vary):

```text
== 1. A client created with an empty body: the defaults Hydra fills in
  client_id: "fc4f0b79-917d-438b-b3e7-2075f0b11357"
  grant_types: null
  response_types: null
  scope: "offline_access offline openid"
  audience: []
  redirect_uris: null
  token_endpoint_auth_method: "client_secret_basic"
  subject_type: "public"
  access_token_strategy: null
  skip_consent: false
  client_secret: 26 characters, returned once
  registration_access_token returned: True

== 2. What client registration validates (POST /admin/clients)
  redirect URI with a fragment                     HTTP 400 invalid_redirect_uri: Redirect URIs must not contain fragments (#).
  relative redirect URI                            HTTP 201 
  plain-HTTP redirect URI on a public host         HTTP 201 
  custom-scheme redirect URI                       HTTP 201 
  private_key_jwt without keys                     HTTP 400 invalid_client_metadata: When token_endpoint_auth_method is 'private_key_jwt', either jwks or jwks_uri must be set.
  post_logout_redirect_uri on another host         HTTP 400 invalid_client_metadata: post_logout_redirect_uri 'https://evil.example/' must match the domain, port, scheme of at least one of the registered redirect URIs but did not
  subject_type pairwise (not enabled)              HTTP 400 invalid_client_metadata: Subject type pairwise is not supported by server, only [public] are allowed.
  unknown access_token_strategy                    HTTP 400 invalid_client_metadata: invalid access token strategy: expected one of [jwt, opaque] but got paseto
  grant type Hydra does not implement              HTTP 201 

== 3. Redirect URI matching at /oauth2/auth (production mode, no --dev)
  exact match                                  302 -> login UI (request accepted)
  trailing slash added                         302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  upper-case host                              302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  extra query parameter                        302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  path traversal                               302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  loopback IP, any port (RFC 8252)             302 -> login UI (request accepted)
  localhost name, different port               302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  registered plain-HTTP public host            302 -> login UI (request accepted)
    ... same, after login and consent          303 -> client http://app.example.com/callback: invalid_request: Redirect URL is using an insecure protocol, http is only allowed for hosts with suffix 'localhost', for example: http://myapp.localhost/.
  redirect_uri omitted, 4 registered           302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  redirect_uri omitted, 1 registered           302 -> login UI (request accepted)
  redirect_uri omitted, 1 registered, openid   302 -> Hydra error page: invalid_request: The 'redirect_uri' parameter is required when using OpenID Connect 1.0.

== 4. Scopes (strategies.scope: wildcard); client scope = "openid offline_access reports.*"
  scope=openid                                 302 -> login UI (request accepted)
  scope=reports.read                           302 -> login UI (request accepted)
  scope=reports.read.all                       302 -> login UI (request accepted)
  scope=reports.*                              302 -> login UI (request accepted)
  scope=reports                                303 -> client https://app.example.com/callback: invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'reports'.
  scope=billing.read                           303 -> client https://app.example.com/callback: invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'billing.read'.
  scope=openid+profile                         303 -> client https://app.example.com/callback: invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'profile'.

== 5. Audience: client audience = ["https://api.example.com"], client_credentials grant
  audience=https://api.example.com                  token issued
  audience=https://api.example.com/admin            token issued
  audience=https://api.example.com.evil.example     invalid_request: Requested audience 'https://api.example.com.evil.example' has not been whitelisted by the OAuth 2.0 Client.
  audience=http://api.example.com                   invalid_request: Requested audience 'http://api.example.com' has not been whitelisted by the OAuth 2.0 Client.
  audience=https://billing.example.com              invalid_request: Requested audience 'https://billing.example.com' has not been whitelisted by the OAuth 2.0 Client.

== 6. Grant types and lifespans on the same client
  client_credentials on an authorization_code client unauthorized_client: The OAuth 2.0 Client is not allowed to use authorization grant 'client_credentials'.
  client_credentials token, global ttl (1h)        expires_in=3599
  after PUT .../lifespans (5m)                     expires_in=299
```

### Reading the output

- **Block 1: defaults.** `grant_types` and `response_types` are stored as `null` and treated as `authorization_code` and `code`. The scope defaulted to `offline_access offline openid`, so a client created with no scope can still obtain refresh tokens. The secret came back once (reading the client later never returns it). Hydra also returned a `registration_access_token` and `registration_client_uri`, the credentials for managing the client through the dynamic registration endpoints, even though dynamic registration is disabled in this configuration. Treat that token like a secret or discard it.
- **Block 2: registration validates little about URIs.** A fragment is rejected. A relative path, a custom scheme and a plain-HTTP public URI are all accepted. Hydra validates the shape of the client (keys present for `private_key_jwt`, logout URIs on a registered host, known strategies) but not whether a URI is safe. A grant type it does not implement (`password`) is stored without complaint; the token endpoint refuses it later ([[05 - Client Credentials, Refresh Tokens and Other Grants]]).
- **Block 3: matching is exact, and the HTTP check is late.** A trailing slash, an upper-case host, an extra query parameter and a `..` segment all fail and go to Hydra's error page, not to the client. The loopback IP accepted a port that was never registered; `localhost` did not. The registered `http://app.example.com/callback` passed the authorization request and sent the browser to the login UI. Only after login and consent did Hydra refuse, and it delivered that refusal to the insecure URI itself. No code was issued, but the user was asked to log in for nothing, and the redirect still went over cleartext.
- **Block 4: wildcard scopes.** `reports.*` admitted `reports.read`, `reports.read.all` and the literal `reports.*`, but not `reports`. Unknown scopes go back to the client as `invalid_scope` before any login.
- **Block 5: audience.** Same scheme and host is required; any path under the registered one is accepted. The look-alike host and the `http` variant were refused.
- **Block 6: grants and lifespans.** Using a grant the client is not registered for gives `unauthorized_client`. The per-client lifespan override took effect on the next token without a restart.

## How it looks in Ory

**Three ways to create clients.**

- The admin API, as in the demo: `POST /admin/clients`, `GET`/`PUT`/`PATCH`/`DELETE /admin/clients/{id}`, and `PUT /admin/clients/{id}/lifespans` (`client/handler.go`). `PATCH` takes a JSON Patch document, for example `[{"op":"replace","path":"/scope","value":"openid offline_access"}]`.
- The CLI: `hydra create oauth2-client --endpoint http://127.0.0.1:4445 --name grafana --grant-type authorization_code,refresh_token --response-type code --scope openid,offline_access,email,profile --redirect-uri https://grafana.lab.sanskararora.in/login/generic_oauth --token-endpoint-auth-method client_secret_basic` (flags from `cmd/cmd_create_client.go` and `cmd/cmd_helper_client.go`). The CLI calls the same admin API.
- OpenID Connect Dynamic Client Registration (RFC 7591 and OIDC Registration) on the public endpoint `/oauth2/register`, when `oidc.dynamic_client_registration.enabled` is `true` (default `false`). Hydra then refuses a client-chosen secret, replaces any client-chosen ID with a random UUID, and refuses `metadata`, `skip_consent`, `skip_logout_consent` and `access_token_strategy` (`ValidateDynamicRegistration`). Every dynamically registered client gets `oidc.dynamic_client_registration.default_scope`, because the specification has no concept of allowed scopes.

**Secrets.** Hashing, the 6-character minimum for chosen secrets, and `private_key_jwt` replay protection are covered with a captured demo in [[15 - API Keys and Service Credentials]]. One more detail from `client/validator.go`: `client_secret_expires_at` is always forced to `0`, so Hydra client secrets never expire on their own. Hydra's client type also holds a single secret: fosite can check a list of rotated secret hashes (`checkClientSecret`, `fosite/client_authentication.go`), but Hydra's `client.Client` does not implement that interface, so replacing the secret with a `PUT` leaves no overlap period in which old and new both work. Plan secret rotation as a coordinated change, or use `private_key_jwt`, where the client can publish a new key next to the old one.

**`skip_consent` is only a hint.** Hydra stores the flag and returns it inside the consent request's `client` object, but does not act on it: nothing in `consent/strategy_default.go` reads it. Your consent app must check `client.skip_consent` and accept automatically. [[03 - The Login and Consent Challenge Flow]] shows a consent app doing that.

> [!danger] Production-critical
> Register redirect URIs as `https` exact strings, one per environment, and never register `http` URIs on non-loopback hosts. Hydra accepts them at registration and refuses them only after the user has logged in and consented, so the mistake shows up as a confusing support ticket instead of a failed deployment, and in `--dev` it does not show up at all.

## In the homelab

The capstone's first Hydra client is Grafana. Grafana's generic OAuth documentation tells you to "set the callback URL for your OAuth2 app to `http://<my_grafana_server_name_or_ip>:<grafana_server_port>/login/generic_oauth`" and describes `use_pkce` ("Set to `true` to use Proof Key for Code Exchange (PKCE)", default `false`) ([Grafana generic OAuth documentation](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). With the homelab's `root_url` of `https://grafana.lab.sanskararora.in` (`apps/homelab/monitoring/grafana/grafana.yaml`), a tight registration is:

```json
{
  "client_id": "grafana",
  "client_name": "Grafana",
  "redirect_uris": ["https://grafana.lab.sanskararora.in/login/generic_oauth"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "scope": "openid offline_access email profile",
  "token_endpoint_auth_method": "client_secret_basic",
  "skip_consent": true,
  "post_logout_redirect_uris": ["https://grafana.lab.sanskararora.in/login"]
}
```

Set `use_pkce = true` in Grafana as well: Hydra does not require PKCE from confidential clients by default ([[04 - Authorization Code with PKCE in Hydra]]). `skip_consent` is reasonable for a first-party tool you operate, provided the consent app honours it. This is an illustrative registration; it has not been applied to the homelab, and [[06 - Deploying Kratos and Hydra with Flux]] is where it becomes part of the GitOps repository.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Browser lands on Hydra's error page with "redirect_uri ... does not match" | Trailing slash, case, port or query differs from the registration; or several URIs registered and the client omitted `redirect_uri` |
| User logs in, then the app receives `invalid_request` "insecure protocol" | An `http` redirect URI on a non-loopback host was registered; Hydra checks it only when issuing the code |
| A native app on `localhost` works on one port and fails on another | Registered `http://localhost:PORT/...`; use `http://127.0.0.1/...` to get any-port matching |
| `invalid_scope` for a scope the API expects | Not in the client's `scope` list, or `exact` strategy and a wildcard name |
| Token `aud` is empty | The client did not send `audience`, or the consent app did not set `grant_access_token_audience` |
| Lifetimes revert after a change | A later `PUT .../lifespans` named only some fields and cleared the rest |
| Client still gets refresh tokens though nobody asked | Default client scope includes `offline_access` and `offline`; set `scope` explicitly |

## Debugging

- **Compare strings byte for byte.** `GET /admin/clients/{id}` and the `redirect_uri` from the failing request, side by side; decode the percent-encoding of the request first.
- **Look at where the error went.** Hydra's error page means the redirect URI itself was rejected; an error at the client's callback means the redirect URI was fine and something else failed.
- **Read Hydra's log line for the request.** Rejections log the full hint and, at debug level, the reason, including for errors whose description is not sent to the client.
- **Probe with curl before touching the app,** exactly as `probe` does: one authorization request, `-w '%{http_code} %{redirect_url}'`, no redirects followed.

## When to use which client setting

| Application | `token_endpoint_auth_method` | Grants | Redirect URIs | Notes |
|---|---|---|---|---|
| Server-side web app or BFF | `client_secret_basic` or `private_key_jwt` | `authorization_code`, `refresh_token` | Exact `https` URIs | Use PKCE anyway |
| Single-page app talking to its own backend | Use the backend as the client (BFF) | as above | as above | [[10 - Tokens vs Sessions]] |
| Native or CLI app | `none` | `authorization_code`, `refresh_token` | `http://127.0.0.1/callback` (any port) or a claimed `https` URI | Turn on `oauth2.pkce.enforced_for_public_clients` (off by default) |
| TV or headless device | `none` | `urn:ietf:params:oauth:grant-type:device_code`, `refresh_token` | none | [[07 - Device Authorization Flow]] |
| Service calling an API | `private_key_jwt` (preferred) or a generated secret | `client_credentials` | none | Narrow `scope` and `audience` |
| First-party tool you operate (Grafana) | `client_secret_basic` | `authorization_code`, `refresh_token` | Exact `https` URI | `skip_consent: true`, honoured by your consent app |

## Key takeaways

- A client record is the security policy for one application. The fields that decide security are the redirect URIs, the authentication method, the grant types, the scope list, the audience list and the lifetimes.
- Hydra matches redirect URIs as exact strings, allows any port only for loopback IP addresses, and checks for plain HTTP only when issuing the code, after the user has logged in.
- Registration accepts relative, custom-scheme and plain-HTTP URIs. Review registrations yourself.
- The default scope strategy is `wildcard`, where `reports.*` matches deeper scopes and its own literal. Use `exact` unless you designed for wildcards.
- Audience matching requires scheme and host to be equal and accepts any path under the registered one. Hydra reads `audience`, not RFC 8707's `resource`.
- Per-client lifespans override `ttl.*` per grant, and each `PUT` replaces the whole set.

## Common misconceptions

- **"Hydra normalises redirect URIs."** It compares strings exactly; only the loopback port is flexible.
- **"Hydra would never accept an `http` redirect URI in production."** It accepts it at registration and at the authorization request, and refuses only when issuing the code.
- **"`skip_consent: true` makes Hydra skip the consent screen."** Hydra does not read it. Your consent app must.
- **"Leaving `scope` empty gives the client no scopes."** It gives `offline_access offline openid`.
- **"Client secrets expire."** `client_secret_expires_at` is always `0`; secrets live until you replace them.

## Self-check questions

1. A client registered `https://app.example.com/cb` and sends `https://app.example.com/cb/`. What does the user see, and why does Hydra not redirect back to the app with an error?
2. Why does `http://127.0.0.1/callback` work for a CLI on any port while `http://localhost:8080/callback` works only on 8080?
3. With `strategies.scope: wildcard` and client scope `reports.*`, which of `reports`, `reports.read`, `reports.read.all` and `reports.*` can be requested?
4. A client's audience is `https://api.example.com`. Will Hydra issue a token for `https://api.example.com/v2`? For `https://api.example.com.evil.example`?
5. You run `PUT /admin/clients/x/lifespans` with only `{"refresh_token_grant_refresh_token_lifespan":"24h"}`. What happens to a previously set `authorization_code_grant_access_token_lifespan`?
6. Which client fields can a dynamically registered client not set, and why do those restrictions exist?

> [!success]- Answers
> 1. Hydra's error page with `invalid_request` ("does not match any of the OAuth 2.0 Client's pre-registered redirect urls"). The redirect URI itself is the thing that failed validation, so redirecting there would hand the error, and potentially the attacker's flow, to an unregistered location.
> 2. fosite's loopback rule applies only when the host parses as a loopback IP address, as RFC 8252 §7.3 requires. `localhost` is a name, so the exact-match rule applies and the port must match.
> 3. `reports.read`, `reports.read.all` and the literal `reports.*`. Not `reports`, because a matcher with two segments needs at least two in the requested scope.
> 4. Yes for `/v2`: same scheme and host, and the path extends the registered one. No for the look-alike host: the host differs.
> 5. It is cleared back to the server default, because the handler replaces the whole lifespan block with the request body.
> 6. A client secret or client ID of its choosing, `metadata`, `skip_consent`, `skip_logout_consent` and `access_token_strategy` (`ValidateDynamicRegistration`). Anyone on the internet can call a public registration endpoint, so anything that would weaken consent, impersonate another client or change token handling is reserved for the admin API.

## Exercises

1. Add `http://[::1]/callback` to the loopback client and probe `http://[::1]:40000/callback`. Does the IPv6 loopback get the same port flexibility?
2. Switch `strategies.scope` to `exact`, rerun block 4, and write down which requests change outcome.
3. Register a client with `access_token_strategy: jwt` and another without it on the same server, obtain client credentials tokens from both, and compare their shapes. Then read [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]].
4. Write the `hydra create oauth2-client` command for a CLI tool (public client, loopback redirect, refresh tokens) and run it against the demo server. Check the result with `GET /admin/clients/{id}`.

## What changed in your mental model?

Before: a client is an ID and a secret, and the authorization server will catch unsafe settings. After: a client record is a policy with many independent dials, and Hydra enforces each dial in a specific place and at a specific moment. Some checks happen at registration, some at the authorization request, some only when the code is issued. A safe client is one whose registration you reviewed, not one that Hydra accepted.

## Can you explain this to a teammate?

A teammate registered `http://app.internal/callback` and says "Hydra accepted it, so it must be fine", but users report logging in and then seeing an error. In two minutes, explain where Hydra checks redirect URIs (exact match at the request, plain-HTTP rule at code issuance), why the error appears only after login, and what the registration should look like.

## Red-team this design

> A platform team registers one shared client `internal-tools` for all twelve internal dashboards. Its redirect URIs are the twelve dashboards' `/oauth/callback` URLs plus `http://localhost:3000/oauth/callback` for local development. Its scope is `openid offline_access *` with the default scope strategy, its audience is `https://api.internal.example.com`, the secret is set by hand to the team name, and lifespans were configured once with a 7-day refresh token and later updated with a `PUT` that set a 15-minute access token.

What can go wrong?

> [!success]- Discussion
> - **One client for twelve apps:** a code or token issued for one dashboard is valid for all; one leaked secret compromises all twelve; consent and logout cannot be per app. Register one client per application.
> - **`localhost:3000` in the production client:** any process on a developer's machine listening on port 3000 receives production codes. Keep development clients separate, and use `127.0.0.1` for loopback.
> - **Scope `*` with the wildcard strategy:** a single `*` matches every one-segment scope and, in last position, deeper ones too, so the client can request almost anything. List scopes explicitly and prefer `exact`.
> - **Audience on a shared API host:** every path on `api.internal.example.com` is admitted. Use per-API audiences on distinct hosts or paths that you check in each resource server.
> - **Hand-chosen secret:** Hydra only requires 6 characters; a team name is guessable. Let Hydra generate secrets or use `private_key_jwt`.
> - **The second `PUT .../lifespans`:** it cleared the 7-day refresh override, so refresh tokens silently went back to the 30-day default. Send the full set every time.

## Common interview and system-design question

*"How do you onboard a new application onto your company's OAuth server safely?"* A strong answer registers one client per application and environment, picks the client type from where the code runs (confidential server, public native app, device, service), registers exact `https` redirect URIs (loopback IP for native apps), lists the minimum scopes and audiences, chooses token lifetimes per grant, and generates credentials rather than accepting chosen ones. It mentions PKCE for all code-flow clients, a review step because the server accepts unsafe URIs at registration, and secret rotation without relying on expiry. Strong candidates point out where checks happen (registration, authorization request, code issuance) and what the user sees when each fails.

## What to build next

Register the Grafana client from the homelab section against the demo server and step through an authorization request by hand. Then read [[03 - The Login and Consent Challenge Flow]], which builds the login and consent app that the demos so far have faked through the admin API.

**Next:** [[03 - The Login and Consent Challenge Flow]]
