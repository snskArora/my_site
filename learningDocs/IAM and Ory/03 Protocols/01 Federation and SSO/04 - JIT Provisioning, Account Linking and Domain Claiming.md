#iam-ory #protocols #kratos

# JIT provisioning, account linking and domain claiming

> [!abstract] What you will learn
> - What a relying party (RP) must decide on a user's first federated login: create an account, link to an existing one, or refuse.
> - The three provisioning models (just-in-time, pre-provisioning, ephemeral) and what each costs later.
> - Why the stable key for a federated user is issuer plus subject, never an email address.
> - Account resolution versus account linking, and why an unverified email must never link accounts, with the takeover it prevents.
> - Domain claiming: how an organisation proves it owns a domain so its identity provider (IdP) becomes authoritative for it.
> - How Ory Kratos v26.2.0 does all of this, run for real against Hydra playing a company IdP, including a setting that is accepted in open source but has no effect.

## The problem

An ID token arrives: issuer `https://idp.acme.example/`, subject `248289761001`, email `ravi@example.com`, `email_verified: true`. The signature checks out and you trust the issuer ([[03 - Trust, Metadata and Keys in Federation]]). Now what? Your database has users, not ID tokens. You must map this login to a local account, and the way you do it decides whether:

- a new employee can log in on day one, or waits for a ticket;
- Ravi, who signed up with a password last year, ends up with two accounts, or one;
- Mallory, who created an account at some IdP with Ravi's email address, ends up inside Ravi's account.

The third outcome is a real, recurring class of account-takeover bug. It happens when an RP links accounts by email and trusts an email that nobody verified, or that an IdP had no authority to vouch for.

## Provisioning models

NIST SP 800-63C names the local record the **RP subscriber account** and says it "SHALL be provisioned at the RP prior to the establishment of an authenticated session at the RP", and describes three models for doing it (other models are allowed but out of its scope, [SP 800-63C-4 §4.6.3](https://pages.nist.gov/800-63-4/sp800-63c.html#provisioning)):

| Model | When the account appears | Good for | Costs |
|---|---|---|---|
| **Just-in-time (JIT)** | "the first time that the RP receives an assertion with an unknown federated identifier" | Social login, workforce apps where the IdP already decides who may use the app | The RP "SHALL be responsible for managing any cached attributes"; accounts of leavers linger unless someone tells the RP |
| **Pre-provisioning** | Before the first login, pushed by the IdP or pulled by the RP, usually through a provisioning API such as SCIM | Enterprise apps that must know users, groups and licences in advance | Infrastructure on both sides; the two sets of accounts must be kept in sync |
| **Ephemeral** | For the duration of one session only; nothing kept afterwards | RPs that take every access decision from the assertion | No local history, no local preferences |

NIST notes that JIT "is the most common form of provisioning in federation systems, as it requires the least coordination between the RP and IdP". Its weak point is the other end of the lifecycle: the RP learns that a user exists when they first log in, but nothing tells it when they leave. NIST suggests time-based cleanup for exactly this case, for example marking accounts for termination "that have not been accessed after a period of time that is tailored to the usage patterns of the application" ([§4.6.7](https://pages.nist.gov/800-63-4/sp800-63c.html#stale-account)). Pre-provisioning and deprovisioning with SCIM are covered in [[04 - Provisioning Strategies]].

## The key: issuer plus subject

OpenID Connect Core is explicit: "The sub (subject) and iss (issuer) Claims from the ID Token, used together, are the only Claims that an RP can rely upon as a stable identifier for the End-User". It also warns about email: "an Issuer MAY re-use an email Claim Value across different End-Users at different points in time, and the claimed email address for a given End-User MAY change over time" ([OIDC Core §5.7](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)).

NIST calls the pair a **federated identifier** and gives the reason it must be a pair: "different IdPs manage their subject identifiers independently, and could, therefore, potentially collide ... it is imperative that an RP never process the subject identifier without accounting for the IdP that issued the subject identifier" ([§3.4](https://pages.nist.gov/800-63-4/sp800-63c.html#federated-identifier)).

So the account table needs a separate table of linked identities, keyed by `(issuer, subject)`, each pointing at one local account. The email is an attribute you may display, use to contact the user, or use once for account resolution, but never as the join key between a login and an account.

## Resolution and linking

Two different operations get called "linking":

**Account resolution** happens when the RP already has a record (an imported user, a pre-provisioned employee) that is not yet tied to any federated identifier, and must decide which record an incoming login belongs to. NIST requires that "the attributes requested from the IdP are sufficient to uniquely resolve the subscriber" and that the RP "does not associate an RP subscriber account's information with a federated identifier that does not belong to the subscriber" ([§3.8.2](https://pages.nist.gov/800-63-4/sp800-63c.html#account-resolution)). Resolution is safe only when the matching attribute is one the IdP is authoritative for, agreed in the trust agreement: an employee number from the company's own IdP, for example.

**Account linking** attaches a second federated identifier (or a second credential) to an account that already has a way to log in. NIST: "the RP SHALL require an authenticated session with the subscriber account for all linking functions. This authenticated session SHOULD require authentication using one existing federated identifier before linking the new federated identifier" ([§3.8.1](https://pages.nist.gov/800-63-4/sp800-63c.html#account-linking)). In plain words: the user proves they own the existing account first, then adds the new login to it. The RP must also tell the user: it "SHALL provide a notice to the subscriber when ... A new federated identifier is added to an existing RP subscriber account" ([§3.8](https://pages.nist.gov/800-63-4/sp800-63c.html#rp-account)).

### Why an unverified email must never link

Here is the takeover that "link by email" invites:

```mermaid
sequenceDiagram
    autonumber
    actor M as Mallory
    participant I as Some IdP
    participant R as RP (links by email)
    Note over R: Ravi has an account here with ravi@example.com and a password
    M->>I: Create an account with email ravi@example.com (never verified)
    M->>R: Sign in with that IdP
    R->>I: Authorization code flow
    I-->>R: ID token: sub=mallory-123, email=ravi@example.com
    Note over R: "Same email, so same person": links mallory-123 to Ravi's account
    R-->>M: Session as Ravi
```

Three separate things can make the email untrustworthy:

1. **The IdP did not verify it.** OIDC defines `email_verified: true` as meaning "the OP took affirmative steps to ensure that this e-mail address was controlled by the End-User at the time the verification was performed" ([OIDC Core §5.1](https://openid.net/specs/openid-connect-core-1_0.html#StandardClaims)). `false` or a missing claim means it did not.
2. **The IdP verified it once, long ago.** "At the time the verification was performed" is doing work in that sentence. Mailboxes are deleted and addresses reassigned.
3. **The IdP is not entitled to speak for that domain.** A company IdP, or a multi-tenant IdP where tenant administrators set users' email addresses, can assert `email_verified: true` for an address in someone else's domain. The claim is "verified" by the wrong party.

The safe rule follows from NIST's §3.8.1: never link automatically on any attribute. When an incoming login collides with an existing account, ask the user to log in to the existing account first, then link. Automatic linking is acceptable only for an IdP that is authoritative for the domain of the address, which is what domain claiming establishes.

## Domain claiming

**Domain claiming** (also called domain verification) is how a multi-tenant service decides which IdP may speak for which email domain. A customer organisation proves that it controls `acme.example`, typically by publishing a value the service gives it in a DNS TXT record, and the service records "the Acme organisation owns `acme.example`". From then on, the service can:

- send anyone who types `@acme.example` to Acme's IdP ([[07 - Social, Enterprise and B2B SSO]] calls this home-realm discovery);
- refuse password sign-ups and logins from other IdPs for `@acme.example` addresses;
- trust Acme's IdP for `@acme.example` addresses only, so it cannot assert `@globex.example`.

There is no IETF or OpenID standard for domain claiming. It is product behaviour, and each product defines its own challenge format and rules. The security requirement underneath is the trust agreement's "population of subscriber accounts for which the IdP can create assertions" ([SP 800-63C-4 §4.3.1](https://pages.nist.gov/800-63-4/sp800-63c.html#pre-established-trust-agreements)).

## Seeing it: JIT and linking in Kratos

The demo runs Ory Kratos v26.2.0 as the RP on `https://auth.example.com:20110/` and Ory Hydra v26.2.0 as an upstream company IdP ("Acme IdP") on `https://127.0.0.1:20120/`, with the login app from the federation toolkit as Hydra's login UI. Kratos uses a `generic` OIDC provider with the ID `acme`. The upstream IdP has three users:

| Upstream user | `email` claim | `email_verified` |
|---|---|---|
| `asha` | `asha@example.com` | `true` |
| `ravi` | `ravi@example.com` | `true` |
| `mallory` | `asha@example.com` | `false` |

Ravi also has a local password account in Kratos, created through the admin API before the run. The browser is `curl` with one cookie jar (the toolkit's `visit`), and the script stops at Kratos's UI URLs and reads the flow as JSON instead of rendering a page.

> [!info] Why the upstream IdP is on 127.0.0.1
> Kratos is a real server and resolves hostnames through real DNS, so it cannot reach an invented `idp.acme.example`. The upstream issuer is therefore `https://127.0.0.1:20120/`, with that IP address in the demo certificate. Kratos trusts the throwaway CA through the `SSL_CERT_FILE` environment variable, which Go honours.

The identity schema makes the email trait the password identifier and a verifiable address:

```json
{
  "$id": "https://example.com/identity.schema.json",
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
          "ory.sh/kratos": {
            "credentials": { "password": { "identifier": true } },
            "verification": { "via": "email" }
          }
        }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

The Jsonnet mapper turns upstream claims into identity traits, and marks the address verified only when the IdP says so (`identity.verified_addresses` is the key Kratos reads, `VerifiedAddressesKey` in `selfservice/strategy/oidc/strategy_registration.go`):

```jsonnet
// Map the upstream IdP's ID token claims to a Kratos identity.
local claims = std.extVar('claims');
{
  identity: {
    traits: { email: claims.email },
    // Mark the address verified only when the IdP says it verified it.
    verified_addresses: if std.objectHas(claims, 'email_verified') && claims.email_verified
      then [{ via: 'email', value: claims.email }] else [],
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
    settings:
      ui_url: https://app.example.com:20113/settings
  methods:
    password:
      enabled: true
    oidc:
      enabled: true
      config:
        providers:
          - id: acme
            provider: generic
            label: Acme IdP
            client_id: kratos
            client_secret: kratos-secret
            issuer_url: https://127.0.0.1:20120/
            mapper_url: file://./acme.jsonnet
            scope: [openid, email]
secrets:
  cookie: [local-demo-cookie-secret-not-for-production]
  cipher: [32-char-local-demo-cipher-secret]
log:
  level: warning
```

`linking-automatic.yml`, used in step 5 as an extra configuration file:

```yaml
# Same provider, with account_linking_mode set to automatic (documented as Ory Network only).
selfservice:
  methods:
    oidc:
      config:
        providers:
          - id: acme
            provider: generic
            label: Acme IdP
            client_id: kratos
            client_secret: kratos-secret
            issuer_url: https://127.0.0.1:20120/
            mapper_url: file://./acme.jsonnet
            scope: [openid, email]
            account_linking_mode: automatic
```

`run.sh`:

```bash
#!/usr/bin/env bash
# Just-in-time provisioning and account linking in Kratos, with Hydra playing an upstream company IdP.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:app.example.com,IP:127.0.0.1"
: > server.log
HYDRA_ADMIN=http://127.0.0.1:20121 hydra_up hydra.yml
HYDRA_ADMIN=http://127.0.0.1:20121 hydra_client '{"client_id":"kratos","client_secret":"kratos-secret",
  "redirect_uris":["https://auth.example.com:20110/self-service/methods/oidc/callback/acme"],
  "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email"}'
start server.log $FEDKIT login -name acme-login -listen 127.0.0.1:20122 -hydra-admin http://127.0.0.1:20121 -users users.json -cert cert.pem -key key.pem
wait_url https://127.0.0.1:20122/login
KR=https://auth.example.com:20110
STOP_AT=https://app.example.com:20113

boot_kratos() {
  for p in $(jobs -p); do :; done
  [ -n "${KPID:-}" ] && { kill "$KPID"; wait "$KPID" 2>/dev/null; }
  SSL_CERT_FILE=$PWD/cert.pem "$KRATOS" serve --sqa-opt-out "$@" >> kratos.log 2>&1 &
  KPID=$!; PIDS+=($KPID)
  wait_url http://127.0.0.1:20111/health/ready
}
flowjson() { curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" "$KR/self-service/$1/flows?id=$2"; }
idp_login() { # idp_login <upstream user> <password>: sign in at Kratos with the acme provider
  : > "$JAR"
  visit GET "$KR/self-service/login/browser"
  local flow; flow=$(qparam "$LAST_URL" flow)
  local csrf; csrf=$(flowjson login "$flow" | python3 -c 'import sys,json; print([n["attributes"]["value"] for n in json.load(sys.stdin)["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0])')
  visit POST "$KR/self-service/login?flow=$flow" --data-urlencode "csrf_token=$csrf" -d method=oidc -d provider=acme
  local ch; ch=$(qparam "$LAST_URL" login_challenge)
  visit POST https://127.0.0.1:20122/login --data-urlencode "challenge=$ch" -d "username=$1" -d "password=$2" -d remember=false
}
whoami() {
  curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" "$KR/sessions/whoami" | python3 -c '
import sys,json; d=json.load(sys.stdin)
if "identity" in d: print("  Kratos session: yes, identity", d["identity"]["id"][:8], "email", d["identity"]["traits"]["email"], "methods", [m["method"] for m in d["authentication_methods"]])
else: print("  Kratos session: none")'
}
identities() {
  curl -s http://127.0.0.1:20111/admin/identities?page_size=50 | python3 -c '
import sys,json
for i in sorted(json.load(sys.stdin), key=lambda i: i["traits"]["email"]):
    full=json.load(__import__("urllib.request").request.urlopen("http://127.0.0.1:20111/admin/identities/%s?include_credential=oidc&include_credential=password" % i["id"]))
    creds={k:v.get("identifiers") for k,v in full.get("credentials",{}).items()}
    va=[(a["value"],a["verified"]) for a in full["verifiable_addresses"]]
    print("  identity", i["id"][:8], "email", i["traits"]["email"], "credentials", creds, "verified addresses", va)'
}
messages() { # messages <login|registration> <flow id>
  flowjson "$1" "$2" | python3 -c '
import sys,json; f=json.load(sys.stdin)
for m in f["ui"].get("messages") or []: print("  message %s (%s): %s" % (m["id"], m["type"], m["text"]))
print("  form offers:", sorted({n["group"] for n in f["ui"]["nodes"] if n["group"]!="default"}), "identifier field:", [n["attributes"].get("value") for n in f["ui"]["nodes"] if n["attributes"].get("name")=="identifier"])'
}

boot_kratos -c kratos.yml
echo "Kratos: $("$KRATOS" version | grep -i '^Version' | tr -s '\t ' ' ') (built from the v26.2.0 tag); Hydra: $("$HYDRA" version | head -1 | tr -s ' ')"
echo "Ravi already has a password account (created through the admin API):"
curl -s -X POST -H 'Content-Type: application/json' http://127.0.0.1:20111/admin/identities -d '{"schema_id":"default",
  "traits":{"email":"ravi@example.com"},"credentials":{"password":{"config":{"password":"ravi-local-password-123"}}}}' > /dev/null
identities

step "1. Asha signs in with the Acme IdP for the first time"
idp_login asha asha-pw
whoami; logs > /dev/null

step "2. Ravi signs in with the Acme IdP; an account with his email already exists"
idp_login ravi ravi-pw
whoami
FLOW=$(qparam "$LAST_URL" flow); messages login "$FLOW"

step "3. Ravi proves he owns the existing account with its password, in the same login flow"
CSRF=$(flowjson login "$FLOW" | python3 -c 'import sys,json; print([n["attributes"]["value"] for n in json.load(sys.stdin)["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0])')
visit POST "$KR/self-service/login?flow=$FLOW" --data-urlencode "csrf_token=$CSRF" -d method=password -d identifier=ravi@example.com -d password=ravi-local-password-123
whoami

step "4. Mallory's Acme account claims asha@example.com, unverified"
idp_login mallory mallory-pw
whoami
FLOW=$(qparam "$LAST_URL" flow); messages login "$FLOW"

step "Identities after steps 1-4"
identities
echo "  Asha's password credential, as stored:"
ASHA=$(curl -s http://127.0.0.1:20111/admin/identities?credentials_identifier=asha@example.com | python3 -c 'import sys,json; print(json.load(sys.stdin)[0]["id"])')
curl -s "http://127.0.0.1:20111/admin/identities/$ASHA?include_credential=password" | python3 -c 'import sys,json; c=json.load(sys.stdin)["credentials"]["password"]; print("   ", {k:c[k] for k in ("type","identifiers","config")})'


step "5. Restart Kratos (empty database) with account_linking_mode: automatic, recreate Ravi's password account and repeat step 2"
boot_kratos -c kratos.yml -c linking-automatic.yml
curl -s -X POST -H 'Content-Type: application/json' http://127.0.0.1:20111/admin/identities -d '{"schema_id":"default",
  "traits":{"email":"ravi@example.com"},"credentials":{"password":{"config":{"password":"ravi-local-password-123"}}}}' > /dev/null
idp_login ravi ravi-pw
whoami
FLOW=$(qparam "$LAST_URL" flow); messages login "$FLOW"
logs > /dev/null
```

Output (Ory Kratos built from the v26.2.0 tag with `-tags sqlite`, which reports its version as `master`; Ory Hydra v26.2.0; captured 2026-11-29):

```text
Kratos: Version: master (built from the v26.2.0 tag); Hydra: Version: v26.2.0
Ravi already has a password account (created through the admin API):
  identity 629930ad email ravi@example.com credentials {'password': ['ravi@example.com']} verified addresses [('ravi@example.com', False)]

# 1. Asha signs in with the Acme IdP for the first time
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=b0df08b1-6ac1-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=b0df08b1-6ac1-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=WUxr1Pon5x5yhL...&code_challenge_method=S256&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10b0df08b16a... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=6Q5E_gAaTA9_mi... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="6Q5E_gAaTA9_mi...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=WUxr1Pon5x5yhL...&code_challenge_method=S256&login_verifier=0sQMjUU0fZvKNQ...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10b0df08b16a... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=UC79r3PkEaO3Dy... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=WUxr1Pon5x5yhL...&code_challenge_method=S256&consent_verifier=xqe6suwd-E3diN...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10b0df08b16a... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_8B3TOkb...&scope=openid+email&state=0a10b0df08b16a... -> 303
  GET  https://app.example.com:20113/ (not followed)
  Kratos session: yes, identity c26c495c email asha@example.com methods ['oidc']

# 2. Ravi signs in with the Acme IdP; an account with his email already exists
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=ee75ca72-83f8-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=ee75ca72-83f8-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=SV3jb02_dljlSl...&code_challenge_method=S256&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10ee75ca7283... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=5OL3rw-c90p-LL... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="5OL3rw-c90p-LL...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=SV3jb02_dljlSl...&code_challenge_method=S256&login_verifier=u09u4Tizxhcgd2...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10ee75ca7283... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=BREWaLN_Bzsfmz... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=SV3jb02_dljlSl...&code_challenge_method=S256&consent_verifier=0EbxpqJ0hKF8cm...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10ee75ca7283... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_aK0cnyN...&scope=openid+email&state=0a10ee75ca7283... -> 303
  GET  https://app.example.com:20113/login?flow=a9511e20-250d-...&no_org_ui=true (not followed)
  Kratos session: none
  message 1010016 (info): You tried to sign in with "ravi@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "ravi@example.com" at "Acme IdP" as another way to sign in.
  form offers: ['password'] identifier field: ['ravi@example.com']

# 3. Ravi proves he owns the existing account with its password, in the same login flow
  POST https://auth.example.com:20110/self-service/login?flow=a9511e20-250d-... -> 303
  GET  https://app.example.com:20113/ (not followed)
  Kratos session: yes, identity 629930ad email ravi@example.com methods ['password', 'oidc']

# 4. Mallory's Acme account claims asha@example.com, unverified
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=d2d5b201-5f20-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=d2d5b201-5f20-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XgwGhKti4t60Dw...&code_challenge_method=S256&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10d2d5b2015f... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=69dPquSCefGA81... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="69dPquSCefGA81...=">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XgwGhKti4t60Dw...&code_challenge_method=S256&login_verifier=x2QS_ACOLEs7wq...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10d2d5b2015f... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=8TaDhPqREt5W-S... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=XgwGhKti4t60Dw...&code_challenge_method=S256&consent_verifier=tKlmjB4IiV5WXJ...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a10d2d5b2015f... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_2fyn1c9...&scope=openid+email&state=0a10d2d5b2015f... -> 303
  GET  https://app.example.com:20113/login?flow=e954a657-2612-...&no_org_ui=true (not followed)
  Kratos session: none
  message 1010016 (info): You tried to sign in with "asha@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "asha@example.com" at "Acme IdP" as another way to sign in.
  form offers: ['password'] identifier field: ['asha@example.com']

# Identities after steps 1-4
  identity c26c495c email asha@example.com credentials {'oidc': ['acme:asha'], 'password': ['asha@example.com']} verified addresses [('asha@example.com', True)]
  identity 629930ad email ravi@example.com credentials {'oidc': ['acme:ravi'], 'password': ['ravi@example.com']} verified addresses [('ravi@example.com', False)]
  Asha's password credential, as stored:
    {'type': 'password', 'identifiers': ['asha@example.com'], 'config': {}}

# 5. Restart Kratos (empty database) with account_linking_mode: automatic, recreate Ravi's password account and repeat step 2
  GET  https://auth.example.com:20110/self-service/login/browser -> 303
  GET  https://app.example.com:20113/login?flow=5c0690c5-10a5-... (not followed)
  POST https://auth.example.com:20110/self-service/login?flow=5c0690c5-10a5-... -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=akqSTQN0UGRT1r...&code_challenge_method=S256&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a105c0690c510... -> 302
  GET  https://127.0.0.1:20122/login?login_challenge=phBw7zqJC1vFsG... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="phBw7zqJC1vFsG...==">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://127.0.0.1:20122/login -> 303
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=akqSTQN0UGRT1r...&code_challenge_method=S256&login_verifier=fAt3Cku8Er65P8...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a105c0690c510... -> 302
  GET  https://127.0.0.1:20122/consent?consent_challenge=k2sk00kdcn1VdE... -> 302
  GET  https://127.0.0.1:20120/oauth2/auth?client_id=kratos&code_challenge=akqSTQN0UGRT1r...&code_challenge_method=S256&consent_verifier=9CSy5-P4_LwWt7...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=0a105c0690c510... -> 303
  GET  https://auth.example.com:20110/self-service/methods/oidc/callback/acme?code=ory_ac_KZC2Hfo...&scope=openid+email&state=0a105c0690c510... -> 303
  GET  https://app.example.com:20113/login?flow=33507afe-0081-...&no_org_ui=true (not followed)
  Kratos session: none
  message 1010016 (info): You tried to sign in with "ravi@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "ravi@example.com" at "Acme IdP" as another way to sign in.
  form offers: ['password'] identifier field: ['ravi@example.com']
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run produced the same lines. Flow IDs, identity IDs, codes, challenges and PKCE values are random.

### Reading the output

**Step 1: JIT provisioning.** Asha had no Kratos identity. After the upstream login, the callback to `/self-service/methods/oidc/callback/acme` ended at the app with a Kratos session, `methods ['oidc']`. Kratos found no identity for `acme:asha`, converted the login into a registration, ran the mapper, created the identity and started a session, all inside one callback. The identity listing later shows the federated identifier stored as `acme:asha` (provider ID plus upstream subject) and the address verified, because the IdP said `email_verified: true`.

**Step 2: a collision, handled safely.** Ravi's upstream login produced `ravi@example.com`, which already identified his password account. Kratos did not log him in and did not link. It redirected to the login UI with a new login flow (`no_org_ui=true`) whose message (ID `1010016`) asks him to "Sign in to your account with one of the options below to add your account "ravi@example.com" at "Acme IdP" as another way to sign in." The form offers only `password`, with the identifier pre-filled.

**Step 3: linking after proof.** Ravi entered his existing password in that same flow. Kratos logged him in and attached the Acme credential: the session's methods are `['password', 'oidc']` and the identity now lists both `password` and `oidc: ['acme:ravi']`. This is NIST's §3.8.1 rule in practice: authenticate with the existing credential, then link. Note that his address is still `verified: False`: linking did not import the upstream IdP's verification.

**Step 4: Mallory is stopped.** Mallory's upstream account claimed `asha@example.com`, unverified. Kratos found the collision with Asha's identity and showed the same "sign in to link" flow, offering `password` for `asha@example.com`. Asha has no password (her stored password credential has an identifier and an empty `config`: Kratos created the identifier entry from the schema, with no hash), so Mallory has nothing to type. No session, no link. Kratos did not even need the `email_verified: false`; it never links without proof.

**Step 5: `account_linking_mode: automatic` changes nothing in open source.** Kratos accepted the configuration (the schema allows the field), and the collision was handled exactly as in step 2. The schema's own description says why: "`automatic` silently links accounts if the provider verifies email ownership. This is only effective in the Ory Network." In the v26.2.0 source no code reads the field; the automatic path is a hook (`conflictingIdentityPolicy`, set through `WithOnConflictingIdentity` in `selfservice/strategy/oidc/strategy.go`) that the open-source binary leaves empty, so every conflict is rejected and turned into the linking flow.

## How it looks in Ory

### Kratos as the RP

| Behaviour | v26.2.0 source |
|---|---|
| A federated login with no matching credential becomes a registration in the same callback | `ProcessLogin` in `selfservice/strategy/oidc/strategy_login.go` |
| The federated identifier is `<provider id>:<subject>` | `identity.OIDCUniqueID` |
| Claims come from the ID token by default, or from UserInfo with `claims_source: userinfo` | `claims_source` in `embedx/config.schema.json` |
| The mapper's `identity.traits`, `identity.metadata_public`, `identity.metadata_admin` and `identity.verified_addresses` are applied | `newIdentityFromClaims` and `extractVerifiedAddresses` in `strategy_registration.go` |
| A collision with an existing identity becomes a login flow that requires an existing credential, then links | `HandleError` and `populateAccountLinkingUI` in `strategy.go`, `registrationToLogin` in `strategy_registration.go`; `CompletedLogin` in `strategy_settings.go` |
| Automatic linking | A Go hook, empty in the open-source build; `account_linking_mode` documented as Ory Network only |
| Users can link and unlink providers themselves | The settings flow, which needs a privileged (recent) session ([[05 - Session Lifetimes, Reauthentication and Step-Up]]) |
| A newly registered OIDC user gets a session | Only with `selfservice.flows.registration.after.oidc.hooks: [{hook: session}]`, as in the demo |

> [!warning] Trap: the mapper decides what "verified" means
> A mapper that writes `verified_addresses` unconditionally marks every upstream address verified, including Mallory's. Mark an address verified only when the IdP's claim says so, and only for IdPs you trust to verify, as the demo's mapper does. Kratos's quickstart mapper for GitHub goes further and drops the email entirely when GitHub has not verified it (`contrib/quickstart/kratos/oidc/oidc.github.jsonnet`).

**Domain claiming in Kratos** belongs to the organizations feature, which is Ory Network and Ory Enterprise License only. In open source you can approximate the part that matters for security, binding each upstream IdP to the domains it may assert, with one provider per organisation and a mapper that rejects other domains. [[07 - Social, Enterprise and B2B SSO]] runs that.

**Pre-provisioning in Kratos** uses the admin API: `POST /admin/identities` accepts `credentials.oidc.config.providers` with a `provider` and `subject`, so an identity can be created already linked to an upstream account (`AdminCreateIdentityImportCredentialsOIDCProvider` in `identity/handler.go`). Combined with `selfservice.flows.registration.enabled: false`, which makes `NewRegistrationFlow` refuse to create registration flows (`ErrRegistrationDisabled` in `selfservice/flow/registration/handler.go`), that turns JIT off: only pre-created identities can sign in.

### Hydra as the upstream IdP

Hydra played the company IdP. Its job ended at the ID token: it has no view of Kratos's accounts. That is the general shape: the IdP vouches for its subjects, the RP owns the mapping to its accounts.

## In the homelab

The capstone signs users in with GitHub through Kratos. Kratos's `github` provider uses GitHub's numeric user ID as the subject (so the federated identifier is `github:<numeric id>`, stable across username changes) and reads email addresses from GitHub's API ([[09 - Identity Providers and the Role Map]]). With JIT left on, anyone with a GitHub account could create an identity in your homelab. Who may get an account is a decision for you (decision D2 in [[01 - Capstone Requirements and Inventory]], with the mechanism in [[07 - Federating GitHub]]), and there are three workable options:

| Option | How | Pros | Cons |
|---|---|---|---|
| JIT for anyone, authorisation elsewhere | Leave registration on; give new identities no permissions; grant access in Keto | Zero admin work per user | Strangers get identities (and can probe your apps' login pages) |
| JIT with an allowlist in the mapper | Mapper raises an error unless the GitHub user is on a list | Simple; still self-service for listed users | The list lives in a config file; the error surfaces to the user as a server error |
| Pre-provisioning | Registration disabled; identities created through the admin API with `credentials.oidc` for each GitHub numeric ID | Nobody gets in without an explicit record | One admin step per user; you must look up numeric IDs |

## Failure modes

| Symptom | Likely cause |
|---|---|
| Two accounts for one person | Different IdPs, no linking flow; or linking keyed on a value that differs (email case, aliases) |
| An attacker ends up in a victim's account | Linking or resolution on an email that was unverified, stale, or asserted by an IdP not authoritative for its domain |
| A leaver's account still exists months later | JIT provisioning with no deprovisioning signal or time-based cleanup |
| A user's email changed at the IdP and now logs into a new, empty account | The RP keys accounts on email instead of issuer plus subject |
| Kratos says "that email is already used by another account" on first social login | Working as designed: a collision with an existing identity; the user must log in with the existing credential to link |
| "Automatic linking" configured but users still see the linking prompt | `account_linking_mode: automatic` is Ory Network only; open source always asks |
| Federated users register but are not logged in afterwards | No `session` hook in `registration.after.oidc` |

## Debugging

- **Look at the identity's credentials.** `GET /admin/identities/{id}?include_credential=oidc` lists the `<provider>:<subject>` identifiers. If a user "lost" their account, compare the subject in the new ID token with the stored one.
- **Read the flow's messages.** The login or registration flow JSON (`/self-service/login/flows?id=…`) carries message IDs such as `1010016`; they say exactly which decision Kratos took.
- **Test the mapper alone.** Feed sample claims to the Jsonnet with any Jsonnet runner before deploying it; a mapper error surfaces to users as a server error page.
- **Log the upstream claims during development.** Kratos logs mapper input and output at debug level, as sensitive fields (`WithSensitiveField` in `strategy_registration.go`), so they appear only with `log.leak_sensitive_values` enabled. Never enable it in production.

## When to use which

| Situation | Provisioning | Linking |
|---|---|---|
| Public app with social login | JIT | Only after the user logs in to the existing account |
| Internal tool behind the company IdP | JIT, with deprovisioning by session expiry and periodic cleanup | Usually none: one IdP |
| Enterprise SaaS selling to companies | Pre-provisioning with SCIM, plus JIT as a fallback for users the customer allows | Resolution on an attribute the customer's IdP is authoritative for, within claimed domains |
| Homelab with a few known people | Pre-provisioning or a mapper allowlist | Manual |
| Highly regulated workflows | Pre-provisioning after identity proofing | Resolution only as agreed in the trust agreement |

## Key takeaways

- On a first federated login the RP must create, link or refuse; that choice is a security decision, not plumbing.
- JIT is the easy default but needs a plan for leavers; pre-provisioning needs infrastructure; ephemeral keeps nothing.
- Key federated users on issuer plus subject. Email is an attribute, not an identifier.
- Link only after the user proves they own the existing account. Never link on an email that is unverified, stale or asserted by an IdP without authority over its domain.
- Domain claiming lets a service treat an organisation's IdP as authoritative for that organisation's domain only. It is product behaviour, not a standard.
- Kratos v26.2.0 does JIT through its registration flow, stores `<provider>:<subject>`, and on collisions requires the existing credential before linking. `account_linking_mode: automatic` has no effect in open source.

## Common misconceptions

- **"Same email, same person."** Different IdPs can assert the same address, addresses get reassigned, and some IdPs never verify.
- **"`email_verified: true` makes linking safe."** Only if the asserting IdP is entitled to vouch for that domain, and only as of when it verified.
- **"JIT means we never have to think about accounts."** You still own their attributes, their permissions and their deletion.
- **"Linking is a UI convenience."** It changes who can log in to an account. NIST requires an authenticated session and a notice to the user.
- **"Our IdP will tell us when users leave."** Only if you built that signal (SCIM, shared signals, logout tokens). JIT alone never learns.

## Self-check questions

1. Why did Kratos create a new identity for Asha in step 1 but not for Ravi in step 2?
2. What exactly did Ravi have to do before the Acme login was linked, and which NIST requirement does that implement?
3. Why could Mallory not complete the linking flow for `asha@example.com` in step 4, even though Kratos offered a password form?
4. After linking, Ravi's address was still unverified although the IdP said `email_verified: true`. Is that a bug?
5. What does the OIDC Core specification say is the only stable identifier for a user, and why is email excluded?
6. What do you need to change in Kratos so that only identities you created can sign in with GitHub?

> [!success]- Answers
> 1. No identity had the credential `acme:asha` and no existing identity used `asha@example.com`, so the login became a registration. For Ravi, the mapped email collided with his existing password identity, so Kratos refused to create a duplicate and started the linking flow.
> 2. He logged in with the existing account's password in the linking login flow, and only then did Kratos attach `acme:ravi`. NIST SP 800-63C §3.8.1: linking requires an authenticated session with the existing account, preferably using an existing identifier.
> 3. Linking requires logging in to the existing account. Asha's account has no password (her password credential has an empty configuration), and the Acme provider was hidden from the form because it was the provider just used. Mallory has no credential that proves she is Asha.
> 4. No. Linking proves that the person controls both logins; it does not re-run verification. Kratos only applies `verified_addresses` from the mapper when it creates an identity.
> 5. The pair `iss` and `sub`. An issuer may reuse an email for different users over time, and a user's email may change, so email carries no stability or uniqueness guarantee.
> 6. Disable registration (`selfservice.flows.registration.enabled: false`) and create identities through the admin API with `credentials.oidc.config.providers` set to provider `github` and each user's numeric GitHub ID as the subject.

## Exercises

1. Change the mapper to write `verified_addresses` unconditionally, add an upstream user with an unverified `ravi2@example.com`, and show what Kratos now records. Explain why this is dangerous for any feature that trusts verified addresses (recovery, notifications).
2. Disable registration in `kratos.yml`, pre-create Asha with `credentials.oidc` for `acme:asha`, and show that she can sign in while a new upstream user cannot.
3. Add a second upstream provider with the same Hydra but a different provider ID, and log Asha in through both. How many identities and credentials result, and why?
4. Write the linking notice email NIST §3.8 requires, including what the user should do if they did not link the account.

## What changed in your mental model?

Before: federated login hands you a verified user, and the email tells you which account is theirs. After: federated login hands you an issuer and a subject; which account they reach is your decision. Creating accounts on first login is easy and leaves a cleanup problem; linking accounts is a privilege escalation that must be earned by logging in to the existing account; and an email is only as good as the authority of whoever verified it.

## Can you explain this to a teammate?

A teammate wants to "auto-merge accounts with the same email to reduce support tickets". Explain in two minutes, using steps 2 to 4 of the demo, how Mallory would use that feature, and what the safe alternative costs the user. Use *issuer*, *subject*, *email_verified*, *account linking* and *domain*.

## Red-team this design

> A SaaS app accepts "Sign in with" five social providers and any customer's OIDC IdP. It looks users up by email; if an account exists, the login is attached to it. If not, an account is created with the IdP's claims, including a `role` claim from customer IdPs. Customer IdPs are configured by customer admins in a self-service page, with no domain checks. Accounts are never deleted.

What can go wrong?

> [!success]- Discussion
> - **Link by email:** any provider or customer IdP that asserts a victim's address, verified or not, gets into the victim's account.
> - **No domain claiming:** a customer admin can configure an IdP that asserts addresses in other customers' domains, or yours.
> - **Trusting a `role` claim from customer IdPs:** a customer admin can grant themselves any role in your app. Map external claims to roles inside the tenant only, with an allowlist.
> - **No deprovisioning:** leavers keep accounts and any long-lived sessions or tokens; NIST suggests time-based cleanup for JIT accounts.
> - **Fixes:** key on issuer plus subject, link only after proof, bind each customer IdP to verified domains, map roles per tenant, and add SCIM or cleanup for leavers.

## Common interview and system-design question

*"How would you implement 'Sign in with Google' for an app that already has email and password accounts?"* A strong answer stores `(issuer, subject)` in a separate table of linked identities, provisions new accounts just in time when there is no collision, and on a collision asks the user to log in with the existing password (or an existing provider) before linking. It refuses to link on unverified email, explains why even verified email is weak across providers, sends a notice when a login method is added, and offers unlinking with a recent login. Strong candidates mention domain claiming for enterprise customers and the deprovisioning gap of JIT.

## What to build next

Do exercise 2; it is the shape of the capstone's GitHub sign-in. Then read [[05 - Session Lifetimes, Reauthentication and Step-Up]], because linking and unlinking are the first actions that should require a recent login.

**Next:** [[05 - Session Lifetimes, Reauthentication and Step-Up]]
