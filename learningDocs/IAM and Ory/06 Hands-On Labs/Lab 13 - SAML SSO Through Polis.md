#iam-ory #labs #polis

# Lab 13 - SAML SSO through Polis

> [!abstract] What you will learn
> - How to wire the enterprise SAML path end to end: Keycloak 26.8.2 as a customer's SAML identity provider (IdP), Ory Polis 26.2.0 as the bridge that speaks SAML on one side and OAuth 2.0 and OpenID Connect (OIDC) on the other, and Ory Kratos v26.2.0 as the app's identity layer.
> - The exact messages on the wire, captured from a real run: the AuthnRequest Polis sends, the signed SAMLResponse Keycloak posts back, the ID token Polis mints for Kratos, and the identity Kratos creates.
> - Why the account key is the persistent NameID and not the email, and how a Jsonnet mapper stops a tenant's IdP from asserting addresses outside its own domain.
> - How to run Polis hardened (`SAML_AUDIENCE` unique, `OPENID_REDIRECT_EXACT_MATCH=true`, `SSO_TRACES_REDACT=true`, a random `CLIENT_SECRET_VERIFIER`) and how to check each setting from the outside.
> - What the user sees in the browser, what logout does and does not end, and how to read the failures.

## Objective

Acme, a business customer, wants its employees to sign in to Example Corp's app with Acme's own SAML IdP. Open-source Kratos has no SAML support in its browser flows; [[01 - Ory Polis - Enterprise SSO as OAuth]] explained why Polis fills that gap. In this lab you build the whole chain, sign Asha in through it, decode every message, and then check, as Ravi the operator, that the Polis hardening settings do what they claim. The design behind it is [[05 - Enterprise SSO with SAML and OIDC]]; the threats it must withstand are in [[08 - Threat Model - Enterprise SAML Federation]].

> [!warning] Lab configuration
> Everything runs over plain HTTP on loopback addresses. Kratos runs with `--dev`, Polis keeps its connections in memory (`DB_ENGINE=mem`) with a lab API key, and Keycloak runs `start-dev` with a lab admin password. Kratos's admin API is open on `127.0.0.1`, and Polis's admin API is guarded only by that lab API key. None of this is a production setup.

> [!danger] Read the threat model before you deploy Polis
> Polis 26.2.0 has known weaknesses in how it validates SAML responses, documented with their mitigations in [[08 - Threat Model - Enterprise SAML Federation]]. The hardened settings in this lab are part of those mitigations, not all of them. This lab does not reproduce the weaknesses.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos v26.2.0 binary from `demos/build-ory.sh`, Python 3, curl, openssl, and Docker or rootless Podman with the images `quay.io/keycloak/keycloak:26.8.2`, `docker.io/boxyhq/jackson:26.2.0` (Polis's image keeps the BoxyHQ name and has no `v` in its tag) and `oryd/kratos-selfservice-ui-node:v26.2.0`.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock`. Keycloak and Polis use host networking, which rootless Podman supports.
- Ports 24030 to 24035 free on `127.0.0.1`.
- Reading: [[06 - SP-Initiated SSO Annotated]], [[03 - Assertions, Subjects, NameID and Conditions]], [[01 - Ory Polis - Enterprise SSO as OAuth]]. [[Lab 12 - Federating GitHub and Keycloak via OIDC]] introduced Kratos's OIDC providers and mappers; this lab assumes them.

All files are in `demos/06-labs/lab-13-polis-saml/`. The run reuses the setup of the Polis chapter demo (`demos/04-ory/05-01-polis-saml-sso/`) with the hardened settings from the enterprise SSO pattern demo (`demos/05-patterns/05-enterprise-sso/`).

## Architecture

```mermaid
flowchart LR
    B["Asha's browser (driver.py)"]
    UI["Reference UI 127.0.0.1:24035"]
    subgraph K["Kratos v26.2.0 127.0.0.1:24032 (admin 24033)"]
        P["provider acme: generic OIDC, issuer = Polis"]
        M["acme.jsonnet mapper"]
    end
    subgraph PO["Polis 26.2.0 127.0.0.1:24030 (container)"]
        OA["OAuth 2.0 and OIDC side: /api/oauth/authorize, /token, /oauth/jwks"]
        SP["SAML SP side: ACS /api/oauth/saml, entity ID = SAML_AUDIENCE"]
        ADM["admin API /api/v1/* (Api-Key)"]
    end
    KC["Keycloak 26.8.2 localhost:24031, realm acme (Acme's SAML IdP, container)"]
    Ravi["Ravi: setup.py and checks"]
    B --> UI
    B -->|"login POST, callback"| K
    B -->|"authorize, then POST SAMLResponse"| PO
    B -->|"AuthnRequest, login page"| KC
    P -->|"discovery, token (code + PKCE + secret), JWKS"| OA
    Ravi --> ADM
    Ravi -->|"realm, users, SAML client"| KC
```

The browser carries every SAML message; Polis and Keycloak never talk to each other directly. Kratos talks only to Polis's OAuth side, through the back channel.

```mermaid
sequenceDiagram
    participant B as Browser
    participant K as Kratos
    participant P as Polis
    participant I as Keycloak (Acme IdP)
    B->>K: POST /self-service/login (method=oidc, provider=acme)
    K-->>B: 303 to P /api/oauth/authorize (client_id, redirect_uri, state, code_challenge)
    B->>P: GET /api/oauth/authorize
    P-->>B: 302 to I with SAMLRequest (AuthnRequest, HTTP-Redirect binding) and RelayState
    B->>I: GET /realms/acme/protocol/saml, then POST username and password
    I-->>B: 200 auto-submitting form with SAMLResponse and RelayState
    B->>P: POST /api/oauth/saml (HTTP-POST binding)
    Note over P: verify signature, issuer, audience, InResponseTo, time window
    P-->>B: 302 to K /self-service/methods/oidc/callback/acme?code&state
    B->>K: GET callback
    K->>P: POST /api/oauth/token (code, code_verifier, client secret)
    P-->>K: access_token, id_token (sub = NameID)
    Note over K: verify ID token, run acme.jsonnet, find or create identity
    K-->>B: 303 to the UI + Set-Cookie ory_kratos_session
```

Hostnames: Keycloak is `localhost`, everything else `127.0.0.1`, for the same reasons as in [[Lab 12 - Federating GitHub and Keycloak via OIDC]] (separate cookie hosts without editing `/etc/hosts`). In production: `idp.acme.example.com`, `sso.example.com` (Polis on its own host), `auth.example.com`.

### Configuration decisions

| Setting | Value here | Polis or Kratos default | Why | Where explained |
|---|---|---|---|---|
| Polis `SAML_AUDIENCE` | `urn:uuid:<random per run>` | `https://saml.boxyhq.com` | Polis's SP entity ID and the audience it expects; must be unique to this deployment | [[08 - Threat Model - Enterprise SAML Federation]] (C2) |
| Polis `OPENID_REDIRECT_EXACT_MATCH` | `true` | off: only scheme, host and port are compared | Codes go only to the registered Kratos callback (step 5) | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| Polis `CLIENT_SECRET_VERIFIER` | 64 random hex characters | `dummy` | The default is a known string the token endpoint accepts in some cases | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| Polis `SSO_TRACES_REDACT` | `true` | off | Failed-login traces otherwise keep the raw SAML response and profile (step 5) | [[04 - Reading SAML Messages]] |
| Polis `IDP_ENABLED` | unset | off | No IdP-initiated logins | [[07 - IdP-Initiated SSO and RelayState]] |
| Polis `DB_ENGINE` | `mem` | `sql` (Postgres at `localhost:5432` unless `DB_URL` is set) | Lab only; production uses Postgres with `DB_ENCRYPTION_KEY` | [[08 - Threat Model - Enterprise SAML Federation]] |
| Keycloak SAML client | entity ID = `SAML_AUDIENCE`, ACS = Polis, NameID `persistent` (forced), response and assertion signed | (per client) | Stable opaque subject; both signatures | [[03 - Assertions, Subjects, NameID and Conditions]] |
| Kratos provider `acme` | `generic`, `issuer_url` = Polis, `scope: [openid, email]` | (none) | To Kratos, Polis is just another OIDC provider | [[07 - Social Sign-In and Account Linking]] |
| Kratos mapper | email only from `@acme.example.com`, else Jsonnet `error` | (your code) | A tenant's IdP may speak only for its own domain | [[09 - Threat Model - OIDC Federation]] |
| Kratos `methods.password` | disabled | enabled | Employees authenticate at their IdP only | [[05 - Enterprise SSO with SAML and OIDC]] |
| Kratos `ciphers.algorithm` | `xchacha20-poly1305` | `noop` | Encrypted `state` and stored upstream tokens | [[07 - Social Sign-In and Account Linking]] |

## Step 1: read the configuration

### Polis

Polis is configured entirely through environment variables. From `run.sh`:

```bash
docker run -d --name $PON --network host \
  -e DB_ENGINE=mem -e JACKSON_API_KEYS=$API_KEY -e EXTERNAL_URL=$POLIS -e PORT=24030 -e HOSTNAME=127.0.0.1 \
  -e SAML_AUDIENCE="$SP_ENTITY" -e OPENID_REDIRECT_EXACT_MATCH=true -e SSO_TRACES_REDACT=true \
  -e CLIENT_SECRET_VERIFIER="$(openssl rand -hex 32)" -e NEXTAUTH_SECRET="$(openssl rand -hex 32)" -e DO_NOT_TRACK=1 \
  -e OPENID_JWS_ALG=RS256 -e OPENID_RSA_PRIVATE_KEY="$(base64 -w0 "$RUN/oidc.key")" -e OPENID_RSA_PUBLIC_KEY="$(base64 -w0 "$RUN/oidc.pub")" \
  -e PRIVATE_KEY="$(base64 -w0 "$RUN/saml.key")" -e PUBLIC_KEY="$(base64 -w0 "$RUN/saml.crt")" $POLIS_IMAGE >/dev/null
```

| Variable | Meaning |
|---|---|
| `EXTERNAL_URL` | Polis's public base URL; it is also the OIDC `issuer` (step 1 of the output) |
| `JACKSON_API_KEYS` | Keys for the admin API (`Authorization: Api-Key …`) |
| `SAML_AUDIENCE` | Polis's SAML entity ID: the `Issuer` of its AuthnRequests and the `Audience` it expects in assertions |
| `OPENID_RSA_PRIVATE_KEY`, `OPENID_RSA_PUBLIC_KEY` | The key pair that signs ID tokens for Kratos (`OPENID_JWS_ALG=RS256`) |
| `PRIVATE_KEY`, `PUBLIC_KEY` | Polis's SAML key pair and certificate, used to sign AuthnRequests |
| the four hardening variables | see the table above |

`run.sh` generates both key pairs per run in its temporary directory; nothing secret is stored in the demo folder.

### Keycloak as Acme's IdP

`setup.py` creates realm `acme`, two users and one SAML client whose client ID is Polis's entity ID:

```python
st, _ = call(KC, "POST", "/admin/realms/acme/clients", {
    "clientId": SP_ENTITY, "protocol": "saml", "enabled": True, "redirectUris": [ACS],
    "attributes": {"saml_assertion_consumer_url_post": ACS, "saml.server.signature": "true", "saml.assertion.signature": "true",
                   "saml.client.signature": "false", "saml_name_id_format": "persistent", "saml_force_name_id_format": "true"},
    "protocolMappers": [mapper("email"), mapper("firstName"), mapper("lastName")]}, AUTH)
```

- `saml.server.signature` and `saml.assertion.signature`: Keycloak signs both the `Response` and the `Assertion`.
- `saml.client.signature: false`: Keycloak does not require AuthnRequests to be signed. Polis signs them anyway (step 2 shows the embedded signature); requiring it would need Polis's certificate in the client.
- `saml_name_id_format: persistent` with `saml_force_name_id_format`: the subject is a pairwise, opaque, stable identifier, whatever the request asks for.
- Three attribute mappers send `email`, `firstName` and `lastName`.

Users: `asha` (`asha@acme.example.com`, an Acme employee) and `kabir` (`kabir@partner.example.net`, a contractor whose account lives in Acme's IdP but whose address is another company's).

### The Polis connection

Still in `setup.py`, Ravi fetches Keycloak's IdP metadata and creates one connection for tenant `acme.example.com` and product `app` with exactly one allowed redirect URL, the Kratos callback:

```python
md = urllib.request.urlopen(f"{KC}/realms/acme/protocol/saml/descriptor").read().decode()
st, conn = call(POLIS, "POST", "/api/v1/sso", {"name": "Acme Keycloak", "tenant": "acme.example.com", "product": "app",
                "rawMetadata": md, "defaultRedirectUrl": CALLBACK, "redirectUrl": json.dumps([CALLBACK])},
                {"Authorization": "Api-Key " + API_KEY}, form=True)
```

Polis answers with a `clientID` and `clientSecret` for this connection. Kratos uses them as an ordinary OAuth client.

### Kratos

`kratos.yml` (the run script fills in the client ID and secret):

```yaml
version: v26.2.0

serve:
  public:
    base_url: http://127.0.0.1:24032/
    host: 127.0.0.1
    port: 24032
  admin:
    base_url: http://127.0.0.1:24033/
    host: 127.0.0.1
    port: 24033

identity:
  default_schema_id: employee
  schemas:
    - id: employee
      url: file://./identity.schema.json

ciphers:
  algorithm: xchacha20-poly1305

selfservice:
  default_browser_return_url: http://127.0.0.1:24035/
  allowed_return_urls:
    - http://127.0.0.1:24035/
  methods:
    password:
      enabled: false
    oidc:
      enabled: true
      config:
        providers:
          - id: acme
            provider: generic
            label: Acme SSO
            issuer_url: http://127.0.0.1:24030
            client_id: __POLIS_CLIENT_ID__
            client_secret: __POLIS_CLIENT_SECRET__
            scope: [openid, email]
            mapper_url: file://./acme.jsonnet
  flows:
    login:
      ui_url: http://127.0.0.1:24035/login
    registration:
      ui_url: http://127.0.0.1:24035/registration
      after:
        oidc:
          hooks:
            - hook: session
    settings:
      ui_url: http://127.0.0.1:24035/settings
    logout:
      after:
        default_browser_return_url: http://127.0.0.1:24035/login
    error:
      ui_url: http://127.0.0.1:24035/error

secrets:
  cookie:
    - lab13-cookie-secret-change-me-0123
  cipher:
    - lab13-cipher-secret-32-chars-xyz

log:
  level: info
  format: json
```

`issuer_url` has no trailing slash because Polis's `issuer` has none, and Kratos's OIDC library requires the two to match exactly.

`identity.schema.json` has an `email` (verifiable) and a `name`, and no password identifier, since passwords are off:

```json
{
  "$id": "https://auth.example.com/schemas/employee.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Employee",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "title": "Email",
          "maxLength": 320,
          "ory.sh/kratos": { "verification": { "via": "email" } }
        },
        "name": { "type": "string", "title": "Name", "maxLength": 100 }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`acme.jsonnet`:

```jsonnet
// Acme's SAML IdP, reached through Polis. sub is the SAML NameID (persistent format, so stable and opaque).
// Polis sends no email_verified; Acme's IdP may speak only for its own domain, so the domain rule decides.
local claims = std.extVar('claims');
local email = std.asciiLower(std.get(claims, 'email', ''));
local raw = std.get(claims, 'raw_claims', {});
if !std.endsWith(email, '@acme.example.com') then
  error 'acme may not assert the address ' + email
else {
  identity: {
    traits: {
      email: email,
      name: std.stripChars(std.get(raw, 'firstName', '') + ' ' + std.get(raw, 'lastName', ''), ' '),
    },
    verified_addresses: [{ via: 'email', value: email }],
    metadata_admin: { tenant: 'acme.example.com', saml_nameid: claims.sub },
  },
}
```

- Polis's ID token carries `sub` (the NameID), `email`, and the SAML attributes under their own names (`firstName`, `lastName`). Kratos's `Claims` struct knows only standard claim names, so the extra ones arrive under `raw_claims`.
- There is no `email_verified` from Polis. The trust decision is therefore by domain: Acme's IdP is authoritative for `acme.example.com` addresses and nothing else. For those, the mapper marks the address verified; anything else stops the registration with a Jsonnet `error`.

Predict before running:

1. Which value will Kratos use as the identifier? (`acme:` plus the NameID, because Polis puts the NameID into `sub`.)
2. What does Keycloak do on the second login in the same browser? (It still has its own SSO session, so it does not ask for a password.)
3. What happens to Kabir? (Keycloak authenticates him and Polis accepts the signed response, but Kratos's mapper refuses `@partner.example.net`.)

## Step 2: the driver

`driver.py` is a scripted browser like Lab 12's. It follows redirects, fills Keycloak's login form, and submits Keycloak's auto-submitting SAMLResponse form, recording both SAML messages on the way so it can decode them. It uses the same `LoopbackSecure` cookie policy, because Keycloak marks its cookies `Secure` even over HTTP. Then it plays Ravi: it reads Kratos's admin API, calls Polis's authorize endpoint with a wrong redirect URI, posts a tampered response, and reads Polis's SSO traces through its admin API.

The key decoding lines:

```python
q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
if "SAMLRequest" in q:          # HTTP-Redirect binding: base64 of DEFLATE-compressed XML
    self.authn_request = (zlib.decompress(base64.b64decode(q["SAMLRequest"][0]), -15).decode(), q)
...
xml = base64.b64decode(b.saml_response["SAMLResponse"]).decode()   # HTTP-POST binding: plain base64
```

## Step 3: run it

```bash
cd demos/06-labs/lab-13-polis-saml
./run.sh
```

Output (Keycloak 26.8.2 and Polis 26.2.0 container images, Kratos built from the v26.2.0 tag, reference UI image `v26.2.0`, Python 3.13, Podman 5.4.2; captured 2026-12-03; also `output.txt` in the demo folder):

```text
== 0. Start Keycloak, Polis (hardened), Kratos and the reference UI
  Keycloak 26.8.2, Polis 26.2.0, SAML_AUDIENCE=urn:uuid:<random per run>
  Keycloak realm acme -> 201
  Keycloak realm acme: user asha <asha@acme.example.com> -> 201
  Keycloak realm acme: user kabir <kabir@partner.example.net> -> 201
  Keycloak SAML client <SAML_AUDIENCE> (ACS http://127.0.0.1:24030/api/oauth/saml, persistent NameID, signed response and assertion) -> 201
  Polis connection tenant=acme.example.com product=app idp=http://localhost:24031/realms/acme redirectUrl=['http://127.0.0.1:24032/self-service/methods/oidc/callback/acme'] -> 200
  Kratos: Successfully applied migrations; provider acme = Polis client <clientID>

== 1. Polis as Kratos sees it: an OpenID Provider
   {"issuer": "http://127.0.0.1:24030", "authorization_endpoint": "http://127.0.0.1:24030/api/oauth/authorize", "token_endpoint": "http://127.0.0.1:24030/api/oauth/token", "jwks_uri": "http://127.0.0.1:24030/oauth/jwks", "code_challenge_methods_supported": ["plain", "S256"], "id_token_signing_alg_values_supported": ["RS256"]}

== 2. Asha clicks 'Sign in with Acme SSO'
   hops: kratos POST /self-service/login 303
         polis GET /api/oauth/authorize 302 (AuthnRequest, HTTP-Redirect binding)
         keycloak GET /realms/acme/protocol/saml 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/acme/login-actions/authenticate 200 (auto-submitting form)
         polis POST /api/oauth/saml 302 (SAMLResponse, HTTP-POST binding)
         kratos GET /self-service/methods/oidc/callback/acme 303
         ui GET / 303
         ui GET /welcome 200
   AuthnRequest (HTTP-Redirect binding, inflated):
     ID=_d7e93f4c039... Issuer=urn:uuid:ea87... (SAML_AUDIENCE)
     Destination=http://localhost:24031/realms/acme/protocol/saml
     AssertionConsumerServiceURL=http://127.0.0.1:24030/api/oauth/saml ProtocolBinding=HTTP-POST
     RelayState=boxyhq_jackson_924e385... signature: query=False embedded=True
   SAMLResponse (HTTP-POST binding, base64-decoded):
     InResponseTo=_d7e93f4c039... Destination=http://127.0.0.1:24030/api/oauth/saml
     Status=Success Issuer=http://localhost:24031/realms/acme
     NameID Format=persistent value=G-740ae9c1-70e...
     Audience=urn:uuid:ea87... Recipient=http://127.0.0.1:24030/api/oauth/saml
     Conditions window: NotBefore..NotOnOrAfter = 16:19:34..16:20:34
     attributes={'email': 'asha@acme.example.com', 'firstName': 'Asha', 'lastName': 'Rao'}
     element order: Response > Signature > Assertion > Signature
   landed on http://127.0.0.1:24035/welcome
   whoami: 200 aal=aal1 methods=[('oidc', 'acme')]
   identity 05fc0629... traits={"email": "asha@acme.example.com", "name": "Asha Rao"} verified=[('asha@acme.example.com', True)]
     oidc identifiers=['acme:G-740ae9c1-70e9-4a46-9bfe-3306d20f3032'] metadata_admin={'saml_nameid': 'G-740ae9c1-70e9-4a46-9bfe-3306d20f3032', 'tenant': 'acme.example.com'}
   Polis ID token: alg=RS256 iss=http://127.0.0.1:24030 aud=608e2a42... sub=G-740ae9c1-70e... email=asha@acme.example.com lifetime=300s

== 3. Asha signs out of Kratos and signs in again in the same browser
   after logout: whoami 401
   signed in again: whoami 200, Keycloak asked for the password: False, same identity: True

== 4. Kabir, a contractor in Acme's IdP with a partner.example.net address
   hops: kratos POST /self-service/login 303
         polis GET /api/oauth/authorize 302 (AuthnRequest, HTTP-Redirect binding)
         keycloak GET /realms/acme/protocol/saml 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/acme/login-actions/authenticate 200 (auto-submitting form)
         polis POST /api/oauth/saml 302 (SAMLResponse, HTTP-POST binding)
         kratos GET /self-service/methods/oidc/callback/acme 303
         ui GET /error 200
   Kratos error page: 500 Internal Server Error: jsonnetsecure: ERROR: RUNTIME ERROR: acme may not assert the address kabir@partner.example.net
   whoami: 401; identities in Kratos: 1

== 5. Polis hardening, checked by Ravi
   authorize with redirect_uri = the registered Kratos callback   -> 302 Keycloak (SAML AuthnRequest)
   authorize with redirect_uri = another path on the Kratos host  -> 302 /error
   SAMLResponse with the email attribute edited inside the signed assertion -> 302 kratos /self-service/methods/oidc/callback/acme
     with [('error', 'access_denied'), ('error_description', 'small_perfect_brain: Invalid assertion signature.')]
   SSO trace: error='Invalid assertion signature.' context keys=['clientID', 'isIdPFlow', 'isOIDCFederated', 'isSAMLFederated', 'issuer', 'product', 'providerName', 'redirectUri', 'relayState', 'requestedOIDCFlow', 'tenant'] samlResponse=0 chars
   SSO trace: error='Redirect URL is not allowed.' context keys=['clientID', 'product', 'redirectUri', 'requestedOIDCFlow', 'tenant'] samlResponse=0 chars
   identities in Kratos: ['asha@acme.example.com']

== 6. Kratos's log for Kabir's attempt
  level=error msg='An error occurred and is being forwarded to the error user interface.' error.message='jsonnetsecure: ERROR: RUNTIME ERROR: acme may not assert the address kabir@partner.example.net\n\tfile://./acme.'
```

A second run (`output.2.txt`) produced the same hops, status codes, messages, element order and counts. The values that differed are random by design: `SAML_AUDIENCE` (a new UUID per run), the AuthnRequest ID and `InResponseTo`, `RelayState`, the persistent NameID (Keycloak generates a new one for a new client), the identity ID, the timestamps, and the trace ID word triple in `error_description`. The Polis `clientID` prefix (`608e2a42`) was identical in both runs, so Polis derives it rather than drawing it at random: it is a digest of the connection's tenant, product and IdP entity ID (`dbutils.keyDigest(dbutils.keyFromParts(tenant, product, idpMetadata.entityID))` in `npm/src/controller/connection/saml.ts`); the `clientSecret` is not printed.

## Reading the output

### Step 1: to Kratos, Polis is an OpenID Provider

Polis publishes a normal discovery document: issuer `http://127.0.0.1:24030` (its `EXTERNAL_URL`), authorize and token endpoints under `/api/oauth/`, a JWKS, RS256 ID tokens, and PKCE with `S256` (and `plain`). Kratos's `generic` provider needs nothing else: it does not know SAML is involved. Because `S256` is listed, Kratos's `pkce: auto` turned PKCE on for the Polis leg.

### Step 2: one login, two protocols

Read the hops as two nested round trips:

- **OAuth, outer:** Kratos `303` to Polis's `/api/oauth/authorize`, and at the end Polis `302` back to Kratos's `/self-service/methods/oidc/callback/acme` with a code. Kratos then redeems the code at Polis's token endpoint in the back channel (not visible as a hop).
- **SAML, inner:** Polis `302` to Keycloak with a `SAMLRequest` in the query string (HTTP-Redirect binding), Keycloak's login page, and Keycloak's `200` page with an auto-submitting form that posts the `SAMLResponse` to Polis's ACS (Assertion Consumer Service, the SP endpoint that receives responses) at `/api/oauth/saml` (HTTP-POST binding). Keycloak answered the password POST with `200` and a form, not a redirect, because Polis asked for the HTTP-POST binding: the signed response travels in a self-submitting form, since signed XML is too large for a URL.

**The AuthnRequest** ([[06 - SP-Initiated SSO Annotated]] has every field):

- `Issuer` is `urn:uuid:…`, the `SAML_AUDIENCE` value: Polis identifies itself to Keycloak by it, and Keycloak found the client with that ID.
- `AssertionConsumerServiceURL` is Polis's ACS and `ProtocolBinding` is HTTP-POST.
- `RelayState=boxyhq_jackson_…` is Polis's handle for its pending login session; it comes back with the response.
- The signature is embedded in the XML (`embedded=True`), not in the query string. Keycloak does not require it (`saml.client.signature: false`).

**The SAMLResponse** ([[08 - SAML Validation Rules]] lists what an SP must check):

- `InResponseTo` equals the AuthnRequest `ID`: this response answers that request.
- `Destination` and `Recipient` are Polis's ACS; `Issuer` is Keycloak's realm; `Audience` is the `urn:uuid:` value.
- `NameID Format=persistent`, value `G-…`: Keycloak's pairwise identifier for this user at this SP.
- The validity window is 60 seconds (`NotBefore` to `NotOnOrAfter`).
- `email`, `firstName`, `lastName` arrived as attributes (Keycloak also sent its default `Role` list, not printed).
- Element order `Response > Signature > Assertion > Signature`: both the response and the assertion carry an enveloped signature.

**What Kratos made of it:**

- The ID token Polis minted is RS256, `iss` Polis, `aud` the connection's `clientID`, `sub` the NameID, `email` from the attribute, and it is valid for 300 seconds.
- The identity's identifier is `acme:G-740ae9c1-…`: the provider ID plus the NameID. The traits came from the mapper, with the name joined from `firstName` and `lastName`, the address verified by the domain rule, and the tenant and NameID kept in `metadata_admin`.
- The session is `aal1` with method `oidc`, provider `acme`. Kratos has no idea Keycloak was involved, let alone how Asha authenticated there.

Why key on the NameID and not the email? An email can be renamed, reassigned to a new employee, or reused after someone leaves; a persistent NameID is opaque and stable for this user at this SP. The cost: if Acme's IdP is reconfigured (a new SP client, a migration to another IdP product), the NameIDs change and every user looks new. Plan that migration explicitly ([[03 - Assertions, Subjects, NameID and Conditions]]).

### Step 3: logout is local

Kratos's logout ended the Kratos session (`whoami 401`). Signing in again in the same browser went through Polis and Keycloak, and Keycloak did not ask for a password: its own SSO session for Asha was still alive. The identity was the same. Logging out of the app does not log Asha out of Acme's IdP. Polis 26.2.0 does have a SAML logout endpoint, `GET /api/logout` with `nameId`, `tenant`, `product` and `redirectUrl` (`pages/api/logout/index.ts` and `LogoutController.createRequest` in `npm/src/controller/logout.ts`), which sends a LogoutRequest to the IdP's Single Logout URL from the metadata; but Kratos's logout knows nothing about it, so nothing calls it here (extension exercise 7). Until then, if Asha is on a shared computer, she must sign out at Acme's IdP too ([[09 - Single Logout and Its Limits]]).

### Step 4: a tenant may speak only for its own domain

Keycloak authenticated Kabir and Polis accepted the signed response, so as far as SAML is concerned the login succeeded. Kratos's mapper then refused: `acme may not assert the address kabir@partner.example.net`. No identity was created (still one in total). Without the rule, Acme's IdP administrators could create an account with any address, including one that belongs to another tenant or to Example Corp's own staff, and Kratos would mark it verified.

The user experience is poor: the browser lands on the UI's generic error page with a `500` whose reason is the raw Jsonnet error, and Kratos logs it at `error` level (step 6). That is acceptable for a rule that should never fire in normal operation, and useful for detection: alert on it. If contractors are legitimate users, model them explicitly (a separate provider, or an allow-list in a registration web hook) rather than loosening the rule.

### Step 5: checking the Polis hardening from outside

- **Exact redirect matching.** An authorize request with the registered Kratos callback went on to Keycloak; the same request with another path on the same host was sent to Polis's `/error` page instead. Without `OPENID_REDIRECT_EXACT_MATCH=true`, Polis compares only scheme, host and port, and the second request would have received a code ([[01 - Ory Polis - Enterprise SSO as OAuth]] captured that).
- **Signature validation.** Ravi stopped a fresh login before the response reached Polis, changed `asha@acme.example.com` to `ravi@acme.example.com` inside the signed assertion, and posted it. Polis refused it with "Invalid assertion signature." and sent the browser back to Kratos's callback with `error=access_denied` instead of a code, so no session can result. The word triple before the message is Polis's trace ID, which an operator can look up.
- **Redacted traces.** Polis stored an SSO trace for each failure, readable through its admin API (`GET /api/v1/sso-traces/product?product=app`). With `SSO_TRACES_REDACT=true` the context holds identifiers and flags but no `samlResponse` and no `profile`: the keys are absent and `samlResponse=0 chars`. Without it, every failed login would leave a copy of the user's signed SAML response in Polis's database for the trace TTL.
- The forged attempt created no identity; only Asha's exists.

Some of what the threat model asks for cannot be seen from outside: `CLIENT_SECRET_VERIFIER` is random (the run generated it), and `IDP_ENABLED` is unset. The threat model's own verification covers the response-validation weaknesses; this lab deliberately does not.

## Expected browser behaviour

Open a visible browser while the stack is up. The run script tears the stack down at exit (`KEEP=1` keeps only its temporary directory), so add a `read` before the end of `run.sh`, or start the same commands by hand:

```bash
google-chrome --user-data-dir="$(mktemp -d)" http://127.0.0.1:24035/login
```

- **Login page.** One button, "Sign in with Acme SSO", and no password form (passwords are disabled).
- **Click it.** The address bar shows Polis's `/api/oauth/authorize` only for an instant, then Keycloak's login page for realm `acme` on `localhost:24031`. Sign in as `asha` / `asha-password-123`.
- **After the password.** A blank page flashes (Keycloak's auto-submitting form) and the browser lands on the UI's welcome page on `127.0.0.1:24035`.
- **DevTools, Network, "Preserve log".** You see `GET /api/oauth/authorize` (302) with `SAMLRequest` in the `Location`, the `POST` to `/realms/acme/login-actions/authenticate`, the `POST /api/oauth/saml` with form data `SAMLResponse` and `RelayState`, and the `GET …/callback/acme?code=…&state=…` answered by `303`. Copy the `SAMLResponse` value and decode it with `base64 -d` to see what step 2 printed ([[04 - Reading SAML Messages]]).
- **Cookies.** `ory_kratos_session` on `127.0.0.1`; Keycloak's `KEYCLOAK_SESSION` and others on `localhost`.
- **Sign out, sign in again.** No password prompt the second time (step 3). Sign in as `kabir` / `kabir-password-123` in a fresh profile: the UI's error page with the mapper's message.

## How to verify success

- [ ] `./run.sh` ends with step 6 and matches the captured output apart from the random values listed above.
- [ ] Step 2 shows `InResponseTo` equal to the AuthnRequest `ID`, `Audience` equal to the `Issuer` of the AuthnRequest, `NameID Format=persistent`, and both signatures.
- [ ] The Kratos identifier is `acme:` plus the NameID, not the email.
- [ ] Step 4 creates no identity, and step 5 shows `302 /error` for the unregistered path and `samlResponse=0 chars` in both traces.
- [ ] You can name, for each Polis variable in the configuration table, which line of the output depends on it.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `timeout waiting for http://127.0.0.1:24034/health/ready` | Keycloak container did not start, or host networking is unavailable | `docker logs u35-lab13-keycloak`; check `DOCKER_HOST`; free ports 24031 and 24034 |
| `timeout waiting for http://127.0.0.1:24030/api/health` | Polis did not start: a missing variable or bad key encoding | `docker logs u35-lab13-polis`; keys must be base64 of the PEM files |
| Keycloak page "Invalid requester" or "Client not found" | The SAML client ID differs from `SAML_AUDIENCE` | Create the client with exactly the audience value; after changing `SAML_AUDIENCE`, update the client too |
| Keycloak page "Invalid redirect uri" | The ACS URL in the AuthnRequest is not the client's ACS | Set `saml_assertion_consumer_url_post` to `<EXTERNAL_URL>/api/oauth/saml` |
| Polis error "Redirect URL is not allowed." | `redirect_uri` from Kratos is not in the connection's `redirectUrl` list (exact match is on) | Register exactly `<Kratos base_url>self-service/methods/oidc/callback/<provider id>` |
| Polis error "Invalid assertion signature." for a genuine login | The IdP rotated its signing key and the connection still has the old metadata | Update the connection with new metadata (`PATCH /api/v1/sso`); plan rollovers ([[04 - Metadata and Certificates]]) |
| Polis error "Invalid audience." | Keycloak's client issues assertions for another entity ID | Make the client ID and `SAML_AUDIENCE` identical |
| Kratos error "Unable to initialize OpenID Connect Provider: oidc: issuer did not match the issuer returned by provider" for `acme` | `issuer_url` differs from Polis's `issuer` (often a trailing slash) or Polis is unreachable | Copy the `issuer` from Polis's discovery document exactly |
| Kratos error page with the Jsonnet message | The mapper refused the address (step 4), or a claim is missing | Expected for foreign domains; otherwise check the attribute mappers in Keycloak |
| Every login creates a new Kratos identity | NameID format is transient (or the SAML client was recreated) | Force `persistent` on the IdP client; never key on transient IDs |
| `docker: Error ... name is already in use` | An earlier run was killed before cleanup | `docker rm -f u35-lab13-keycloak u35-lab13-polis u35-lab13-ui` |

## Cleanup

`run.sh` stops Kratos, removes the three containers and deletes its temporary directory, with the Polis keys and the SQLite database, on exit (unless `KEEP=1`). After an interrupted run:

```bash
docker rm -f u35-lab13-keycloak u35-lab13-polis u35-lab13-ui
rm -rf tmp.*
```

## Extension exercises

1. **Default Polis, side by side.** Remove `OPENID_REDIRECT_EXACT_MATCH` and `SSO_TRACES_REDACT` and rerun. Capture the two lines of step 5 that change, and write down which threat in [[08 - Threat Model - Enterprise SAML Federation]] each line corresponds to.
2. **A second tenant.** Add realm `globex` with its own SAML client (same `SAML_AUDIENCE`), a second Polis connection for tenant `globex.example.net`, a second Kratos provider `globex` and its own mapper. Show that a Globex user cannot sign in through the `acme` button ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]]).
3. **Key rollover.** In realm `acme`, add a new RS256 key with a higher priority, sign in, observe Polis's refusal, then update the connection with fresh metadata and sign in again. Write the runbook that avoids the outage.
4. **Postgres for Polis.** Run Polis with `DB_ENGINE=sql`, a Postgres container and `DB_ENCRYPTION_KEY`, and confirm connections survive a restart.
5. **Groups.** Add Keycloak's group-membership mapper to the SAML client, read the groups in `raw_claims`, and copy them into `metadata_admin`. Then decide where authorization should actually live ([[07 - Fine-Grained Permissions with Keto]]).
6. **The reference UI's error page.** Replace the Jsonnet `error` with a pre-persist registration web hook (as in [[Lab 12 - Federating GitHub and Keycloak via OIDC]], step 13) and compare what Kabir sees.
7. **SAML logout.** Call Polis's `GET /api/logout?nameId=…&tenant=acme.example.com&product=app&redirectUrl=…` after Kratos's logout and decode the LogoutRequest it sends to Keycloak. Note that the endpoint takes the NameID from the query string with no authentication: decide who may call it, and from where.

## Key takeaways

- Polis lets open-source Kratos accept enterprise SAML by turning each customer connection into an ordinary OIDC provider; Kratos's configuration for it is a `generic` provider with Polis as `issuer_url`.
- One login is two nested round trips: OAuth between Kratos and Polis around SAML between Polis and the customer's IdP. The browser carries every SAML message.
- Key accounts on the persistent NameID that Polis puts into `sub`, never on the email.
- The customer's IdP is authoritative only for its own domain; a mapper that refuses other domains is the line between "Acme's users" and "anyone Acme's admins type in".
- Run Polis hardened: a unique `SAML_AUDIENCE`, `OPENID_REDIRECT_EXACT_MATCH=true`, a random `CLIENT_SECRET_VERIFIER`, `SSO_TRACES_REDACT=true`, `IDP_ENABLED` unset, an encrypted database; and still read the threat model, because these settings are not the whole story.
- Logout in the app ends only the Kratos session; the IdP's session lives on.

## Common misconceptions

- **"Kratos speaks SAML now."** Kratos speaks OIDC to Polis; Polis speaks SAML (step 1's discovery document is all Kratos sees).
- **"The signed assertion proves the email belongs to the user."** It proves Acme's IdP said so. Whether Acme may speak for that address is your decision (step 4).
- **"Logging out of the app logs out of the company IdP."** Step 3: no password the second time.
- **"Exact redirect matching is OAuth's default everywhere."** Not in Polis 26.2.0; it is a setting (step 5).
- **"Failure logs are harmless."** Unredacted Polis traces hold signed SAML responses.

## Self-check questions

1. Which value appears both as the AuthnRequest's `Issuer` and as the response's `Audience`, and which Polis setting defines it?
2. Why is Keycloak's answer to the password POST a `200` page and not a redirect?
3. What does Kratos use as Asha's identifier, and what would change if Keycloak sent transient NameIDs?
4. Kabir's login succeeded at Keycloak and at Polis. Where exactly was it refused, and why is that the right place?
5. In step 5, what did the unregistered-path authorize request get, and what would it have got without `OPENID_REDIRECT_EXACT_MATCH`?
6. After Asha logs out of the app, what would someone at her computer need to sign in as her again?

> [!success]- Answers
> 1. `urn:uuid:…`, the `SAML_AUDIENCE` value. It is Polis's SP entity ID; Keycloak's client ID must be identical.
> 2. The AuthnRequest asked for the HTTP-POST binding: the IdP returns an HTML form carrying the SAMLResponse, which the browser submits to the ACS automatically. Signed XML responses are too large for a URL.
> 3. `acme:<persistent NameID>`. With transient NameIDs every login would bring a new `sub`, so Kratos would not find the existing identity and would treat each login as a new registration.
> 4. In Kratos's Jsonnet mapper, which refused the `@partner.example.net` address. SAML validation answers "did Acme's IdP say this?"; only the app can answer "may Acme's IdP say this?".
> 5. A `302` to Polis's `/error` page with "Redirect URL is not allowed." (also recorded as a trace). Without exact matching, Polis compares only scheme, host and port, so it would have continued the login and later delivered a code to the unregistered path.
> 6. Nothing but a click: Acme's IdP still has a session for her in that browser and does not ask for a password. She must also sign out at the IdP.

## Exercises

1. From step 2's output, fill in a table of every check Polis must make on the response and the value it compared against (use [[08 - SAML Validation Rules]]).
2. Write the onboarding checklist Ravi sends to a new customer's IdP administrator: what to configure (entity ID, ACS, NameID format, attributes, signing) and what to send back (metadata).
3. Draw the trust boundaries of this lab's architecture and mark which component holds which secret.
4. Polis's ID token lives 300 seconds and Kratos's session 24 hours by default. Explain which lifetime governs Asha's access to the app and what happens when Acme disables her account in Keycloak.

## What changed in your mental model?

Before: "supporting SAML" means adding a SAML library to the app. After: SAML is a translation problem at the edge. A dedicated bridge validates XML signatures, audiences and request IDs and hands the app a short-lived OIDC token, and the app's identity layer keeps its one model of users and sessions. The decisions that remain yours are the ones no protocol makes: which subject is the account key, which domains a tenant may assert, and what happens at logout. The bridge itself is security-critical code with its own defaults to change.

## Can you explain this to a teammate?

A teammate asks why the app needs Polis when Keycloak can speak OIDC. Explain, using steps 1 and 2 of the output, what changes when the customer's IdP is not Keycloak but an ADFS or Okta tenant configured for SAML only, and what Kratos would have to implement without Polis.

## Red-team this design

> A SaaS team deploys Polis with its defaults apart from the database, gives every customer the same `SAML_AUDIENCE=https://saml.boxyhq.com`, registers `https://auth.example.com` as each connection's redirect URL, maps `claims.email` straight into verified Kratos traits for every tenant, and keys the app's users by email. Polis's admin API is on the same public hostname as its OAuth endpoints so that customers' IT teams can upload metadata themselves with the shared API key.

What can go wrong?

> [!success]- Discussion
> - **Default `SAML_AUDIENCE`:** every Polis deployment that kept the default shares an entity ID, and the audience check is weaker than it should be; see threat T2 and control C2 in [[08 - Threat Model - Enterprise SAML Federation]]. Use a unique URN per deployment.
> - **Origin-only redirect URL:** with exact matching off and only the origin registered, any path on `auth.example.com` can receive codes. Register the exact Kratos callback and set `OPENID_REDIRECT_EXACT_MATCH=true`.
> - **Unscoped email mapping:** any customer's IdP admin can assert `ceo@example.com` or another tenant's addresses, verified. Restrict each tenant to its domains, as `acme.jsonnet` does.
> - **Users keyed by email:** renames and reassignments at the customer split or merge accounts. Key by the Kratos identity, which is keyed by `provider:NameID`.
> - **Public admin API with a shared key:** whoever has the key can rewrite any tenant's IdP metadata, that is, choose who signs in as that tenant's users. Keep the admin API internal and use Polis's per-tenant setup links for self-service onboarding.
> - Also missing: `SSO_TRACES_REDACT`, a random `CLIENT_SECRET_VERIFIER`, `DB_ENCRYPTION_KEY`, and `ciphers.algorithm` in Kratos.

## Common interview and system-design question

*"Our enterprise customers demand SAML SSO. Our app uses OIDC internally. Design the integration."* A strong answer puts a SAML-to-OIDC bridge (Polis, or a hosted equivalent) at the edge with one connection per customer, and keeps the app on OIDC through its identity layer. It covers per-customer metadata and certificate rollover, the SP entity ID and ACS the customer must configure, signed responses and assertions, `InResponseTo` and audience checks, persistent NameIDs as account keys, domain restrictions per tenant, just-in-time provisioning versus SCIM ([[Lab 15 - SCIM Provisioning]]), home-realm discovery (how the app knows which customer's IdP to use), logout limits, and how support debugs a failed login without storing assertions. Strong candidates name the bridge's own risks (its admin API, its signing key, its defaults) and how they would test the configuration from outside, as step 5 does.

## What to build next

Do [[Lab 14 - LDAP with OpenLDAP]], which covers the other enterprise identity source: a directory that apps bind to directly, and how to migrate its users into Kratos. For production design, read [[05 - Enterprise SSO with SAML and OIDC]] and [[04 - Multi-Tenant B2B SaaS with Customer IdPs]].

**Next:** [[Lab 14 - LDAP with OpenLDAP]]
