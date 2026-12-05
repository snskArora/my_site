#iam-ory #labs #polis

# Lab 15 - SCIM provisioning

> [!abstract] What you will learn
> - How a customer's identity provider (IdP) provisions and deprovisions employees into your SaaS over SCIM (System for Cross-domain Identity Management, the standard provisioning API, RFC 7643 and RFC 7644), with Ory Polis as the SCIM service provider and Directory Sync turning each SCIM call into a signed webhook your app consumes.
> - How to turn each Directory Sync event into an Ory Kratos identity and keep your own user table in step, the way a real multi-tenant application does.
> - Why a webhook delivery is best-effort, what a lost webhook does to your data, and how to reconcile from Polis's own authoritative copy so no user is silently missing.
> - How Polis signs webhooks and how to verify the signature, reject replays and reject a tampered body.
> - How to offboard a leaver completely: deactivate the Kratos identity, revoke every Kratos session, and revoke the user's remembered Hydra consent and OAuth tokens, then prove that each one has stopped working.
> - Which Polis, Kratos and Hydra calls produce each behaviour, so you can build the same pipeline against Okta, Entra ID or any SCIM IdP.

## Objective

Stand up the full business-to-business (B2B) provisioning path end to end and drive it from a scripted SCIM client that plays Acme's corporate IdP. Acme provisions Asha and Ravi into "PrintShop" (your SaaS) over SCIM; Ory Polis Directory Sync delivers each change to your app as a signed webhook; your app mirrors every change into Ory Kratos and its own table. You then lose a webhook while your app is down and reconcile from Polis, and finally offboard Ravi so that his Kratos sessions and his Hydra OAuth grants all stop at once. Every behaviour is captured from a real run.

This lab is the provisioning counterpart to the authentication labs. [[Lab 13 - SAML SSO Through Polis]] showed Polis as the SAML service provider that lets a customer's employees log in; this lab shows the same Polis as the SCIM directory that creates and removes those employees before and after they ever log in. The protocol chapters behind it are [[01 - Joiner, Mover, Leaver]], [[02 - SCIM Resources, Schemas and Endpoints]], [[03 - SCIM Operations, Filtering and Pagination]], [[04 - Provisioning Strategies]], [[05 - Identity Resolution]] and [[06 - Offboarding Done Completely]]; Polis itself is covered in [[02 - Polis Directory Sync]].

> [!warning] Lab configuration
> Everything runs on `127.0.0.1` over plain HTTP so the pipeline can be driven without certificates. Polis runs with `DB_ENGINE=mem` (its in-memory store), so all directories and users vanish when the container stops; a real deployment uses a database. Kratos and Hydra run with `--dev`, so their cookies are not `Secure`; their admin APIs have no authentication at all, in any mode (Ory's open-source admin APIs never do). The admin APIs are the master keys here: anyone who reaches them can create and delete identities and revoke every token ([[10 - Admin APIs and Identity Management]]). They are bound to `127.0.0.1` and must be on a private network in production.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos and Hydra v26.2.0 binaries from `demos/build-ory.sh`, Docker or rootless Podman with the image `boxyhq/jackson:26.2.0` (Ory Polis), Python 3 and curl. No Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the plain `docker` commands in the script reach Podman. Polis runs with `--network host`, which rootless Podman supports.
- Reading: [[02 - Polis Directory Sync]] for how Polis exposes SCIM and emits webhooks, and [[06 - Offboarding Done Completely]] for the offboarding checklist this lab turns into code. The lab can be done first; the reading explains the why.
- Ports 24100 to 24107 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-15-scim/`.

## Architecture

```mermaid
flowchart LR
    subgraph Customer["Acme (customer)"]
        IdP["Acme's IdP: Okta, Entra ID, or this script. Holds the master employee list"]
    end
    subgraph Polis["Ory Polis (127.0.0.1:24100)"]
        SCIM["SCIM 2.0 service provider: /api/scim/v2.0/{dir}/Users, /Groups"]
        DSync["Directory Sync: signs a webhook per change"]
        PStore[("Polis store: directories, users, groups")]
        PAdmin["admin API /api/v1/dsync (Api-Key)"]
    end
    subgraph App["PrintShop app (scim.py)"]
        Hook["webhook receiver 127.0.0.1:24105, verifies Ory-Polis-Signature"]
        Table["app user table (email, active, Kratos id, groups)"]
        Recon["reconciler: pulls Polis's copy when a webhook was lost"]
    end
    subgraph Ory["Ory (native binaries)"]
        Kratos["Kratos 24101 public / 24102 admin: identities and sessions"]
        Hydra["Hydra 24103 public / 24104 admin: OAuth tokens, remembered consent"]
    end
    IdP -->|"SCIM POST/PATCH/DELETE (Bearer)"| SCIM
    SCIM --> DSync
    DSync -->|"signed webhook"| Hook
    Hook --> Table
    Hook -->|"create / deactivate identity, revoke sessions"| Kratos
    Hook -->|"on offboard: revoke consent + login sessions"| Hydra
    Recon -->|"GET /api/v1/dsync/users (Api-Key)"| PAdmin
    SCIM --- PStore
    PAdmin --- PStore
```

Three trust boundaries matter. The first is the SCIM endpoint: Acme's IdP authenticates to Polis with a bearer token Polis generates per directory, and Polis authenticates to your app by signing each webhook with a shared secret. The second is the webhook receiver: everything posted to it is untrusted until the signature checks out, and even a valid signature must be rejected if it is stale (a replay). The third is the pair of Ory admin APIs: whoever reaches them is fully trusted, so they belong on a private network.

The pipeline as one sequence, from a joiner to a leaver:

```mermaid
sequenceDiagram
    participant I as Acme IdP (script)
    participant P as Polis
    participant A as PrintShop app
    participant K as Kratos
    participant H as Hydra
    I->>P: POST /Users (SCIM) asha@example.com
    P->>A: webhook user.created (signed)
    A->>K: POST /admin/identities (create Asha)
    Note over I,A: app receiver is down
    I->>P: POST /Users meera@example.com
    P--xA: webhook lost
    A->>P: GET /api/v1/dsync/users (reconcile)
    A->>K: create missing Meera
    I->>P: PATCH /Users (Ravi active=false), then DELETE
    P->>A: webhook user.updated, then user.deleted
    A->>K: identity inactive + DELETE sessions
    A->>H: revoke consent + login sessions for Ravi
```

### Why Polis sits in the middle

Acme does not want to learn your app's private API, and you do not want to implement SCIM for every customer and keep up with each IdP's quirks. Polis implements the SCIM 2.0 server once, gives Acme a standard base URL and bearer token to paste into Okta or Entra ID, and reduces every provisioning action to a small, uniform webhook event (`user.created`, `user.updated`, `user.deleted`, `group.user_added`). Your app consumes one event shape regardless of which IdP the customer runs ([[02 - Polis Directory Sync]]). Kratos organizations can also receive SCIM directly, but only in Ory Network or under an Enterprise License; for open-source self-hosting, Polis is the route ([[04 - Provisioning Strategies]]).

## Step 1: read the configuration

`identity.schema.json` is a minimal employee identity: an email (the login identifier and the recovery address) plus a display name and department.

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
          "ory.sh/kratos": {
            "credentials": { "password": { "identifier": true } },
            "verification": { "via": "email" },
            "recovery": { "via": "email" }
          }
        },
        "name": { "type": "string", "title": "Display name", "maxLength": 100 },
        "department": { "type": "string", "title": "Department", "maxLength": 100 }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`kratos.yml` enables password and TOTP, runs over SQLite, and logs at `warning`:

```yaml
version: v26.2.0

dsn: sqlite://./kratos.sqlite?_fk=true&mode=rwc

serve:
  public:
    base_url: http://127.0.0.1:24101/
    host: 127.0.0.1
    port: 24101
  admin:
    base_url: http://127.0.0.1:24102/
    host: 127.0.0.1
    port: 24102

identity:
  default_schema_id: employee
  schemas:
    - id: employee
      url: file://./identity.schema.json

selfservice:
  default_browser_return_url: http://127.0.0.1:24101/
  methods:
    password:
      enabled: true
    totp:
      enabled: true
      config:
        issuer: Example Auth
  flows:
    login:
      ui_url: http://127.0.0.1:24101/login
    settings:
      ui_url: http://127.0.0.1:24101/settings
    error:
      ui_url: http://127.0.0.1:24101/error

secrets:
  cookie:
    - lab15-cookie-secret-change-me-0123
  cipher:
    - lab15-cipher-secret-is-32-chars-

log:
  level: warning
  format: json
```

> [!tip] Kratos secret lengths
> `secrets.cipher` entries must be exactly 32 characters; Kratos refuses to start otherwise (`length must be <= 32` and `>= 32` in the config schema). That cipher key encrypts, among other things, the OIDC tokens Kratos stores ([[10 - Admin APIs and Identity Management]]).

`hydra.yml` issues tokens in memory and logs at `warn`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 24103
  admin:
    host: 127.0.0.1
    port: 24104
urls:
  self:
    issuer: http://127.0.0.1:24103
  login: http://127.0.0.1:24106/login
  consent: http://127.0.0.1:24106/consent
secrets:
  system:
    - lab15-hydra-system-secret-change-me
log:
  level: warn
```

Polis is configured entirely through environment variables in `run.sh` (next step). The ones that matter: `JACKSON_API_KEYS` is the admin API key, `DB_ENGINE=mem` keeps everything in memory, and `EXTERNAL_URL` is the base URL Polis puts into the SCIM endpoints it hands out.

Before running anything, answer these from the configuration alone:

1. Who authenticates to whom in the SCIM leg, and with what? (Acme's IdP authenticates to Polis with a per-directory bearer token Polis generates; Polis authenticates to your app by signing each webhook with the `webhook_secret` you chose when you created the directory.)
2. If your app's webhook receiver is down for an hour, what happens to the users the IdP created in that hour? (Polis still records them in its own store. In its default mode it retries each failed webhook 3 times, 3000 ms apart, inside the SCIM request, then drops the event and still answers the IdP with success (`npm/src/event/axios.ts`, `handleEventCallback` in `npm/src/directory-sync/utils.ts`). An outage longer than those nine seconds loses the events, so your app must reconcile from `GET /api/v1/dsync/users` to catch up. This lab demonstrates exactly that.)
3. When Ravi is deleted over SCIM, which three systems hold state about him, and which calls clear each one? (Polis removes him from its directory; Kratos still has his identity and sessions until you set the identity `inactive` and `DELETE` its sessions; Hydra still has his remembered consent and refresh tokens until you revoke his consent and login sessions.)

## Step 2: read the app and the driver

`scim.py` is three things in one process: the PrintShop app (a signed-webhook receiver that mirrors into Kratos and keeps a user table), Acme's IdP (a scripted SCIM client), and Asha's and Ravi's browsers (which log in to Kratos and obtain OAuth tokens from Hydra). Python is a test driver here; the systems under test are Polis, Kratos and Hydra.

The webhook receiver verifies Polis's signature before acting on any event, the same way your production receiver must:

```python
def verify_sig(header, raw, max_age_s=300):
    try:
        parts = dict(p.split("=", 1) for p in header.split(","))
        t, sig = int(parts["t"]), parts["s"]
    except Exception:
        return "malformed signature header"
    good = hmac.new(HOOK_SECRET.encode(), f"{t}.".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(good, sig):
        return "bad signature"
    if abs(time.time() * 1000 - t) > max_age_s * 1000:
        return "too old (possible replay)"
    return ""
```

Polis sends the signature in a header whose value is `t=<unix-millis>,s=<hex hmac>`; the signed material is `"<t>." + rawBody`, HMAC-SHA256 under the `webhook_secret` ([[02 - Polis Directory Sync]]). Polis v26.2.0 sends it under two header names: the current `Ory-Polis-Signature` and the legacy `BoxyHQ-Signature` (both verified in the demo of [[02 - Polis Directory Sync]]). Use the `Ory-Polis-Signature` name and keep accepting the legacy one if you must.

On each verified event the receiver mirrors into Kratos. `user.created` creates an identity; `user.updated` with `active=false` and `user.deleted` deactivate the identity and revoke its sessions:

```python
def kratos_create(email, name, dept="Sales"):
    st, ident, _ = call("POST", f"{KA}/admin/identities", {
        "schema_id": "employee", "traits": {"email": email, "name": name, "department": dept}})
    return ident["id"] if st == 201 else None

def kratos_deactivate_and_revoke(kid):
    call("PATCH", f"{KA}/admin/identities/{kid}", [{"op": "replace", "path": "/state", "value": "inactive"}])
    call("DELETE", f"{KA}/admin/identities/{kid}/sessions")
```

The reconciler pulls Polis's authoritative list and creates anything the app is missing:

```python
_, users, _ = call("GET", POLIS + f"/api/v1/dsync/users?...&directoryId={dir_id}", api_key=True)
for email, rec in {x["email"]: x for x in users["data"]}.items():
    if email not in app_emails:
        kid = kratos_create(email, ...)   # fill the gap left by the lost webhook
```

The OAuth leg (Hydra) reuses the pattern from the offboarding demo of [[06 - Offboarding Done Completely]]: the script plays the login and consent app by answering Hydra's admin API directly, so Asha and Ravi get real authorization-code tokens with their Kratos identity ID as the `subject`. The full `authorize()` and `scim.py` are in the demo folder.

`run.sh` starts Polis (container), Kratos and Hydra (native), then runs the driver:

```bash
#!/usr/bin/env bash
# Lab 15: SCIM provisioning end to end. Ory Polis (container) as the SCIM service provider and
# Directory Sync source, native Kratos and Hydra binaries, and a Python app that mirrors into
# Kratos and offboards through Kratos and Hydra.
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
DOCKER=${DOCKER:-docker}
POLIS=http://127.0.0.1:24100 API_KEY=lab15-polis-api-key-not-for-production PO=u36-lab15-polis
KP=http://127.0.0.1:24101 KA=http://127.0.0.1:24102 HP=http://127.0.0.1:24103 HA=http://127.0.0.1:24104
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null
  $DOCKER rm -f $PO >/dev/null 2>&1
  rm -f kratos.sqlite kratos.sqlite-*
}
trap cleanup EXIT
wait_http() { for _ in $(seq 1 120); do curl -sf -o /dev/null "$1" && return; sleep 0.5; done; echo "timeout waiting for $1"; exit 1; }

echo "== 0. Start Polis (container), Kratos and Hydra (native)"
rm -f kratos.sqlite kratos.sqlite-*
$DOCKER rm -f $PO >/dev/null 2>&1
$DOCKER run -d --name $PO --network host -e DB_ENGINE=mem -e JACKSON_API_KEYS=$API_KEY \
  -e EXTERNAL_URL=$POLIS -e PORT=24100 -e HOSTNAME=127.0.0.1 -e NEXTAUTH_SECRET=lab15-nextauth-secret \
  -e DO_NOT_TRACK=1 docker.io/boxyhq/jackson:26.2.0 >/dev/null
"$BIN/kratos" migrate sql up -e --yes -c kratos.yml > kratos-migrate.log 2>&1 || { cat kratos-migrate.log; exit 1; }
"$BIN/kratos" serve --dev -c kratos.yml > kratos.log 2>&1 & PIDS+=($!)
"$BIN/hydra" serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 & PIDS+=($!)
wait_http $KA/admin/health/ready
wait_http $HA/health/ready
for _ in $(seq 1 120); do curl -sf $POLIS/api/health >/dev/null && break; sleep 1; done
echo "  Polis $(curl -s $POLIS/api/health), Kratos $(curl -s $KA/version | sed 's/.*"version":"\([^"]*\)".*/\1/'), Hydra $("$BIN/hydra" version | sed -n 's/^Version: *//p')"
echo

python3 scim.py $POLIS $API_KEY $KP $KA $HP $HA 24105
```

Polis takes a while to start the first time its image is pulled; the health loop waits up to two minutes.

## Step 3: run it

```bash
cd demos/06-labs/lab-15-scim
./run.sh
```

Output (Ory Polis 26.2.0, Kratos and Hydra v26.2.0 built from source, Podman 5.4.2, captured 2026-12-03):

```text
== 0. Start Polis (container), Kratos and Hydra (native)
  Polis {"version":"26.2.0"}, Kratos master, Hydra v26.2.0

== 1. The app registers a SCIM directory for tenant acme.example.com (Polis admin API)
   POST   /api/v1/dsync                                                        -> 201
   SCIM base URL handed to Acme's IdP: http://127.0.0.1:24100/api/scim/v2.0/<directory id>
   SCIM bearer token for Acme's IdP:   hFTL_v... (22 chars)

== 2. Acme's IdP provisions Asha and Ravi over SCIM (the way Okta and Entra ID do)
   app webhook: user.created  asha@example.com       -> Kratos identity ed1eccd4...
   POST   /api/scim/v2.0/{id}/Users                                            -> 201
   app webhook: user.created  ravi@example.com       -> Kratos identity d09632ce...
   POST   /api/scim/v2.0/{id}/Users                                            -> 201
   POST   /api/scim/v2.0/{id}/Groups                                           -> 201
   app webhook: group.user_added asha@example.com -> finance
   PATCH  /api/scim/v2.0/{id}/Groups/{id}                                      -> 200
   app user table (email -> active, Kratos id, groups):
     asha@example.com       active=True kratos=ed1eccd4... groups=['finance']
     ravi@example.com       active=True kratos=d09632ce... groups=[]

== 3. Asha logs in to Kratos and both apps get OAuth tokens (Hydra)
   Kratos login: whoami with Asha's session token -> HTTP 200
   reports-app: access_token ory_at_6WWzkHU... active=True, refresh present=True
   analytics-app: access_token eyJhbGciOiJSUz... active=True, refresh present=True

== 4. A lost webhook: the app is down while the IdP provisions Meera
   POST   /api/scim/v2.0/{id}/Users                                            -> 201
   the IdP sees success (HTTP 201); the app's receiver was down and saw nothing.
   app knows about: ['asha@example.com', 'ravi@example.com']

== 5. Reconciliation: pull Polis's own copy and apply what is missing
   Polis's authoritative list: [('asha@example.com', True), ('meera@example.com', True), ('ravi@example.com', True)]
   reconcile: created missing meera@example.com -> Kratos identity abb9136b...
   app now knows about: ['asha@example.com', 'meera@example.com', 'ravi@example.com']

== 6. Offboarding Ravi: the IdP deactivates then deletes him over SCIM
   before: Ravi Kratos whoami -> 200, reports-app token active=True
   before: Hydra remembered consents for Ravi: ['reports-app']
   app webhook: user.updated  ravi@example.com       active=False (Kratos state + sessions updated)
   PATCH  /api/scim/v2.0/{id}/Users/{id}                                       -> 200
   app webhook: user.deleted  ravi@example.com       (Kratos identity deactivated, sessions revoked)
   DELETE /api/scim/v2.0/{id}/Users/{id}                                       -> 200

== 7. After offboarding: nothing of Ravi's works
   Ravi Kratos whoami with his old session token -> 401
   Ravi Kratos identity state -> inactive
   reports-app access token still active=False; refresh -> HTTP 400 invalid_grant
   a fresh authorize for Ravi now: login prompt shown, consent screen shown (consent is no longer remembered)
   Asha is untouched: her Kratos whoami -> 200
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run produced the same steps, status codes and messages. Only the random values differ: the SCIM bearer token, the Kratos identity IDs (the driver shortens them to eight characters and `...`), and the OAuth access tokens.

## Reading the output

### Step 0: versions

Polis reports `26.2.0` on `/api/health`. Kratos answers `master` on `/version` because the binary used for this capture was built from the `v26.2.0` tag without stamping the version string; the code is v26.2.0, and `demos/build-ory.sh` now stamps it. Hydra reports `v26.2.0`.

### Step 1: creating the directory

The app calls `POST /api/v1/dsync` with the tenant, product, a name, the `generic-scim-v2` type, and the `webhook_url` and `webhook_secret`. Polis answers `201` with a SCIM base URL (`/api/scim/v2.0/<directory id>`) and a 22-character bearer token. Those two values are what you paste into Acme's Okta or Entra ID SCIM app. The `directoryId` is also the key for the reconciliation query in step 5.

### Step 2: the joiner path

Acme's IdP creates Asha and Ravi with SCIM `POST /Users`, creates the `finance` group, and adds Asha to it with a SCIM `PATCH`. Each change produced a signed webhook that the app verified and mirrored: two `user.created` events became two Kratos identities, and `group.user_added` updated the app's own table. The app's table now holds, for each user, the email, the active flag, the Kratos identity ID it created, and the groups. This is identity resolution in miniature ([[05 - Identity Resolution]]): the app's primary key is the Polis user ID, and it keeps the Kratos ID beside it so later events can find the right identity.

### Step 3: the users can now log in and get tokens

Asha logs in to Kratos with a password (in production Acme's IdP owns her login; here the app sets one through the admin API so the lab is self-contained), and both OAuth clients obtain authorization-code tokens whose `subject` is Asha's Kratos identity ID. `reports-app` gets opaque access tokens; `analytics-app` gets JWT access tokens (`eyJ...`). This matters for offboarding: the two token types die differently.

### Steps 4 and 5: a lost webhook, then reconciliation

This is the property every provisioning pipeline must handle. Webhook delivery is best-effort: a receiver that is down, a deploy, a network blip, and the event is gone. Polis v26.2.0 in its default (unbatched) mode sends the webhook synchronously inside the SCIM request and retries a failure 3 times, 3000 ms apart (`retry = 3`, `retryDelay = 3000` in `npm/src/event/axios.ts`); after that it drops the event, records the failure only if the directory has `log_webhook_events` on, and answers the IdP with success anyway ([[04 - Provisioning Strategies]] timed it at 9.0 s). The lab shuts the receiver down, then the IdP creates Meera. The IdP sees `201` (Polis accepted and stored her, after its retries failed), but the app saw nothing, so its table still lists only Asha and Ravi. The fix is reconciliation: the app periodically (or on restart) pulls Polis's own list with `GET /api/v1/dsync/users` and creates anything missing. After reconciliation the app knows about Meera too, with a freshly created Kratos identity. Polis is the authority; the webhook is only an optimisation that saves you from polling constantly ([[04 - Provisioning Strategies]]).

### Steps 6 and 7: offboarding that actually offboards

Ravi leaves Acme. The IdP first deactivates him (`PATCH active=false`) and later deletes him (`DELETE`). Both produce webhooks; the app deactivates his Kratos identity and revokes its sessions on each. But Kratos is not the only place Ravi has state: Hydra still holds his remembered consent and his refresh token. So the app also calls Hydra's admin API to revoke his consent sessions (`DELETE /admin/oauth2/auth/sessions/consent?subject=<id>&all=true`) and his login sessions.

The "after" block proves each revocation:

- **Kratos session:** `whoami` with Ravi's old session token answers `401`. The server session is gone; clearing a browser would not have done this ([[Lab 07 - Kratos End to End]]).
- **Kratos identity:** state is `inactive`, so no new login succeeds.
- **Opaque access token:** introspection says `active=False` immediately, because Hydra checks its store on every introspection.
- **Refresh token:** the refresh grant answers `400 invalid_grant`. Revoking the consent session revoked the whole grant, so no new tokens can be minted.
- **Consent memory:** a fresh authorization request for Ravi now shows the consent screen again instead of skipping it: his remembered consent is gone. (The login prompt proves less: the driver starts every authorization with an empty cookie jar, so Hydra would ask for a login in any case. The consent skip is looked up by subject and client, not by browser, so the consent screen is the real evidence.)
- **Asha:** untouched. Her `whoami` is still `200`. Offboarding is scoped to one subject.

> [!warning] A JWT access token outlives revocation
> `reports-app` here uses opaque tokens, which die the instant you revoke the grant because the resource server introspects them. A JWT access token (like `analytics-app`'s) is verified offline by its signature and `exp`, so an API that never calls Hydra keeps accepting it until it expires, even after offboarding. The offboarding demo of [[06 - Offboarding Done Completely]] captures this directly, and [[Lab 06 - Decoding and Validating Tokens]] shows why. The mitigations are short JWT lifetimes plus introspection or a revocation check for anything sensitive.

## Expected browser behaviour

This lab is driven entirely by API calls; there is no browser UI to watch. You can see the same data through two UIs if you want to:

- **Polis admin UI.** Browse to `http://127.0.0.1:24100/admin/directory-sync` to see the directory and its users. The admin UI needs a login: add `-e NEXTAUTH_ADMIN_CREDENTIALS=<email>:<password>` to the `docker run` in `run.sh` (without it, Polis refuses every admin login with "No admin credentials found", `pages/api/auth/[...nextauth].ts`), and keep the stack up by adding a `read` before the end of `scim.py`. The webhook log fills only once `log_webhook_events` is turned on for the directory with `PATCH /api/v1/dsync/<directory id>`; a new directory always starts with it off (`DirectoryConfig.create`), and this lab does not turn it on. The SCIM base URL and bearer token shown there are what you would paste into Okta or Entra ID.
- **Kratos identities.** `curl http://127.0.0.1:24102/admin/identities` lists the mirrored identities, including Meera after reconciliation and Ravi with `state: inactive` after offboarding.
- **Hydra consent.** `curl "http://127.0.0.1:24104/admin/oauth2/auth/sessions/consent?subject=<asha id>"` shows Asha's remembered consents and, for Ravi after offboarding, an empty list.

## How to verify success

- [ ] `./run.sh` ends with step 7 and matches the captured output apart from IDs and tokens.
- [ ] Step 2 shows a `user.created` webhook and a Kratos identity for both Asha and Ravi.
- [ ] Step 4 shows the IdP getting `201` for Meera while the app's list still omits her.
- [ ] Step 5 shows reconciliation adding Meera from Polis's authoritative list.
- [ ] Step 7 shows `401` for Ravi's session, `inactive` for his identity, `invalid_grant` for his refresh, and that Asha is still `200`.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `timeout waiting for http://127.0.0.1:24102/admin/health/ready` | Kratos did not start; usually a config error | `cat kratos.log`; the `secrets.cipher` value must be exactly 32 characters |
| Polis never becomes healthy | Image still pulling, or port 24100 taken | Wait (the first pull of `boxyhq/jackson:26.2.0` is slow); `docker logs u36-lab15-polis`; free port 24100 |
| `app webhook REJECTED: bad signature` | The `webhook_secret` the app verifies with does not match the one it registered | Use the same secret in `POST /api/v1/dsync` and in `verify_sig` |
| `app webhook REJECTED: too old (possible replay)` | Clock skew over five minutes, or a genuinely replayed event | Sync the clock (NTP); this is the intended behaviour for a real replay |
| Webhooks never arrive | The `webhook_url` is not reachable from the Polis container | With `--network host` the container shares `127.0.0.1`; keep the receiver on `127.0.0.1` |
| Reconciliation finds nothing | Wrong `directoryId`, tenant or product in the query | Use the `id`, `tenant` and `product` from the `POST /api/v1/dsync` response |
| `docker: name is already in use` | A previous run was killed before cleanup | `docker rm -f u36-lab15-polis` |

## Cleanup

`run.sh` stops Kratos and Hydra, removes the Polis container, and deletes the SQLite database on exit. If a run was interrupted:

```bash
docker rm -f u36-lab15-polis
rm -f kratos.sqlite kratos.sqlite*
```

Because Polis runs with `DB_ENGINE=mem`, removing the container discards every directory and user; there is no persistent state to clean. The `boxyhq/jackson:26.2.0` image stays in your local store; `docker rmi` it if you need the space.

## Extension exercises

1. **Mover, not just joiner and leaver.** Have the IdP `PATCH` Asha's department and group membership (add her to `engineering`, remove her from `finance`). Extend the app to update the Kratos identity's traits and the app's group list, and capture the `user.updated` and `group.user_removed` events ([[01 - Joiner, Mover, Leaver]]).
2. **Idempotent reconciliation.** Run reconciliation when nothing is missing and when a user was deleted in Polis but still exists in the app. Make the reconciler both create missing users and deactivate users Polis no longer lists, and prove it is safe to run repeatedly ([[04 - Provisioning Strategies]]).
3. **Audit every event.** Append each verified webhook and each reconciliation action to a JSON-lines audit log with a timestamp, the event type, the subject and the resulting Kratos call. Compare it with Kratos's own admin event stream ([[07 - Audit Trails and Identity Events]]).
4. **Persistent Polis.** Replace `DB_ENGINE=mem` with a Postgres container and `DB_ENGINE=sql`, restart Polis, and confirm the directory and users survive a restart. Decide what your app must do on its own restart (reconcile) versus what Polis now remembers.
5. **Offboarding the JWT gap.** Point `analytics-app` (JWT) at a resource server that only verifies the signature and `exp`. Offboard its user and show the JWT is still accepted until expiry; then add an introspection call or a short lifetime and show the gap close ([[Lab 06 - Decoding and Validating Tokens]]).
6. **A hostile IdP.** Have Acme's IdP try to provision a user whose email belongs to another tenant's domain, and decide where your pipeline should reject it. Relate your answer to the cross-tenant attacks in [[08 - Threat Model - Enterprise SAML Federation]].

## Key takeaways

- Polis implements SCIM once and reduces every provisioning action to a small, signed webhook, so your app consumes one event shape no matter which IdP the customer runs.
- Your app owns the mapping from the customer's directory to your systems: on each event it mirrors into Kratos (identities and sessions) and keeps its own table, keyed so later events find the right identity.
- Webhook delivery is best-effort. Polis is the authority; your app must reconcile from `GET /api/v1/dsync/users` so a lost webhook never leaves a user missing or a leaver still present.
- Verify every webhook's signature, and reject stale ones; a valid signature on an old body is a replay.
- Offboarding is not one call. A leaver has state in at least three places: deactivate the Kratos identity and revoke its sessions, and revoke the user's Hydra consent and OAuth grants. Prove each one stopped.
- Opaque access tokens die the instant you revoke the grant; a JWT access token survives until it expires unless the resource server introspects it.
- SCIM in Kratos directly is Ory Network or Enterprise only; Polis is the open-source route to the same pipeline.

## Common misconceptions

- **"SCIM provisioning and SAML login are the same integration."** They are two separate legs. [[Lab 13 - SAML SSO Through Polis]] is login; this lab is the directory that creates and removes the accounts, often before and after anyone logs in.
- **"If the webhook returns 200, the data is consistent."** Only if every webhook was delivered. The app must reconcile, because a receiver that was down loses events silently (step 4).
- **"Deleting the user in the IdP logs them out of everything."** It removes them from Polis and triggers a webhook, but Kratos sessions and Hydra tokens persist until your app revokes them (steps 6 and 7).
- **"Revoking the Kratos session is enough."** The user may still hold valid OAuth access and refresh tokens issued by Hydra. Revoke the Hydra grant too.
- **"Offboarding takes effect instantly everywhere."** For opaque tokens, yes; for JWT access tokens, not until they expire unless you introspect.
- **"SCIM needs the user's password."** It never carries a password. SCIM provisions the account; authentication happens separately through SSO.

## Self-check questions

1. What two values does Polis return from `POST /api/v1/dsync`, and where does a real customer paste them?
2. In step 4, the IdP gets `201` for Meera but the app does not know about her. Where does Meera's record actually live at that moment, and how does the app recover?
3. What exactly does the app verify about each webhook before acting on it, and what does it do with an event whose timestamp is ten minutes old?
4. After offboarding Ravi, which output line proves his Kratos session is dead, and which proves his Hydra refresh token is dead?
5. Why does `reports-app`'s token become `active=False` immediately while a JWT access token would not?
6. Which systems hold state about a leaver, and which call clears each one?

> [!success]- Answers
> 1. A SCIM base URL (`/api/scim/v2.0/<directory id>`) and a bearer token. The customer pastes them into their IdP's SCIM provisioning app (Okta, Entra ID, and so on).
> 2. In Polis's own store (the IdP's call succeeded there). The app recovers by reconciling: `GET /api/v1/dsync/users` for the directory, then creating anything the app is missing (step 5).
> 3. The `Ory-Polis-Signature` header: the HMAC-SHA256 over `"<t>." + rawBody` under the shared `webhook_secret`, and that `t` is within five minutes of now. A ten-minute-old event is rejected as a possible replay (`too old`).
> 4. `Ravi Kratos whoami with his old session token -> 401` proves the session is dead; `refresh -> HTTP 400 invalid_grant` proves the refresh token (and the whole grant) is dead.
> 5. The resource server introspects an opaque token against Hydra on every use, so revocation is seen at once. A JWT is verified offline by signature and `exp`, so it stays valid until it expires unless the server also introspects.
> 6. Polis (the `DELETE /Users` removes him there), Kratos (set the identity `inactive` and `DELETE /admin/identities/{id}/sessions`), and Hydra (`DELETE /admin/oauth2/auth/sessions/consent?subject=...&all=true` and the login sessions).

## Exercises

1. Draw the app's user table and the Kratos identity list after steps 2, 5 and 7, marking which rows are active.
2. Watch Polis retry a failed webhook: have the receiver return `500` once for Meera's `user.created`, time the SCIM `POST`, and capture what Polis does (by the source, one retry 3 s later succeeds; four failures drop the event). Then decide whether to rely on retries or on reconciliation.
3. Write the runbook entry "Acme reports that a terminated employee can still sign in." List, in order, what you check in Polis, Kratos and Hydra, and the exact calls that fix it.
4. Change the offboarding so it only deactivates (never deletes) the Kratos identity, and argue when retaining a deactivated identity is the right choice for audit and legal hold ([[06 - Offboarding Done Completely]]).

## What changed in your mental model?

Before: provisioning is "the IdP creates the user and we are done." After: it is a pipeline with an authoritative source (Polis), a best-effort transport (webhooks) that you must back with reconciliation, and a fan-out into every system that holds user state. The hard parts are not the happy path but the gaps: the lost webhook that leaves a user missing, and the leaver who is deleted in the directory yet keeps a live session and valid tokens somewhere downstream. Offboarding is a checklist across systems, not a single delete, and you only know it worked when every credential it was supposed to kill returns a refusal.

## Can you explain this to a teammate?

A teammate asks: "Acme's admin deleted a user in Okta an hour ago, but the user says they can still open our app. What happened?" In two minutes, using steps 6 and 7, explain the three places the user had state, why deleting in the IdP alone did not end the Kratos session or the Hydra token, and which calls your offboarding code must make, and mention the JWT-until-expiry gap.

## Red-team this design

> A SaaS wires up SCIM through Polis and is pleased it "just works." Its receiver accepts any `POST` to the webhook URL and creates the Kratos identity, because "only Polis knows the URL." It never reconciles, trusting that webhooks always arrive. Offboarding is a single `DELETE` of the Kratos identity. Access tokens are JWTs with a 24-hour lifetime, verified offline by every microservice. The Polis admin API key is shared with the support team's dashboard, which runs on the public internet.

What can go wrong?

> [!success]- Discussion
> - **Unauthenticated receiver:** anyone who learns or guesses the webhook URL can create and delete identities. Verify the `Ory-Polis-Signature` on every request and reject stale ones; the URL is not a secret.
> - **No reconciliation:** the first dropped webhook leaves a joiner missing or, worse, a leaver still provisioned. Reconcile from `GET /api/v1/dsync/users` on a schedule and on restart; webhooks are an optimisation, not the source of truth.
> - **Offboarding that only deletes the Kratos identity:** the user keeps any live Kratos session and every Hydra token until they expire. Revoke sessions and the Hydra grant too, and confirm each.
> - **24-hour offline JWTs:** a terminated user with a fresh token keeps access for up to a day across every microservice. Shorten the lifetime, introspect for sensitive actions, or both.
> - **Shared admin API key on the public internet:** a leaked key lets an attacker add a rogue directory for any tenant, point it at their own IdP, and read every user. Keep the Polis admin API private and give the dashboard its own scoped path behind an authenticating proxy ([[08 - Threat Model - Enterprise SAML Federation]]).

## Common interview and system-design question

*"Design user provisioning and deprovisioning for a multi-tenant SaaS whose customers use their own IdPs."* A strong answer names SCIM as the standard and puts a provisioning gateway (here, Polis) in front so the app consumes one event shape across Okta, Entra ID and others. It treats the directory source as authoritative and webhooks as best-effort, so it pairs event handling with scheduled reconciliation and makes every handler idempotent. It maps each directory user to the app's own key plus the downstream identity (Kratos), and it treats offboarding as a cross-system checklist: deactivate the identity, revoke sessions, revoke OAuth grants, and account for the JWT-until-expiry gap. Strong candidates mention signature verification and replay protection on the webhook, audit logging of every provisioning action, and the legal-hold reasons to deactivate rather than hard-delete ([[04 - Provisioning Strategies]], [[06 - Offboarding Done Completely]]).

## What to build next

Do [[Lab 16 - Attack Lab]], which turns the findings from across the book into a guided set of attacks against your own local Ory servers, each followed by its fix. For the enterprise SSO leg that sits beside this provisioning leg, revisit [[Lab 13 - SAML SSO Through Polis]] and the [[08 - Threat Model - Enterprise SAML Federation]] it feeds.

**Next:** [[Lab 16 - Attack Lab]]
