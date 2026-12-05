#iam-ory #protocols #kratos

# Social, enterprise and B2B SSO

> [!abstract] What you will learn
> - The three shapes of single sign-on (SSO): social login, workforce SSO and business-to-business (B2B) customer SSO, and how they differ in who trusts whom.
> - What home-realm discovery (HRD) is: choosing the right identity provider (IdP) from what the user types.
> - Why, with many IdPs, each one may only vouch for its own users, and how to enforce that per connection.
> - How tenant membership should come from the connection the user signed in through, not from what they typed or what any IdP claims.
> - How to build per-customer SSO with Ory Kratos v26.2.0 in open source, run with two customer IdPs and a rogue assertion, and which parts (organizations, SAML in Kratos) are Ory Network or Ory Enterprise License (OEL) only.
> - Where Ory Polis fits for customers that bring SAML.

## The problem

The same words, "sign in with SSO", describe three different systems:

- A consumer app adds **"Sign in with GitHub"** or Google. Anyone with an account there can use it. The app trusts a handful of large providers it did not choose per user.
- A company connects its **own internal apps** to its own IdP. One IdP, one directory, the company decides everything.
- A software-as-a-service (SaaS) vendor sells to companies, and each customer says **"our employees must log in with our IdP"**: Acme uses one, Globex another, and the vendor must route each user to the right one and keep the customers apart.

Each shape has different trust, different failure modes and different Ory building blocks. The third is the hardest, because the app trusts many IdPs that it does not control, any of which might be misconfigured or malicious, and every one of them can sign assertions about any email address.

## Three shapes compared

| | Social login | Workforce SSO | B2B customer SSO |
|---|---|---|---|
| Users | The public | Your employees | Your customers' employees |
| IdPs | A few big providers (GitHub, Google, Apple, Microsoft) | One, yours | One or more per customer |
| Trust agreement (NIST SP 800-63C-4) | Subscriber-driven: the user chooses to use the IdP ([§4.3.2](https://pages.nist.gov/800-63-4/sp800-63c.html#subscriber-driven-trust-agreements)) | Pre-established ([§4.3.1](https://pages.nist.gov/800-63-4/sp800-63c.html#pre-established-trust-agreements)) | Pre-established, one per customer |
| Protocols | OIDC, or OAuth plus a provider API (GitHub) | OIDC, SAML | SAML still common, OIDC |
| Who is "allowed in" | Anyone; your app decides | Everyone in the directory | Only users of that customer, often only some of them |
| Key risks | Account linking by email, unverified emails, provider outages | IdP compromise is total compromise | One customer's IdP asserting another customer's users; tenant mix-ups; offboarding |
| Account lifecycle | JIT at first login | Provisioning from the directory | JIT or SCIM per customer ([[04 - Provisioning Strategies]]) |

NIST describes the RP side of the B2B case as an allowlist: "RPs MAY establish allowlists of IdPs from which the RP will accept authentication and attributes without a runtime decision from the subscriber", and "RP allowlists SHALL uniquely identify IdPs through fully qualified domain names, cryptographic keys, or other identifiers ... An allowlist entry for an IdP SHALL NOT use a wildcard domain identifier" ([§4.6.2.1](https://pages.nist.gov/800-63-4/sp800-63c.html#rp-allowlists-of-idps)). In practice, each customer connection is a configured, named entry with its own issuer, keys and client credentials ([[03 - Trust, Metadata and Keys in Federation]]).

## Home-realm discovery

With more than a couple of IdPs, a wall of "Sign in with …" buttons stops working: Acme's employees should not see Globex's button, and they will not know which one is "theirs". **Home-realm discovery** decides which IdP (the user's "home realm") to send them to. Common inputs:

| Input | Example | Notes |
|---|---|---|
| Email domain typed on an identifier-first page | `asha@acme.example` → Acme's IdP | The most common. The domain must be verified as belonging to that customer ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) |
| Tenant-specific URL | `acme.app.example.com` or `/login/acme` | No typing; the URL itself is the hint |
| An explicit hint from the app | Polis `tenant` plus `product`, or `idp_hint` | The app already knows the customer |
| A remembered choice | A cookie from the last login | Convenient; must not leak which companies a browser has used |

Once the IdP is chosen, pass the typed address along as **`login_hint`** ([OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest): "Hint to the Authorization Server about the login identifier the End-User might use to log in") so the user does not type it twice.

```mermaid
flowchart TB
    U["Login page: enter your email"] --> D{"Email domain has<br/>an SSO connection?"}
    D -->|"acme.example"| A["Redirect to Acme IdP<br/>login_hint=asha@acme.example"]
    D -->|"globex.example"| G["Redirect to Globex IdP"]
    D -->|"no"| P["Show password or passkey,<br/>or social buttons"]
    A --> M["Acme mapper: email must be<br/>in acme.example and verified"]
    G --> N["Globex mapper: email must be<br/>in globex.example and verified"]
    M --> S["Session, tenant=acme"]
    N --> T["Session, tenant=globex"]
```

> [!danger] Discovery is a routing decision, not an authorization decision
> HRD only decides where to send the browser. The trust decision happens when the assertion comes back: which connection was it received on, and is that connection allowed to vouch for this user? An attacker controls what they type; they also control their own IdP, if they are a customer.

## Per-connection trust: an IdP may only vouch for its own users

Every customer IdP can sign an ID token saying `email: bob@globex.example, email_verified: true`. If the app accepts any connection's word for any address, then the least secure customer (or a malicious customer admin) can sign in as users of every other customer. So each connection gets its own rule, enforced where the assertion is turned into an account:

- Accept only addresses in the domains **verified for that customer**.
- Require the IdP to say the address is verified, or do not use it for anything that matters.
- Record the **tenant from the connection**, never from the email or from a claim the IdP could set freely.
- Key the account on the connection plus the IdP's stable subject (`iss` plus `sub`), not on email ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).

## Seeing it: two customers, one rogue assertion

The demo runs Ory Kratos v26.2.0 with two OIDC connections, `acme` and `globex`, each pointing at its own Ory Hydra v26.2.0 acting as that customer's IdP (the toy login app from [[01 - What SSO Really Means]] in front of each). A small table, `realms.json`, maps email domains to connections for home-realm discovery. Each connection has its own Jsonnet mapper that enforces the domain rule and sets `metadata_public.tenant`. Acme's IdP has two users: Asha, and a `rogue` account whose email attribute an Acme administrator has set to `bob@globex.example`.

`realms.json`:

```json
{ "acme.example": "acme", "globex.example": "globex" }
```

`acme.jsonnet` (`globex.jsonnet` is the same with `globex` in place of `acme`):

```jsonnet
// Mapper for the acme connection: this IdP may only vouch for addresses in its own verified domain.
local claims = std.extVar('claims');
local domain = 'acme.example';
local email = std.asciiLower(claims.email);
if !std.endsWith(email, '@' + domain) then
  error 'the acme IdP asserted ' + email + ', outside its domain ' + domain
else if !(std.objectHas(claims, 'email_verified') && claims.email_verified) then
  error 'the acme IdP did not verify ' + email
else {
  identity: {
    traits: { email: email },
    verified_addresses: [{ via: 'email', value: email }],
    metadata_public: { tenant: 'acme' },
  },
}
```

`kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: https://auth.example.com:20110/
    host: 127.0.0.1
    port: 20110
    tls:
      cert: { path: cert.pem }
      key: { path: key.pem }
  admin:
    host: 127.0.0.1
    port: 20111
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: https://app.example.com:20113/
  flows:
    login:
      ui_url: https://app.example.com:20113/login
    registration:
      ui_url: https://app.example.com:20113/registration
      after:
        oidc:
          hooks:
            - hook: session
    error:
      ui_url: https://app.example.com:20113/error
  methods:
    password:
      enabled: true
    oidc:
      enabled: true
      config:
        providers:
          - id: acme
            provider: generic
            label: Acme (SSO)
            client_id: kratos
            client_secret: kratos-secret
            issuer_url: https://127.0.0.1:20120/
            mapper_url: file://./acme.jsonnet
            scope: [openid, email]
          - id: globex
            provider: generic
            label: Globex (SSO)
            client_id: kratos
            client_secret: kratos-secret
            issuer_url: https://127.0.0.1:20125/
            mapper_url: file://./globex.jsonnet
            scope: [openid, email]
secrets:
  cookie: [local-demo-cookie-secret-not-for-production]
  cipher: [32-char-local-demo-cipher-secret]
log:
  level: warning
```

`run.sh`:

```bash
#!/usr/bin/env bash
# Enterprise SSO for two customer companies: home-realm discovery, per-organization IdPs, domain-bound mappers.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:app.example.com,IP:127.0.0.1"
: > server.log
for t in acme:20120 globex:20125; do
  name=${t%%:*}; port=${t##*:}
  HYDRA_LOG=hydra-$name.log HYDRA_ADMIN=http://127.0.0.1:$((port+1)) hydra_up hydra-$name.yml
  HYDRA_ADMIN=http://127.0.0.1:$((port+1)) hydra_client '{"client_id":"kratos","client_secret":"kratos-secret",
    "redirect_uris":["https://auth.example.com:20110/self-service/methods/oidc/callback/'$name'"],
    "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email"}'
  start server.log $FEDKIT login -name $name-idp -listen 127.0.0.1:$((port+2)) -hydra-admin http://127.0.0.1:$((port+1)) \
    -users users-$name.json -cert cert.pem -key key.pem
  wait_url https://127.0.0.1:$((port+2))/login
done
kratos_up kratos.yml
logs 0.1 > /dev/null
KR=https://auth.example.com:20110
STOP_AT=https://app.example.com:20113
flowjson() { curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" "$KR/self-service/$1/flows?id=$2"; }
hrd() { # home-realm discovery: email domain -> provider id, or empty
  python3 -c 'import sys,json; print(json.load(open("realms.json")).get(sys.argv[1].rsplit("@",1)[-1].lower(),""))' "$1"
}
sso_login() { # sso_login <email typed on the login page> <IdP username> <IdP password>
  : > "$JAR"
  local provider; provider=$(hrd "$1")
  echo "  home-realm discovery: $1 -> ${provider:-no SSO connection, show the password form}"
  [ -z "$provider" ] && return
  visit GET "$KR/self-service/login/browser"
  local flow; flow=$(qparam "$LAST_URL" flow)
  local csrf; csrf=$(flowjson login "$flow" | python3 -c 'import sys,json; print([n["attributes"]["value"] for n in json.load(sys.stdin)["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0])')
  local idp; [ "$provider" = acme ] && idp=20122 || idp=20127
  visit POST "$KR/self-service/login?flow=$flow" --data-urlencode "csrf_token=$csrf" -d method=oidc -d "provider=$provider" \
    --data-urlencode "upstream_parameters.login_hint=$1"
  visit POST https://127.0.0.1:$idp/login --data-urlencode "challenge=$(qparam "$LAST_URL" login_challenge)" -d "username=$2" -d "password=$3" -d remember=false
  logs
  if grep -q '/error?id=' <<< "$LAST_URL"; then
    curl -s --cacert cert.pem --connect-to ::127.0.0.1: "$KR/self-service/errors?id=$(qparam "$LAST_URL" id)" | python3 -c '
import sys,json; e=json.load(sys.stdin)["error"]; print("  Kratos error:", e.get("code"), e.get("status"), "-", (e.get("reason") or e.get("message")).splitlines()[0][:150])'
  fi
  curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" "$KR/sessions/whoami" | python3 -c '
import sys,json; d=json.load(sys.stdin)
if "identity" in d: i=d["identity"]; print("  Kratos session: yes,", i["traits"]["email"], "tenant", (i.get("metadata_public") or {}).get("tenant"), "via", [(m["method"], m.get("provider")) for m in d["authentication_methods"]])
else: print("  Kratos session: none")'
}
echo "Kratos: $("$KRATOS" version | grep -i '^Version' | tr -s '\t ' ' ') (built from the v26.2.0 tag); Hydra: $("$HYDRA" version | head -1 | tr -s ' ')"
step "1. Asha types asha@acme.example"; sso_login asha@acme.example asha asha-pw
step "2. Bob types bob@globex.example"; sso_login bob@globex.example bob bob-pw
step "3. A rogue account at Acme's IdP asserts bob@globex.example"; sso_login rogue@acme.example rogue rogue-pw
step "4. Someone types ravi@example.com"; sso_login ravi@example.com - -
step "Identities"
curl -s http://127.0.0.1:20111/admin/identities | python3 -c '
import sys,json
for i in sorted(json.load(sys.stdin), key=lambda i: i["traits"]["email"]): print("  ", i["traits"]["email"], "tenant", (i.get("metadata_public") or {}).get("tenant"), "verified", [a["verified"] for a in i["verifiable_addresses"]])'
```

Output (Ory Kratos built from the v26.2.0 tag with `-tags sqlite`, which reports its version as `master`, and Ory Hydra v26.2.0; captured 2026-11-29):

```text
Kratos: Version: master (built from the v26.2.0 tag); Hydra: Version: v26.2.0

# 1. Asha types asha@acme.example
  home-realm discovery: asha@acme.example -> acme
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=3083e686-bdfe-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=3083e686-bdfe-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=S9IFTM3jOwsdIB...&code_challenge_method=S256&login_hint=asha%40acme.example&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a103083e686bd... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=nIzl9xKXu9ck19... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="nIzl9xKXu9ck19...==">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=S9IFTM3jOwsdIB...&code_challenge_method=S256&login_hint=asha%40acme.example&login_verifier=gDjjA5NBzpVGiB...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a103083e686bd... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=eUEUNblSutmQLR... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=S9IFTM3jOwsdIB...&code_challenge_method=S256&consent_verifier=3oxhRe-Q2O968v...&login_hint=asha%40acme.example&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a103083e686bd... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_7Q14hSh...&scope=openid+email&state=0a103083e686bd... -> 303
  GET  https://app.example.com:20113/ (not followed)
  | [acme-idp] login request: client=kratos skip=false subject="" prompt="" max_age="" acr_values=[]
  | [acme-idp]   login_hint=asha@acme.example (the form can pre-fill the username)
  | [acme-idp]   no usable login session: showing the password form
  | [acme-idp]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=false remember_for=0
  | [acme-idp] consent request: client=kratos subject=asha scope=openid email: first-party client, granting
  Kratos session: yes, asha@acme.example tenant acme via [('oidc', 'acme')]

# 2. Bob types bob@globex.example
  home-realm discovery: bob@globex.example -> globex
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=9b281e39-3c89-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=9b281e39-3c89-... -> 303
  GET  https://127.0.0.1:20125/oauth2/auth?client_id=kratos&code_challenge=mMeZa1Q5UYE9Ov...&code_challenge_method=S256&login_hint=bob%40globex.e...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a109b281e393c... -> 302
  GET  https://127.0.0.1:20127/login?login_challenge=HjTEJB9vPWLJxo... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="HjTEJB9vPWLJxo...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20127/login -> 303
  GET  https://127.0.0.1:20125/oauth2/auth?client_id=kratos&code_challenge=mMeZa1Q5UYE9Ov...&code_challenge_method=S256&login_hint=bob%40globex.e...&login_verifier=dmr7vadpdnr07s...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a109b281e393c... -> 302
  GET  https://127.0.0.1:20127/consent?consent_challenge=0a9WEN7Ju5JUxN... -> 302
  GET  https://127.0.0.1:20125/oauth2/auth?client_id=kratos&code_challenge=mMeZa1Q5UYE9Ov...&code_challenge_method=S256&consent_verifier=01pYenQOawPRfW...&login_hint=bob%40globex.e...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a109b281e393c... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/globex?code=ory_ac_qHOeKzs...&scope=openid+email&state=0a109b281e393c... -> 303
  GET  https://app.example.com:20113/ (not followed)
  | [globex-idp] login request: client=kratos skip=false subject="" prompt="" max_age="" acr_values=[]
  | [globex-idp]   login_hint=bob@globex.example (the form can pre-fill the username)
  | [globex-idp]   no usable login session: showing the password form
  | [globex-idp]   bob authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=false remember_for=0
  | [globex-idp] consent request: client=kratos subject=bob scope=openid email: first-party client, granting
  Kratos session: yes, bob@globex.example tenant globex via [('oidc', 'globex')]

# 3. A rogue account at Acme's IdP asserts bob@globex.example
  home-realm discovery: rogue@acme.example -> acme
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=86e8c16d-e8f2-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=86e8c16d-e8f2-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XO5AV7cke-8ZiY...&code_challenge_method=S256&login_hint=rogue%40acme.e...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a1086e8c16de8... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=mADpRxUAeKJIdx... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="mADpRxUAeKJIdx...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XO5AV7cke-8ZiY...&code_challenge_method=S256&login_hint=rogue%40acme.e...&login_verifier=hP5xvmNTEcqsOU...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a1086e8c16de8... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=LxWFR95jb_-euG... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XO5AV7cke-8ZiY...&code_challenge_method=S256&consent_verifier=OMtJgWo5Pmoius...&login_hint=rogue%40acme.e...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a1086e8c16de8... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_32fOrRD...&scope=openid+email&state=0a1086e8c16de8... -> 303
  GET  https://app.example.com:20113/error?id=b52296b7-26d9-... (not followed)
  | [acme-idp] login request: client=kratos skip=false subject="" prompt="" max_age="" acr_values=[]
  | [acme-idp]   login_hint=rogue@acme.example (the form can pre-fill the username)
  | [acme-idp]   no usable login session: showing the password form
  | [acme-idp]   rogue authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=false remember_for=0
  | [acme-idp] consent request: client=kratos subject=rogue scope=openid email: first-party client, granting
  Kratos error: 500 Internal Server Error - jsonnetsecure: ERROR: RUNTIME ERROR: the acme IdP asserted bob@globex.example, outside its domain acme.example
  Kratos session: none

# 4. Someone types ravi@example.com
  home-realm discovery: ravi@example.com -> no SSO connection, show the password form

# Identities
   asha@acme.example tenant acme verified [True]
   bob@globex.example tenant globex verified [True]
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run gave the same results apart from challenges and identifiers.

### Reading the output

**Step 1: discovery and `login_hint`.** The domain `acme.example` selected the `acme` connection. Kratos started the OIDC login and forwarded `login_hint=asha@acme.example` (sent as `upstream_parameters.login_hint`), which Acme's login app received and could use to pre-fill the form. After the password, the Acme mapper accepted the verified address and Kratos created the identity with `tenant acme`; the session shows it came through `('oidc', 'acme')`.

**Step 2: a second customer.** Same flow through the `globex` connection, `tenant globex`. Two customers, two IdPs, one Kratos.

**Step 3: the rogue assertion.** `rogue@acme.example` was routed to Acme, authenticated there, and Acme's IdP returned an ID token claiming `bob@globex.example`, verified. The Acme mapper refused it: `the acme IdP asserted bob@globex.example, outside its domain acme.example`. No session, no identity. Without that check, Kratos would have accepted Acme's word for a Globex address, and what followed would depend on the linking rules from [[04 - JIT Provisioning, Account Linking and Domain Claiming]]. Note also that HRD played no part in the defence: the attacker typed an Acme address and was legitimately routed to Acme.

**The error surfaces as `500 Internal Server Error`** with the Jsonnet message. That is safe but unfriendly; in production the error UI should map it to "your organisation's sign-in is not allowed to use this address" and alert the operator, because a customer IdP sending foreign addresses is a security event.

**Step 4: no connection.** `example.com` has no SSO connection, so the login page falls back to other methods.

**The identity list** shows exactly two identities, each with a verified address and a tenant set by its connection.

## How it looks in Ory

### Kratos (open source)

| Need | v26.2.0 open source | Notes |
|---|---|---|
| One connection per customer IdP | One entry per customer in `selfservice.methods.oidc.config.providers`, `provider: generic` | Connections are configuration, not data: adding a customer means a configuration change |
| Per-connection trust rules | One Jsonnet mapper per provider (`mapper_url`) | Errors in the mapper end the flow (as a 500 in the demo) |
| Tenant | `metadata_public` set by the mapper | Your apps read it from the session |
| `login_hint` and friends | `upstream_parameters` on the login or registration submission | Only `login_hint`, `hd`, `prompt`, `auth_type` and `acr_values` are forwarded (`UpstreamParameters` in `selfservice/strategy/oidc/provider.go`) |
| Identifier-first login page | `selfservice.flows.login.style: identifier_first` | Marked "(experimental!)" in the configuration schema |
| HRD by email domain | Not built in | The demo does it in the login UI with a lookup table |
| Organizations (connections as data, bound to domains) | `organization_id` on a provider: "Only effective in the Ory Network." | Ory Network or OEL. The `b2b_sso` / `organization` hook appears in the configuration schema but has no implementation in the open source Go code |
| SAML connections in Kratos | The open source tree has only the API types for a `saml` method, no strategy | Ory Network or OEL; in open source, put Polis in front |

Social providers are built in: the configuration schema lists `github`, `github-app`, `gitlab`, `google`, `microsoft`, `apple`, `discord`, `slack`, `facebook`, `linkedin`, `x` and others, plus `generic` for any OIDC provider. GitHub is not an OIDC provider; Kratos's `github` provider calls GitHub's API, uses the numeric user ID as the subject, and reads the email from `/user/emails` only when the `user:email` scope is granted (`provider_github.go`). See [[07 - Social Sign-In and Account Linking]] and [[07 - Federating GitHub]].

### Polis

Ory Polis (formerly BoxyHQ Jackson, Apache-2.0) "bridges or proxies a SAML login flow to OAuth 2.0 or OpenID Connect" and adds SCIM directory sync. To Kratos or your app it looks like one OAuth/OIDC provider; behind it sit many customer connections. In v26.2.0 it selects the connection from `tenant` and `product` (as parameters or encoded in the client ID) or from `idp_hint`, and if a tenant has several connections it shows an IdP selection page (`npm/src/controller/oauth.ts`, `sso-handler.ts` `resolveConnection`). Polis does not by itself stop a customer's IdP from asserting another customer's addresses: the domain rule still belongs in the mapper or app that consumes Polis. Details: [[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]], [[05 - Enterprise SSO with SAML and OIDC]].

## In the homelab

The capstone's requirements include GitHub sign-in through Kratos (social shape, subscriber-driven trust), and one of its options puts Hydra in front of Grafana and Airflow (workforce shape, [[09 - Grafana and Airflow via OIDC]]). The homelab has no B2B tenant unless you choose to build the optional extension ([[14 - Extending to Multi-Tenant B2B]], decision D7 in [[01 - Capstone Requirements and Inventory]]), so otherwise this chapter's pattern stays in the demo. The GitHub decisions that carry over: key accounts on GitHub's numeric ID, not the email; decide whether an unverified GitHub email may be used at all; and decide whether anyone with a GitHub account may register, or only an allowlist of GitHub users or organisations. Those are your choices for the capstone (who may register is decision D2 in [[01 - Capstone Requirements and Inventory]]), with the trade-offs in [[04 - JIT Provisioning, Account Linking and Domain Claiming]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| A customer's users can sign in as another customer's users | No per-connection domain rule; any IdP's email claim is trusted |
| User lands in the wrong tenant | Tenant derived from the email domain or a free-form claim, not from the connection |
| Users see a list of every customer's IdP | No home-realm discovery; customers' names leak to each other |
| Two accounts for the same person after a customer switches IdP | Accounts keyed on (`iss`, `sub`) with no migration plan; plan re-linking when a customer changes IdP |
| A leaver at a customer can still use the app | JIT only; no SCIM or session revocation when the customer disables the user ([[06 - Offboarding Done Completely]]) |
| Social login creates a second account for an existing user | Different subject from the provider, linking disabled or blocked by an unverified email |
| Login with a typed `login_hint` shows the wrong account at the IdP | The IdP has an existing session for another user; consider `prompt=select_account` or `prompt=login` |
| Mapper error shows as a blank 500 page | No error UI mapping for mapper failures |

## Debugging

- **Log the connection ID, `iss`, `sub`, email and `email_verified` for every federated login** (without tokens). Most B2B incidents are explained by "which connection did this come through?".
- **Test every mapper with hostile claims**: foreign domains, uppercase, missing `email_verified`, `email_verified` as a string. The demo's third step is a template.
- **For HRD, test unknown domains, subdomains and look-alike domains** (`acme.example.evil.example`).
- **In Kratos, check `authentication_methods[].provider`** in `whoami` to see which connection a session used.

## When to use which

| Situation | Choice |
|---|---|
| Consumer app, fast sign-up | Social login with built-in Kratos providers, plus a non-social fallback |
| Internal apps of one company | Workforce SSO: one IdP, Hydra in front of the apps |
| SaaS with a few enterprise customers on OIDC | One Kratos `generic` provider per customer, domain-bound mappers, HRD in the login UI |
| Many enterprise customers, SAML, self-service onboarding | Polis in front (open source) or Kratos organizations (Ory Network or OEL) |
| Customers require automatic deprovisioning | Add SCIM directory sync ([[02 - Polis Directory Sync]]) |

## Key takeaways

- Social, workforce and B2B SSO differ in who chose the IdP and how much the app can trust it.
- Home-realm discovery routes the user to an IdP; it is not a security control.
- In B2B, each connection may only vouch for its own verified domains, and tenant membership comes from the connection, not the email.
- In the demo, a rogue account at one customer's IdP asserting another customer's verified address was stopped only by the per-connection mapper.
- Kratos open source can do per-customer OIDC with one provider and one mapper per customer; organizations and SAML in Kratos are Ory Network or OEL, and Polis covers SAML in open source.
- Pass `login_hint` upstream so users type their address once; Kratos forwards only a short allowlist of parameters.

## Common misconceptions

- **"`email_verified: true` from any IdP proves the email."** It proves only that this IdP says so; a customer IdP can say it about any address.
- **"The email domain tells us the tenant."** It tells HRD where to route; the tenant must come from the connection that authenticated the user.
- **"Enterprise SSO means SAML."** Many enterprise IdPs speak OIDC too; SAML is common, not required.
- **"SSO handles offboarding."** It blocks new logins at the customer's IdP; existing sessions and tokens at your app remain until revoked or expired.
- **"Social login is safe because the big providers are secure."** The provider may be; your linking, email verification and account keying rules decide whether it is safe for you.

## Self-check questions

1. What is the difference between a subscriber-driven and a pre-established trust agreement, and which SSO shapes use which?
2. Why is home-realm discovery not a security control?
3. In step 3, what would have happened to Globex's data without the Acme mapper's domain check, and why did HRD not help?
4. Where should the tenant ID come from, and why not from the email domain?
5. Which `upstream_parameters` does Kratos v26.2.0 forward, and why does it restrict them?
6. Which B2B features are Ory Network or OEL only, and what is the open source alternative for SAML customers?

> [!success]- Answers
> 1. Subscriber-driven: the user chooses to use an IdP with no prior agreement (social login). Pre-established: the parties agree beforehand (workforce and B2B connections).
> 2. It only decides where to send the browser, from input the user controls. Trust is decided when the assertion returns, per connection.
> 3. Acme's IdP would have vouched for a Globex address and Kratos would have accepted it, so a person controlled by Acme could have reached Bob's account or a new account in Bob's name, depending on linking rules. HRD routed the attacker correctly to Acme, because they typed an Acme address; the attack was in the assertion, not the routing.
> 4. From the connection that authenticated the user, set by that connection's mapper. The email domain is input the user, or an IdP, can choose.
> 5. `login_hint`, `hd`, `prompt`, `auth_type` and `acr_values`. Restricting them stops an attacker or a client from injecting arbitrary parameters into the upstream authorization request.
> 6. Organizations (`organization_id` on providers, whose schema description says it is only effective in the Ory Network) and SAML in Kratos. Polis, open source, bridges SAML to OIDC.

## Exercises

1. Remove the domain check from `acme.jsonnet`, rerun, and describe exactly what happens in step 3 with and without Bob's identity already existing.
2. Add a third customer whose IdP returns `email_verified` as the string `"true"`. Make the mapper handle it safely.
3. Move the tenant out of `metadata_public` and into the identity's traits. What can the user now change, and why is that a problem?
4. Put Ory Polis in front of one connection and keep the domain rule in the Kratos mapper ([[Lab 13 - SAML SSO Through Polis]]).

## What changed in your mental model?

Before: SSO is "add a login button for an IdP". After: SSO comes in three shapes with different trust, and in the B2B shape every IdP is a semi-trusted party whose assertions must be fenced to its own users. Routing (HRD), authentication (the customer IdP) and authorization (the connection's rules and the tenant) are three separate decisions.

## Can you explain this to a teammate?

Explain in two minutes, with step 3 of the demo, why "we trust the customer's IdP" is not the same as "we trust whatever the customer's IdP says", and where the domain check belongs. Use *home-realm discovery*, *connection*, *mapper* and *tenant*.

## Red-team this design

> A SaaS product supports enterprise SSO. The login page asks for an email and routes by domain. All customer IdPs are configured as OIDC providers in one identity service, which links any incoming login to an existing account with the same verified email. The tenant is taken from the `org` claim in the customer's ID token. Customers can add their own email domains in the admin console, effective immediately.

What can go wrong?

> [!success]- Discussion
> - **Any customer IdP can assert any address**, and linking by verified email hands over existing accounts in other tenants. Bind each connection to its verified domains; key accounts on the connection plus `sub`.
> - **Tenant from the `org` claim**: a customer IdP can put another customer's org there. Set the tenant from the connection.
> - **Self-service domains without verification**: a customer adds `globex.example` and HRD now routes Globex's employees to the attacker's IdP. Require DNS or email verification of domain ownership ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).
> - **No monitoring** of foreign-domain assertions means a hostile customer can probe freely.
> - **Offboarding** is not mentioned: JIT accounts stay active after the customer disables the user unless there is SCIM or session revocation.

## Common interview and system-design question

*"How would you add enterprise SSO to a multi-tenant SaaS product?"* A strong answer covers identifier-first login with home-realm discovery, one connection per customer (OIDC and SAML, possibly through a broker such as Polis), verified domain claims per customer, mapping rules that bind each connection to its domains, accounts keyed on issuer plus subject, tenant derived from the connection, JIT or SCIM provisioning, offboarding and session revocation, and per-customer settings such as enforced SSO and allowed login methods. Strong candidates mention the cross-tenant assertion attack and how they would detect it.

## What to build next

Do exercise 1, then the SAML path with [[Lab 13 - SAML SSO Through Polis]]. Federation is built on OAuth and OIDC; the next sub-module starts with OAuth itself.

**Next:** [[01 - The Problem OAuth Solves]]
