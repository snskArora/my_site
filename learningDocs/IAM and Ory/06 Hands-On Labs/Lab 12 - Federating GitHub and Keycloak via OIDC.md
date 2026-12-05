#iam-ory #labs #kratos

# Lab 12 - Federating GitHub and Keycloak via OIDC

> [!abstract] What you will learn
> - How to connect Ory Kratos v26.2.0 to two kinds of upstream identity provider at once: Keycloak 26.8.2 as a standards-compliant OpenID Connect (OIDC) provider, and GitHub, which speaks plain OAuth 2.0 and an API instead of OIDC.
> - How to register Kratos at each provider (a confidential Keycloak client with an exact redirect URI and required PKCE (Proof Key for Code Exchange); a GitHub OAuth App you create yourself) and what the authorization request Kratos sends to each looks like.
> - How to write Jsonnet mappers that copy an email address into Kratos, and mark it verified, only when the provider itself verified it.
> - Why a careful mapper is not enough: an unverified address typed into the "complete your profile" form lets an attacker squat on someone else's email, and how a registration web hook closes that hole.
> - How account linking, provider-side renames and stored upstream tokens behave, captured from a real run.

## Objective

Give Example Corp's app two sign-in buttons: "Example Corp SSO" (single sign-on) for employees (Keycloak) and "GitHub" for everyone else, both in front of one Kratos. Then attack the setup the way Mallory would and fix what breaks. By the end you will have captured the full browser round trip for both kinds of provider, seen Kratos link a second provider to an existing account, and watched a verified-only rule move from the mapper (where it is not enough) to a registration hook (where it is).

[[07 - Social Sign-In and Account Linking]] explained the mechanics against one local provider. This lab adds the two real-world shapes you will meet: a corporate OIDC provider and GitHub.

> [!warning] Lab configuration
> Everything runs over plain HTTP on loopback addresses, Kratos runs with `--dev`, and the admin APIs of Kratos, Hydra and Keycloak are open on `127.0.0.1`. The Keycloak admin password, client secrets and cookie secrets are lab values. Do not reuse any of it outside your machine.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos and Hydra v26.2.0 binaries from `demos/build-ory.sh`, Go 1.27, Python 3, curl, openssl, Java 21 (OpenJDK 21.0.11 was used), and Docker or rootless Podman with the image `oryd/kratos-selfservice-ui-node:v26.2.0`.
- Keycloak 26.8.2 as the upstream distribution. `keycloak.sh` downloads it to `demos/bin/keycloak-26.8.2` on first use and checks its SHA-256, the same pinned download as the SAML harness in `demos/03-protocols/05-00-saml-lab/env.sh`. Set `KC_HOME` to reuse a copy you already have.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock`.
- Ports 24000 to 24022 free on `127.0.0.1`.
- For the GitHub part with real GitHub (step 9): a GitHub account and about five minutes. Everything else runs offline.
- Reading: [[07 - Social Sign-In and Account Linking]], [[04 - JIT Provisioning, Account Linking and Domain Claiming]] and [[02 - ID Tokens and Their Validation]].

All files are in `demos/06-labs/lab-12-oidc-federation/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browsers of Asha, Kiran, Ravi, Mallory (driver.py)"]
        Jar["cookie jar per person"]
    end
    UI["Reference UI 127.0.0.1:24002 (container)"]
    subgraph Kratos["Kratos v26.2.0, 127.0.0.1:24000 public, 24001 admin"]
        P1["provider keycloak (generic OIDC)"]
        P2["provider github (GitHub OAuth App)"]
        P3["provider github-standin (generic OIDC)"]
        DB["SQLite, xchacha20-poly1305 cipher"]
    end
    KC["Keycloak 26.8.2 localhost:24010, realm example"]
    GH["github.com and api.github.com"]
    HY["Hydra v26.2.0 127.0.0.1:24020 plus ghsim 24022: GitHub stand-in"]
    Hook["verified_only.py 127.0.0.1:24003 (step 13)"]
    Browser --> UI
    Browser -->|"form POSTs, redirects"| Kratos
    Browser -->|"login pages"| KC
    Browser -.->|"only with your own OAuth App"| GH
    Browser --> HY
    P1 -->|"discovery, token, JWKS"| KC
    P2 -.->|"token, /user, /user/emails"| GH
    P3 -->|"discovery, token, JWKS"| HY
    Kratos -->|"registration web hook"| Hook
```

Three provider entries, one Kratos:

| Provider entry | Kratos `provider` type | Upstream | How Kratos learns who the user is |
|---|---|---|---|
| `keycloak` | `generic` | Keycloak realm `example` | Verifies the ID token (signature, `iss`, `aud`, expiry) found through discovery |
| `github` | `github` | github.com | No ID token; calls GitHub's REST (HTTP resource) API `GET /user` and, with the `user:email` scope, `GET /user/emails` (`Claims` in `selfservice/strategy/oidc/provider_github.go`) |
| `github-standin` | `generic` | Hydra plus `ghsim` | ID token whose claims have GitHub's shape: numeric `sub`, login as `nickname`, primary email and its verified flag |

Kratos's `github` provider has GitHub's endpoints compiled in (`github.Endpoint` from `golang.org/x/oauth2/github`, and the `go-github` client's default API URL), so it cannot be pointed at a local server. The stand-in reproduces the *claims* Kratos's `github` provider produces, so the same mapper file (`mappers/github.jsonnet`) is exercised end to end. The real `github` entry is still configured, and step 2 captures the exact authorization request Kratos sends to github.com.

Hostnames: Keycloak is `localhost`, everything else `127.0.0.1`. Kratos is a native Go process and must resolve Keycloak's issuer hostname for discovery and the token call; `localhost` resolves without editing `/etc/hosts`, and using a different host name than Kratos keeps Keycloak's and Kratos's cookies apart in the browser (cookies ignore ports). In production these are `idp.example.com` and `auth.example.com` with real DNS and TLS.

### Configuration decisions

| Setting | Value here | Default in v26.2.0 | Why | Chapter |
|---|---|---|---|---|
| `ciphers.algorithm` | `xchacha20-poly1305` | `noop` (plaintext) | Encrypts the OAuth `state` (which carries the PKCE verifier) and the stored upstream tokens | [[07 - Social Sign-In and Account Linking]] |
| Keycloak client `kratos` | confidential, one exact redirect URI, `pkce.code.challenge.method: S256` | public clients allowed, PKCE optional | The provider enforces what Kratos already does | [[03 - Authorization Code Flow with PKCE]] |
| `pkce` per provider | not set | `auto` | PKCE when discovery advertises `S256`; the `github` entry has no discovery, so no PKCE (step 2, step 12) | [[07 - Social Sign-In and Account Linking]] |
| `scope` (github) | `[user:email]` | none | Needed for `/user/emails`; Kratos fails the login with `ErrScopeMissing` if any listed scope is not granted | [[07 - Social Sign-In and Account Linking]] |
| Mappers | email trait and verified address only when `email_verified` is true | (your code) | The provider's word is the only evidence that the address belongs to this person | [[09 - Threat Model - OIDC Federation]] |
| `registration.after.oidc.hooks` | `session`; in step 13 `web_hook` (`response.parse: true`) then `session` | none | Step 13 refuses unverified addresses even when the user types them | [[09 - Hooks, Webhooks and Customization]] |
| `password.haveibeenpwned_enabled` | `false` | `true` | Keeps the run offline; irrelevant to social sign-in | [[04 - Registration and Login]] |

## Step 1: read the configuration

`kratos.yml` (the run script fills in the `__…__` placeholders):

```yaml
version: v26.2.0

serve:
  public:
    base_url: http://127.0.0.1:24000/
    host: 127.0.0.1
    port: 24000
  admin:
    base_url: http://127.0.0.1:24001/
    host: 127.0.0.1
    port: 24001

identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json

ciphers:
  algorithm: xchacha20-poly1305

selfservice:
  default_browser_return_url: http://127.0.0.1:24002/
  allowed_return_urls:
    - http://127.0.0.1:24002/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
    oidc:
      enabled: true
      config:
        providers:
          - id: keycloak
            provider: generic
            label: Example Corp SSO (Keycloak)
            issuer_url: http://localhost:24010/realms/example
            client_id: kratos
            client_secret: __KEYCLOAK_SECRET__
            scope: [openid, email, profile]
            mapper_url: file://./mappers/keycloak.jsonnet
          - id: github
            provider: github
            label: GitHub
            client_id: __GITHUB_CLIENT_ID__
            client_secret: __GITHUB_CLIENT_SECRET__
            scope: [user:email]
            mapper_url: file://./mappers/github.jsonnet
          - id: github-standin
            provider: generic
            label: GitHub (local stand-in)
            issuer_url: http://127.0.0.1:24020/
            client_id: __STANDIN_CLIENT_ID__
            client_secret: __STANDIN_CLIENT_SECRET__
            scope: [openid, email, profile]
            mapper_url: file://./mappers/github.jsonnet
  flows:
    login:
      ui_url: http://127.0.0.1:24002/login
    registration:
      ui_url: http://127.0.0.1:24002/registration
      after:
        password:
          hooks:
            - hook: session
        oidc:
          hooks:
            - hook: session
    settings:
      ui_url: http://127.0.0.1:24002/settings
    error:
      ui_url: http://127.0.0.1:24002/error

secrets:
  cookie:
    - lab12-cookie-secret-change-me-0123
  cipher:
    - lab12-cipher-secret-32-chars-xyz

log:
  level: info
  format: json
```

`identity.schema.json` makes `email` the password identifier. That matters even for people who never set a password: Kratos reserves the address under the `password` credential type, and that reservation is what detects "this email already has an account" in steps 4 and 7.

```json
{
  "$id": "https://auth.example.com/schemas/person.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Person",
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
          "ory.sh/kratos": {
            "credentials": { "password": { "identifier": true } },
            "verification": { "via": "email" },
            "recovery": { "via": "email" }
          }
        },
        "name": { "type": "string", "title": "Display name", "maxLength": 100 }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`mappers/keycloak.jsonnet`. Kratos passes the verified claims as `std.extVar('claims')` and runs the mapper once, when the identity is created:

```jsonnet
// Keycloak (generic OIDC): claims come from the verified ID token.
local claims = std.extVar('claims');
local verified = 'email' in claims && std.get(claims, 'email_verified', false) == true;
{
  identity: {
    traits: {
      [if verified then 'email']: claims.email,
      [if 'name' in claims then 'name']: claims.name,
    },
    verified_addresses: if verified then [{ via: 'email', value: claims.email }] else [],
    metadata_admin: {
      keycloak_sub: claims.sub,
      keycloak_username: std.get(claims, 'preferred_username', ''),
    },
  },
}
```

`mappers/github.jsonnet`, used by both the real `github` entry and the stand-in:

```jsonnet
// GitHub: Kratos's github provider fills sub (numeric user ID), nickname (login) and, with the user:email
// scope, email and email_verified from the primary entry of GET /user/emails. The local stand-in sends the same claims.
local claims = std.extVar('claims');
local verified = 'email' in claims && std.get(claims, 'email_verified', false) == true;
{
  identity: {
    traits: {
      [if verified then 'email']: claims.email,
      [if 'name' in claims then 'name']: claims.name,
    },
    verified_addresses: if verified then [{ via: 'email', value: claims.email }] else [],
    metadata_admin: {
      github_id: claims.sub,
      github_login: std.get(claims, 'nickname', ''),
    },
  },
}
```

Three details in both mappers:

- `email_verified` is compared with `== true`. Kratos serialises its `Claims` struct with `omitempty` (`selfservice/strategy/oidc/provider.go`), so a `false` flag is simply absent; `std.get(..., false)` handles that.
- The email goes into the traits *only* when it is verified. An unverified address is not copied at all, so it cannot be marked verified, and it cannot collide with someone's existing account in a way that reveals the account exists.
- The provider's stable subject goes into `metadata_admin` (visible only through the admin API). The login itself never needs it: Kratos's credential identifier is already `<provider id>:<sub>`.

For GitHub, Kratos builds the claims itself. From `Claims` in `provider_github.go`: `sub` is GitHub's numeric user ID, `nickname` is the login, `name` the profile name, and `email` with `email_verified` come from the entry of `/user/emails` whose `primary` flag is set, using that entry's `verified` flag. (The same loop also tries to fall back to the last address when none is primary, but its condition `k == len(emails)` can never be true inside the loop, so in v26.2.0 there is no fallback: no primary address means no email claim.)

`keycloak_setup.py` creates the realm, two users and the client. The client part:

```python
client = {
    "clientId": "kratos", "name": "Kratos at auth.example.com", "protocol": "openid-connect", "enabled": True,
    "publicClient": False, "clientAuthenticatorType": "client-secret", "secret": SECRET,
    "standardFlowEnabled": True, "implicitFlowEnabled": False, "directAccessGrantsEnabled": False,
    "serviceAccountsEnabled": False, "redirectUris": [CALLBACK], "webOrigins": [],
    "attributes": {"pkce.code.challenge.method": "S256"},
}
```

Users: `asha` (`asha@example.com`, `emailVerified: true`) and `kiran` (`kiran@example.com`, `emailVerified: false`, as happens when an administrator creates an account without confirming the address).

`hydra.yml` and `ghsim/main.go` are the GitHub stand-in. `ghsim` is Hydra's login and consent app; it signs in whichever account `?user=` names (toy code) and puts GitHub-shaped claims into the ID token:

```go
// "ravi-renamed" is the same GitHub account as "ravi" after he changed his login and primary email.
accounts = map[string]account{
	"asha":         {"58130021", "asha-codes", "Asha Rao", "asha@example.com", true},
	"ravi":         {"77120455", "ravi-ops", "Ravi Iyer", "ravi@example.com", true},
	"ravi-renamed": {"77120455", "ravi-platform", "Ravi Iyer", "ravi.iyer@example.com", true},
	"mallory":      {"66600666", "m4llory", "Mallory", "kiran@example.com", false},
}
...
"session": map[string]any{"id_token": map[string]any{
	"nickname": a.Login, "name": a.Name, "email": a.Email, "email_verified": a.Verified}},
```

> [!warning] Toy code
> `ghsim` signs in anyone who asks and grants every scope. It exists only to make the provider scriptable.

Mallory's GitHub account lists `kiran@example.com` as its primary address, unverified. GitHub lets anyone add any address to their account; it stays unverified until its owner clicks the confirmation link, which Mallory cannot do.

Before running anything, predict from the configuration:

1. What redirect URI does Kratos send to each provider? (`<serve.public.base_url>self-service/methods/oidc/callback/<provider id>`.)
2. Which providers get PKCE? (Keycloak and the stand-in advertise `S256` in discovery, so `pkce: auto` uses it. The `github` entry has no `issuer_url`, so autodiscovery fails and Kratos continues without PKCE.)
3. What happens when Kiran, whose Keycloak address is unverified, signs in? (The mapper returns traits without `email`, which the schema requires, so registration cannot complete on its own.)

## Step 2: the driver and the run script

`driver.py` plays each person's browser with its own cookie jar. It follows every redirect by hand so that each hop is printed, sends `Accept: text/html` like a browser (so Kratos answers with redirects, not JSON), fills Keycloak's login form (`id="kc-form-login"`), and picks the account on the stand-in's login page. Then it reads results through Kratos's admin API. The core:

```python
def start(self, kind):
    """GET /self-service/<kind>/browser like a browser, return the flow JSON the UI would fetch."""
    st, h, _ = self.req("GET", f"{KRATOS}/self-service/{kind}/browser")
    fid = urllib.parse.parse_qs(urllib.parse.urlsplit(h["Location"]).query)["flow"][0]
    return self.json(f"{KRATOS}/self-service/{kind}/flows?id={fid}")

def oidc(self, flow, provider, kind="login", show_authz=False, extra=None):
    form = {"csrf_token": csrf(flow), "method": "oidc", "provider": provider, **(extra or {})}
    return self.follow("POST", f"{KRATOS}/self-service/{kind}?flow={flow['id']}", form, show_authz)
```

One detail is worth knowing before you debug your own scripts against Keycloak. Keycloak 26.8.2 marks its login cookies `Secure` and `SameSite=None` even over plain HTTP (captured with curl on this setup: `Set-Cookie: AUTH_SESSION_ID=…;Version=1;Path=/realms/example/;Secure;HttpOnly;SameSite=None`). Cookie storage rules let a client drop such a cookie on a connection it does not consider secure (draft-ietf-httpbis-rfc6265bis-22 §5.7, step 13), and Python's `http.cookiejar` does, so Keycloak answers the login POST with `400` and logs `error="cookie_not_found"`. Browsers handle this case differently: the draft's retrieval algorithm notes that "most user agents consider "https" to be a scheme that denotes a secure protocol and "localhost" to be trusted host" (§5.8.3). The driver therefore uses a cookie policy that treats `localhost` like a browser does:

```python
class LoopbackSecure(http.cookiejar.DefaultCookiePolicy):
    """Browsers treat http://localhost as a secure context and send Secure cookies to it; Keycloak relies on that."""

    def return_ok_secure(self, cookie, request):
        return urllib.parse.urlsplit(request.get_full_url()).hostname == "localhost" or super().return_ok_secure(cookie, request)
```

`run.sh` starts Keycloak, Hydra, `ghsim`, Kratos and the reference UI, registers Kratos at Keycloak and at the stand-in, runs the driver (steps 1 to 10), checks the UI (step 11), prints Kratos's provider warnings (step 12), then restarts Kratos on a fresh database with the fix overlay and replays the attack (step 13). The parts that wire the providers together:

```bash
KC_SECRET=$(openssl rand -hex 24)
python3 keycloak_setup.py http://localhost:24010 http://127.0.0.1:24000/self-service/methods/oidc/callback/keycloak "$KC_SECRET" || exit 1
CLIENT=$(curl -s -X POST http://127.0.0.1:24021/admin/clients -H 'Content-Type: application/json' -d '{
  "client_name": "Kratos (GitHub stand-in)", "grant_types": ["authorization_code"], "response_types": ["code"],
  "scope": "openid email profile", "token_endpoint_auth_method": "client_secret_basic",
  "redirect_uris": ["http://127.0.0.1:24000/self-service/methods/oidc/callback/github-standin"]}')
sed -e "s/__KEYCLOAK_SECRET__/$KC_SECRET/" \
    -e "s/__STANDIN_CLIENT_ID__/$(echo "$CLIENT" | jget client_id)/" -e "s/__STANDIN_CLIENT_SECRET__/$(echo "$CLIENT" | jget client_secret)/" \
    -e "s/__GITHUB_CLIENT_ID__/${GITHUB_CLIENT_ID:-Ov23li-placeholder-id}/" -e "s/__GITHUB_CLIENT_SECRET__/${GITHUB_CLIENT_SECRET:-placeholder-secret}/" \
    kratos.yml > "$RUN/kratos.yml"
```

The reference UI container must reach Kratos on the host's `127.0.0.1:24000`; as in [[Lab 07 - Kratos End to End]], Podman forwards that one port with `--network pasta:-T,24000`, and Docker uses host networking.

## Step 3: run it

```bash
cd demos/06-labs/lab-12-oidc-federation
./run.sh
```

Output (Kratos and Hydra built from the v26.2.0 tags, Keycloak 26.8.2 distribution on OpenJDK 21.0.11, reference UI image `v26.2.0`, Go 1.27.4, Python 3.13, Podman 5.4.2; captured 2026-12-03; the same file is `output.txt` in the demo folder):

```text
== 0. Start Keycloak, Hydra (the GitHub stand-in) and its login UI, Kratos and the reference UI
  realm example -> 201
  user asha <asha@example.com> emailVerified=True -> 201
  user kiran <kiran@example.com> emailVerified=False -> 201
  client kratos (confidential, PKCE S256 required, redirect URI http://127.0.0.1:24000/self-service/methods/oidc/callback/keycloak) -> 201
  Keycloak issuer http://localhost:24010/realms/example PKCE ['plain', 'S256']
  Hydra (stand-in) issuer http://127.0.0.1:24020/ PKCE ['plain', 'S256']
  Kratos: Successfully applied migrations, reference UI docker.io/oryd/kratos-selfservice-ui-node:v26.2.0

== 1. The login flow as the UI receives it: one button per provider
   oidc nodes: [('provider', 'github', 'Sign in with GitHub'), ('provider', 'github-standin', 'Sign in with GitHub (local stand-in)'), ('provider', 'keycloak', 'Sign in with Example Corp SSO (Keycloak)')]

== 2. 'Sign in with GitHub' (the real github provider; the run stops at github.com)
   kratos POST /self-service/login 303 -> github.com
   authorization request to https://github.com/login/oauth/authorize
     client_id=Ov23li-placeholder-id scope='user:email' redirect_uri=http://127.0.0.1:24000/self-service/methods/oidc/callback/github
     response_type=code state=172 hex chars code_challenge_method=(none: no PKCE)

== 3. Asha signs in with Keycloak for the first time
   authorization request to http://localhost:24010/realms/example/protocol/openid-connect/auth
     client_id=kratos scope='openid email profile' redirect_uri=http://127.0.0.1:24000/self-service/methods/oidc/callback/keycloak
     response_type=code state=266 hex chars code_challenge_method=S256
   hops: kratos POST /self-service/login 303
         keycloak GET /realms/example/protocol/openid-connect/auth 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/example/login-actions/authenticate 302
         kratos GET /self-service/methods/oidc/callback/keycloak 303
         ui GET / 303
         ui GET /welcome 200
   landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'keycloak')]
   identity 1afa7f6e... traits={"email": "asha@example.com", "name": "Asha Rao"}
     credentials={'oidc': ['keycloak:b6f94f81-a8d6-4537-8229-ba680b54e4b1'], 'password': ['asha@example.com']}
     verified=[('asha@example.com', True)] metadata_admin={'keycloak_sub': 'b6f94f81-a8d6-4537-8229-ba680b54e4b1', 'keycloak_username': 'asha'}

== 4. Asha clicks 'GitHub' in a new browser: same verified email, new provider
   hops: kratos POST /self-service/login 303
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /login 302
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /consent 302
         hydra(gh) GET /oauth2/auth 303
         kratos GET /self-service/methods/oidc/callback/github-standin 303
         ui GET /login 200
   landed on http://127.0.0.1:24002/login?flow=<id>&no_org_ui=true
   messages: ['1010016 You tried to sign in with "asha@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "asha@example.com" at "GitHub (local stand-in)" as another way to sign in.']
   offered: [('oidc', 'github'), ('oidc', 'keycloak'), ('password', None), ('password', 'password')]
   Asha proves she owns the account by signing in with Keycloak in the same flow:
   hops: kratos POST /self-service/login 303
         keycloak GET /realms/example/protocol/openid-connect/auth 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/example/login-actions/authenticate 302
         kratos GET /self-service/methods/oidc/callback/keycloak 303
         ui GET / 303
         ui GET /welcome 200
   landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'keycloak'), ('oidc', 'github-standin')]
   identity 1afa7f6e... traits={"email": "asha@example.com", "name": "Asha Rao"}
     credentials={'oidc': ['github-standin:58130021', 'keycloak:b6f94f81-a8d6-4537-8229-ba680b54e4b1'], 'password': ['asha@example.com']}
     verified=[('asha@example.com', True)] metadata_admin={'keycloak_sub': 'b6f94f81-a8d6-4537-8229-ba680b54e4b1', 'keycloak_username': 'asha'}

== 5. Kiran's Keycloak address is not verified
   hops: kratos POST /self-service/login 303
         keycloak GET /realms/example/protocol/openid-connect/auth 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/example/login-actions/authenticate 302
         kratos GET /self-service/methods/oidc/callback/keycloak 302
         ui GET /registration 200
   landed on http://127.0.0.1:24002/registration?flow=<id>
   messages: ['traits.email: 4000002 Property email is missing.']
   form fields: [('provider', 'keycloak'), ('traits.email', None), ('traits.name', 'Kiran Shah')]
   identity for kiran@example.com: none
   identities in total: 1

== 6. Mallory's GitHub account lists kiran@example.com as its primary email, unverified
   hops: kratos POST /self-service/login 303
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /login 302
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /consent 302
         hydra(gh) GET /oauth2/auth 303
         kratos GET /self-service/methods/oidc/callback/github-standin 302
         ui GET /registration 200
   landed on http://127.0.0.1:24002/registration?flow=<id>
   messages: ['traits.email: 4000002 Property email is missing.']
   Mallory types kiran@example.com into the form and submits it:
   hops: kratos POST /self-service/registration 303
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /login 302
         hydra(gh) GET /oauth2/auth 302
         ghsim GET /consent 302
         hydra(gh) GET /oauth2/auth 303
         kratos GET /self-service/methods/oidc/callback/github-standin 303
         ui GET / 303
         ui GET /welcome 200
   landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'github-standin')]
   identity 55c39e68... traits={"email": "kiran@example.com", "name": "Mallory"}
     credentials={'oidc': ['github-standin:66600666'], 'password': ['kiran@example.com']}
     verified=[('kiran@example.com', False)] metadata_admin={'github_id': '66600666', 'github_login': 'm4llory'}

== 7. Keycloak's admin verifies Kiran's address; Kiran signs in with Keycloak again
   PUT emailVerified=true -> 204
   hops: kratos POST /self-service/login 303
         keycloak GET /realms/example/protocol/openid-connect/auth 200 (Keycloak login page; the browser submits username and password)
         keycloak POST /realms/example/login-actions/authenticate 302
         kratos GET /self-service/methods/oidc/callback/keycloak 303
         ui GET /login 200
   landed on http://127.0.0.1:24002/login?flow=<id>&no_org_ui=true | whoami: 401
   messages: ['1010016 You tried to sign in with "kiran@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "kiran@example.com" at "Example Corp SSO (Keycloak)" as another way to sign in.']
   offered: [('oidc', 'github'), ('oidc', 'github-standin'), ('password', None), ('password', 'password')]

== 8. Ravi signs in with GitHub (stand-in), then renames his GitHub login and changes his primary email
   hops: (the same eight hops as in step 6, ending at ui GET /welcome 200)
   landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'github-standin')]
   identity aea52236... traits={"email": "ravi@example.com", "name": "Ravi Iyer"}
     credentials={'oidc': ['github-standin:77120455'], 'password': ['ravi@example.com']}
     verified=[('ravi@example.com', True)] metadata_admin={'github_id': '77120455', 'github_login': 'ravi-ops'}
   hops: (the same eight hops again)
   after the rename: landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'github-standin')]
   same Kratos identity as before: True
   identity aea52236... traits={"email": "ravi@example.com", "name": "Ravi Iyer"}
     credentials={'oidc': ['github-standin:77120455'], 'password': ['ravi@example.com']}
     verified=[('ravi@example.com', True)] metadata_admin={'github_id': '77120455', 'github_login': 'ravi-ops'}

== 9. Ravi (operator) looks at the stored provider tokens
   admin API: {'initial_access_token': 'ory_at_NbX...', 'initial_id_token': 'eyJhbGciOi...'}
   in the database: initial_id_token = b4cb956604d7b2bcef8e609e... (2672 chars, readable text: False)

== 10. All identities
   asha@example.com   verified=True  oidc=['github-standin:58130021', 'keycloak:b6f94f81-a8d6-4537-8229-ba680b54e4b1']
   kiran@example.com  verified=False oidc=['github-standin:66600666']
   ravi@example.com   verified=True  oidc=['github-standin:77120455']

== 11. The reference UI renders the same login flow for a real browser
  provider buttons: ['github', 'github-standin', 'keycloak']

== 12. What Kratos logged about the providers
  level=warning msg='Failed to autodiscover PKCE support for provider "github". Continuing without PKCE.'

== 13. The fix: a registration web hook that refuses unverified provider email (fresh database)
   (fresh database; registration.after.oidc runs the verified-only web hook before the session hook)
   (hops as in step 6)
   mallory: landed on http://127.0.0.1:24002/registration?flow=<id> | whoami: 401
   messages: ['traits.email: 4000002 Property email is missing.']
   mallory types kiran@example.com into the form and submits it:
   (hops as in step 6)
   mallory: landed on http://127.0.0.1:24002/registration?flow=<id> | whoami: 401
   messages: ['traits.email: 4000100 Sign-up with this provider needs an email address the provider has verified.']
   (hops as in step 6)
   ravi: landed on http://127.0.0.1:24002/welcome | whoami: 200 aal=aal1 methods=[('oidc', 'github-standin')]
   identities: ['ravi@example.com']
  [hook] {"method": "oidc", "verified_addresses": []} -> 400
  [hook] {"method": "oidc", "verified_addresses": ["ravi@example.com"]} -> 200
```

The two repeated hop lists in step 8 are shortened here; `output.txt` has them in full. A second run (`output.2.txt`) produced the same steps, hops, status codes, messages and counts. Only random values differed: identity IDs, Keycloak's user ID (the `sub`), Hydra's token prefixes and the encrypted bytes in step 9. The lengths of the `state` parameters (172 and 266 hex characters) were the same in both runs.

## Reading the output

### Steps 1 and 2: three buttons, and what Kratos sends to GitHub

The login flow carries one `provider` node per configured provider, with labels taken from `label`; the reference UI turns each into a button (step 11 confirms the rendered page has all three).

Step 2 posted `provider=github` and stopped at the redirect. Kratos sent the browser to `https://github.com/login/oauth/authorize` with `client_id`, `scope=user:email`, `redirect_uri=…/self-service/methods/oidc/callback/github`, `response_type=code` and a 172-hex-character `state`, and no PKCE. This is the request your own GitHub OAuth App will receive in step 9. The `state` is ciphertext (XChaCha20-Poly1305, so not readable), and Kratos also set its continuity cookie to bind the callback to this browser.

Step 12 shows why there is no PKCE: `pkce: auto` reads the provider's discovery document, and the `github` entry has no `issuer_url`, so Kratos logged "Failed to autodiscover PKCE support for provider "github". Continuing without PKCE." GitHub's OAuth documentation now lists `code_challenge` and `code_challenge_method` (S256 only) as "Strongly recommended" ([Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), read 2026-12-03). To send PKCE to GitHub you set `pkce: force`, which also changes the callback path to the provider-independent `/self-service/methods/oidc/callback` that you must then register at GitHub (extension exercise 2). Kratos is a confidential client, so a stolen code is still useless without the client secret; PKCE is defence in depth here.

### Step 3: Keycloak, the standards-compliant case

The authorization request to Keycloak had `code_challenge_method=S256`: Keycloak's discovery document lists `S256`, so `pkce: auto` turned PKCE on, and the client setting `pkce.code.challenge.method: S256` means Keycloak would refuse a request without it. The `state` is longer than GitHub's (266 against 172 hex characters) because it also carries the PKCE verifier, encrypted.

The browser went to Keycloak's login page, posted the form, and Keycloak answered `302` straight to Kratos's per-provider callback. Kratos exchanged the code (with the verifier and the client secret), verified the ID token (a JWT, JSON Web Token) against Keycloak's JWKS (JSON Web Key Set, its published keys), ran the mapper and created the identity:

- traits `email` and `name` from the ID token;
- the address created already verified, because Keycloak said `email_verified: true`;
- credential identifier `keycloak:<Keycloak user ID>`. Keycloak's `sub` is the user's internal UUID, which survives username and email changes;
- the session's method is `oidc` with provider `keycloak`, at `aal1`. Kratos does not know how Keycloak authenticated Asha.

Asha used the *login* flow and ended up registered: Kratos turns a first social login into a registration.

### Step 4: linking needs proof, not a matching email

A second browser signed in with the GitHub stand-in. The stand-in's ID token had `asha@example.com` and `email_verified: true`, so the mapper produced exactly the same traits. Kratos did not link the accounts. It sent the browser to the login page with message `1010016` and offered the other ways to sign in (`github`, `keycloak`, `password`; the provider just used is hidden). Only after Asha signed in with Keycloak *in that same flow* did Kratos attach `github-standin:58130021` to her identity, and the session lists both methods. Open-source Kratos always links this way; automatic linking by verified email exists only in Ory Network or enterprise builds ([[07 - Social Sign-In and Account Linking]]).

Notice what the screen reveals: the message names the address and says it "is already used by another account". Any social provider whose email reaches the traits becomes an account-existence oracle.

### Step 5: an unverified address is not copied

Kiran's Keycloak account has `emailVerified: false`. The mapper therefore returned traits with `name` only. The schema requires `email`, so Kratos did not create an identity. It redirected (`302`, the registration error status noted in [[Lab 07 - Kratos End to End]]) to the registration page with `4000002 Property email is missing.` and a form that keeps the provider (`provider=keycloak`), the name it already has, and an empty `traits.email` field. Nothing was stored: one identity in total.

This is Kratos's "complete your profile" behaviour: when the mapper's output does not validate, the user may fill in what is missing and submit again.

### Steps 6 and 7: the squatting attack the mapper cannot stop

Mallory signed in with her GitHub account, whose primary address `kiran@example.com` is unverified. The mapper behaved exactly as designed and dropped the address. Kratos then showed Mallory the same "complete your profile" form, and Mallory typed `kiran@example.com` herself. Kratos accepted it: the identity was created with `kiran@example.com` unverified, linked to `github-standin:66600666`, and Mallory got a session.

The address is still marked unverified, so the mapper did its job. The damage is that the address is now *taken*. In step 7, Keycloak's administrator verified Kiran's address and Kiran signed in with Keycloak. Her ID token now says `email_verified: true`, but Kratos found `kiran@example.com` already registered and showed her the `1010016` linking screen, offering `github` and `github-standin` (Mallory's provider) and a password she does not have. Kiran cannot get in. Worse, if she now uses "forgot password" with her own address, she recovers *Mallory's* identity, which still has Mallory's GitHub account linked: Mallory keeps a way in to whatever Kiran does there. This is a pre-account takeover: the address squatting that [[09 - Threat Model - OIDC Federation]] lists as the impact of T5, reached here without the careless mapper T5 assumes, because the completion form is enough.

The lesson: "map verified only from verified upstream data" is necessary but not sufficient while any path lets a user supply the address. In Kratos the "complete your profile" form is that path.

### Step 8: renames do not move accounts, and the mapper runs once

Ravi signed in with the stand-in (GitHub ID `77120455`, login `ravi-ops`, verified `ravi@example.com`) and got a new identity. Then he renamed his GitHub login to `ravi-platform` and changed his primary address to `ravi.iyer@example.com`. His next sign-in reached *the same identity*, because Kratos looks it up by `github-standin:77120455`, and the numeric ID did not change. Had the app keyed accounts by GitHub login or email, the rename would have created a second account, or worse, matched someone else.

The traits and the admin metadata did not change either: `email` is still `ravi@example.com` and `github_login` is still `ravi-ops`. `ProcessLogin` in `selfservice/strategy/oidc/strategy_login.go` finds the identity and logs it in without running the mapper again. Fresh provider data has to come from your own code (extension exercise 4).

### Step 9: stored upstream tokens

Kratos stores the provider's tokens from the first sign-in. The admin API returned them decrypted (`initial_access_token` starts with `ory_at_`, Hydra's access-token prefix; `initial_id_token` is a JWT). In the database, the same ID token is 2,672 hex characters of ciphertext, because `ciphers.algorithm` is `xchacha20-poly1305`. With the default `noop` cipher it would have been the readable JWT in hex. For the real `github` provider these would be GitHub user tokens; GitHub's "Expire user access tokens" option is on by default for new OAuth Apps ([Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app), read 2026-12-03), and with it GitHub also returns a refresh token. Anyone who can reach the admin API can export all of them ([[10 - Admin APIs and Identity Management]]).

### Steps 10 to 12

Step 10 is the final state: Asha with two linked providers, Mallory's squatted `kiran@example.com`, Ravi with his GitHub stand-in. Step 11 shows that the reference UI renders the same three buttons for a real browser. Step 12 is the PKCE warning discussed under step 2; there is no warning about the `noop` cipher, because the cipher is configured.

### Step 13: the fix that holds

The overlay `fix-verified-only.yml` adds a web hook in front of the `session` hook, for social registrations only:

```yaml
selfservice:
  flows:
    registration:
      after:
        oidc:
          hooks:
            - hook: web_hook
              config:
                url: http://127.0.0.1:24003/verified-only
                method: POST
                body: file://./hooks/verified-only.jsonnet
                auth:
                  type: api_key
                  config: { name: X-Hook-Key, value: lab12-hook-key, in: header }
                response: { parse: true }
            - hook: session
```

`hooks/verified-only.jsonnet` sends the addresses that are verified at that moment:

```jsonnet
function(ctx) {
  method: ctx.flow.active,
  verified_addresses: [a.value for a in ctx.identity.verifiable_addresses if a.verified],
}
```

`hooks/verified_only.py` answers `200 {}` when the list is not empty, and otherwise `400` with a Kratos-format error message on the email field:

```python
ok = bool(body.get("verified_addresses"))
print(f"[hook] {json.dumps(body, sort_keys=True)} -> {200 if ok else 400}", flush=True)
out = b"{}" if ok else json.dumps({"messages": [{"instance_ptr": "#/traits/email", "messages": [{
    "id": 4000100, "type": "error",
    "text": "Sign-up with this provider needs an email address the provider has verified."}]}]}).encode()
self.send_response(200 if ok else 400)
```

`response.parse: true` makes the hook run before Kratos writes the identity (`ExecutePostRegistrationPrePersistHook` in `selfservice/hook/web_hook.go`), so a refusal means nothing is stored. Kratos also expects a JSON body on `200` when parsing is on: an empty body fails with "webhook response could not be unmarshalled properly from JSON", which is why the hook returns `{}`. Mallory's first attempt did not reach the hook at all (schema validation failed first); her second attempt, with the typed address, reached it with an empty `verified_addresses` list and was refused with the custom message. Ravi's verified sign-up passed. Only Ravi's identity exists afterwards.

Two simpler alternatives exist, each with a cost. A mapper can call Jsonnet's `error` when the address is unverified, which aborts the flow to Kratos's error page instead of a form (the approach [[09 - Threat Model - OIDC Federation]] takes for domain checks). And for an employee-only provider such as Keycloak you could map the address even when unverified and rely on the provider's admin process; that is a statement of trust in that provider, and it must be written down.

## Step 9 for real: register your own GitHub OAuth App

The run used a placeholder client ID for GitHub, so step 2 stopped at github.com. To complete a real GitHub sign-in:

1. On GitHub, click your profile picture, then **Settings**, **Developer settings**, **OAuth apps**, **New OAuth App** (or **Register a new application** if you have never created one). These are the steps in GitHub's [Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) page, read 2026-12-03.
2. **Application name**: `Kratos lab 12`. **Homepage URL**: `http://127.0.0.1:24002/`. GitHub warns that the app's information is public; do not put internal URLs into a real app.
3. **Authorization callback URL**: `http://127.0.0.1:24000/self-service/methods/oidc/callback/github`. It must be exactly the `redirect_uri` from step 2 of the output. Leave **Enable Device Flow** off. Leave **Expire user access tokens** on (the default).
4. Click **Register application**, copy the **Client ID**, then **Generate a new client secret** and copy it once.
5. Run the lab with them, keeping the stack up. `run.sh` stops everything when it exits (`KEEP=1` keeps only its temporary directory), so first append `sleep 1800` as the last line of `run.sh`; the stack then stays up for 30 minutes after step 13, with Kratos running the step 13 configuration:

```bash
export GITHUB_CLIENT_ID=Ov23li... GITHUB_CLIENT_SECRET=...   # yours
./run.sh   # with "sleep 1800" appended; then start a visible browser as described below and click "Sign in with GitHub"
```

6. GitHub shows its authorization page for `Kratos lab 12` asking for access to your email addresses. Approve. You land on the UI's welcome page. In the admin API, `GET http://127.0.0.1:24001/admin/identities` shows an identity with the `oidc` identifier `github:<your numeric GitHub ID>`, and your primary address appears in the traits only if GitHub has it verified.
7. Delete the OAuth App (or at least revoke its secret) when you are done.

> [!question] Verify against current documentation
> GitHub's settings labels and the loopback callback rules change from time to time. GitHub documents that for a loopback callback URL such as `http://127.0.0.1/path` the port in `redirect_uri` need not match ([Authorizing OAuth apps, "Loopback redirect urls"](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#loopback-redirect-urls), read 2026-12-03); this lab registers the full URL with the port anyway. The real-GitHub path of this lab was not run by the author, because it needs your account.

## Expected browser behaviour

Append `sleep 1800` to `run.sh` as in step 9 above and run it; once step 13 has printed, the services stay up for 30 minutes (or start them by hand with the same commands). Open a visible browser:

```bash
google-chrome --user-data-dir="$(mktemp -d)" http://127.0.0.1:24002/login
```

- **The login page** shows three buttons: "Sign in with Example Corp SSO (Keycloak)", "Sign in with GitHub", "Sign in with GitHub (local stand-in)", plus the password form.
- **Keycloak button.** The address bar changes to `localhost:24010/realms/example/protocol/openid-connect/auth?...code_challenge_method=S256...`, Keycloak's login page appears, and after `asha` / `asha-password-123` you are back on `127.0.0.1:24002/welcome`. DevTools (Network, "Preserve log") shows the `303` from Kratos, Keycloak's `302` to `/self-service/methods/oidc/callback/keycloak`, and Kratos's `303` to the UI.
- **Cookies.** `ory_kratos_session` and `csrf_token_…` on `127.0.0.1`; Keycloak's `AUTH_SESSION_ID` and its other cookies on `localhost`, marked `Secure` even over HTTP. The login works only if the browser treats `localhost` as a trusted host, as the cookie draft says most do; if yours refuses them, Keycloak shows a cookie error page and logs `cookie_not_found`.
- **Stand-in button.** The stand-in has no login page of its own: its login app needs `?user=asha` (or `ravi`, `mallory`) appended to the `/login?login_challenge=…` URL in the address bar, then press Enter.
- **GitHub button** without your own app: GitHub first sends a signed-out browser to its sign-in page (a `curl` of the step 2 URL got `302` to `https://github.com/login?client_id=Ov23li-placeholder-id&return_to=…`), and no authorization page can follow for a client ID that does not exist. With your app (step 9 above): GitHub's authorization page.
- **Linking.** Sign in with Keycloak as `asha`, sign out, then use the stand-in as `asha`: the login page shows the `1010016` message and the other sign-in buttons.

[[01 - Browser DevTools for Identity]] and [[03 - Tracing OAuth and OIDC Redirect Chains]] cover reading these chains.

## How to verify success

- [ ] `./run.sh` ends with step 13 and matches the captured output apart from IDs, token prefixes and ciphertext.
- [ ] Step 3 shows `code_challenge_method=S256` for Keycloak, step 2 shows no PKCE for GitHub, and step 12 shows the PKCE autodiscovery warning.
- [ ] Step 4 ends with two `oidc` identifiers on Asha's identity and both methods in the session.
- [ ] Steps 6 and 7 show the squatted `kiran@example.com` and Kiran's blocked sign-in; step 13 shows the hook refusing it.
- [ ] Step 8 shows `same Kratos identity as before: True` and unchanged metadata.
- [ ] You can explain, for each provider, which value Kratos uses as the stable identifier and where it comes from.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `timeout waiting for http://127.0.0.1:24011/health/ready` | Keycloak did not start: no Java 21, port in use, or the download failed its checksum | `cat tmp.*/keycloak.log` with `KEEP=1`; `java -version`; free ports 24010 and 24011 |
| Keycloak answers the login POST with `400` and logs `cookie_not_found` | Your client dropped Keycloak's `Secure` cookies over HTTP | Use `localhost` (browsers accept them there) or HTTPS; in scripts, a cookie policy like `LoopbackSecure` |
| Kratos error "Unable to initialize OpenID Connect Provider: …" for `keycloak` (and the warning "Failed to autodiscover PKCE support") | Kratos cannot fetch `<issuer_url>/.well-known/openid-configuration`, or the `issuer` in it differs from `issuer_url` | Make `issuer_url` exactly Keycloak's issuer (`--hostname` decides it); check that Kratos resolves the host name |
| Keycloak page "Invalid parameter: redirect_uri" | The client's redirect URI differs from what Kratos sends | Register exactly `<base_url>self-service/methods/oidc/callback/<id>`; check `serve.public.base_url` |
| Kratos shows Keycloak's `invalid_request` "Missing parameter: code_challenge_method" (Keycloak redirects that error back to Kratos's callback) | The client requires PKCE and the request had none (`pkce: never`, or discovery failed) | Keep `pkce: auto` or use `force` |
| GitHub page "The redirect_uri is not associated with this application" | Callback URL at GitHub differs from Kratos's `redirect_uri` (often after switching to `pkce: force`) | Register the URL shown in step 2 of your run |
| GitHub login ends in a "missing scope" error | A scope in `scope:` was not granted | Request only what you need; `user:email` is enough for the mapper |
| Sign-in lands on the registration form with "Property email is missing" | The provider's address is unverified (or absent), so the mapper dropped it | Expected; verify the address at the provider, or decide on the step 13 policy |
| `webhook response could not be unmarshalled properly from JSON` | A `response.parse: true` hook returned `200` with an empty body | Return `{}` (or an `identity` object) |
| The UI container shows `ECONNREFUSED 127.0.0.1:24000` | The container cannot reach Kratos on the host | Podman: `--network pasta:-T,24000`; Docker: `--network host` |
| `docker: Error ... name is already in use` | An earlier run was killed before cleanup | `docker rm -f u35-lab12-ui` |

## Cleanup

`run.sh` stops Keycloak, Hydra, `ghsim`, Kratos and the hook, removes the UI container, and deletes its temporary directory (with the SQLite database and logs) on exit, unless you set `KEEP=1`. After an interrupted run:

```bash
docker rm -f u35-lab12-ui
pkill -f 'keycloak-26.8.2.*24010'; pkill -f 'hydra serve all --dev -c hydra.yml'; pkill -f 'tmp\..*/ghsim'
pkill -f 'kratos serve --dev -c \./tmp\.'; pkill -f 'verified_only.py 24003'
rm -rf tmp.*
```

If you registered a GitHub OAuth App, delete it under Developer settings, OAuth apps, or revoke its client secret.

## Extension exercises

1. **Mapper alternative.** Replace the web hook from step 13 with a Jsonnet `error "…"` in both mappers for unverified addresses. Capture what the browser sees, and compare it with step 13's form message for a legitimate user like Kiran.
2. **PKCE with GitHub.** Set `pkce: force` on the `github` entry. Capture the new `redirect_uri` and the `code_challenge_method` in step 2, register that callback in your OAuth App, and complete a sign-in.
3. **Restrict who can register.** For a personal deployment, allow GitHub sign-up only for listed numeric GitHub IDs with a second check in `verified_only.py`, and show that a listed user's rename (step 8) still works ([[07 - Federating GitHub]] makes this a capstone decision).
4. **Keep provider data fresh.** Write a small job that reads each identity's stored access token through the admin API, calls the provider (`/userinfo` for Keycloak, `/user` for GitHub) and updates `metadata_admin`. Decide what it must do when a token has expired.
5. **Keycloak MFA.** Add an OTP requirement to Keycloak's browser flow and sign in again. Does the Kratos session's AAL (authentication assurance level) change? Explain with [[08 - MFA, Passkeys and Step-Up in Kratos]], and look at the ID token's `acr` and `amr` claims.
6. **Rotate Keycloak's signing key.** Add a new RS256 key in the realm with a higher priority and sign in again: Kratos picks up the new key from the JWKS without a restart ([[03 - Discovery, JWKS and Key Rotation]]).
7. **Unlink in settings.** Sign in as Asha and remove the stand-in in the settings flow; then try to remove Keycloak too and capture Kratos's "last remaining first factor" refusal.

## Key takeaways

- One Kratos can front a standards-compliant OIDC provider (`generic`, ID token verified through discovery and JWKS) and GitHub (`github`, claims built from GitHub's REST API) side by side, each with its own callback path `/self-service/methods/oidc/callback/<id>`.
- The stable identifier is `<provider id>:<sub>`: Keycloak's user UUID, GitHub's numeric user ID. Logins and emails change; step 8 showed a rename landing on the same identity.
- PKCE follows discovery: on for Keycloak, off for the `github` entry unless you set `pkce: force` and register the provider-independent callback.
- Map an email, and mark it verified, only when the provider verified it. That keeps unverified addresses out of the traits and out of the linking oracle.
- The mapper is not the only way an address enters: Kratos's "complete your profile" form let Mallory type a victim's address and squat on it. A pre-persist registration hook that checks for a verified address closes that path.
- Kratos links a second provider only after the user proves the existing account in the same flow; the message that asks for it also reveals that the address has an account.
- Set `ciphers.algorithm` before the first social sign-in: the stored upstream tokens and the PKCE verifier in `state` depend on it.

## Common misconceptions

- **"GitHub sign-in is OpenID Connect."** GitHub OAuth Apps return no ID token and publish no discovery document; Kratos's `github` provider calls GitHub's API instead (step 2's request has no `openid` scope).
- **"If the mapper ignores unverified emails, unverified emails cannot get in."** Step 6: the user typed one into the completion form.
- **"Same verified email at two providers means Kratos links them."** Step 4: open-source Kratos asks for proof first.
- **"A user's GitHub login is a fine account key."** Step 8: the login changed, the numeric ID did not.
- **"Kratos refreshes profile data at every login."** The mapper runs once, at registration (step 8's unchanged traits).
- **"A social login is as strong as the provider's MFA."** The session is `aal1`, whatever happened at the provider (extension 5).

## Self-check questions

1. Why did the authorization request to Keycloak carry `code_challenge_method=S256`, and the one to GitHub none?
2. What exactly did Kratos store as Asha's Keycloak identifier, and why is that better than her email?
3. In step 4, what did Asha have to do before the stand-in was linked, and what did the screen leak?
4. Kiran's and Mallory's first attempts both ended on the registration form with "Property email is missing". Why, and what made Mallory's second attempt succeed?
5. Why could Kiran not sign in after her address was verified in step 7, and what would happen if she used password recovery?
6. Why does the step 13 hook need `response.parse: true`, and why does it return `{}` instead of an empty body?
7. Why did Ravi's traits keep `ravi@example.com` after he changed his primary address at GitHub?

> [!success]- Answers
> 1. `pkce: auto` reads discovery: Keycloak (and the stand-in) advertise `S256`, so Kratos used PKCE. The `github` entry has no `issuer_url`, so autodiscovery failed (step 12's warning) and Kratos continued without PKCE.
> 2. `keycloak:<Keycloak user UUID>`, the provider ID plus the ID token's `sub`. OIDC Core says only `iss` plus `sub` is a stable identifier; an email can change or be reassigned.
> 3. She signed in with an existing method of the account (Keycloak) in the same login flow. The `1010016` message revealed that `asha@example.com` has an account.
> 4. The provider did not verify the address, so the mapper omitted `email`, which the schema requires, and Kratos asked for it. Mallory then typed `kiran@example.com`; Kratos accepted a user-typed address, unverified, and created the identity with Mallory's GitHub linked.
> 5. The address was already taken by Mallory's identity, so Kratos asked Kiran to prove ownership of that account, which she cannot. Recovery by email would give her Mallory's identity, with Mallory's GitHub still linked: Mallory keeps access.
> 6. With `parse: true` the hook runs before the identity is persisted and its answer can block the registration; without it (and without `can_interrupt`) the hook runs after the identity is stored (`ExecutePostRegistrationPostPersistHook`), so its answer cannot stop anything. With parsing on, Kratos decodes the `200` body as JSON and fails on an empty body.
> 7. The mapper runs only when the identity is created; later logins find the identity by `github-standin:77120455` and do not re-map claims.

## Exercises

1. Write the `kratos.yml` provider entry for a second Keycloak realm `partners` with its own client, and the matching mapper that also rejects addresses outside `partner.example.net`.
2. Draw the sequence diagram of step 6 and mark the exact hop where the squatted address enters the system.
3. Using the step 10 table, write the support runbook for "Kiran cannot sign in because her email is taken": what Ravi checks in the admin API, and what he must not do.
4. List every secret this lab uses, where each lives in production (Kratos config, Keycloak, GitHub), and who may read it.

## What changed in your mental model?

Before: social sign-in is "trust the provider, copy the email". After: each provider contributes one fact you can rely on, its stable subject, and everything else is a claim you decide how far to trust. Verification is per address and per provider, it must be checked at every path where an address can enter, and the account key is `provider:subject`, never an email or a username. The interesting failures are not in the protocol, which Kratos handles correctly, but in the seams: the completion form, the linking screen, the mapper that runs once.

## Can you explain this to a teammate?

A teammate says: "We only copy verified emails from GitHub, so nobody can register with someone else's address." In two minutes, using steps 6, 7 and 13 of the output, explain how Mallory did exactly that, what it cost Kiran, and what one change prevents it.

## Red-team this design

> A team adds "Sign in with GitHub" and "Sign in with Company SSO" to Kratos. Their mapper copies `claims.email` into the traits and marks it verified whenever it is present ("GitHub only gives verified emails anyway"). They key their app's user table by `traits.email`, set `pkce: never` on all providers "because Kratos is a confidential client", leave `ciphers.algorithm` at its default, and let the support team reach Kratos's admin API from their laptops to fix linking problems.

What can go wrong?

> [!success]- Discussion
> - **Unconditional verified mapping:** Kratos's `github` provider passes the primary address with its real `verified` flag, and other providers return unverified addresses too. Marking them all verified lets Mallory register `ravi@example.com` as verified before Ravi does, or poison any flow that trusts verified addresses (invitations, domain-based roles). Map and verify only when `email_verified` is true, and refuse user-typed addresses at social registration (step 13).
> - **App keyed by email:** an address change at the provider or in Kratos splits or merges users in the app. Key by the Kratos identity ID; keep `provider:sub` as the federation key.
> - **`pkce: never`:** the client secret still protects the code exchange, but PKCE also defends against code injection when the secret leaks or a code is replayed into another session. RFC 9700 §2.1.1: "For confidential clients, the use of PKCE [RFC7636] is RECOMMENDED" ([RFC 9700](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1), [[12 - OAuth Attacks and the Security BCP]]).
> - **`noop` cipher:** the `state` carries the PKCE verifier in readable form (moot with `never`, which is its own problem) and the database holds GitHub user tokens in plaintext hex; a backup leak becomes API access to every user's GitHub account within the token's scope.
> - **Admin API on laptops:** the admin API is unauthenticated and can export those tokens, delete identities and attach credentials. Give support a narrow internal tool with its own authentication and audit log ([[10 - Admin APIs and Identity Management]]).

## Common interview and system-design question

*"Add GitHub and a corporate IdP as sign-in options to an existing product with password accounts. How do you avoid account takeover?"* A strong answer keys federated accounts by issuer plus subject and never by email or username; treats the provider's email as a claim whose trust depends on the provider and on `email_verified`; never auto-links by email, and requires proof of the existing account (or an explicit, audited admin action) before linking; checks every path where an address can enter (mapper, completion forms, profile edits), since unverified-address squatting is the classic pre-account-takeover; uses PKCE and an encrypted `state` even as a confidential client; stores upstream tokens only if needed, encrypted; and treats the provider's authentication strength as unknown unless `acr`/`amr` say otherwise. Strong candidates also mention enumeration through linking screens, a support process for "my email is taken", and how renames at the provider must not move accounts. In Kratos terms: `provider:sub` identifiers, a careful Jsonnet mapper, a pre-persist registration web hook, `ciphers.algorithm`, and the linking flow ([[07 - Social Sign-In and Account Linking]], [[09 - Threat Model - OIDC Federation]]).

## What to build next

Do [[Lab 13 - SAML SSO Through Polis]], which adds the third enterprise shape: a SAML identity provider that Kratos reaches through Ory Polis. For the homelab, [[07 - Federating GitHub]] turns step 9 of this lab into the real deployment and lists the decisions (who may register, which mapper, which callback host) that are yours to make.

**Next:** [[Lab 13 - SAML SSO Through Polis]]
