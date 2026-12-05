#iam-ory #ory-stack #hydra

# Client credentials, refresh tokens and other grants

> [!abstract] What you will learn
> - Exactly which grant types Hydra v26.2.0 implements, where that list comes from in the source, and what it answers for the ones it does not.
> - How to configure each implemented grant in Hydra: client fields, configuration keys and admin API calls.
> - Client credentials in Hydra: authentication method strictness, empty default scope, audience, and why `offline_access` gives no refresh token.
> - Refresh tokens in Hydra: when they are issued, what ends them (consent revocation, client scope changes), and the settings that tune rotation.
> - The JWT bearer grant (RFC 7523) with Hydra's trust relationship API, and every check Hydra applies to an assertion.
> - The device authorization grant (RFC 8628) from the operator's side: the verification UI contract, the admin accept call, user code presets, and polling.

## The problem

[[04 - Authorization Code with PKCE in Hydra]] covered the flow every user-facing client should use. Everything else a Hydra operator meets is a different grant: services that call APIs as themselves, clients that want to stay logged in, CI systems that hold a signed identity from somewhere else, TVs and CLIs without a browser. The protocol side of each is covered in [[06 - Client Credentials]], [[05 - Refresh Tokens and Rotation]], [[07 - Device Authorization Flow]], [[08 - Token Exchange]] and [[11 - Legacy Grants - Implicit and Password]]. This chapter is the Hydra side: which grants exist in the binary, how each is switched on and configured, and which Hydra-specific rules bite in production.

## What is compiled in

Hydra's OAuth engine is fosite, vendored into the repository. The handlers loaded at start-up are a fixed list, `defaultFactories` in `fositex/config.go`, plus anything an embedding Go program adds with `driver.WithExtraFositeFactories`. The open-source `hydra` binary adds nothing.

| Grant or response | Factory in `defaultFactories` | Status in the `hydra` binary |
|---|---|---|
| Authorization code (+ OIDC, + PKCE) | `OAuth2AuthorizeExplicitFactory`, `OpenIDConnectExplicitFactory`, `OAuth2PKCEFactory` | Available |
| Implicit and hybrid | `OAuth2AuthorizeImplicitFactory`, `OpenIDConnectImplicitFactory`, `OpenIDConnectHybridFactory` | Available for clients registered with `response_types` `token` or `id_token` |
| Client credentials | `OAuth2ClientCredentialsGrantFactory` | Available |
| Refresh token | `OAuth2RefreshTokenGrantFactory`, `OpenIDConnectRefreshFactory` | Available |
| JWT bearer (RFC 7523) | `RFC7523AssertionGrantFactory` | Available, needs a trust relationship |
| Device authorization (RFC 8628) | `RFC8628DeviceFactory`, `RFC8628DeviceAuthorizationTokenFactory`, `OpenIDConnectDeviceFactory` | Available, needs a verification UI |
| Resource owner password | not listed (fosite has `OAuth2ResourceOwnerPasswordCredentialsFactory`) | Not available |
| Token exchange (RFC 8693) | none | Not available |
| SAML 2.0 bearer (RFC 7522) | none | Not available |

```mermaid
flowchart TD
    R["POST /oauth2/token grant_type=X"] --> A["authenticate client"]
    A --> L{"any handler can handle X?"}
    L -- "yes" --> H["handler checks grant, scope, audience"]
    L -- "no" --> E["invalid_request, generic description"]
    H --> T["issue tokens"]
```

When no handler claims a `grant_type`, fosite returns a bare `ErrInvalidRequest` (`fosite/access_request_handler.go`), not `unsupported_grant_type`, although RFC 6749 §5.2 defines that error for "The authorization grant type is not supported by the authorization server." Client registration accepts any `grant_types` value, so a client registered for `password` looks valid until it is used.

Discovery's `grant_types_supported` lists `authorization_code`, `implicit`, `client_credentials`, `refresh_token` and the device code grant, and omits the JWT bearer grant although it works (`oauth2/handler.go`).

## Client credentials in Hydra

| Setting | Where | Effect |
|---|---|---|
| `grant_types: ["client_credentials"]` | client | Allows the grant |
| `scope` | client | The scopes the client may request; nothing is granted unless requested, see next row |
| `oauth2.client_credentials.default_grant_allowed_scope` | config, default off | If true, a request without `scope` gets the client's full scope |
| `audience` | client | Allow-list for the `audience` request parameter |
| `token_endpoint_auth_method` | client | Exactly one method; others are refused |
| `client_credentials_grant_access_token_lifespan` | client lifespans | Per-client access token lifetime ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]) |

The subject of a client-credentials token is the client ID, which [[06 - Client Credentials]] showed can collide with user IDs. Client secrets and `private_key_jwt` are covered in [[15 - API Keys and Service Credentials]].

## Refresh tokens in Hydra

Hydra issues a refresh token only when the granted scope contains `offline_access` or `offline` (`GetRefreshTokenScopes`, `fositex/config.go`), and the client has the `refresh_token` grant type. Strict rotation, reuse detection and the grace period were captured in [[05 - Refresh Tokens and Rotation]] and [[14 - Access, ID and Refresh Tokens]]. The settings:

| Setting | Default | Effect |
|---|---|---|
| `ttl.refresh_token` | `720h` | Lifetime of each refresh token; rotation issues a new one with a new lifetime, so an active chain can live indefinitely |
| `oauth2.grant.refresh_token.rotation_grace_period` | `0s` | How long a used refresh token keeps working (maximum 5 minutes without a reuse count) |
| `oauth2.grant.refresh_token.rotation_grace_reuse_count` | `0` | How many reuses the grace period allows |
| `oauth2.refresh_token_hook` | unset | Webhook that can change claims on refresh ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]) |
| Client lifespans `refresh_token_grant_*` | unset | Per-client lifetimes for tokens issued by refresh |

What ends a refresh chain in Hydra, beyond expiry and reuse: revoking any token of the chain, deleting the user's consent session for that client, and removing a granted scope from the client. All three are in the run below.

## The JWT bearer grant and trust relationships

RFC 7523 lets a client present a JWT signed by a trusted issuer as the grant: "the CI system says this is `deploy-bot`, please give me a token for `deploy-bot`". In Hydra the trust is an admin-API object, not configuration:

| Endpoint | Purpose |
|---|---|
| `POST /admin/trust/grants/jwt-bearer/issuers` | Trust `issuer` to vouch for `subject` (or `allow_any_subject: true`), limited to `scope`, verified with `jwk`, until `expires_at` |
| `GET /admin/trust/grants/jwt-bearer/issuers[/{id}]` | List or read trust records |
| `DELETE /admin/trust/grants/jwt-bearer/issuers/{id}` | Remove trust |

The checks applied to an assertion (`fosite/handler/rfc7523/handler.go` and configuration `oauth2.grant.jwt`):

| Check | Rule |
|---|---|
| Signature | Must verify with the JWK registered for this `iss` and `sub` |
| `aud` | Must contain one of Hydra's token endpoint URLs (RFC 7523 §3: the token endpoint URL "MAY be used") |
| `exp` | Required; must not be further away than `oauth2.grant.jwt.max_ttl` (default `720h`) |
| `iat` | Required unless `oauth2.grant.jwt.iat_optional` |
| `jti` | Required unless `oauth2.grant.jwt.jti_optional`; each `jti` is accepted once until its `exp` |
| Scope | Requested scope must be within the trust record's scope (`GetPublicKeyScopes`); the client's own `scope` list is not consulted for this grant |
| Client | The client must authenticate, although RFC 7523 §2.1 says "Authentication of the client is optional" |

The resulting token's subject is the assertion's `sub`, and its audience is the assertion's `aud` (`request.GrantAudience(audience)` for each value), which is Hydra's token endpoint. An API that checks `aud` for its own identifier rejects such a token unless the assertion also names the API, or the client adds an `audience` request parameter that its registered `audience` list allows (`oauth2/handler.go` grants those too). The source does not check extra assertion `aud` values against the client's audience list. A separate check against this Hydra build on 2026-12-04 (not part of the captured run below) confirmed two of these points: a client registered with `scope: reports.read` obtained a `reports.write` token because the trust record allowed it, and `audience=https://api.example.com` was added to the token's `aud` next to the token endpoint. Scope the trust record as tightly as the client. Token exchange alternatives are discussed in [[08 - Token Exchange]].

## The device flow from the operator's side

The device flow needs a page you build, the device verification UI, in addition to login and consent:

```mermaid
sequenceDiagram
    participant TV as Device
    participant H as Hydra
    participant P as Phone browser
    participant U as Your device UI
    participant HA as Hydra admin
    TV->>H: POST /oauth2/device/auth client_id, scope
    H-->>TV: device_code, user_code, verification_uri, interval
    TV->>H: poll /oauth2/token (authorization_pending)
    P->>H: GET /oauth2/device/verify
    H-->>P: 302 urls.device.verification?device_challenge=...
    P->>U: device_challenge, user types user_code
    U->>HA: PUT /admin/oauth2/auth/requests/device/accept {user_code}
    HA-->>U: redirect_to with device_verifier
    U-->>P: 302 redirect_to
    Note over P,H: login and consent as in chapter 03
    H-->>P: 302 urls.device.success
    TV->>H: poll /oauth2/token -> tokens
```

| Setting | Default | Effect |
|---|---|---|
| `urls.device.verification` | Hydra's built-in fallback page | Your device UI |
| `urls.device.success` | Hydra's built-in fallback page | Where the phone lands at the end |
| `ttl.device_user_code` | `10m` | Lifetime of `device_code` and `user_code` |
| `oauth2.device_authorization.user_code.entropy_preset` | `high` | `high` 8 characters from an unambiguous alphanumeric set, `medium` 8 upper-case letters, `low` 9 digits (`userCodeEntropyPreset`, `driver/config/provider.go`) |
| `oauth2.device_authorization.user_code.length`, `character_set` | unset | Custom user code instead of a preset |
| `oauth2.device_authorization.token_polling_interval` | `5s` | The `interval` value; the schema says it is "a purely informational configuration and does not enforce rate-limiting" |

The full grant, its attacks and five Hydra deviations from RFC 8628 are in [[07 - Device Authorization Flow]] and [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]].

## Seeing it: every grant against one Hydra

The script starts Hydra in production mode with an in-memory database on ports `21241`/`21242`, registers one client per grant, and exercises each. `assert/main.go` generates an ES256 key for a fictional CI issuer `https://ci.example.com` and signs RFC 7523 assertions.

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 21241
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 21242
urls:
  self:
    issuer: https://auth.example.com:21241/
  login: https://auth.example.com/login
  consent: https://auth.example.com/consent
  device:
    verification: https://auth.example.com/device
    success: https://auth.example.com/device/done
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

`assert/main.go` (`github.com/go-jose/go-jose/v4` v4.1.3):

```go
// Generates an issuer key pair and signs RFC 7523 JWT bearer assertions for the demo.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/go-jose/go-jose/v4"
)

func main() {
	switch os.Args[1] {
	case "keygen": // keygen <kid>: writes issuer-key.pem, prints the public JWK
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		der, _ := x509.MarshalECPrivateKey(k)
		os.WriteFile("issuer-key.pem", pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0o600)
		out, _ := json.Marshal(jose.JSONWebKey{Key: &k.PublicKey, KeyID: os.Args[2], Algorithm: "ES256", Use: "sig"})
		fmt.Println(string(out))
	case "sign": // sign <kid> <iss> <sub> <aud> <ttl>
		b, _ := os.ReadFile("issuer-key.pem")
		blk, _ := pem.Decode(b)
		k, err := x509.ParseECPrivateKey(blk.Bytes)
		if err != nil {
			log.Fatal(err)
		}
		ttl, _ := time.ParseDuration(os.Args[6])
		signer, _ := jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: jose.JSONWebKey{Key: k, KeyID: os.Args[2]}}, nil)
		jti := make([]byte, 12)
		rand.Read(jti)
		now := time.Now()
		claims, _ := json.Marshal(map[string]any{"iss": os.Args[3], "sub": os.Args[4], "aud": os.Args[5],
			"jti": fmt.Sprintf("%x", jti), "iat": now.Unix(), "exp": now.Add(ttl).Unix()})
		obj, _ := signer.Sign(claims)
		s, _ := obj.CompactSerialize()
		fmt.Println(s)
	}
}
```

> [!warning] Toy code
> The issuer's private key is written to the demo folder and deleted at the end of the run. A real CI issuer keeps its key in a KMS and publishes the public key; GitHub Actions and Kubernetes already issue suitable OIDC tokens ([[02 - Kubernetes ServiceAccount Tokens]]).

`run.sh` (helper functions `summary`, `err` and `introspect` print one line per response; `login_consent` plays the browser and the login and consent app as in [[04 - Authorization Code with PKCE in Hydra]]):

```bash
$HYDRA serve all --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
HPID=$!
until curl -sf $ADM/health/ready >/dev/null && browser -f $PUB/health/ready >/dev/null; do sleep 0.2; done

echo "== 1. Which grant types does Hydra v26.2.0 accept at /oauth2/token?"
echo "  discovery grant_types_supported: $(browser $PUB/.well-known/openid-configuration | j '" ".join(d["grant_types_supported"])')"
ALL=$(mk '{"grant_types":["authorization_code","refresh_token","client_credentials","implicit","password","urn:ietf:params:oauth:grant-type:jwt-bearer","urn:ietf:params:oauth:grant-type:device_code","urn:ietf:params:oauth:grant-type:token-exchange","urn:ietf:params:oauth:grant-type:saml2-bearer"],"scope":"reports.read"}')
AID=$(echo "$ALL" | j 'd["client_id"]'); ASEC=$(echo "$ALL" | j 'd["client_secret"]')
echo "  a client registered with every grant type (registration accepts them all): HTTP 201"
for g in password urn:ietf:params:oauth:grant-type:token-exchange urn:ietf:params:oauth:grant-type:saml2-bearer; do
  show "grant_type=$g" "$(browser -u "$AID:$ASEC" -d grant_type=$g -d username=asha -d password=x -d subject_token=x -d subject_token_type=urn:ietf:params:oauth:token-type:access_token $PUB/oauth2/token | err)"
done

echo
echo "== 2. client_credentials"
CC=$(mk '{"client_name":"reports-job","grant_types":["client_credentials"],"scope":"reports.read reports.write offline_access","audience":["https://api.example.com"]}')
CID=$(echo "$CC" | j 'd["client_id"]'); CSEC=$(echo "$CC" | j 'd["client_secret"]')
show "secret in Authorization: Basic (registered method)" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials -d scope=reports.read $PUB/oauth2/token | summary)"
show "secret in the form body (client_secret_post)" "$(browser -d grant_type=client_credentials -d client_id=$CID -d client_secret=$CSEC $PUB/oauth2/token | err)"
show "no scope parameter" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials $PUB/oauth2/token | summary)"
show "scope=offline_access (asking for a refresh token)" "$(browser -u "$CID:$CSEC" -d grant_type=client_credentials -d scope='reports.read offline_access' $PUB/oauth2/token | summary)"
T=$(browser -u "$CID:$CSEC" -d grant_type=client_credentials -d scope=reports.read -d audience=https://api.example.com $PUB/oauth2/token | j 'd["access_token"]')
show "introspection of a client_credentials token" "$(introspect $T | sed "s/$CID/<client_id>/g")"

echo
echo "== 3. refresh_token"
WEB=$(mk '{"client_name":"reports-web","redirect_uris":["https://app.example.com/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"openid offline_access reports.read"}')
WID=$(echo "$WEB" | j 'd["client_id"]'); WSEC=$(echo "$WEB" | j 'd["client_secret"]')
code_tokens() { local cb; cb=$(login_consent "$(mktemp -p .)" "$PUB/oauth2/auth?client_id=$WID&response_type=code&scope=$1&state=st-$RANDOM$RANDOM&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback" "$2")
  browser -u "$WID:$WSEC" -d grant_type=authorization_code --data-urlencode "code=$(qp "$cb" code)" -d redirect_uri=https://app.example.com/callback $PUB/oauth2/token; }
T=$(code_tokens "openid+reports.read" '["openid","reports.read"]')
show "authorization code without offline_access" "$(echo "$T" | summary)"
T=$(code_tokens "openid+offline_access+reports.read" '["openid","offline_access","reports.read"]')
RT=$(echo "$T" | j 'd["refresh_token"]')
show "authorization code with offline_access" "$(echo "$T" | summary)"
T2=$(browser -u "$WID:$WSEC" -d grant_type=refresh_token -d refresh_token=$RT -d scope=openid $PUB/oauth2/token)
show "refresh with scope=openid (asking for less)" "$(echo "$T2" | summary)"
show "  ID token in the refresh response" "$(echo "$T2" | j '"yes" if "id_token" in d else "no"')"
RT2=$(echo "$T2" | j 'd["refresh_token"]')
curl -s -o /dev/null -X PATCH $ADM/admin/clients/$WID -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/scope","value":"openid offline_access"}]'
show "refresh after reports.read was removed from the client" "$(browser -u "$WID:$WSEC" -d grant_type=refresh_token -d refresh_token=$RT2 $PUB/oauth2/token | err)"
curl -s -o /dev/null -X PATCH $ADM/admin/clients/$WID -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/scope","value":"openid offline_access reports.read"}]'
T=$(code_tokens "openid+offline_access" '["openid","offline_access"]')
AT=$(echo "$T" | j 'd["access_token"]'); RT=$(echo "$T" | j 'd["refresh_token"]')
printf '  %-56s HTTP %s\n' "DELETE consent sessions for Asha and this client" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$ADM/admin/oauth2/auth/sessions/consent?subject=user-7f3c2a&client=$WID")"
show "  refresh token afterwards" "$(browser -u "$WID:$WSEC" -d grant_type=refresh_token -d refresh_token=$RT $PUB/oauth2/token | err)"
show "  access token afterwards" "$(introspect $AT)"

echo
echo "== 4. JWT bearer assertion grant (RFC 7523): a trusted issuer vouches for a subject"
JWK=$(./bin/assert keygen ci-signer-1)
ISS=https://ci.example.com
EXP=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
curl -s -o resp.json -w '  POST /admin/trust/grants/jwt-bearer/issuers -> HTTP %{http_code}\n' -X POST $ADM/admin/trust/grants/jwt-bearer/issuers -H 'Content-Type: application/json' \
  -d "{\"issuer\":\"$ISS\",\"subject\":\"deploy-bot\",\"scope\":[\"reports.read\"],\"jwk\":$JWK,\"expires_at\":\"$EXP\"}"
JB=$(mk '{"client_name":"ci-exchanger","grant_types":["urn:ietf:params:oauth:grant-type:jwt-bearer"],"scope":"reports.read reports.write"}')
JID=$(echo "$JB" | j 'd["client_id"]'); JSEC=$(echo "$JB" | j 'd["client_secret"]')
jb() { browser -u "$JID:$JSEC" -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer --data-urlencode "assertion=$1" -d "scope=$2" $PUB/oauth2/token; }
A=$(./bin/assert sign ci-signer-1 $ISS deploy-bot $TOKEN_URL 5m)
T=$(jb "$A" reports.read)
show "valid assertion, scope=reports.read" "$(echo "$T" | summary)"
show "  introspection" "$(introspect "$(echo "$T" | j 'd["access_token"]')" | sed "s/$JID/<client_id>/g")"
show "the same assertion again" "$(jb "$A" reports.read | err)"
show "valid assertion, scope=reports.write" "$(jb "$(./bin/assert sign ci-signer-1 $ISS deploy-bot $TOKEN_URL 5m)" reports.write | err)"
show "assertion for subject 'ravi'" "$(jb "$(./bin/assert sign ci-signer-1 $ISS ravi $TOKEN_URL 5m)" reports.read | err)"
show "assertion with aud=https://api.example.com" "$(jb "$(./bin/assert sign ci-signer-1 $ISS deploy-bot https://api.example.com 5m)" reports.read | err | cut -c1-150)"
show "assertion valid for 1000 hours" "$(jb "$(./bin/assert sign ci-signer-1 $ISS deploy-bot $TOKEN_URL 1000h)" reports.read | err | cut -c1-150)"
show "valid assertion, no client authentication" "$(browser -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer --data-urlencode "assertion=$(./bin/assert sign ci-signer-1 $ISS deploy-bot $TOKEN_URL 5m)" $PUB/oauth2/token | err)"

echo
echo "== 5. Device authorization grant (RFC 8628)"
DV=$(mk '{"client_name":"reports-tv","token_endpoint_auth_method":"none","grant_types":["urn:ietf:params:oauth:grant-type:device_code","refresh_token"],"scope":"openid offline_access"}')
DID=$(echo "$DV" | j 'd["client_id"]')
D=$(browser -d client_id=$DID -d scope="openid offline_access" $PUB/oauth2/device/auth)
echo "$D" | python3 -c '
import sys,json; d=json.load(sys.stdin)
for k in ["user_code","verification_uri","verification_uri_complete","expires_in","interval"]: print("  device response %s: %s" % (k, d[k]))
print("  device response device_code: %s... (%d chars)" % (d["device_code"][:14], len(d["device_code"])))'
DC=$(echo "$D" | j 'd["device_code"]'); UC=$(echo "$D" | j 'd["user_code"]'); VU=$(echo "$D" | j 'd["verification_uri"]')
poll() { browser -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d client_id=$DID -d device_code=$DC $PUB/oauth2/token; }
show "device polls the token endpoint" "$(poll | err)"
show "device polls again immediately" "$(poll | err)"
JAR=$(mktemp -p .)
L=$(browser -b $JAR -c $JAR -o /dev/null -w '%{redirect_url}' "$VU")
echo "  Asha opens $VU on her phone -> 302 ${L%%\?*}?device_challenge=..."
R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/device/accept?device_challenge=$(qp "$L" device_challenge)" -d "{\"user_code\":\"$UC\"}" | j 'd["redirect_to"]')
echo "  the device-verification UI accepts the user code -> redirect_to ${R%%\?*}?device_verifier=...&client_id=..."
F=$(login_consent $JAR "$R" '["openid","offline_access"]')
echo "  after login and consent the phone lands on: ${F%%\?*}"
sleep 6
show "device polls once more" "$(poll | summary)"
show "and again (device_code is single use)" "$(poll | err)"
show "Asha's user code entered a second time" "$(L=$(browser -o /dev/null -w '%{redirect_url}' "$VU"); curl -s -X PUT "$ADM/admin/oauth2/auth/requests/device/accept?device_challenge=$(qp "$L" device_challenge)" -d "{\"user_code\":\"$UC\"}" | err)"

echo
echo "== 6. Implicit grant (response_type=token): still implemented"
IM=$(mk '{"client_name":"legacy-spa","token_endpoint_auth_method":"none","redirect_uris":["https://app.example.com/callback"],"grant_types":["implicit"],"response_types":["token"],"scope":"reports.read"}')
IID=$(echo "$IM" | j 'd["client_id"]')
F=$(login_consent "$(mktemp -p .)" "$PUB/oauth2/auth?client_id=$IID&response_type=token&scope=reports.read&state=st-12345678&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback" '["reports.read"]')
echo "  final redirect: ${F%%#*}#$(echo "${F#*#}" | sed -E 's/access_token=[^&]+/access_token=ory_at_.../')"
O=$(browser -o /dev/null -w '%{http_code} %{redirect_url}' "$PUB/oauth2/auth?client_id=$WID&response_type=token&scope=openid&state=st-12345678&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback")
show "response_type=token for a code-only client" "$(python3 -I where.py ${O%% *} "$(echo "${O#* }" | tr '#' '?')")"

kill $HPID; wait $HPID 2>/dev/null
rm -f resp.json tmp.* issuer-key.pem
```

Output (Hydra v26.2.0 built from source, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced the same lines apart from the access token prefixes, `expires_in` (3599 or 3600, depending on the second boundary), the `user_code`, the `device_code` prefix and the timestamp in the 1000-hour assertion error):

```text
== 1. Which grant types does Hydra v26.2.0 accept at /oauth2/token?
  discovery grant_types_supported: authorization_code implicit client_credentials refresh_token urn:ietf:params:oauth:grant-type:device_code
  a client registered with every grant type (registration accepts them all): HTTP 201
  grant_type=password                                      invalid_request: Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.
  grant_type=urn:ietf:params:oauth:grant-type:token-exchange invalid_request: Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.
  grant_type=urn:ietf:params:oauth:grant-type:saml2-bearer invalid_request: Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.

== 2. client_credentials
  secret in Authorization: Basic (registered method)       access_token=ory_at_f2J... scope='reports.read' expires_in=3599 refresh_token=no
  secret in the form body (client_secret_post)             invalid_client: The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.
  no scope parameter                                       access_token=ory_at_xNq... scope='' expires_in=3599 refresh_token=no
  scope=offline_access (asking for a refresh token)        access_token=ory_at_Jv8... scope='reports.read offline_access' expires_in=3599 refresh_token=no
  introspection of a client_credentials token              {'active': True, 'sub': '<client_id>', 'client_id': '<client_id>', 'scope': 'reports.read', 'aud': ['https://api.example.com'], 'token_use': 'access_token'}

== 3. refresh_token
  authorization code without offline_access                access_token=ory_at_rCK... scope='openid reports.read' expires_in=3599 refresh_token=no
  authorization code with offline_access                   access_token=ory_at_FRb... scope='openid offline_access reports.read' expires_in=3600 refresh_token=yes
  refresh with scope=openid (asking for less)              access_token=ory_at_JzZ... scope='openid offline_access reports.read' expires_in=3600 refresh_token=yes
    ID token in the refresh response                       yes
  refresh after reports.read was removed from the client   invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'reports.read'.
  DELETE consent sessions for Asha and this client         HTTP 204
    refresh token afterwards                               invalid_grant: The refresh token is malformed or not valid.
    access token afterwards                                {'active': False}

== 4. JWT bearer assertion grant (RFC 7523): a trusted issuer vouches for a subject
  POST /admin/trust/grants/jwt-bearer/issuers -> HTTP 201
  valid assertion, scope=reports.read                      access_token=ory_at_f0S... scope='reports.read' expires_in=3599 refresh_token=no
    introspection                                          {'active': True, 'sub': 'deploy-bot', 'client_id': '<client_id>', 'scope': 'reports.read', 'aud': ['https://auth.example.com:21241/oauth2/token'], 'token_use': 'access_token'}
  the same assertion again                                 jti_known: The jti was already used.
  valid assertion, scope=reports.write                     invalid_scope: The public key registered for issuer 'https://ci.example.com' and subject 'deploy-bot' is not allowed to request scope 'reports.write'.
  assertion for subject 'ravi'                             invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'ravi', and public key is required to check signature of JWT in 'assertion' request parameter.
  assertion with aud=https://api.example.com               invalid_grant: The JWT in 'assertion' request parameter MUST contain an 'aud' (audience) claim containing a value 'https://auth.example.com:21241/oaut
  assertion valid for 1000 hours                           invalid_grant: The JWT in 'assertion' request parameter contains an 'exp' (expiration time) claim with value '2027-01-10T01:09:25+05:30' that is unrea
  valid assertion, no client authentication                invalid_request: Client credentials missing or malformed in both HTTP Authorization header and HTTP POST body.

== 5. Device authorization grant (RFC 8628)
  device response user_code: PfTyy7RC
  device response verification_uri: https://auth.example.com:21241/oauth2/device/verify
  device response verification_uri_complete: https://auth.example.com:21241/oauth2/device/verify?user_code=PfTyy7RC
  device response expires_in: 600
  device response interval: 5
  device response device_code: ory_dc_RWMfNpH... (94 chars)
  device polls the token endpoint                          authorization_pending: The authorization request is still pending as the end user hasn't yet completed the user-interaction steps.
  device polls again immediately                           authorization_pending: The authorization request is still pending as the end user hasn't yet completed the user-interaction steps.
  Asha opens https://auth.example.com:21241/oauth2/device/verify on her phone -> 302 https://auth.example.com/device?device_challenge=...
  the device-verification UI accepts the user code -> redirect_to https://auth.example.com:21241/oauth2/device/verify?device_verifier=...&client_id=...
  after login and consent the phone lands on: https://auth.example.com/device/done
  device polls once more                                   access_token=ory_at_46E... scope='openid offline_access' expires_in=3600 refresh_token=yes
  and again (device_code is single use)                    invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.
  Asha's user code entered a second time                   invalid_request: The 'user_code' session could not be found or has expired or is otherwise malformed.

== 6. Implicit grant (response_type=token): still implemented
  final redirect: https://app.example.com/callback#access_token=ory_at_...&expires_in=3599&scope=reports.read&state=st-12345678&token_type=bearer
  response_type=token for a code-only client               303 -> client https://app.example.com/callback: unsupported_response_type: The authorization server does not support obtaining a token using this method. The client is not allowed to request response_type 'token'.
```

### Reading the output

- **Section 1.** Registration accepted all nine grant types. The three that are not compiled in all failed with `invalid_request` and fosite's generic description, which talks about `redirect_uri` and gives no hint that the grant itself is the problem.
- **Section 2, client credentials.** The client was registered for `client_secret_basic` (the default), so the same secret in the form body was refused with an exact explanation. Without `scope` the token had an empty scope, because `default_grant_allowed_scope` is off. `offline_access` was granted as a scope but no refresh token was issued, as RFC 6749 §4.4.3 says: "A refresh token SHOULD NOT be included." Introspection showed `sub` equal to the client ID and the requested audience.
- **Section 3, refresh.** No refresh token without `offline_access`. The refresh with `scope=openid` returned the full original scope; RFC 6749 §6 allows narrowing, Hydra ignores the parameter. The refresh response contained a new ID token. Removing `reports.read` from the client made the next refresh fail with `invalid_scope`: Hydra re-checks the stored grant against the client's current registration. Deleting Asha's consent session for the client killed both the refresh token and the access token.
- **Section 4, JWT bearer.** Trust was created with one admin call. The valid assertion gave a token whose `sub` is `deploy-bot` (not the client) and whose `aud` is the token endpoint. Replay failed on `jti`; a scope outside the trust record, an unknown subject, a wrong `aud` and a 1000-hour lifetime were each refused with a specific message; and an unauthenticated client was refused.
- **Section 5, device.** The user code had 8 characters from the `high` preset. Polling twice with no delay returned `authorization_pending` both times, never `slow_down`; RFC 8628 §3.5 says a client receiving `slow_down` must add 5 seconds to its interval, but Hydra never sends it, so nothing on the server stops a client polling as fast as it likes. Hydra's own `/oauth2/device/verify` redirected the phone to the configured UI with a `device_challenge`; the UI accepted the user code through the admin API and got a `redirect_to`; login and consent followed; the phone ended on `urls.device.success`. The next poll returned tokens (with a refresh token, since `offline_access` was granted). The `device_code` and the `user_code` were each single-use.
- **Section 6, implicit.** A client registered with `response_types: ["token"]` received an access token in the URL fragment. A code-only client asking for `response_type=token` got `unsupported_response_type`. RFC 9700 §2.1.2 says "clients SHOULD NOT use the implicit grant"; Hydra leaves the choice to client registration.

> [!info] Standard versus implementation
> The grants, their parameters and their error codes are standards (RFC 6749, 7523, 8628). Which grants exist, the trust relationship API, the device UI contract, the generic error for unknown grants, the empty default scope and the ignored refresh scope are Hydra's.

## How it looks in Ory

- **CLI equivalents:** the v26.2.0 binary has `hydra perform client-credentials`, `hydra perform device-code` and `hydra perform authorization-code` (example clients for testing). It has no command for JWT bearer trust relationships; use the admin API as above.
- **Device UI from Kratos:** the Kratos source used in this book contains no handling of `device_challenge`, so it does not provide the device verification page; you build one ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]).
- **Token exchange** is not in open-source Hydra. Options are in [[08 - Token Exchange]].
- **Webhooks** can add claims to tokens from every grant ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

## In the homelab

The capstone's batch jobs (Airflow tasks calling internal APIs) are candidates for client credentials with `private_key_jwt` and a per-API audience, and its CLI tools for the device flow or loopback PKCE. None of this is deployed, and no homelab configuration was changed or read for this chapter beyond what [[01 - What Hydra Is]] recorded.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_request` with a message about `redirect_uri` at the token endpoint | `grant_type` not implemented (`password`, token exchange) or misspelled |
| Client-credentials token with empty scope | No `scope` parameter and `default_grant_allowed_scope` off |
| `invalid_client` "supports client authentication method 'client_secret_basic'" | Client sends the secret in the body; change one side |
| No refresh token | `offline_access` not requested and granted, `refresh_token` grant missing, or client credentials |
| Refresh suddenly `invalid_scope` | A scope was removed from the client registration |
| All refreshes for a user fail after "disconnect app" | Consent session deleted, which revokes the chain (intended) |
| `jti_known` | Assertion reused, often a retry with the same signed JWT |
| Assertion `aud` error | Assertion `aud` is not exactly a Hydra token endpoint URL, for example a trailing slash or the public URL behind a proxy |
| Device never completes | Device UI not configured (`urls.device.verification` falls back to Hydra's built-in page saying the URL is not set) or it never calls the accept endpoint |
| Token endpoint hammered by devices | Hydra does not rate-limit polling; add rate limits in front |

## Debugging

- **Read the `error_description`** carefully, but remember the generic one for unknown grants.
- **Introspect the token** to see `sub`, `scope`, `aud` and `client_id`; this separates "wrong grant" from "wrong scope" quickly.
- **List trust relationships** with `GET /admin/trust/grants/jwt-bearer/issuers` when assertions fail on key lookup.
- **Hydra's debug log** shows fosite's `WithDebug` messages, which often name the exact claim that failed.

## When to use which grant

| Situation | Grant in Hydra |
|---|---|
| Service calling an API as itself | Client credentials, `private_key_jwt`, explicit `scope` and `audience` |
| Workload with an identity from another issuer (CI, Kubernetes) | JWT bearer grant with a narrow trust record |
| User-facing app that must stay signed in | Authorization code + PKCE with `offline_access`, rotation on |
| TV, printer, SSH session | Device grant with a rate-limited UI and a real consent screen |
| CLI on a laptop | Loopback PKCE ([[04 - Authorization Code with PKCE in Hydra]]) |
| Service needs a token for a user it received a token from | No token exchange; see [[08 - Token Exchange]] |
| Legacy SPA on implicit | Migrate to code + PKCE or a BFF ([[11 - Legacy Grants - Implicit and Password]]) |
| App asks for the user's password | Not possible in Hydra, which is correct (RFC 9700 §2.4) |

## Key takeaways

- The `hydra` binary implements authorization code, implicit and hybrid, client credentials, refresh, JWT bearer and device grants; not password, token exchange or SAML bearer.
- Unknown grants fail with a misleading generic `invalid_request`, and registration accepts any grant type name.
- Client credentials: one authentication method per client, no scope unless requested, no refresh token even with `offline_access`.
- Refresh chains end on revocation, reuse, consent deletion and scope removal from the client; the refresh `scope` parameter is ignored.
- JWT bearer trust lives in an admin API; assertions need `aud` equal to the token endpoint, `exp`, `iat` and a fresh `jti`, and the client must authenticate.
- The device flow needs your own verification UI; Hydra never sends `slow_down` and does not rate-limit polling.

## Common misconceptions

- **"If registration accepts `password`, the grant works."** Registration does not validate grant names.
- **"`offline_access` always means a refresh token."** Not for client credentials.
- **"Discovery lists every grant Hydra supports."** The JWT bearer grant is missing.
- **"The device `interval` protects the server."** Hydra treats it as advice only.
- **"A JWT bearer token is a client token."** Its `sub` is the asserted subject, not the client.

## Self-check questions

1. Where in the Hydra source is the list of enabled grants, and how would a Go program add the password grant?
2. Why did `grant_type=password` not return `unsupported_grant_type`?
3. A client-credentials token has `scope: ''`. Name two ways to fix it.
4. Which three admin or registration actions end an otherwise valid refresh chain?
5. What must the `aud` of an RFC 7523 assertion contain for Hydra, and what does the resulting access token's `aud` contain?
6. What does your device verification UI receive from Hydra, and what must it send back?

> [!success]- Answers
> 1. `defaultFactories` in `fositex/config.go`. A program embedding Hydra could pass `compose.OAuth2ResourceOwnerPasswordCredentialsFactory` through `driver.WithExtraFositeFactories`, which is exactly what RFC 9700 §2.4 says not to do.
> 2. No handler claimed the grant type, and fosite returns a bare `ErrInvalidRequest` in that case.
> 3. Request `scope` explicitly, or set `oauth2.client_credentials.default_grant_allowed_scope: true`.
> 4. Revoking a token of the chain, deleting the user's consent session for the client, and removing a granted scope from the client.
> 5. One of Hydra's token endpoint URLs; the access token's `aud` is the assertion's `aud`, so it contains the token endpoint URL too.
> 6. A `device_challenge` query parameter on `urls.device.verification`; it collects the user code and calls `PUT /admin/oauth2/auth/requests/device/accept?device_challenge=...` with `{"user_code": ...}`, then redirects the browser to `redirect_to`.

## Exercises

1. Register a client with `token_endpoint_auth_method: private_key_jwt` and redo section 2 with a signed client assertion ([[15 - API Keys and Service Credentials]] has the key setup).
2. Put both the token endpoint and `https://api.example.com` in an assertion's `aud` and inspect the resulting token's `aud`. Does Hydra check the second value against anything?
3. Set `rotation_grace_period: 30s` and refresh twice with the same token. Then set it back to `0s`.
4. Set `entropy_preset: low` and compute how many guesses an attacker needs on average within `ttl.device_user_code`, given no rate limit.

## What changed in your mental model?

Before: "OAuth server" means "supports the OAuth grants". After: each grant in Hydra is a separate handler that is either compiled in or not, each with its own configuration surface: client fields, config keys and, for two of them, extra admin APIs and UIs you must build. The list of grants your deployment exposes is a security decision, and Hydra's error messages will not tell you when you got it wrong.

## Can you explain this to a teammate?

A teammate's job fails with "Make sure that the client you are using has exactly whitelisted the redirect_uri you specified" when calling the token endpoint, and the job uses no redirect URI at all. Explain what is probably happening and how to find out in one minute.

## Red-team this design

> CI pipelines get API tokens through the JWT bearer grant. A trust record with `allow_any_subject: true` and the full `scope` of the internal API is created for the CI issuer, with `expires_at` ten years ahead. The CI system signs assertions valid for 30 days so pipelines can cache them. `jti_optional` is set to true "because the CI system does not set jti". The resulting tokens go to every internal API, which check signature and expiry.

What can go wrong?

> [!success]- Discussion
> - **`allow_any_subject`:** anyone who can make the CI issuer sign (any pipeline, any fork if the issuer signs for pull requests) can choose any subject, including human-looking ones.
> - **Full scope:** every pipeline can do everything the API allows. Create one trust record per subject with the minimum scope.
> - **Ten-year trust and 30-day assertions:** a leaked assertion is a 30-day credential, and the key is never rotated. Keep assertions to minutes; rotate the key and the trust record.
> - **`jti_optional`:** assertions become replayable for their whole lifetime. Generate a `jti`.
> - **Audience:** tokens carry the token endpoint as `aud`, so APIs cannot check that the token was meant for them; they accept it anyway. Have APIs check `aud` and scope, and make assertions name the API.
> - **Better:** use the CI platform's own short-lived OIDC tokens, one trust record per pipeline identity, and per-API audiences.

## Common interview and system-design question

*"Design machine-to-machine authentication for 50 internal services."* A strong answer separates workloads that can hold a private key (client credentials with `private_key_jwt`) from workloads that already have a platform identity (JWT bearer or federated workload identity). It requires explicit scope and audience per call, short token lifetimes with caching, no refresh tokens, per-service clients rather than a shared one, and a rotation and revocation story. With Hydra specifically: trust records per subject, `jti` required, and APIs checking `aud`.

## What to build next

Pick one grant you will need in the capstone and write its client registration and configuration snippet from the tables above. Then look at the tokens these grants produce.

**Next:** [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]
