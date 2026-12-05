#iam-ory #ory-stack #hydra

# What Hydra is

> [!abstract] What you will learn
> - What Ory Hydra does: it is an OAuth 2.0 authorization server and OpenID Connect provider that implements the protocol endpoints and nothing else.
> - Why Hydra has no user database, no password check and no login page, and why that separation is a feature you pay for with one piece of code of your own: the login and consent app.
> - The two listeners (public and admin), what each serves, and why the admin API must never be reachable from the internet.
> - What is inside the v26.2.0 binary: the fosite protocol engine, the grant handlers that are switched on, the encrypted login and consent challenges, and the tables Hydra writes.
> - A captured run against a real Hydra v26.2.0 in production mode: discovery, a login delegated to "your" app, and the rows Hydra stores afterwards.
> - Where Hydra fits next to Kratos and Polis, and which features are open source and which are Enterprise License only.

## The problem

Sooner or later a system that already knows its users needs to speak OAuth 2.0 or OpenID Connect (OIDC). Grafana wants a "generic OAuth" provider for single sign-on. A command-line tool needs tokens for an API. A partner wants to call your API on a user's behalf. A batch job needs a machine credential. Each of these is a client in the OAuth sense ([[02 - Roles, Clients and Client Authentication]]), and each needs an authorization server: something that registers clients, runs the authorization code flow with PKCE, issues and refreshes tokens, publishes signing keys and a discovery document, and implements a dozen RFCs correctly.

Writing that server yourself is a large, security-critical project. Buying a full identity product means moving your users, passwords and login screens into it. Ory Hydra takes a third path: it implements the OAuth 2.0 and OIDC protocol machinery, and it hands the human part (who is this person, and do they agree) back to you over a small API. You keep your users where they are.

## What Hydra is and what it is not

| Hydra does | Hydra does not |
|---|---|
| Register OAuth 2.0 clients and authenticate them (secrets, `private_key_jwt`, public clients) | Store users, profiles or passwords |
| Run the authorization endpoint, token endpoint, revocation, device authorization and userinfo endpoints | Render a login page, a consent page or a registration form |
| Issue authorization codes, access tokens (opaque or JWT), refresh tokens and ID tokens | Decide whether a password is correct or a second factor is valid |
| Publish `/.well-known/openid-configuration` and `/.well-known/jwks.json` | Decide what a user may do inside an API (that is Keto or your code) |
| Remember that a browser already signed in (its own session cookie) and that a user already consented | Federate to Google, GitHub or SAML identity providers (that is Kratos or Polis) |
| Expose an admin API for clients, keys, introspection, sessions and the login/consent handshake | Protect its own admin API with authentication (that is your network) |

The left column is everything RFC 6749 and OpenID Connect Core ask of an authorization server. The right column is everything about identity. Hydra draws the line exactly between them.

> [!info] Standard versus implementation
> OAuth 2.0 ([RFC 6749](https://www.rfc-editor.org/rfc/rfc6749)) says nothing about *how* an authorization server authenticates the resource owner: §3.1 only says "the authorization server MUST first verify the identity of the resource owner" and that "The way in which the authorization server authenticates the resource owner (e.g., username and password login, session cookies) is beyond the scope of this specification". Hydra's login and consent challenges are Ory's own answer to that gap. They are not a standard, and other products (Keycloak, Authentik) solve it by shipping their own login pages instead.

## The actors and what each trusts

```mermaid
flowchart LR
    subgraph Internet["Internet (untrusted)"]
        B["Browser (Asha)"]
        C["OAuth client: app.example.com, a CLI, a job"]
    end
    subgraph Edge["Public listener: auth.example.com"]
        HP["Hydra public :4444<br/>/oauth2/auth, /oauth2/token, /oauth2/revoke,<br/>/userinfo, /.well-known/*"]
        LC["Login and consent app<br/>(yours, or Kratos)"]
    end
    subgraph Private["Private network only"]
        HA["Hydra admin :4445<br/>/admin/clients, /admin/keys,<br/>/admin/oauth2/auth/requests/*,<br/>/admin/oauth2/introspect"]
        DB[("SQL database")]
        U[("Your users: Kratos or your DB")]
    end
    B --> HP
    C --> HP
    B --> LC
    LC -->|"accept or reject login and consent"| HA
    LC --> U
    HP --> DB
    HA --> DB
```

| Actor | Trusts | Must verify |
|---|---|---|
| Browser | Nothing; it follows redirects | Nothing; it is the attacker's playground |
| OAuth client | Hydra's discovery document and JWKS | `state`, PKCE, ID token signature, `iss`, `aud`, `nonce` ([[02 - ID Tokens and Their Validation]]) |
| Hydra public endpoints | Its own database and `secrets.system` | Client credentials, redirect URIs, PKCE, codes, refresh tokens, its own CSRF cookies |
| Login and consent app | Hydra's admin API (it talks to it directly) | The user's credentials, or the Kratos session; which scopes to grant |
| Hydra admin API | **Whoever can reach it** | Nothing about the caller: there is no authentication on it in the open-source build |
| Resource server (API) | Hydra's introspection result or JWKS | Token activity, `aud`, `scope`, expiry ([[10 - Calling APIs with Access Tokens]]) |

The row that surprises people is the admin API. Whatever the login app tells it ("this browser is user `user-7f3c2a`, grant these scopes"), Hydra believes and turns into signed tokens. The demo below shows Hydra issuing an ID token for a subject that exists nowhere. That is by design: authentication happened in your app, and Hydra's job is to encode its outcome into OAuth messages. It also means that anyone who can reach the admin port can mint tokens for any user.

## One login through Hydra

The full handshake is the subject of [[03 - The Login and Consent Challenge Flow]]. The shape is:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as app.example.com (client)
    participant H as Hydra public
    participant L as Login and consent app
    participant HA as Hydra admin
    B->>A: GET /reports
    A-->>B: 302 to Hydra /oauth2/auth?client_id&state&code_challenge
    B->>H: GET /oauth2/auth?...
    H-->>B: 302 to login app ?login_challenge=...
    B->>L: GET /login?login_challenge=...
    L->>HA: GET login request, then PUT accept {subject}
    HA-->>L: redirect_to (Hydra URL with login_verifier)
    L-->>B: 302 to redirect_to
    B->>H: GET /oauth2/auth?...&login_verifier=...
    H-->>B: 302 to consent app ?consent_challenge=...
    B->>L: GET /consent?consent_challenge=...
    L->>HA: PUT consent accept {grant_scope, session claims}
    L-->>B: 302 to Hydra with consent_verifier
    B->>H: GET /oauth2/auth?...&consent_verifier=...
    H-->>B: 303 to app.example.com/callback?code&state
    A->>H: POST /oauth2/token (code, code_verifier, client auth)
    H-->>A: access_token, id_token, refresh_token
```

Everything left of the login app is standard OAuth. Everything involving the login app and the admin API is Ory's delegation protocol.

## Why "no user database" is a feature

- **Your users stay where they are.** A company with an existing user table, LDAP directory or Kratos installation adds OAuth without migrating identities. Hydra only ever sees a `subject` string.
- **Login can be anything.** Passwords, passkeys, magic links, an upstream SAML IdP through Polis, a Kratos session that already exists: the login app decides, and Hydra does not care. Step-up and `acr`/`amr` values are whatever the login app reports.
- **The protocol engine stays small and auditable.** Hydra's attack surface is the OAuth surface. There is no password storage to leak and no template engine rendering user input.
- **Independent scaling and upgrades.** Hydra is stateless apart from its SQL database, so it scales horizontally; the login app can be redeployed without touching tokens.

The costs are real too:

- **You must build and run the login and consent app**, or use Kratos for it ([[09 - Hydra and Kratos Together]]). Every security property of the user-facing part (CSRF on the login form, rate limiting, account lockout, consent wording) is yours.
- **The login and consent app is fully trusted.** In [[03 - The Login and Consent Challenge Flow]] a buggy consent app grants a scope the client never requested and is not registered for, and Hydra puts it into the token. Hydra validates the client's request; it does not second-guess your app's answer.
- **The admin API is a master key.** It has no authentication; network placement is the only control.

## Inside the v26.2.0 binary

**fosite, the protocol engine.** Hydra's OAuth logic is fosite, an OAuth 2.0 and OIDC framework for Go that Ory also publishes as a standalone library (`github.com/ory/fosite`). At v26.2.0 Hydra carries its own copy in the repository's `fosite/` directory and imports it as `github.com/ory/hydra/v2/fosite`. Hydra adds the HTTP handlers, the SQL storage, the login and consent delegation, key management and configuration.

**Which grant handlers are switched on.** `fositex/config.go` lists the handler factories the shipped binary loads (`defaultFactories`):

| Factory | What it enables |
|---|---|
| `OAuth2AuthorizeExplicitFactory`, `OpenIDConnectExplicitFactory` | Authorization code flow, plain OAuth and OIDC |
| `OAuth2PKCEFactory` | PKCE checks on the code flow ([[04 - Authorization Code with PKCE in Hydra]]) |
| `OAuth2AuthorizeImplicitFactory`, `OpenIDConnectImplicitFactory`, `OpenIDConnectHybridFactory` | Implicit and hybrid response types (legacy, [[11 - Legacy Grants - Implicit and Password]]) |
| `OAuth2ClientCredentialsGrantFactory` | Client credentials |
| `OAuth2RefreshTokenGrantFactory`, `OpenIDConnectRefreshFactory` | Refresh tokens, with fresh ID tokens |
| `RFC7523AssertionGrantFactory` | JWT bearer assertion grant (RFC 7523) |
| `RFC8628DeviceFactory`, `RFC8628DeviceAuthorizationTokenFactory`, `OpenIDConnectDeviceFactory` | Device authorization grant (RFC 8628) |
| `OAuth2TokenRevocationFactory`, `OAuth2TokenIntrospectionFactory` | Revocation (RFC 7009) and introspection (RFC 7662) |
| `OIDCUserinfoVerifiableCredentialFactory` | The `/credentials` endpoint for verifiable credentials |

Absent from that list: the resource owner password credentials grant, pushed authorization requests (PAR) and token exchange. [[05 - Client Credentials, Refresh Tokens and Other Grants]] tests each one against the running binary.

**Challenges are encrypted, not stored.** A `login_challenge` is the whole in-progress flow (client, requested scopes, CSRF value, timestamps) serialised to JSON, compressed with gzip and encrypted with XChaCha20-Poly1305 under a key derived from `secrets.system`, then base64url-encoded (`flow/encoding.go`, `aead/xchacha20.go`). That is why the challenge in the demo is over a thousand characters long, and why Hydra needs no database row until consent is given. A challenge expires after `ttl.login_consent_request` (default `30m`).

**What lives in the database.** The tables after `hydra migrate sql up` are listed in the demo output. Every one of them holds clients, keys, tokens, flows or sessions. None holds a user.

**Secrets.** `secrets.system` (at least 16 characters; the first entry is current, the rest are accepted for rotation) is hashed with SHA-256 and used to encrypt challenges, encrypt token session data and private keys at rest, and key the HMAC that signs opaque tokens ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]). `secrets.cookie` encrypts Hydra's cookies and defaults to the system secret.

## Seeing it: a real Hydra with no users

The script below runs Hydra v26.2.0 the way production does: without `--dev`, with an `https` issuer, and with the public listener serving TLS for `auth.example.com` (a self-signed certificate generated at run time; curl resolves the name to `127.0.0.1`). The admin listener stays on plain HTTP on `127.0.0.1`. The script plays both the browser and the login and consent app, so no UI is needed.

`hydra.yml`:

```yaml
dsn: sqlite://./hydra.sqlite?_fk=true
serve:
  public:
    host: 127.0.0.1
    port: 21201
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 21202
urls:
  self:
    issuer: https://auth.example.com:21201/
  login: https://auth.example.com/login
  consent: https://auth.example.com/consent
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

> [!warning] Toy configuration
> The system secret is a fixed demo string and the certificate is self-signed. Production uses a long random secret from a secret store, a real certificate, and a database that is not a local SQLite file.

`run.sh` (with `tables.py`, a five-line SQLite row counter, in the demo folder):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
PUB=https://auth.example.com:21201 ADM=http://127.0.0.1:21202
rm -f hydra.sqlite jar.txt
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=auth.example.com \
  -addext subjectAltName=DNS:auth.example.com -keyout tls.key -out tls.crt 2>/dev/null
browser() { curl -s --cacert tls.crt --resolve auth.example.com:21201:127.0.0.1 -b jar.txt -c jar.txt "$@"; }
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
qp() { python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query).get(sys.argv[2],[""])[0])' "$1" "$2"; }
loc() { browser -o /dev/null -w '%{redirect_url}' "$1"; }
tables() { python3 -I tables.py; }

echo "== 1. Hydra's database schema after 'hydra migrate sql up' (Hydra $($HYDRA version | sed -n 's/^Version: *//p'))"
$HYDRA migrate sql up -e --yes -c hydra.yml > hydra.log 2>&1
tables
$HYDRA serve all --sqa-opt-out -c hydra.yml >> hydra.log 2>&1 &
HPID=$!
until curl -sf $ADM/health/ready >/dev/null && browser -f $PUB/health/ready >/dev/null; do sleep 0.2; done

echo
echo "== 2. OpenID Connect discovery document (selected fields)"
browser $PUB/.well-known/openid-configuration | python3 -c '
import sys,json; d=json.load(sys.stdin)
for k in ["issuer","authorization_endpoint","token_endpoint","userinfo_endpoint","end_session_endpoint","device_authorization_endpoint","jwks_uri",
          "registration_endpoint","grant_types_supported","response_types_supported","code_challenge_methods_supported",
          "token_endpoint_auth_methods_supported","subject_types_supported","scopes_supported","claims_supported"]:
    print(f"  {k}: {json.dumps(d.get(k))}")
print("  introspection_endpoint present:", "introspection_endpoint" in d)'

echo
echo "== 3. Two listeners: the admin API is not on the public port, and has no authentication of its own"
printf '  GET %s/admin/clients -> HTTP %s\n' "$PUB" "$(browser -o /dev/null -w '%{http_code}' $PUB/admin/clients)"
printf '  GET %s/admin/clients (no credentials) -> HTTP %s\n' "$ADM" "$(curl -s -o /dev/null -w '%{http_code}' $ADM/admin/clients)"

echo
echo "== 4. Register a client and start a login: Hydra has no login page, it redirects to urls.login"
C=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"app","redirect_uris":["https://app.example.com/callback"],
  "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email"}')
ID=$(echo "$C" | j 'd["client_id"]'); SECRET=$(echo "$C" | j 'd["client_secret"]')
AUTH="$PUB/oauth2/auth?client_id=$ID&response_type=code&scope=openid+email&state=st-4b1d9e2a&nonce=n-77c0e1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback"
L=$(loc "$AUTH")
LC=$(qp "$L" login_challenge)
echo "  302 Location: ${L%%\?*}?login_challenge=${LC:0:16}... (${#LC} characters)"

echo
echo "== 5. The login provider asks Hydra (admin API) what this login is about"
curl -s "$ADM/admin/oauth2/auth/requests/login?login_challenge=$LC" | python3 -c '
import sys,json; d=json.load(sys.stdin)
print("  client.client_name:", d["client"]["client_name"], "| requested_scope:", d["requested_scope"], "| skip:", d["skip"], "| subject:", json.dumps(d["subject"]))
print("  request_url:", d["request_url"].split("?")[0] + "?...")'

echo
echo "== 6. The login provider tells Hydra who the user is. Hydra checks nothing about this subject."
R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$LC" -H 'Content-Type: application/json' \
  -d '{"subject":"user-7f3c2a","remember":false}' | j 'd["redirect_to"]')
CC=$(qp "$(loc "$R")" consent_challenge)
R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$CC" -H 'Content-Type: application/json' \
  -d '{"grant_scope":["openid","email"],"session":{"id_token":{"email":"asha@example.com","email_verified":true}}}' | j 'd["redirect_to"]')
CB=$(loc "$R")
echo "  final redirect: ${CB%%\?*}?code=...&scope=$(qp "$CB" scope)&state=$(qp "$CB" state)"
TOK=$(browser -u "$ID:$SECRET" -d grant_type=authorization_code --data-urlencode "code=$(qp "$CB" code)" \
  -d redirect_uri=https://app.example.com/callback $PUB/oauth2/token)
echo "$TOK" | python3 -c '
import sys,json,base64; d=json.load(sys.stdin)
p=d["id_token"].split(".")[1]; c=json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4)))
print("  token response keys:", sorted(d))
print("  access_token:", d["access_token"][:12]+"...", "| expires_in:", d["expires_in"])
print("  ID token claims:", {k:c[k] for k in ["iss","sub","aud","email","email_verified","nonce","sid"] if k in c} | {"aud":"<client_id>"} )'

echo
echo "== 7. What Hydra stored after one login (row counts)"
tables
kill $HPID; wait $HPID 2>/dev/null
rm -f jar.txt
```

Output (Hydra v26.2.0 built from source with SQLite support, curl 8.14.1, OpenSSL 3.5.6, Python 3.13, captured 2026-11-29; two consecutive runs were identical apart from the random challenge, token values, `expires_in` rounding (3599 or 3600) and `sid`):

```text
== 1. Hydra's database schema after 'hydra migrate sql up' (Hydra v26.2.0)
  hydra_client                                   0 rows
  hydra_jwk                                      0 rows
  hydra_oauth2_access                            0 rows
  hydra_oauth2_authentication_session            0 rows
  hydra_oauth2_code                              0 rows
  hydra_oauth2_device_auth_codes                 0 rows
  hydra_oauth2_flow                              0 rows
  hydra_oauth2_jti_blacklist                     0 rows
  hydra_oauth2_logout_request                    0 rows
  hydra_oauth2_obfuscated_authentication_session 0 rows
  hydra_oauth2_oidc                              0 rows
  hydra_oauth2_pkce                              0 rows
  hydra_oauth2_refresh                           0 rows
  hydra_oauth2_trusted_jwt_bearer_issuer         0 rows

== 2. OpenID Connect discovery document (selected fields)
  issuer: "https://auth.example.com:21201/"
  authorization_endpoint: "https://auth.example.com:21201/oauth2/auth"
  token_endpoint: "https://auth.example.com:21201/oauth2/token"
  userinfo_endpoint: "https://auth.example.com:21201/userinfo"
  end_session_endpoint: "https://auth.example.com:21201/oauth2/sessions/logout"
  device_authorization_endpoint: "https://auth.example.com:21201/oauth2/device/auth"
  jwks_uri: "https://auth.example.com:21201/.well-known/jwks.json"
  registration_endpoint: null
  grant_types_supported: ["authorization_code", "implicit", "client_credentials", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"]
  response_types_supported: ["code", "code id_token", "id_token", "token id_token", "token", "token id_token code"]
  code_challenge_methods_supported: ["plain", "S256"]
  token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "private_key_jwt", "none"]
  subject_types_supported: ["public"]
  scopes_supported: ["offline_access", "offline", "openid"]
  claims_supported: ["sub"]
  introspection_endpoint present: False

== 3. Two listeners: the admin API is not on the public port, and has no authentication of its own
  GET https://auth.example.com:21201/admin/clients -> HTTP 404
  GET http://127.0.0.1:21202/admin/clients (no credentials) -> HTTP 200

== 4. Register a client and start a login: Hydra has no login page, it redirects to urls.login
  302 Location: https://auth.example.com/login?login_challenge=ShtR5nNqDc5ctHZF... (1076 characters)

== 5. The login provider asks Hydra (admin API) what this login is about
  client.client_name: app | requested_scope: ['openid', 'email'] | skip: False | subject: ""
  request_url: https://auth.example.com:21201/oauth2/auth?...

== 6. The login provider tells Hydra who the user is. Hydra checks nothing about this subject.
  final redirect: https://app.example.com/callback?code=...&scope=openid email&state=st-4b1d9e2a
  token response keys: ['access_token', 'expires_in', 'id_token', 'scope', 'token_type']
  access_token: ory_at_7UZ50... | expires_in: 3599
  ID token claims: {'iss': 'https://auth.example.com:21201/', 'sub': 'user-7f3c2a', 'aud': '<client_id>', 'email': 'asha@example.com', 'email_verified': True, 'nonce': 'n-77c0e1', 'sid': 'b2bad854-011b-47c0-b675-84ed614eb323'}

== 7. What Hydra stored after one login (row counts)
  hydra_client                                   1 rows
  hydra_jwk                                      1 rows
  hydra_oauth2_access                            1 rows
  hydra_oauth2_authentication_session            1 rows
  hydra_oauth2_code                              1 rows
  hydra_oauth2_device_auth_codes                 0 rows
  hydra_oauth2_flow                              1 rows
  hydra_oauth2_jti_blacklist                     0 rows
  hydra_oauth2_logout_request                    0 rows
  hydra_oauth2_obfuscated_authentication_session 0 rows
  hydra_oauth2_oidc                              0 rows
  hydra_oauth2_pkce                              0 rows
  hydra_oauth2_refresh                           0 rows
  hydra_oauth2_trusted_jwt_bearer_issuer         0 rows
```

### Reading the output

- **Block 1: the schema.** Fourteen Hydra tables: clients, JSON Web Keys, one table per token kind (code, access, refresh, OIDC, PKCE, device codes), login sessions, consent flows, logout requests, used assertion IDs (`jti_blacklist`), and trusted JWT issuers. There is no users table, no passwords, no profiles. The only user-shaped column anywhere is `subject`.
- **Block 2: discovery.** Every URL is built from `urls.self.issuer`. The advertised grant types omit the JWT bearer grant even though the binary supports it ([[05 - Client Credentials, Refresh Tokens and Other Grants]]). `code_challenge_methods_supported` lists `plain`, which Hydra rejects at runtime ([[04 - Authorization Code with PKCE in Hydra]]). `scopes_supported` lists only the three scopes Hydra itself understands; `email` and every other scope are strings Hydra carries without interpreting. `claims_supported` is just `sub`, because Hydra does not know any user attributes. There is no `introspection_endpoint`: introspection lives on the admin port.
- **Block 3: two listeners.** The admin routes do not exist on the public port (`404`). On the admin port, the list of clients came back with no credential at all (`200`).
- **Block 4: delegation.** The authorization request ended in a `302` to `urls.login` with a 1076-character `login_challenge`, the encrypted flow described above. Hydra rendered nothing.
- **Block 5: the login request.** The login app learns which client is asking, for which scopes, whether Hydra already knows this browser (`skip: False`) and that there is no subject yet.
- **Block 6: Hydra believes the login app.** The script accepted the login for `user-7f3c2a`, a string that exists in no database, and attached an `email` claim at consent. Hydra issued a signed ID token with exactly those values, plus the client's `nonce` and a session ID (`sid`). Every user fact in that token came from "your" app.
- **Block 7: what one login wrote.** One client, one signing key (the ID token key set, generated on first use), one access token, one authorization code (kept and marked used, so a replay can be detected), one login session and one consent flow. No refresh token, because `offline_access` was not requested.

## How it looks in Ory

**Editions.** The open-source build used throughout this book is Apache-2.0 and is what the demo ran. Ory's Enterprise License (OEL) adds, for Hydra, the resource owner password credentials grant (see the root [[IAM and Ory/_landing#What the open-source edition does not include|landing page]] for the source). The fosite code for that grant is present in the v26.2.0 source (`OAuth2ResourceOwnerPasswordCredentialsFactory` in `fosite/compose/compose_oauth2.go`), and Hydra's own tests enable it through `driver.WithExtraFositeFactories` when embedding Hydra as a Go library (`oauth2/oauth2_rop_test.go`), but the `hydra` binary does not load it. The book does not use it: RFC 9700 §2.4 says the grant "MUST NOT be used".

**Defaults that matter, from `.schema/config.schema.json` and `driver/config` at v26.2.0:**

| Setting | Default | Note |
|---|---|---|
| `serve.public.port`, `serve.admin.port` | `4444`, `4445` | `driver/config/serve.go` |
| `urls.login`, `urls.consent` | Internal fallback pages that show an error | You must set both |
| `urls.self.issuer` | none | Required and must be `https` unless `--dev` (`driver/config/helper.go`) |
| `strategies.access_token` | `opaque` | `jwt` per server or per client |
| `ttl.login_consent_request` | `30m` | How long a challenge stays valid |
| `ttl.authentication_session` | `720h` | Lifetime of the remembered login cookie |
| `oauth2.pkce.enforced`, `enforced_for_public_clients` | unset (false) | [[04 - Authorization Code with PKCE in Hydra]] |
| `oidc.dynamic_client_registration.enabled` | `false` | Public `/oauth2/register` is off |

**What `--dev` changes.** Development mode allows an `http` issuer, allows `http` redirect URIs on any host (`x/redirect_uri.go`), stops forcing the `Secure` flag on cookies and appends `_dev` to cookie names (`driver/config/provider.go`), and relaxes the HSM key-size check. The demos in this chapter and the next five run without it, so their output is production behaviour; the demos from [[07 - Hydra JWKS and Key Rotation]] on use `--dev` with a plain-HTTP issuer to keep the setup short, and say so.

> [!danger] Production-critical
> Hydra's admin API (`:4445`) has no authentication in the open-source build. Anyone who reaches it can create clients, accept logins for any subject and read every token's introspection result. Bind it to a private interface, never route it through the public ingress, and in Kubernetes give it its own Service with a NetworkPolicy that admits only the login app and trusted resource servers. [[10 - Hydra Configuration, Database and Deployment]] covers this in detail.

**Go SDK status.** The demos in this sub-module call Hydra's admin API with plain HTTP. The newest release of the Go client `github.com/ory/hydra-client-go/v2` was `v2.4.0-alpha.1` (published 2025-02-09), and no release is tagged for v26.2.0 (checked with `go list -m -versions` on 2026-11-29). The REST API is what both the SDK and the demos speak.

> [!question] Verify against current documentation
> Ory may publish a client library versioned to match the v26 line. Check `go list -m -versions github.com/ory/hydra-client-go/v2` before choosing between the SDK and plain HTTP.

## In the homelab

Grafana in the homelab currently signs users in with its own admin password; its Helm values set only `server.root_url: https://grafana.lab.sanskararora.in` and an admin secret (`apps/homelab/monitoring/grafana/grafana.yaml`), with no OAuth section. Grafana's generic OAuth support expects exactly what Hydra provides: an authorization endpoint, a token endpoint and a userinfo or ID token. The capstone registers Grafana as a Hydra client ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]] shows the registration) and lets Kratos act as the login and consent app ([[09 - Hydra and Kratos Together]]). Nothing has been changed in the homelab for this chapter.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Browser lands on a Hydra page saying the login URL is not set | `urls.login` (or `urls.consent`) missing; Hydra shows its fallback page |
| `hydra serve` refuses to start: issuer scheme must be HTTPS | Production mode with an `http` issuer; use TLS or a TLS-terminating proxy, not `--dev` |
| Tokens for arbitrary users appear in logs | The admin port is reachable by something it should not be |
| Discovery URLs point at an internal hostname | `urls.self.issuer` (or `urls.self.public`) set to the pod address instead of the public name |
| Public port answers TLS errors after enabling `tls.cert` | `serve.public.tls.enabled: true` missing; the certificate paths alone do not turn TLS on |
| Clients ask for `profile` and get no name claim | Hydra does not know user attributes; the consent app must put claims into `session.id_token` |

## Debugging

- **Read discovery first.** `curl -s https://auth.example.com/.well-known/openid-configuration` shows the issuer, every endpoint and what Hydra claims to support. A wrong issuer explains most "invalid issuer" errors in clients.
- **Ask the admin API what a challenge contains.** `GET /admin/oauth2/auth/requests/login?login_challenge=…` returns the client, scopes, `skip` and `subject`. A `410 Gone` with `redirect_to` means the challenge was already used.
- **Count rows, not just logs.** On SQLite or Postgres, `select count(*)` per table (as `tables.py` does) shows whether a code, token or consent was written at all.
- **Turn on debug logging temporarily.** `log.level: debug` and `log.leak_sensitive_values: true` show cookie and flow details; Hydra redacts cookies unless the second key is set. Never leave the second one on in production.

## When to use Hydra

| Situation | Choice |
|---|---|
| Web apps on one domain need login; no third-party OAuth clients | Kratos alone with cookie sessions ([[01 - What Kratos Is]]) |
| Tools that only speak OIDC (Grafana, Argo CD) must use your existing users | Hydra in front of Kratos or your user store |
| Third parties or mobile apps need OAuth tokens for your APIs | Hydra |
| Machine-to-machine credentials with scopes and audiences | Hydra's client credentials or JWT bearer grant |
| Enterprise customers bring their own SAML or OIDC IdP | Polis in front of Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]), with Hydra only if you also need to issue OAuth tokens |
| You want a single product with built-in login pages and an admin console | Not Hydra; Keycloak-style products bundle both halves |

## Key takeaways

- Hydra is an OAuth 2.0 authorization server and OpenID Connect provider. It implements the protocol endpoints and stores clients, flows, tokens and keys, never users.
- Authentication and consent are delegated to a login and consent app over the admin API. Hydra turns whatever subject and grants that app reports into signed tokens.
- The admin API has no authentication in the open-source build. Network isolation is its only protection, and it must never be public.
- The protocol engine is fosite, carried inside the Hydra repository. The shipped binary enables code, implicit, hybrid, client credentials, refresh, JWT bearer, device, revocation and introspection; not password, PAR or token exchange.
- Login and consent challenges are encrypted, compressed flow state, which is why they are long and why Hydra needs no row until consent completes.
- Run Hydra without `--dev` everywhere except your laptop: development mode quietly relaxes redirect URI and cookie rules.

## Common misconceptions

- **"Hydra is a full identity provider."** It has no users, no passwords and no login pages. Paired with Kratos or your own login app it becomes one.
- **"Hydra validates the user."** Hydra validates the client, the redirect URI, PKCE and its own CSRF cookies. The user was validated by your login app, and Hydra takes its word for it.
- **"The admin API is safe because it is undocumented to outsiders."** It needs no credential. Reachability is the only barrier.
- **"Discovery tells me exactly what Hydra does."** Discovery v26.2.0 advertises `plain` PKCE (rejected at runtime) and omits the JWT bearer grant (supported). Test the behaviour you depend on.
- **"Scopes like `email` and `profile` make Hydra return those claims."** Hydra only knows `openid`, `offline` and `offline_access`. Mapping scopes to claims is the consent app's job.

## Self-check questions

1. Which three things does Hydra deliberately not do, and which component in the Ory stack does each?
2. In the demo, where did the `email` claim in the ID token come from, and what did Hydra check about it?
3. Why is a `login_challenge` over a thousand characters long, and what does that buy Hydra?
4. Why does the discovery document contain no `introspection_endpoint`?
5. Name three things `--dev` changes, and why each would be dangerous in production.
6. After one login without `offline_access`, which token tables have rows, and why is the authorization code row kept after it is used?

> [!success]- Answers
> 1. It does not store users or passwords (Kratos or your user store), does not render login or consent pages (your login and consent app, often Kratos), and does not decide API permissions (Keto or your code). It also does not federate to external IdPs (Kratos or Polis).
> 2. From the consent acceptance: the script put `{"email":"asha@example.com","email_verified":true}` into `session.id_token`. Hydra checked nothing about it; it signed what the consent app supplied.
> 3. It is the in-progress flow itself, JSON compressed with gzip and encrypted with XChaCha20-Poly1305 under a key derived from `secrets.system`. Hydra can resume the flow from the challenge without storing it, and cannot be fed a forged flow because the ciphertext is authenticated.
> 4. Hydra serves introspection only on the admin listener (`POST /admin/oauth2/introspect`), which is not public, so it does not advertise it in the public discovery document.
> 5. It allows an `http` issuer (tokens and discovery over cleartext), allows `http` redirect URIs on any host (codes sent over cleartext to non-local hosts), and stops forcing `Secure` on cookies (Hydra's session and CSRF cookies could travel over HTTP). It also appends `_dev` to cookie names, which hides misconfigurations until production.
> 6. `hydra_oauth2_code`, `hydra_oauth2_access` and (for ID token signing keys) `hydra_jwk`; no refresh row. The used code is kept, marked inactive, so that a second redemption can be detected and the tokens from the first redemption revoked ([[04 - Authorization Code with PKCE in Hydra]] shows that happening).

## Exercises

1. Run the demo, then open `hydra.sqlite` and run `select subject, client_id, granted_scope from hydra_oauth2_access`. Explain which column is the only link between Hydra and your user store.
2. Change the subject in block 6 to `ravi@example.com` and rerun. What, if anything, stopped you? What would stop an attacker who could reach the admin port?
3. Remove `urls.login` from `hydra.yml` and run block 4 again with curl. Where does the browser go, and what does that page say?
4. Add `tls.enabled: false` (or delete the `tls` block) and start Hydra without `--dev`. What happens to the public listener and to the issuer check, and why?

## What changed in your mental model?

Before: an "OAuth server" is a product that owns users, passwords and login pages, and OAuth is a way to log in. After: an authorization server's real job is narrower: register clients, enforce the protocol, and turn a decision about a user into tokens. Hydra does exactly that and makes you supply the decision. Authentication, consent wording and user data stay in software you control, and the trust boundary between them is the admin API, which you must protect with the network.

## Can you explain this to a teammate?

A teammate asks why the team picked "an OAuth server with no users" instead of something with built-in login pages. In two minutes, cover: what Hydra implements (the protocol endpoints, tokens, keys), what it delegates (who the user is, what they agree to), the cost (a login and consent app, or Kratos), and the one operational rule (the admin port is a master key and stays private). Use block 6 of the demo as the concrete example.

## Red-team this design

> To simplify deployment, Hydra runs as one Kubernetes Deployment with `serve all`, and a single Ingress routes `auth.example.com/*` to the Service, which exposes both 4444 and 4445 on the same ClusterIP. The team runs Hydra with `--dev` "because the TLS terminates at the ingress anyway". The login app is a small Node service that accepts the login for whatever email the user types once the password check against the users table passes. Consent is skipped for all clients by accepting every requested scope.

What can go wrong?

> [!success]- Discussion
> - **Admin port behind the public Ingress:** if any Ingress path or a misconfigured Service port reaches 4445, the internet can create clients and accept logins for arbitrary subjects. Separate Services, admin never on the Ingress, NetworkPolicy on the admin port.
> - **`--dev` in production:** `http` redirect URIs on any host are accepted, cookies lose the forced `Secure` flag and get `_dev` names, and the issuer check is skipped. TLS termination at the ingress needs only an `https` issuer with Hydra serving plain HTTP behind the proxy (`serve.public.tls.allow_termination_from` is consulted only behind Hydra's own TLS listener, where it has no practical effect in v26.2.0); it never requires development mode.
> - **Subject is the email the user typed:** emails change and can be recycled, so tokens issued to `asha@example.com` today could match a different person later. Use a stable, opaque user ID as the subject.
> - **Consent accepts every requested scope:** a client that registers broad scopes, or a bug that requests extra ones, gets them silently. For first-party clients use `skip_consent` deliberately and grant only the intersection of requested and allowed scopes; for third-party clients show a real consent screen.
> - **No CSRF protection on the login form is mentioned:** Hydra's CSRF cookies protect the hop back to Hydra, not your form. The login app needs its own CSRF defence ([[06 - CSRF]]).

## Common interview and system-design question

*"Design OAuth for a company that already has its own user database and wants third-party developers to call its APIs."* A strong answer separates the authorization server from identity: a protocol server such as Hydra registers developer clients, runs the code flow with PKCE and issues tokens, while the existing login system authenticates users through a login and consent app. It explains the admin API as the trust boundary and keeps it private, chooses opaque tokens with introspection or short-lived JWTs per API, plans consent screens for third parties and skipped consent for first-party apps, and covers key rotation and token revocation. It mentions that Hydra stores only the subject, so user deletion means revoking that subject's consent and tokens.

## What to build next

Run the demo twice: once as shown, once with `--dev` and an `http` issuer, and diff the cookies and discovery output. Then read [[02 - Clients, Redirect URIs, Scopes and Lifetimes]], which registers clients properly and probes every setting that decides what a client may do.

**Next:** [[02 - Clients, Redirect URIs, Scopes and Lifetimes]]
