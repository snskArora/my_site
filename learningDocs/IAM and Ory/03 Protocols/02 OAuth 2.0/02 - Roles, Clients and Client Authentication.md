#iam-ory #protocols #hydra

# Roles, clients and client authentication

> [!abstract] What you will learn
> - The four OAuth roles in depth, and why most real-world OAuth trouble sits in the client role.
> - Public versus confidential clients: the one question (can this software keep a secret?) that decides which flows and protections a client gets.
> - Every standard client authentication method: `client_secret_basic`, `client_secret_post`, `client_secret_jwt`, `private_key_jwt`, mutual TLS (`tls_client_auth`, `self_signed_tls_client_auth`) and `none`, with their trade-offs.
> - The encoding rule in `client_secret_basic` that breaks secrets containing `+`, `%` or `/`, reproduced against Ory Hydra v26.2.0.
> - Client registration: by an administrator, through Hydra's admin API, or by the client itself through dynamic client registration (RFC 7591), and what Hydra's dynamic registration accepts that it should not.
> - What Hydra v26.2.0 supports, and the one method it silently does not: mutual-TLS client authentication.

## The problem

[[01 - The Problem OAuth Solves]] introduced four roles. Three of them are usually easy to point at: the user, the API, the authorization server. The fourth, the client, is where the questions pile up. Is the single-page app a client, or its backend, or both? Can a mobile app hold a client secret? How does the authorization server know the request really came from PrintShop and not from Mallory pretending to be PrintShop? What stops a CLI's "secret", compiled into a binary anyone can download, from being copied?

Those questions have precise answers in the specifications, and getting them wrong produces the most common OAuth vulnerabilities: secrets shipped in apps, tokens issued to impostors, and refresh tokens usable by anyone who finds them.

## The four roles, in depth

| Role | Who it is in practice | What it authenticates with | What it must check |
|---|---|---|---|
| **Resource owner** | A person (Asha), or for machine-to-machine flows the client itself ([[06 - Client Credentials]]) | Whatever the authorization server's login asks for: password, passkey, MFA | The consent screen: which client, which scopes |
| **Client** | PrintShop's web backend, a mobile app, a single-page app, a CLI, a cron job | Client credentials at the token endpoint, if it has any | `state` and PKCE on the redirect back ([[03 - Authorization Code Flow with PKCE]]); the ID token if it signs users in |
| **Authorization server** | Ory Hydra plus its login and consent apps | Itself: it issues the tokens | User authentication, client authentication, redirect URI, scopes, codes, refresh token binding |
| **Resource server** | The photo API, any API that accepts access tokens | Nothing; it receives tokens | Every token: active, audience, scope, client ([[10 - Calling APIs with Access Tokens]]) |

RFC 6749 is careful to say that the client role "does not imply any particular implementation characteristics (e.g., whether the application executes on a server, a desktop, or other devices)" ([RFC 6749 §1.1](https://www.rfc-editor.org/rfc/rfc6749#section-1.1)). The same product often contains several clients. RFC 6749 §2.1 says so directly: a client "may be implemented as a distributed set of components, each with a different client type and security context (e.g., a distributed client with both a confidential server-based component and a public browser-based component)" and, if the server has no special support for that, "the client SHOULD register each component as a separate client."

## Confidential and public clients

RFC 6749 §2.1 defines two client types "based on their ability to authenticate securely with the authorization server (i.e., ability to maintain the confidentiality of their client credentials)":

- **Confidential**: "Clients capable of maintaining the confidentiality of their credentials (e.g., client implemented on a secure server with restricted access to the client credentials), or capable of secure client authentication using other means."
- **Public**: "Clients incapable of maintaining the confidentiality of their credentials (e.g., clients executing on the device used by the resource owner, such as an installed native application or a web browser-based application), and incapable of secure client authentication via any other means."

The test is not "is it our own app?" or "is the code obfuscated?". The test is whether the software runs somewhere the user, or anyone who downloads it, cannot read. For native apps the specification is explicit: "It is assumed that any client authentication credentials included in the application can be extracted."

| Client | Type | Why |
|---|---|---|
| PrintShop's web backend on its own servers | Confidential | The secret lives in server configuration Asha never sees |
| PrintShop's single-page app (JavaScript in the browser) | Public | Anyone can open DevTools and read the bundle |
| PrintShop's Android or iOS app | Public | The app package can be unzipped and decompiled |
| PrintShop's CLI, distributed as a binary | Public | `strings printshop-cli` reveals any embedded secret |
| A nightly batch job on PrintShop's servers | Confidential | Server-side, like the web backend |
| A BFF that holds tokens for the SPA ([[10 - Tokens vs Sessions]]) | Confidential | The SPA becomes a plain web page with a session cookie |

What the type changes:

| Property | Confidential client | Public client |
|---|---|---|
| Authenticates at the token endpoint | Yes, with a secret, a key or a certificate | No (`token_endpoint_auth_method: none`) |
| Protection of the authorization code | Client authentication plus PKCE (RFC 9700 §2.1.1 recommends PKCE for confidential clients too) | PKCE is the *only* protection; RFC 9700 §2.1.1: "Public clients MUST use PKCE" |
| Refresh tokens | Bound to the client by its credentials | RFC 9700 §2.2.2: "MUST be sender-constrained or use refresh token rotation" ([[05 - Refresh Tokens and Rotation]]) |
| Client credentials grant | Allowed | RFC 6749 §4.4: "MUST only be used by confidential clients" |
| Can the authorization server trust the `client_id`? | Yes, after authentication | Only via the registered redirect URI; RFC 6749 §2.3: the server "MUST NOT rely on public client authentication for the purpose of identifying the client" |

> [!danger] Production-critical
> A "secret" in a mobile app, SPA or CLI is not a secret. Registering such an app as a confidential client and shipping its secret gives you no client authentication and a false sense of having it. Register it as a public client and use PKCE ([[03 - Authorization Code Flow with PKCE]]) and, for native apps, the rules in [[07 - OAuth for Native Apps and CLIs]].

### The client identifier

Every client has a `client_id`. RFC 6749 §2.2: "The client identifier is not a secret; it is exposed to the resource owner and MUST NOT be used alone for client authentication." It appears in every authorization URL, so anyone can copy it. For public clients, the thing that actually ties a request to the real client is the **registered redirect URI**: tokens and codes go only to an address the real client controls. That is why RFC 6749 §10.2 requires public clients to register their redirect URIs, and why exact redirect URI matching matters so much ([[12 - OAuth Attacks and the Security BCP]]).

## Client authentication methods

Client authentication happens at the **token endpoint** (and at introspection, revocation, PAR and device endpoints), never at the authorization endpoint, which the browser visits. The method names below come from OpenID Connect Core §9 and the IANA registry; OAuth servers use the same names.

| Method | What the client sends | Where the secret lives | Standard |
|---|---|---|---|
| `client_secret_basic` | `Authorization: Basic base64(urlencode(id):urlencode(secret))` | Shared: client and server (server should store a hash) | [RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1); default in [OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication) |
| `client_secret_post` | `client_id` and `client_secret` as form fields in the body | Shared | RFC 6749 §2.3.1, "NOT RECOMMENDED" |
| `client_secret_jwt` | A JWT signed with HMAC using the secret as key | Shared, and the server must keep the plain secret to verify HMACs | OIDC Core §9, [RFC 7523](https://www.rfc-editor.org/rfc/rfc7523) |
| `private_key_jwt` | A JWT signed with the client's private key (`client_assertion`) | Only the client has the private key; the server holds the public key or a `jwks_uri` | OIDC Core §9, [RFC 7523 §2.2](https://www.rfc-editor.org/rfc/rfc7523#section-2.2) |
| `tls_client_auth` | Nothing extra: a client certificate in the TLS handshake, chained to a trusted CA, matched by subject or SAN | Client's private key | [RFC 8705 §2.1](https://www.rfc-editor.org/rfc/rfc8705#section-2.1) |
| `self_signed_tls_client_auth` | A self-signed client certificate in the TLS handshake, matched against registered keys | Client's private key | [RFC 8705 §2.2](https://www.rfc-editor.org/rfc/rfc8705#section-2.2) |
| `none` | Only `client_id`; no proof | None (public client) | RFC 7591 §2 |

**Shared secrets** (`client_secret_basic`, `client_secret_post`) are simple and universal. Their weakness is that the secret travels on every request and exists in two places. RFC 6749 §2.3.1 requires TLS and adds "Since this client authentication method involves a password, the authorization server MUST protect any endpoint utilizing it against brute force attacks." `client_secret_post` is discouraged because body parameters end up in more logs and proxies than an `Authorization` header: RFC 6749 says it "is NOT RECOMMENDED and SHOULD be limited to clients unable to directly utilize the HTTP Basic authentication scheme".

**Asymmetric methods** (`private_key_jwt`, mutual TLS) are what the OAuth Security Best Current Practice recommends: "It is RECOMMENDED to use asymmetric cryptography for client authentication, such as mutual TLS for OAuth 2.0 [RFC8705] or signed JWTs ("Private Key JWT") … When asymmetric cryptography for client authentication is used, authorization servers do not need to store sensitive symmetric keys, making these methods more robust against leakage of keys" ([RFC 9700 §2.5](https://www.rfc-editor.org/rfc/rfc9700#section-2.5)). A database dump of the authorization server then contains only public keys. [[15 - API Keys and Service Credentials]] demonstrated `private_key_jwt` against Hydra, including its one-time `jti` check; mutual TLS also binds tokens to the certificate ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]).

> [!info] RFC 10070 changes the assertion audience (November 2026)
> [RFC 10070](https://www.rfc-editor.org/rfc/rfc10070) updates RFC 7521, 7522, 7523 and 9126. For a client authentication JWT it says the `aud` claim "MUST use the issuer identifier [RFC8414] of the authorization server as its sole value", and the token endpoint URL must not be used. Hydra v26.2.0 does the opposite: it requires `aud` to contain the token endpoint URL (`audienceMatchesTokenURLs` in `fosite/client_authentication.go`) and rejects an issuer-only `aud` with `invalid_client`. Until Hydra changes, clients talking to Hydra must keep the token endpoint URL in `aud`; libraries that follow RFC 10070 strictly will not work against it. See [[08 - Specification and RFC Index]].

### The encoding rule nobody reads

RFC 6749 §2.3.1 does not say "put the ID and secret in Basic auth". It says: "The client identifier is encoded using the "application/x-www-form-urlencoded" encoding algorithm per Appendix B, and the encoded value is used as the username; the client password is encoded using the same algorithm and used as the password." So a secret `pa+ss` must be sent as `pa%2Bss` inside the Basic header. Most HTTP tools (`curl -u`, many libraries) do not do this, and most generated secrets never contain `+`, `%`, `/` or `=`, so the bug hides until someone sets a secret by hand. The demo shows what happens.

## Registering clients

Before a client can use an authorization server, the server must know it: its `client_id`, type, authentication method, redirect URIs, allowed grant types and scopes. There are three ways:

1. **By hand**, through an administrator's UI or API. Hydra's is `POST /admin/clients` on the admin port. This is how most first-party and partner clients are created.
2. **Dynamic client registration** ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591)): the client posts its own metadata to a registration endpoint and gets a `client_id` (and possibly a secret) back. RFC 7591 §1: "This specification describes how an OAuth 2.0 client can be dynamically registered with an authorization server to obtain this information." Its companion [RFC 7592](https://www.rfc-editor.org/rfc/rfc7592) (Experimental) adds reading, updating and deleting a registration with a *registration access token*.
3. **Software statements** (RFC 7591 §2.3): signed metadata from a trusted issuer that the client presents during dynamic registration, so the server can trust claims about the client. Open banking ecosystems use this.

Dynamic registration is powerful and dangerous in equal measure. RFC 7591 §5 requires that redirect URIs be a TLS site, a localhost URL, or an app-specific scheme, and RFC 9700 §2.6 is stricter: "authorization servers MUST NOT allow redirection URIs that use the http scheme except for native clients that use loopback interface redirection". An open registration endpoint lets anyone create a client that looks like yours, with a misleading name and logo, to phish consent ([[04 - Scopes, Consent and Grants]]).

## Seeing it: client authentication against Hydra

The demo registers clients with each authentication method Hydra offers, tries each correctly and incorrectly, registers a client for mutual-TLS authentication, and then enables dynamic client registration to see what an anonymous caller can register.

`run.sh` (in `demos/03-protocols/02-02-client-auth/`, with `hydra.yml` and `dcr.yml`):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:20211 ADM=http://127.0.0.1:20212
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
rm -f hydra.log
start() { $HYDRA serve all --dev --sqa-opt-out "$@" >> hydra.log 2>&1 & HPID=$!; for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done; }
stop() { kill $HPID; wait $HPID 2>/dev/null; }
mk() { curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d "$1"; }
res() { json '"OK, access token issued" if "access_token" in d else d["error"]+": "+d.get("error_description","").split(". ",1)[-1]'; }
echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'), curl $(curl --version | head -1 | cut -d' ' -f2)"
start -c hydra.yml

echo; echo "== 1. What the authorization server advertises"
curl -s $PUB/.well-known/openid-configuration | json '"token_endpoint_auth_methods_supported: " + " ".join(d["token_endpoint_auth_methods_supported"]) + "\nregistration_endpoint: " + d.get("registration_endpoint","(not advertised)")'

echo; echo "== 2. client_secret_basic, with a secret that contains + / % ="
mk '{"client_id":"reports-job","client_secret":"pa+ss/w%rd=1","grant_types":["client_credentials"]}' > /dev/null
echo "2a. curl -u 'reports-job:pa+ss/w%rd=1' (raw):        $(curl -s -u 'reports-job:pa+ss/w%rd=1' -d grant_type=client_credentials $PUB/oauth2/token | res)"
ENC=$(python3 -c 'import urllib.parse;print(urllib.parse.quote_plus("pa+ss/w%rd=1"))')
echo "2b. curl -u 'reports-job:$ENC' (form-encoded): $(curl -s -u "reports-job:$ENC" -d grant_type=client_credentials $PUB/oauth2/token | res)"
mk '{"client_id":"reports-job-2","client_secret":"pa+ssword-2","grant_types":["client_credentials"]}' > /dev/null
echo "2c. secret 'pa+ssword-2' sent raw (+ decodes to a space): $(curl -s -u 'reports-job-2:pa+ssword-2' -d grant_type=client_credentials $PUB/oauth2/token | res)"
echo "2d. same client, credentials in the body instead:       $(curl -s -d client_id=reports-job-2 --data-urlencode client_secret=pa+ssword-2 -d grant_type=client_credentials $PUB/oauth2/token | res)"

echo; echo "== 3. client_secret_post"
mk '{"client_id":"legacy-job","client_secret":"legacy-secret-1","token_endpoint_auth_method":"client_secret_post","grant_types":["client_credentials"]}' > /dev/null
echo "3a. credentials in the body:   $(curl -s -d client_id=legacy-job -d client_secret=legacy-secret-1 -d grant_type=client_credentials $PUB/oauth2/token | res)"
echo "3b. credentials in Basic auth: $(curl -s -u legacy-job:legacy-secret-1 -d grant_type=client_credentials $PUB/oauth2/token | res)"

echo; echo "== 4. A public client (token_endpoint_auth_method none)"
C=$(mk '{"client_id":"printshop-cli","token_endpoint_auth_method":"none","grant_types":["authorization_code","client_credentials"],"redirect_uris":["http://127.0.0.1:8085/callback"]}')
echo "client_secret in the creation response: '$(echo "$C" | json 'd.get("client_secret","")')'"
echo "client_credentials grant: $(curl -s -d client_id=printshop-cli -d grant_type=client_credentials $PUB/oauth2/token | res)"

echo; echo "== 5. Registering a client for mutual-TLS client authentication (RFC 8705)"
C=$(mk '{"client_id":"mtls-job","token_endpoint_auth_method":"tls_client_auth","tls_client_auth_subject_dn":"CN=mtls-job","grant_types":["client_credentials"]}')
echo "registration: token_endpoint_auth_method=$(echo "$C" | json 'd.get("token_endpoint_auth_method")'), tls_client_auth_subject_dn stored: $(echo "$C" | json '"tls_client_auth_subject_dn" in d'), secret issued: $(echo "$C" | json 'bool(d.get("client_secret"))')"
echo "token request with client_id only: $(curl -s -d client_id=mtls-job -d grant_type=client_credentials $PUB/oauth2/token | res)"

echo; echo "== 6. Dynamic client registration endpoint, default configuration"
echo "POST /oauth2/register -> HTTP $(curl -s -o /dev/null -w '%{http_code}' -X POST $PUB/oauth2/register -H 'Content-Type: application/json' -d '{"client_name":"x"}')"
stop

echo; echo "######## Restart with oidc.dynamic_client_registration.enabled: true"
start -c hydra.yml -c dcr.yml
echo "registration_endpoint in discovery now: $(curl -s $PUB/.well-known/openid-configuration | json 'd.get("registration_endpoint","(not advertised)")')"
echo "== 7. Anyone on the network registers a client (no authentication)"
R=$(curl -s -X POST $PUB/oauth2/register -H 'Content-Type: application/json' -d '{"client_name":"Quiz App","redirect_uris":["http://evil.example/callback"],"grant_types":["authorization_code","client_credentials"],"scope":"admin photos.delete"}')
echo "$R" | json 'json.dumps({k:(v[:12]+"..." if k in ("client_secret","registration_access_token") else v) for k,v in d.items() if k in ("client_id","client_secret","redirect_uris","scope","grant_types","token_endpoint_auth_method","registration_access_token","registration_client_uri")}, indent=2)'
RID=$(echo "$R" | json 'd["client_id"]'); RSEC=$(echo "$R" | json 'd["client_secret"]'); RAT=$(echo "$R" | json 'd["registration_access_token"]')
echo "it can now get a token with scope admin: $(curl -s -u "$RID:$RSEC" -d grant_type=client_credentials -d scope=admin $PUB/oauth2/token | res)"
echo "== 8. What dynamic registration refuses"
for b in '{"client_secret":"my-own-secret"}' '{"client_id":"printshop"}' '{"skip_consent":true}' '{"metadata":{"tier":"gold"}}'; do
  printf '%-32s -> %s\n' "$b" "$(curl -s -X POST $PUB/oauth2/register -H 'Content-Type: application/json' -d "$b" | json '"HTTP 201, client_id="+d["client_id"] if "client_id" in d else (d.get("error_description") or d.get("error",{}).get("reason") or str(d))')"
done
echo "== 9. Reading the registration back (RFC 7592 style)"
echo "GET registration_client_uri with the registration access token: HTTP $(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $RAT" $PUB/oauth2/register/$RID)"
echo "GET registration_client_uri without it:                         HTTP $(curl -s -o /dev/null -w '%{http_code}' $PUB/oauth2/register/$RID)"
stop
```

`dcr.yml` turns on dynamic registration:

```yaml
oidc:
  dynamic_client_registration:
    enabled: true
    default_scope: [openid, offline_access]
```

Output (Ory Hydra v26.2.0, curl 8.14.1, captured 2026-11-29; a second run was identical apart from the random client IDs, secrets and tokens):

```text
Hydra v26.2.0, curl 8.14.1

== 1. What the authorization server advertises
token_endpoint_auth_methods_supported: client_secret_post client_secret_basic private_key_jwt none
registration_endpoint: (not advertised)

== 2. client_secret_basic, with a secret that contains + / % =
2a. curl -u 'reports-job:pa+ss/w%rd=1' (raw):        invalid_request: The client secret in the HTTP authorization header could not be decoded from 'application/x-www-form-urlencoded'.
2b. curl -u 'reports-job:pa%2Bss%2Fw%25rd%3D1' (form-encoded): OK, access token issued
2c. secret 'pa+ssword-2' sent raw (+ decodes to a space): invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method).
2d. same client, credentials in the body instead:       invalid_client: The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.

== 3. client_secret_post
3a. credentials in the body:   OK, access token issued
3b. credentials in Basic auth: invalid_client: The OAuth 2.0 Client supports client authentication method 'client_secret_post', but method 'client_secret_basic' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_basic'.

== 4. A public client (token_endpoint_auth_method none)
client_secret in the creation response: ''
client_credentials grant: invalid_grant: The OAuth 2.0 Client is marked as public and is thus not allowed to use authorization grant 'client_credentials'.

== 5. Registering a client for mutual-TLS client authentication (RFC 8705)
registration: token_endpoint_auth_method=tls_client_auth, tls_client_auth_subject_dn stored: False, secret issued: True
token request with client_id only: invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method).

== 6. Dynamic client registration endpoint, default configuration
POST /oauth2/register -> HTTP 404

######## Restart with oidc.dynamic_client_registration.enabled: true
registration_endpoint in discovery now: (not advertised)
== 7. Anyone on the network registers a client (no authentication)
{
  "client_id": "5b27090f-2516-4431-b6eb-43a238cee387",
  "client_secret": "HRwiq3uWo-6i...",
  "redirect_uris": [
    "http://evil.example/callback"
  ],
  "grant_types": [
    "authorization_code",
    "client_credentials"
  ],
  "scope": "admin photos.delete",
  "token_endpoint_auth_method": "client_secret_basic",
  "registration_access_token": "ory_at_BNV9d...",
  "registration_client_uri": "http://127.0.0.1:20211/oauth2/register/5b27090f-2516-4431-b6eb-43a238cee387"
}
it can now get a token with scope admin: OK, access token issued
== 8. What dynamic registration refuses
{"client_secret":"my-own-secret"} -> It is not allowed to choose your own OAuth2 Client secret.
{"client_id":"printshop"}        -> HTTP 201, client_id=797a2f47-0ef4-4198-b584-cf64d8953349
{"skip_consent":true}            -> 'skip_consent' cannot be set for dynamic client registration
{"metadata":{"tier":"gold"}}     -> The value of one of the Client Metadata fields is invalid and the server has rejected this request. Note that an Authorization Server MAY choose to substitute a valid value for any requested parameter of a Client's Metadata. 'metadata' cannot be set for dynamic client registration
== 9. Reading the registration back (RFC 7592 style)
GET registration_client_uri with the registration access token: HTTP 200
GET registration_client_uri without it:                         HTTP 401
```

### Reading the output

**Section 1.** Hydra advertises four token endpoint methods: `client_secret_post`, `client_secret_basic`, `private_key_jwt`, `none`. Not `client_secret_jwt`, and no mutual-TLS method. Clients that read discovery can pick a supported method automatically.

**Section 2, the encoding rule.**
- **2a:** the raw secret `pa+ss/w%rd=1` in Basic auth fails with `invalid_request`: Hydra form-decodes the username and password, as RFC 6749 §2.3.1 says it must, and `%rd` is not a valid percent-escape. In the source, `clientCredentialsFromRequest` in `fosite/client_authentication.go` calls `url.QueryUnescape` on both halves of the header.
- **2b:** the same secret, form-encoded first (`pa%2Bss%2Fw%25rd%3D1`), works.
- **2c is the nasty one:** a secret with a `+` but no `%` decodes without error, but `+` becomes a space, so the comparison fails with the generic `invalid_client`. Nothing in the error tells you why. If a client works with one library and fails with another, or fails only after a secret rotation, check for `+`, `%`, `&`, `=` and non-ASCII characters in the ID and secret.
- **2d:** sending the credentials in the body to a `client_secret_basic` client is refused. Hydra enforces the *registered* method; a client cannot pick a different one per request.

**Section 3** is the mirror image: a `client_secret_post` client must use the body, and Basic auth is refused.

**Section 4.** A public client gets no secret at all (Hydra blanks it in the creation response, `CreateClient` in `client/handler.go` sets `c.Secret = ""` when `IsPublic()`), and it cannot use the client credentials grant, exactly as RFC 6749 §4.4 requires.

**Section 5 is a silent gap.** Hydra accepted a client with `token_endpoint_auth_method: tls_client_auth`, dropped the `tls_client_auth_subject_dn` field without complaint, issued a client secret anyway, and then could not authenticate the client by any means. Hydra v26.2.0 does not implement RFC 8705: the strings `tls_client_auth` and `self_signed_tls_client_auth` appear nowhere in its source, including the bundled `fosite` OAuth library, and the client validator (`Validate` in `client/validator.go`) checks only `private_key_jwt` specifically, so it does not reject unknown method names. If you need asymmetric client authentication with Hydra, use `private_key_jwt`; if you need mutual TLS, terminate it at a proxy and use a different mechanism to tie the certificate to the client ([[04 - mTLS and SPIFFE]]).

**Section 6.** Dynamic registration is off by default: `POST /oauth2/register` returns `404` (`requireDynamicAuth` in `client/handler.go` returns "Dynamic registration is not enabled.").

**Sections 7 to 9, with dynamic registration on.**
- Anyone who can reach Hydra's public port registered a client, with a plain-HTTP redirect URI on someone else's domain (`http://evil.example/callback`) and an arbitrary scope `admin photos.delete`, and immediately got a client-credentials token with scope `admin`. The redirect URI violates RFC 9700 §2.6 and RFC 7591 §5; Hydra's validator only rejects fragments and unparseable URLs. On scope, the configuration schema warns about exactly this: "users can overwrite this default by setting the `scope` key in the registration payload, effectively disabling the concept of whitelisted scopes" (`oidc.dynamic_client_registration.default_scope` in `.schema/config.schema.json`).
- Hydra refuses a self-chosen `client_secret`, `skip_consent` and `metadata` (`ValidateDynamicRegistration` in `client/validator.go`), and it silently *replaces* a requested `client_id` with a random UUID rather than rejecting it (`CreateClient` sets `c.ID = uuidx.NewV4().String()` for dynamic clients).
- The response includes a `registration_access_token` and `registration_client_uri`; reading the registration back requires the token (`200` with it, `401` without), the RFC 7592 management model.
- Even with registration enabled, discovery does not advertise `registration_endpoint`. Hydra only publishes it if you set `webfinger.oidc_discovery.client_registration_url` (`OAuth2ClientRegistrationURL` in `driver/config/provider.go`).

## How it looks in Ory

| Hydra v26.2.0 client field | Values | Notes |
|---|---|---|
| `token_endpoint_auth_method` | `client_secret_basic` (default), `client_secret_post`, `private_key_jwt`, `none` | Enforced per client; other values are stored but cannot authenticate (section 5) |
| `token_endpoint_auth_signing_alg` | RS256/384/512, PS256/384/512, ES256/384/512 | For `private_key_jwt` (`supportedAuthTokenSigningAlgs` in `client/validator.go`); HMAC algorithms, that is `client_secret_jwt`, are refused by fosite ("This authorization server does not support client authentication method 'client_secret_jwt'.") |
| `jwks` / `jwks_uri` | The client's public keys | One of the two is required for `private_key_jwt`, never both |
| `client_secret` | Generated (26 characters) if omitted | Minimum 6 characters if you choose it; returned once; stored hashed with PBKDF2 by default (`oauth2.hashers.algorithm`, [[15 - API Keys and Service Credentials]]) |
| `client_id` | Generated UUID if omitted | The admin API lets you choose it; dynamic registration does not. Choosing IDs has a security edge case, see [[06 - Client Credentials]] |
| `redirect_uris` | Exact strings | Matched by simple string comparison, with RFC 8252 loopback port flexibility ([[03 - Authorization Code Flow with PKCE]]) |
| `grant_types`, `response_types`, `scope`, `audience` | Allow-lists for what the client may request | Default scope if omitted: `offline_access offline openid` (`DefaultClientScope` in `driver/config/provider.go`, applied by `Validate`; `oidc.dynamic_client_registration.default_scope` overrides it) |

Configuration keys:

| Key | Default | Effect |
|---|---|---|
| `oidc.dynamic_client_registration.enabled` | `false` | Exposes `POST/GET/PUT/DELETE /oauth2/register` on the **public** port |
| `oidc.dynamic_client_registration.default_scope` | `offline_access offline openid` (code default) | Scope given to clients that do not ask for one; registrants can ask for anything |
| `webfinger.oidc_discovery.client_registration_url` | (unset) | The `registration_endpoint` advertised in discovery |
| `oauth2.hashers.algorithm` | `pbkdf2` | Client secret hashing; the schema warns it cannot be changed later |

> [!danger] Production-critical
> Do not enable Hydra's dynamic client registration on an internet-facing port unless you put your own policy in front of it (authentication of the registrant, allow-listed scopes and redirect URI rules). As shipped, it lets anyone mint clients with any scope and any redirect URI, which the demo's quiz app did in one request. Most deployments, including the capstone, register clients through the admin API from configuration management instead.

> [!question] Verify against current documentation
> Supported client authentication methods, dynamic registration behaviour and the missing RFC 8705 support were read from the v26.2.0 source and confirmed live. Check the release notes of the version you deploy; Ory Network (the hosted product) may differ.

## In the homelab

The capstone registers each OAuth client (Grafana's OIDC login, machine clients for backups or CI) through Hydra's admin API from a script or a Kubernetes Job, never through dynamic registration, and the admin port stays inside the cluster. Every homelab client that runs as a server-side workload is a confidential client; the homelab already keeps application secrets as Kubernetes Secrets created by scripts (Grafana's admin password comes from `scripts/09-grafana-secrets.sh` into the `grafana-admin` Secret, per `apps/homelab/monitoring/grafana/grafana.yaml`), so OAuth client secrets fit the same pattern. Any CLI tool you write for the homelab is a public client ([[07 - OAuth for Native Apps and CLIs]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_client` for a secret that is definitely right | Secret contains `+`, `%`, `/`, `&` or `=` and the client does not form-encode before Basic auth (2c) |
| `invalid_request` "could not be decoded from application/x-www-form-urlencoded" | Raw `%` in the client ID or secret inside the Basic header (2a) |
| `invalid_client` "supports client authentication method X, but method Y was requested" | Client library uses Basic but the client is registered for `client_secret_post` (or the reverse) |
| A mobile or SPA client secret shows up in a public repo or app bundle | Public client registered as confidential |
| `invalid_grant` "marked as public … not allowed to use authorization grant 'client_credentials'" | Machine job registered with `token_endpoint_auth_method: none` |
| mTLS client can never get a token from Hydra | Hydra v26.2.0 does not implement RFC 8705; the method name is stored but unusable |
| Strange new clients appear in Hydra | Dynamic registration enabled on a reachable public port |
| `private_key_jwt` rejected with `jti_known` | Client reused an assertion; each must have a new `jti` ([[15 - API Keys and Service Credentials]]) |

## Debugging

- **Read the client back:** `curl -s http://127.0.0.1:4445/admin/clients/<id> | jq '{token_endpoint_auth_method, grant_types, scope, redirect_uris}'`. Most authentication failures are a mismatch between this record and what the client sends.
- **Read Hydra's log, not just the response.** Hydra's error responses often stop at the generic RFC sentence; the log line includes the specific hint and debug message.
- **Rebuild the Basic header yourself:** `printf '%s:%s' "$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote_plus(sys.argv[1]))' "$ID")" "$(…same for the secret…)" | base64` and compare with what the client sends (log the header in a test environment only).
- **Check discovery** for `token_endpoint_auth_methods_supported` before choosing a method.
- **List clients regularly** (`GET /admin/clients`) and alert on unexpected ones.

## When to use which client type and method

| Client | Type | Authentication method |
|---|---|---|
| Server-side web app, BFF | Confidential | `private_key_jwt` if your libraries support it, otherwise `client_secret_basic` with a long random secret |
| Backend service or batch job | Confidential | `private_key_jwt`, or workload identity ([[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]]) |
| SPA without a backend | Public | `none` + PKCE; prefer adding a BFF ([[10 - Tokens vs Sessions]]) |
| Mobile app | Public | `none` + PKCE through the system browser ([[07 - OAuth for Native Apps and CLIs]]) |
| CLI | Public | `none` + PKCE with loopback redirect, or device flow ([[07 - Device Authorization Flow]]) |
| High-assurance APIs (finance, health) | Confidential | Mutual TLS or `private_key_jwt`, per FAPI 2.0 ([[06 - FAPI 2.0 Overview]]); with Hydra, `private_key_jwt` |
| Third-party developers self-registering | Depends | Dynamic registration only behind your own approval, scope and redirect URI policy |

## Key takeaways

- The client is any software that calls an API for a resource owner. One product often contains several clients; register each separately.
- Confidential clients can keep a secret because they run on servers you control. Mobile apps, SPAs and CLIs are public clients, whatever you embed in them.
- The `client_id` is not a secret. For public clients, the registered redirect URI is what ties a response to the real client.
- Prefer asymmetric client authentication (`private_key_jwt`, mutual TLS): the server stores no shared secret. Hydra v26.2.0 supports `private_key_jwt` but not mutual TLS.
- `client_secret_basic` requires form-encoding the ID and secret before Base64. A `+` in a secret silently becomes a space.
- Dynamic registration lets clients register themselves. Hydra's, when enabled, accepts any scope and plain-HTTP redirect URIs; keep it off or put policy in front of it.

## Common misconceptions

- **"Our mobile app is a confidential client because the secret is obfuscated."** Anything shipped to users can be extracted. It is public.
- **"The `client_id` identifies the caller."** Anyone can send any `client_id`. Only client authentication, or a registered redirect URI for browser flows, ties a request to the real client.
- **"Basic auth is just `id:secret` in Base64."** For OAuth clients it is `urlencode(id):urlencode(secret)` in Base64.
- **"If the server accepted the registration, it supports the method."** Hydra stored `tls_client_auth` and then could not use it.
- **"`client_secret_jwt` is as good as `private_key_jwt`."** It is still a shared secret, and the server must store it in a recoverable form to verify HMACs.

## Self-check questions

1. What single question decides whether a client is confidential or public?
2. Why must public clients register exact redirect URIs?
3. A client secret is `Ab+cd/ef`. What exactly goes into the Basic header's password half before Base64 encoding?
4. Which client authentication methods let the authorization server avoid storing any shared secret, and which of them does Hydra v26.2.0 support?
5. In the demo, why did the mutual-TLS client fail even though Hydra accepted its registration?
6. Name two things Hydra's dynamic registration let an anonymous caller do that a careful authorization server would refuse.

> [!success]- Answers
> 1. Whether it can keep its credentials confidential: does it run somewhere users and the public cannot read (a server you control), or on the user's device or in their browser?
> 2. Because the server cannot authenticate a public client. The redirect URI is the only thing that ensures codes and tokens reach the real client and not an impersonator (RFC 6749 §10.2).
> 3. The form-encoded value `Ab%2Bcd%2Fef`, then `urlencode(client_id) + ":" + that`, then Base64.
> 4. `private_key_jwt`, `tls_client_auth` and `self_signed_tls_client_auth`. Hydra v26.2.0 supports only `private_key_jwt`.
> 5. Hydra does not implement RFC 8705. It stores the method name without validating it, but no code path authenticates a client with a TLS certificate.
> 6. Register a plain-HTTP redirect URI on an arbitrary domain, and grant itself an arbitrary scope (`admin`) that it could immediately use. (It also could register at all without authentication.)

## Exercises

1. Run `demos/03-protocols/02-02-client-auth/run.sh`. Then write a Go program that calls Hydra's token endpoint with `golang.org/x/oauth2/clientcredentials` for the client `reports-job` (secret `pa+ss/w%rd=1`). Does the library form-encode the credentials? Try `AuthStyle: oauth2.AuthStyleInHeader` and `AuthStyleInParams`.
2. Register a `private_key_jwt` client with an ES256 key, as in [[15 - API Keys and Service Credentials]], and confirm that its generated `client_secret` cannot be used.
3. Put a tiny Go reverse proxy in front of `/oauth2/register` that only allows registrations with an `Authorization: Bearer <initial access token>` header, forces `scope` to `openid`, and rejects non-HTTPS redirect URIs other than loopback. Re-run section 7 through it.
4. For each client in your current job's systems, decide its type and the authentication method it should use.

## What changed in your mental model?

Before: a client is "the app", and it authenticates with a client ID and secret. After: a client is a specific piece of software in a specific place, and the only question that matters is whether that place can keep a secret. Servers can; phones, browsers and downloaded binaries cannot, and pretending otherwise just publishes the secret. Where a secret is possible, a private key is better than a password, and where it is not, PKCE and exact redirect URIs carry the weight.

## Can you explain this to a teammate?

A teammate wants to put the client secret into the React app's environment variables "so the token endpoint call is authenticated". Explain in two minutes what happens to that secret, what the client type really is, and what to do instead (PKCE, or a BFF).

## Red-team this design

> A SaaS company lets partners integrate by calling `POST /oauth2/register` on its public authorization server. Partners self-register with any `client_name`, `logo_uri` and `redirect_uris`, and get `scope: "openid profile admin"` by default "so integrations just work". Mobile partners are told to register as confidential clients and embed the secret. Client secrets are generated by a custom script that uses base64 with `+` and `/`. Integrations authenticate with `client_secret_post` "because it is easier to debug". The team plans to move to mTLS client authentication on their Hydra deployment next quarter.

What can go wrong?

> [!success]- Discussion
> - **Open registration with a powerful default scope:** anyone can create an "Acme Payroll" client with Acme's logo and request `admin`, then phish users into consenting. Require authentication for registration (initial access tokens or software statements), allow-list scopes per partner, and review names and logos.
> - **Arbitrary redirect URIs:** registrants can use plain HTTP or attacker domains. Enforce HTTPS (or loopback for native) and verify domain ownership.
> - **Mobile partners as confidential clients:** the secret will be extracted from the app; all those "confidential" clients are effectively public, without the PKCE requirement. Register them as public with PKCE.
> - **Secrets with `+` and `/`:** many client libraries do not form-encode, so some partners will see unexplained `invalid_client` errors. Generate secrets from the URL-safe alphabet or document the encoding rule; better, move to `private_key_jwt`.
> - **`client_secret_post`:** secrets end up in request-body logs. Prefer Basic auth or asymmetric methods.
> - **mTLS plan on Hydra:** Hydra v26.2.0 does not implement RFC 8705. Plan `private_key_jwt` instead, or a different authorization server for mTLS.

## Common interview and system-design question

*"How would you design client registration and authentication for a public API platform?"* A strong answer separates client types first: confidential server-side integrations versus public mobile, SPA and CLI clients, with PKCE and exact redirect URIs for the latter. It recommends asymmetric client authentication (`private_key_jwt` or mutual TLS, citing RFC 9700 §2.5) and explains why the server then stores no shared secrets. It treats dynamic registration as a privileged operation: authenticated registrants, software statements where an ecosystem exists, scope allow-lists, HTTPS-only redirect URIs, and review of display metadata against consent phishing. Strong candidates mention the `client_secret_basic` encoding rule, secret rotation, and that a server may silently accept metadata it does not support, so registration must be validated end to end.

## What to build next

Do exercise 3: a policy proxy in front of dynamic registration is a small, realistic piece of platform engineering. Then read [[03 - Authorization Code Flow with PKCE]], where every message between these roles is traced one redirect at a time.

**Next:** [[03 - Authorization Code Flow with PKCE]]
