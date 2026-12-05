#iam-ory #ory-stack

# The Ory ecosystem map

> [!abstract] What you will learn
> - What each Ory component owns (identities, sessions, OAuth tokens, permissions, edge decisions, enterprise SSO bridging) and, just as important, what each one deliberately does not do.
> - How the components talk to each other: which one calls which, over which port, carrying which credential.
> - The three editions (open source, Ory Enterprise License, Ory Network), what separates them, and which features this book can and cannot use.
> - How the shared calendar version number introduced with v25.4.0 works, and why v26.2.0 is the version pinned throughout the book.
> - What a request looks like when Kratos, Keto, Oathkeeper and Hydra all run together, captured from real v26.2.0 processes.
> - Which components a given system actually needs, so you do not deploy five services where one would do.

## The problem

"We use Ory" says almost nothing. Ory is not one product but a set of separate servers, each with its own database tables, ports, configuration file and failure modes. Teams that treat it as one box make two opposite mistakes. Some deploy everything because the quickstart did, and end up running an OAuth 2.0 server nobody needs and a proxy that duplicates their gateway. Others deploy only Kratos and then try to bend it into an OAuth provider for their API, or store roles in identity traits and call that authorization.

Both mistakes come from not knowing where the lines are. This chapter draws them. Every later chapter in the module zooms into one box of the map below, so it is worth getting the map right first.

## The components at a glance

Ory's own product overview frames the stack as "layered responsibilities", one product per identity and access management (IAM) question ([Ory products overview](https://www.ory.com/docs/products/products-overview), read 2026-11-29). In plain words:

| Component | The question it answers | Owns (stores) | Default ports (open source) | Language and licence |
|---|---|---|---|---|
| **Kratos** | Who is this person, and how do they sign in? | Identities, credentials, self-service flows, sessions, courier messages | 4433 public, 4434 admin | Go, Apache-2.0 |
| **Hydra** | Which application may act for this user, with which scopes? | OAuth 2.0 clients, consent grants, authorization codes, access, refresh and ID tokens, signing keys | 4444 public, 4445 admin | Go, Apache-2.0 |
| **Keto** | May this subject do this action on this object? | Relationship tuples, the permission model | 4466 read, 4467 write, 4468 metrics, 4469 Ory Permission Language syntax check | Go, Apache-2.0 |
| **Oathkeeper** | Should this HTTP request reach the upstream service, and with what identity headers? | Only its rules (from files or URLs); no database | 4455 proxy, 4456 API (`/decisions`, `/rules`) | Go, Apache-2.0 |
| **Polis** | How does an enterprise customer's SAML or OIDC identity provider plug into my app? How do I receive their SCIM user feed? | SSO connections, directory sync data | 5225 | TypeScript, Apache-2.0 |

Sources: repository metadata from the GitHub API (language and licence, read 2026-11-29); default ports from the configuration schemas at the v26.2.0 tag (`embedx/config.schema.json` in Kratos, `.schema/config.schema.json` in Keto and Oathkeeper; Hydra's from [[11 - Trust Boundaries and Threat Modeling Basics]]); Polis's port from [Polis environment variables](https://www.ory.com/docs/polis/deploy/env-variables), read 2026-11-29. Keto's four ports are titled "Read API (http and gRPC)", "Write API (http and gRPC)", "Metrics API (http only)" and "Ory Permission Language Syntax API (http and gRPC)" in its schema.

Three plain-word definitions you will need:

- **OAuth 2.0** is the protocol by which an application obtains a token to call an API on a user's behalf. **OpenID Connect (OIDC)** is the layer on top that also tells the application who the user is, through an ID token ([[01 - What OIDC Adds to OAuth]]).
- **SAML 2.0** (Security Assertion Markup Language) is the older XML-based single sign-on protocol most enterprises still run ([[01 - Why Enterprises Still Use SAML]]). **SCIM** (System for Cross-domain Identity Management) is the REST protocol enterprises use to push user and group changes into applications ([[02 - SCIM Resources, Schemas and Endpoints]]).
- **Zanzibar** is Google's global authorization system, described in a 2019 paper; Keto implements its relationship-tuple model ([[02 - Zanzibar in Plain English]]).

### What each component deliberately does not do

The "does not" column is where integration bugs come from.

| Component | Does not | So you need |
|---|---|---|
| Kratos | Issue OAuth 2.0 access tokens to third-party clients; decide what a user may do; render any HTML | Hydra for OAuth/OIDC; Keto or your own code for authorization; your own UI (or Ory's reference UI) |
| Hydra | Store users, check passwords, render login or consent screens | A login and consent app that you write, which usually asks Kratos who the user is ([[03 - The Login and Consent Challenge Flow]]) |
| Keto | Know who the caller is; store user profiles; evaluate arbitrary attribute policies | Something upstream that authenticates the subject; your app writes tuples when data changes |
| Oathkeeper | Authenticate users itself or store sessions; decide permissions on its own | Kratos (sessions), Hydra (token introspection) or JWT keys to authenticate; Keto or a remote endpoint to authorize |
| Polis | Act as your user database or session store | Kratos (or your app) to hold the identity and session after Polis has verified the enterprise login |

> [!info] Standard versus implementation
> OAuth 2.0, OIDC, SAML and SCIM are standards. "Login and consent challenge", "self-service flow", "relation tuple" and "access rule" are Ory's own concepts. Hydra implements the standard endpoints (`/oauth2/auth`, `/oauth2/token`, `/.well-known/openid-configuration`), but the way it hands login to your app is Ory-specific. Kratos's flows are not a standard at all; they are Ory's API for doing login safely in browsers and native apps.

## How the pieces talk to each other

```mermaid
flowchart LR
    subgraph Public["Public internet"]
        B["Browser or native app"]
        C["Third-party OAuth client"]
        EIDP["Customer SAML or OIDC IdP"]
    end
    subgraph Edge["Edge"]
        OK["Oathkeeper :4455"]
    end
    subgraph Identity["Identity tier"]
        KP["Kratos public :4433"]
        KA["Kratos admin :4434"]
        HP["Hydra public :4444"]
        HA["Hydra admin :4445"]
        PO["Polis :5225"]
    end
    subgraph Authz["Authorization tier"]
        KR["Keto read :4466"]
        KW["Keto write :4467"]
    end
    subgraph Apps["Your code"]
        UI["Login, consent and account UI"]
        API["Your API or app"]
    end
    B -->|"self-service flows, session cookie"| KP
    B -->|"pages and API calls"| OK
    OK -->|"whoami with cookie or token"| KP
    OK -->|"token introspection"| HA
    OK -->|"permission check"| KR
    OK -->|"request plus identity headers"| API
    C -->|"authorization and token requests"| HP
    HP -.->|"redirect with login_challenge"| UI
    UI -->|"accept login and consent"| HA
    UI -->|"render flows, whoami"| KP
    API -->|"write tuples on data changes"| KW
    API -->|"check permissions"| KR
    API -->|"manage identities"| KA
    PO -->|"SAML or OIDC"| EIDP
    KP -->|"generic OIDC provider"| PO
```

The arrows that matter most:

1. **Browser to Kratos public.** All self-service flows (registration, login, settings, recovery, verification, logout) and `GET /sessions/whoami`. The browser carries Kratos's session cookie; a native app carries a session token ([[05 - Sessions, Cookies and Tokens in Kratos]]).
2. **Anything to Kratos `whoami`.** Every component that needs to know "who is this?" asks Kratos with the cookie or token it received: your backend, your UI server, Oathkeeper's `cookie_session` and `bearer_token` authenticators.
3. **Hydra to your login and consent app.** Hydra redirects the browser to your login URL with a `login_challenge`. Your app finds out who the user is (typically by asking Kratos), then tells Hydra's admin API "accept this login for subject X". Kratos can play that role itself when its `oauth2_provider.url` points at Hydra: its schema says the login and registration flows then "handle the Ory OAuth 2.0 & OpenID `login_challenge` query parameter to serve as an OpenID Connect Provider" (`embedx/config.schema.json`, `oauth2_provider.url`). This is [[09 - Hydra and Kratos Together]].
4. **Your app to Keto.** Your application writes relationship tuples when data changes ("Asha created document `report`, so she owns it") and asks Keto to check permissions. Keto never learns about users unless you tell it.
5. **Oathkeeper in front of upstreams.** Oathkeeper matches the request against an access rule, authenticates it by asking Kratos or Hydra (or by verifying a JWT), authorizes it by asking Keto or another endpoint, mutates it (adds headers, swaps the credential for a token) and forwards it.
6. **Kratos to Polis.** Polis exposes each enterprise customer's SAML or OIDC connection as a plain OAuth 2.0 / OIDC provider, which Kratos consumes like any other social sign-in provider ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

> [!danger] Admin ports are unauthenticated in the open-source builds
> Kratos's admin API (`/admin/identities`, `/admin/sessions`) and Hydra's admin API (`/admin/clients`, `/admin/oauth2/auth/requests/login/accept`) accept any request that reaches them. The demo below creates identities and an OAuth client without presenting any credential. Ory's documentation mentions API keys for the admin APIs, but that is the Ory Network; self-hosted, the only protection is the network. Keep admin ports on a private network or behind a mutually authenticated proxy, never on the same listener as public traffic.

## Seeing it: four Ory servers and one request

The demo runs real Kratos, Hydra, Keto and Oathkeeper processes, all built from their v26.2.0 tags, plus a ten-line upstream service. It reproduces arrows 1 to 5 of the map:

```mermaid
sequenceDiagram
    participant A as Asha's client
    participant OK as Oathkeeper :20907
    participant K as Kratos :20901
    participant KE as Keto read :20905
    participant UP as Upstream :20909
    A->>K: registration (native flow)
    K-->>A: session token ory_st_...
    A->>OK: GET /docs/report, Authorization: Bearer ory_st_...
    OK->>K: GET /sessions/whoami, same Authorization header
    K-->>OK: 200 session JSON (identity.id, traits)
    OK->>KE: POST /relation-tuples/check Document:report#view@User:<id>
    KE-->>OK: 200 allowed (or 403 denied)
    OK->>UP: GET /docs/report, X-User-Id, X-User-Email
    UP-->>A: 200 (through Oathkeeper)
```

The Keto permission model, `namespaces.keto.ts` (written in the Ory Permission Language, a TypeScript subset covered in [[04 - The Ory Permission Language]]):

```typescript
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Document implements Namespace {
  related: {
    viewers: User[]
  }

  permits = {
    view: (ctx: Context): boolean => this.related.viewers.includes(ctx.subject),
  }
}
```

The Oathkeeper access rule, `rules.json`. It matches `GET /docs/<name>`, authenticates with the `bearer_token` authenticator (which forwards the token to Kratos's `whoami`), authorizes with `remote_json` (which posts the JSON payload to Keto's check endpoint and treats 200 as allow and 403 as deny, `pipeline/authz/remote_json.go`), and adds two headers:

```json
[
  {
    "id": "documents",
    "match": { "url": "http://127.0.0.1:20907/docs/<[a-z]+>", "methods": ["GET"] },
    "upstream": { "url": "http://127.0.0.1:20909" },
    "authenticators": [{ "handler": "bearer_token" }],
    "authorizer": {
      "handler": "remote_json",
      "config": {
        "payload": "{\"namespace\":\"Document\",\"object\":\"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}\",\"relation\":\"view\",\"subject_set\":{\"namespace\":\"User\",\"object\":\"{{ print .Subject }}\",\"relation\":\"\"}}"
      }
    },
    "mutators": [
      {
        "handler": "header",
        "config": { "headers": { "X-User-Id": "{{ print .Subject }}", "X-User-Email": "{{ print .Extra.identity.traits.email }}" } }
      }
    ]
  }
]
```

`oathkeeper.yml` enables those handlers and tells `bearer_token` where the subject lives in Kratos's response (`identity.id`) and to expose the whole response as `Extra` (`@this`):

```yaml
serve:
  proxy: { host: 127.0.0.1, port: 20907 }
  api: { host: 127.0.0.1, port: 20908 }
access_rules:
  repositories: ["file://./rules.json"]
authenticators:
  bearer_token:
    enabled: true
    config:
      check_session_url: http://127.0.0.1:20901/sessions/whoami
      preserve_path: true
      subject_from: identity.id
      extra_from: "@this"
authorizers:
  remote_json:
    enabled: true
    config:
      remote: http://127.0.0.1:20905/relation-tuples/check
      payload: "{}"
mutators:
  header:
    enabled: true
    config:
      headers: {}
errors:
  fallback: [json]
  handlers:
    json: { enabled: true, config: { verbose: true } }
log: { level: warn, format: json }
```

`kratos.yml`, `hydra.yml` and `keto.yml` are minimal: in-memory databases, the ports above, Kratos's `session` hook after password registration so that registration returns a session, and Hydra's login and consent URLs pointing at a page that does not exist (the demo only needs to see Hydra redirect there). The full files and the upstream's `main.go` are in the demo folder.

`run.sh` (abridged only by omitting the process start-up and health-wait loop, which are in the demo folder):

```bash
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "== 1. What each process answers"
echo "Kratos public  :20901 GET /sessions/whoami (no credentials) -> $(curl -s http://127.0.0.1:20901/sessions/whoami | j 'd["error"]["code"], d["error"]["status"]')"
echo "Kratos admin   :20902 GET /admin/identities                -> HTTP $(code http://127.0.0.1:20902/admin/identities), $(curl -s http://127.0.0.1:20902/admin/identities | j 'len(d)') identities"
echo "Hydra public   :20903 GET /.well-known/openid-configuration -> issuer $(curl -s http://127.0.0.1:20903/.well-known/openid-configuration | j 'd["issuer"]')"
echo "Hydra admin    :20904 GET /admin/identities                -> HTTP $(code http://127.0.0.1:20904/admin/identities) (Hydra stores no users)"
echo "Keto read      :20905 GET /namespaces                      -> $(curl -s http://127.0.0.1:20905/namespaces | j 'sorted(n["name"] for n in d["namespaces"])')"
echo "Oathkeeper api :20908 GET /rules                           -> $(curl -s http://127.0.0.1:20908/rules | j '[r["id"] for r in d]')"

echo "== 2. Kratos: Asha and Ravi register (native API flow), each gets a session token"
register() {
  local flow; flow=$(curl -s http://127.0.0.1:20901/self-service/registration/api | j 'd["id"]')
  curl -s -H 'Content-Type: application/json' \
    -d "{\"method\":\"password\",\"traits\":{\"email\":\"$1\"},\"password\":\"correct-horse-battery-9\"}" \
    "http://127.0.0.1:20901/self-service/registration?flow=$flow" > reg.json
  j 'd["session_token"], d["identity"]["id"]' < reg.json
}
read -r ASHA_TOKEN ASHA_ID < <(register asha@example.com)
read -r RAVI_TOKEN RAVI_ID < <(register ravi@example.com)

echo "== 3. The app writes one relationship to Keto: Document:report#viewers@User:<asha>"
curl -s -X PUT http://127.0.0.1:20906/admin/relation-tuples -H 'Content-Type: application/json' \
  -d "{\"namespace\":\"Document\",\"object\":\"report\",\"relation\":\"viewers\",\"subject_set\":{\"namespace\":\"User\",\"object\":\"$ASHA_ID\",\"relation\":\"\"}}" \
  -o /dev/null -w 'Keto write API -> HTTP %{http_code}\n'

echo "== 4. Requests through Oathkeeper (authenticate with Kratos, authorize with Keto, inject headers)"
through "no token, GET /docs/report" http://127.0.0.1:20907/docs/report
through "garbage token, GET /docs/report" -H 'Authorization: Bearer ory_st_garbage' http://127.0.0.1:20907/docs/report
through "asha, GET /docs/report" -H "Authorization: Bearer $ASHA_TOKEN" http://127.0.0.1:20907/docs/report
through "asha, GET /docs/payroll" -H "Authorization: Bearer $ASHA_TOKEN" http://127.0.0.1:20907/docs/payroll
through "ravi, GET /docs/report" -H "Authorization: Bearer $RAVI_TOKEN" http://127.0.0.1:20907/docs/report

echo "== 5. Hydra: an OAuth client starts an authorization request; Hydra asks *your* login app who the user is"
curl -s -X POST http://127.0.0.1:20904/admin/clients -H 'Content-Type: application/json' \
  -d '{"client_id":"demo-app","client_name":"Demo app","redirect_uris":["http://127.0.0.1:20909/callback"],"grant_types":["authorization_code"],"response_types":["code"],"scope":"openid","token_endpoint_auth_method":"none"}' \
  | j '"client created: " + d["client_id"]'
LOC=$(curl -s -o /dev/null -D - "http://127.0.0.1:20903/oauth2/auth?client_id=demo-app&response_type=code&scope=openid&redirect_uri=http%3A%2F%2F127.0.0.1%3A20909%2Fcallback&state=abcdefgh12345678&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256" \
  | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
echo "Hydra redirects the browser to: ${LOC%%=*}=<challenge>"
CH=${LOC##*login_challenge=}
curl -s "http://127.0.0.1:20904/admin/oauth2/auth/requests/login?login_challenge=$CH" \
  | j '"login request: client=%s skip=%s subject=%r requested_scope=%s" % (d["client"]["client_id"], d["skip"], d["subject"], d["requested_scope"])'
```

Output (Kratos, Hydra, Keto and Oathkeeper built from their v26.2.0 tags, Go 1.27.4, captured 2026-11-29; two consecutive runs were identical apart from the random identity IDs and session tokens):

```text
== 1. What each process answers
Kratos public  :20901 GET /sessions/whoami (no credentials) -> 401 Unauthorized
Kratos admin   :20902 GET /admin/identities                -> HTTP 200, 0 identities
Hydra public   :20903 GET /.well-known/openid-configuration -> issuer http://127.0.0.1:20903/
Hydra admin    :20904 GET /admin/identities                -> HTTP 404 (Hydra stores no users)
Keto read      :20905 GET /namespaces                      -> ['Document', 'User']
Oathkeeper api :20908 GET /rules                           -> ['documents']

== 2. Kratos: Asha and Ravi register (native API flow), each gets a session token
asha: identity 34cea89f-6e59-41f1-9bf8-58497f15323d, token ory_st_Pn2bM...
ravi: identity 8646f616-18f3-42be-9423-f7e130141c90, token ory_st_mPOj8...

== 3. The app writes one relationship to Keto: Document:report#viewers@User:<asha>
Keto write API -> HTTP 201

== 4. Requests through Oathkeeper (authenticate with Kratos, authorize with Keto, inject headers)
no token, GET /docs/report         -> "code":401,"status":"Unauthorized","message":"Access credentials are invalid" [HTTP 401]
garbage token, GET /docs/report    -> "code":401,"status":"Unauthorized","message":"Access credentials are invalid" [HTTP 401]
asha, GET /docs/report             -> upstream got GET /docs/report X-User-Id="34cea89f-6e59-41f1-9bf8-58497f15323d" X-User-Email="asha@example.com" Authorization-present=true [HTTP 200]
asha, GET /docs/payroll            -> "code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource" [HTTP 403]
ravi, GET /docs/report             -> "code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource" [HTTP 403]

== 5. Hydra: an OAuth client starts an authorization request; Hydra asks *your* login app who the user is
client created: demo-app
Hydra redirects the browser to: http://127.0.0.1:20909/login?login_challenge=<challenge>
login request: client=demo-app skip=False subject='' requested_scope=['openid']
```

### Reading the output

**Block 1: each process answers one kind of question.** Kratos's public port refuses `whoami` without a credential (401) and its admin port lists identities without asking for any credential at all. Hydra's admin port has no `/admin/identities` (404) because Hydra stores no users. Keto knows only the namespaces from the permission model. Oathkeeper knows only its rules. No component holds another's data.

**Block 2: identities live in Kratos.** Registration through Kratos's native flow returned an identity ID (a UUID Kratos chose, which cannot be chosen or changed, per the comment on `Identity.ID` in `identity/identity.go`) and a session token with the `ory_st_` prefix.

**Block 3: permissions live in Keto, and your app writes them.** Keto accepted a tuple saying Asha's identity is a viewer of document `report`. Kratos was not involved. Keeping Keto in sync with your data is your application's job, a recurring theme of [[09 - Integrating Keto into Apps and Gateways]].

**Block 4: Oathkeeper composes the others.** Without a token, or with a token Kratos does not recognise, Oathkeeper answered 401 itself and the upstream never saw the request. With Asha's token, Kratos's `whoami` answered 200, Keto allowed `report`, and the upstream received `X-User-Id` and `X-User-Email`. The same token for `payroll` passed authentication but failed authorization (403). Ravi has a perfectly valid session but no tuple, so he got 403 too. Authentication and authorization failed separately and visibly, which is exactly the separation [[02 - Authentication, Authorization and Auditing]] asked for.

Note `Authorization-present=true`. Oathkeeper forwarded Asha's Kratos session token to the upstream along with the new headers. The upstream now holds a credential that can call Kratos as Asha. If the upstream does not need it, do not pass it on. Oathkeeper's `header` mutator only sets headers (`session.SetHeader` in `pipeline/mutate/mutator_header.go`), so it can overwrite `Authorization` but has no delete operation; the `id_token` mutator replaces `Authorization` with a short-lived signed JWT (`pipeline/mutate/mutator_id_token.go`). [[03 - Edge Authentication Patterns]] compares the options.

**Block 5: Hydra delegates login.** Hydra accepted the authorization request (PKCE challenge included) and immediately redirected the browser to the login URL from its configuration with a `login_challenge`. Its admin API shows a login request with an empty `subject` and `skip=False`: Hydra is waiting for some application to tell it who the user is. That application is yours, and [[03 - The Login and Consent Challenge Flow]] shows it end to end.

> [!warning] Version strings in source builds
> Binaries built with plain `go build` report `Version: master` from `kratos version` and `master` in their logs, because the version is injected at release time through linker flags. The demos in this book identify the version by the git tag of the source tree they were built from (`git describe --tags` printed `v26.2.0`). Release binaries and the `oryd/*:v26.2.0` images report the real version, and so do binaries from `demos/build-ory.sh`, which now passes those linker flags.

## Editions: open source, Enterprise License, Network

Ory ships the same servers in three ways. The operational differences are large; Module 04's last chapter, [[03 - Ory Network vs Self-Hosted vs Enterprise License]], compares them in depth. Here is what you need now:

| | Open source (this book) | Ory Enterprise License (OEL) | Ory Network |
|---|---|---|---|
| Who runs it | You | You | Ory (managed service) |
| Licence | Apache-2.0 | Commercial | Commercial service |
| Releases | Only `.0` builds, on GitHub and Docker Hub | Every internal build, patch releases between `.0` releases, private registries | Continuous |
| Extra features | None | Kratos organizations and multi-tenancy, Hydra Resource Owner Password Credentials grant, zero-downtime migrations, CockroachDB multi-region | Everything in OEL plus managed operations and a console |
| Admin API authentication | None (network only) | Per OEL documentation | API keys |

Sources: the OEL introduction says OEL "activates functionality not available in the open source builds, such as B2B organizations and multi-tenancy in Ory Kratos and the OAuth 2.0 Resource Owner Password Credentials (ROPC) grant in Ory Hydra" and lists zero-downtime migrations and multi-region deployments ([OEL introduction](https://www.ory.com/docs/oel/getting-started), read 2026-11-29). Ory's versioning announcement defines the release policy: for open source "Only .0 versions are promoted", while OEL means "Every internal release gets a version" and "Distributed through private registries" ([Announcing Ory OSS v25.4.0](https://www.ory.com/blog/ory-oss-v25-4-0-new-release-announcement-versioning-scheme), 2025-11-10). The Network describes itself as running "the same Apache 2.0 licensed software available on GitHub" ([Introduction to Ory Network](https://www.ory.com/docs/network/getting-started), read 2026-11-29).

The source code shows the boundary too. Kratos's configuration schema at v26.2.0 contains an `organizations` key described as "Only effective in the Ory Network" and an `enterprise` key described as "Only effective in the Ory Network or with a valid license" (`embedx/config.schema.json`). Kratos's UI node groups include `captcha` and `saml`, each commented "Available in OEL" (`ui/node/node.go`). The open-source binary parses this configuration but does not act on it.

> [!danger] The open-source patch cadence
> Open source gets only `.0` releases. Between them, fixes for vulnerable dependencies reach OEL customers first. Ory's OEL page described open-source builds as suited to "deployments where occasional downtime for upgrades is acceptable and CVE patching is not required" (documentation source, July 2026). Read again on 2026-12-04, the [OEL introduction for self-hosters](https://www.ory.com/docs/self-hosted/oel) says "deployments where occasional upgrade downtime is acceptable", warns that "Community-only updates, without the Ory Continuous Security License, can lag and are not tested at the same scale", and offers guaranteed CVE patching for open source through a separately sold Ory Continuous Security License. If you run open source in production, you own image scanning, rebuilding with patched dependencies, and network isolation. [[13 - Operating Identity in the Homelab]] turns that into a routine.

The features this book cannot use, and the open-source route it takes instead, are listed once in the root [[IAM and Ory/_landing#What the open-source edition does not include|landing page]]: Kratos organizations (use Polis plus your own tenant model and Keto), SCIM into Kratos (use Polis Directory Sync), the Hydra password grant (not needed, see [[11 - Legacy Grants - Implicit and Password]]), and zero-downtime migrations and multi-region (maintenance windows and single-region designs).

## One version number for everything

Until 2025 every Ory project had its own version line. The versioning announcement lists the last ones: "Hydra v2.3.0 (January 2025)", "Kratos v1.3.1 (October 2024)", "Keto v0.14.0 (March 2025)" and "Oathkeeper v0.40.9 (January 2025)". It then introduced calendar versioning with the format `YY.Q.B[-TAG]`: two-digit year, quarter, and a build number "incremented with every enterprise release", with open-source releases "always published as .0 builds" ([Announcing Ory OSS v25.4.0](https://www.ory.com/blog/ory-oss-v25-4-0-new-release-announcement-versioning-scheme)).

The GitHub releases API (read 2026-11-29) shows how that played out:

| Repository | Before | Shared versions |
|---|---|---|
| Kratos | v1.3.1 (2024-10-28) | v25.4.0 (2025-11-07), v26.2.0 (2026-03-20) |
| Hydra | v2.3.0 (2025-01-17) | v25.4.0 (2025-11-07), v26.2.0 (2026-03-20) |
| Keto | v0.14.0 (2025-03-06) | v25.4.0 (2025-11-07), v26.2.0 (2026-03-20) |
| Oathkeeper | v0.40.9 (2025-01-30) | v25.4.0 (2025-11-07), v26.2.0 (2026-03-20) |
| Polis | v1.52.1 (2025-07-14) | v26.2.0 (2026-03-20); there is no Polis v25.4.0 release |

What the shared number buys you: a Kratos and a Hydra with the same version were released together, so "which Hydra goes with this Kratos" has an obvious answer. What it does not buy you: compatibility guarantees across a version jump, or a publication date you can read from the number (v26.2.0 was published on 2026-03-20). Read each component's changelog before upgrading.

Two more details. The Polis Docker image keeps its old name and drops the `v`: `boxyhq/jackson:26.2.0` (Polis is the former BoxyHQ Jackson). And Ory has started a sixth server under the same scheme, Talos, an API key service (Go, Apache-2.0), whose first non-pre-release tag, also called v26.2.0, was published on 2026-06-04 (GitHub releases API). This book covers API keys as a concept in [[15 - API Keys and Service Credentials]] and does not use Talos.

## How it looks in Ory

This whole chapter is about Ory, so here the useful thing is a checklist of the configuration keys that wire the components together. Each is covered in the chapter named:

| Wire | Where it is configured | Chapter |
|---|---|---|
| Kratos to its UI | `selfservice.flows.<flow>.ui_url` in Kratos | [[03 - Self-Service Flows Explained]] |
| Kratos as Hydra's login provider | `oauth2_provider.url` in Kratos; `urls.login`, `urls.consent` in Hydra | [[09 - Hydra and Kratos Together]] |
| Oathkeeper to Kratos | `authenticators.cookie_session` or `bearer_token`, `check_session_url` pointing at `/sessions/whoami` | [[02 - Oathkeeper Rules]] |
| Oathkeeper to Hydra | `authenticators.oauth2_introspection`, pointing at Hydra's admin introspection endpoint | [[03 - Edge Authentication Patterns]] |
| Oathkeeper to Keto | `authorizers.remote_json` pointing at Keto's `/relation-tuples/check` | [[09 - Integrating Keto into Apps and Gateways]] |
| Kratos to Polis | A generic OIDC provider entry under `selfservice.methods.oidc.config.providers` | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| Kratos to your services | Web hooks under `selfservice.flows.<flow>.after.hooks` | [[09 - Hooks, Webhooks and Customization]] |

## In the homelab

Today each homelab tool authenticates on its own: Grafana has its admin login, Airflow its own login, and vmui and VictoriaLogs have none (the homelab repository's `todo.md` lists "Login wall for vmui with an Envoy Gateway SecurityPolicy"). Envoy Gateway v1.9.1 is already the edge. That shapes the capstone's choices: Kratos for identities and sessions and Hydra for OIDC towards Grafana and Airflow are clear needs, Keto is needed only once permissions go beyond "logged in or not", and Oathkeeper competes with features Envoy Gateway already has. Which of these to deploy is your decision, prepared in [[02 - Capstone Architecture Options and Trust Boundaries]] and [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| "Hydra doesn't show a login page" | Hydra never renders one. It redirects to `urls.login`; if nothing serves that URL, the browser shows an error from whatever is (or is not) there |
| Users exist in Kratos but OAuth clients get no ID token | Kratos is not an OAuth server; Hydra issues tokens. Either Kratos is not wired as Hydra's login provider, or the client never talks to Hydra |
| Roles stored in Kratos traits are changed by users | Traits are user-editable through the settings flow; authorization data belongs in Keto, `metadata_admin` or your own database ([[02 - Identity Schemas and Traits]]) |
| Oathkeeper returns 401 for every request | `check_session_url` unreachable or pointing at the wrong port; `subject_from` does not match Kratos's response (`identity.id`) |
| Oathkeeper returns 403 for everyone | Keto has no tuple for the subject, or the payload template builds the wrong subject (subject ID versus subject set) |
| An internet scan finds `/admin/identities` | The admin port is exposed. It has no authentication in open source |
| Mixed versions behave oddly together | Components from different release lines. Pin all of them to the same version |
| A "fixed in Ory" CVE is still present | The fix shipped in an OEL patch build; open source waits for the next `.0` |

## Debugging

- **Ask each component directly.** Every server has `/health/alive` and `/health/ready`. Kratos `GET /sessions/whoami` with the user's cookie or token tells you whether the session is valid. Hydra's admin `GET /admin/oauth2/auth/requests/login?login_challenge=…` shows what Hydra is waiting for. Keto's `GET /relation-tuples/check/openapi` returns `{"allowed": …}` with HTTP 200 either way, which is easier to read than the 403 of `/relation-tuples/check`. Oathkeeper's `GET /rules` shows which rules it loaded, and its `/decisions` endpoint lets you test a rule without an upstream.
- **Follow the credential.** For each hop, write down which credential is presented (cookie, session token, access token, login challenge) and who validates it. Most integration bugs are a credential arriving at a component that cannot read it, for example a Kratos cookie sent to Hydra.
- **Turn on JSON logs for every component** and correlate by time. Kratos, Hydra, Keto and Oathkeeper all accept `log.format: json` and `log.level`. Kratos accepts `warning`; Hydra, Keto and Oathkeeper reject it and want `warn`, which this demo found out the hard way ([[06 - Reading Ory Logs and Errors]]).
- **Check the version of every component**, preferably from the image tag or release binary.

## When to use which component

| You need… | Deploy | Not needed |
|---|---|---|
| Sign-up, login, MFA, recovery and sessions for your own web or mobile app | Kratos | Hydra (unless other apps need OIDC), Oathkeeper |
| Your own apps, or tools like Grafana, to log in through a central OIDC provider | Kratos and Hydra | Oathkeeper (if the apps do OIDC themselves) |
| Third parties to call your API on behalf of your users, with consent | Hydra (plus Kratos or another user store behind it) | |
| Fine-grained, relationship-based permissions ("can Asha edit this folder?") | Keto | |
| Coarse "logged in or not" at the edge for apps with no login of their own | Oathkeeper, or your gateway's built-in OIDC or external authorization | Keto, until permissions get finer |
| Enterprise customers to log in with their SAML or OIDC IdP, or to push users via SCIM | Polis | Kratos organizations (not in open source) |
| Machine-to-machine tokens for your services | Hydra (client credentials) | Kratos |

## Key takeaways

- Ory is five separate open-source servers: Kratos (identities, flows, sessions), Hydra (OAuth 2.0 and OIDC tokens), Keto (permissions), Oathkeeper (edge decisions) and Polis (enterprise SSO and SCIM bridge).
- Each component stores only its own data. Kratos knows users, Hydra knows clients and tokens, Keto knows relationships, Oathkeeper knows rules. They meet over HTTP: `whoami`, login and consent challenges, permission checks.
- Hydra never shows a login page and stores no users; your app (often backed by Kratos) answers its login challenge.
- Keto never learns anything you do not write into it. Keeping tuples in sync with your data is your job.
- Admin APIs have no authentication in the open-source builds. Network isolation is the control.
- Open source gets only `.0` releases; OEL adds patch builds and enterprise features (Kratos organizations, the Hydra password grant, zero-downtime migrations). Ory Network is the managed service.
- Since v25.4.0 (v26.2.0 for Polis) all components share one calendar-style version number. The book pins v26.2.0.

## Common misconceptions

- **"Kratos is Ory's OAuth server."** Kratos is the identity and session server. Hydra issues OAuth 2.0 and OIDC tokens. They are designed to work together, not to replace each other.
- **"Hydra has a user database."** It stores clients, consent grants and tokens. Who the user is comes from your login app, for each login.
- **"Keto authenticates users."** Keto answers "may subject S do R on object O" for whatever subject you give it. It trusts the caller completely.
- **"Oathkeeper replaces authorization in the services behind it."** It makes coarse decisions at the edge. The service still has to check that Asha may touch this particular record, because requests can arrive by other paths and edge rules drift.
- **"Open source and Ory Network are the same product, one is just hosted."** The core servers are the same code, but organizations, SCIM into Kratos, the password grant, zero-downtime migrations and patch builds are not in open source.
- **"The same version number means guaranteed compatibility."** It means released together. Read the changelogs.

## Self-check questions

1. Which component stores each of these: a password hash, an OAuth refresh token, the fact that Asha may edit folder `finance`, an access rule for `/api/*`, a customer's SAML IdP metadata?
2. In the demo, Ravi had a valid session but got 403 on `/docs/report`. Which component said no, and what would make it say yes?
3. Why did Hydra's admin API return 404 for `/admin/identities`?
4. What did the upstream receive besides `X-User-Id` and `X-User-Email`, and why might that be a problem?
5. Name two features you give up by choosing open source over OEL, and the book's open-source route for each.
6. How many Ory components are needed for a single web app with email and password login and no third-party API access?

> [!success]- Answers
> 1. Password hash: Kratos (`identity_credentials`). Refresh token: Hydra. "Asha may edit `finance`": Keto, as a relationship tuple your app wrote. Access rule: Oathkeeper (from its rule repository). SAML IdP metadata: Polis.
> 2. Keto. Oathkeeper's `remote_json` authorizer asked Keto whether `User:<ravi>` may `view` `Document:report`; with no `viewers` tuple, Keto answered 403. Writing the tuple `Document:report#viewers@User:<ravi>` would make it say yes.
> 3. Hydra has no identities API because it stores no users. It learns the subject from your login app at each login.
> 4. The `Authorization: Bearer ory_st_…` header, Asha's Kratos session token. The upstream can now act as Asha towards Kratos (read her session, list her sessions, log out her other devices). If the upstream does not need it, replace it with a short-lived token or strip it.
> 5. Any two of: Kratos organizations (use Polis plus your own tenant model and Keto); SCIM into Kratos (use Polis Directory Sync); the Hydra password grant (do not use it; use the authorization code flow); zero-downtime migrations (maintenance windows); multi-region (single-region design); patch builds (rebuild and scan images yourself).
> 6. One: Kratos. Add Hydra only when other applications need OIDC from you or third parties need OAuth access to your API.

## Exercises

1. Extend the demo's permission model with an `editors` relation and an `edit` permission that editors and owners get, then add an Oathkeeper rule for `PUT /docs/<name>` that checks `edit`. Verify with curl that Asha can view but not edit until you write the tuple.
2. Replace the `bearer_token` authenticator with `cookie_session` and drive the demo with a browser login instead of a native flow. What changes in the request Oathkeeper sends to Kratos?
3. Add the `id_token` mutator so the upstream receives a signed JWT instead of the Kratos token. Generate the signing key at run time, and decode the JWT the upstream receives with a local tool.
4. Draw the map from this chapter for an application you know: which boxes would you deploy, which would you skip, and why?

## What changed in your mental model?

Before: "Ory" was one identity product with several names. After: it is five servers with sharp boundaries. Kratos knows people and sessions, Hydra knows applications and tokens, Keto knows relationships, Oathkeeper sits at the edge and asks the others, and Polis translates enterprise SSO into OAuth. Each trusts the others only through explicit HTTP calls, and the admin side of each is open to anyone who can reach it. Deploying Ory means choosing the boxes your system needs, not installing all of them.

## Can you explain this to a teammate?

In two minutes, explain to a teammate who says "let's add Ory for login" which Ory components your product needs and why. A good explanation names what each chosen component stores, which component answers "who is this?" and which answers "may they do this?", says why Hydra is or is not needed, mentions that admin APIs must stay private, and states which edition you are choosing and what that costs.

## Red-team this design

> A team runs Kratos, Hydra, Keto and Oathkeeper in one Kubernetes namespace behind one ingress that routes `/admin/*` to whichever service owns the path "for the internal dashboard". Users' roles (`admin`, `viewer`) are stored as a Kratos trait so the frontend can show the right menu. Oathkeeper authenticates requests with `cookie_session` and forwards the original `Cookie` header to every upstream. Keto is "for later". Kratos is v26.2.0, Hydra is v25.4.0 because "it was already deployed", and images are pulled with the `latest` tag in staging.

What can go wrong?

> [!success]- Discussion
> - **Admin APIs on the public ingress.** Kratos and Hydra admin APIs have no authentication in open source. Anyone who can reach `/admin/identities` can read, create and delete users, export password hashes (`?include_credential=password`), and Hydra's admin API can accept logins for any subject. Admin ports belong on a private network only.
> - **Roles in traits.** Traits are user-editable through the settings flow. Any user can make herself `admin`. Roles belong in Keto, `metadata_admin`, or the app's own database.
> - **Forwarding the session cookie upstream.** Every upstream receives a credential that works against Kratos as the user. One compromised or logging upstream leaks sessions for everyone who used it.
> - **No authorization anywhere.** With Keto "for later" and Oathkeeper only authenticating, every logged-in user reaches every upstream route.
> - **Mixed versions.** Kratos v26.2.0 and Hydra v25.4.0 come from different release lines. Pin all components to one version.
> - **`latest` tags.** Unpinned images change under you and make incidents unreproducible; for open source with no patch releases, pin and scan.

## Common interview and system-design question

*"Design authentication and authorization for a SaaS product that has a web app, a mobile app, a public API for partners, and enterprise customers who want SSO."* A strong answer separates concerns: an identity and session service (Kratos) for the web and mobile apps, with cookie sessions for the browser and session tokens for mobile; an OAuth 2.0 / OIDC server (Hydra) for partner API access with scopes and consent, using the identity service as its login provider; a permission service (Keto) for per-object authorization, fed by the application; an enterprise SSO bridge (Polis) for customer SAML and OIDC, plus SCIM for provisioning; and optionally an edge proxy for coarse checks. It names the trust boundaries (public versus admin APIs), says where each decision is made, discusses which components can be skipped at first, and is honest about the open-source versus commercial trade-offs.

## What to build next

Run the demo in `demos/04-ory/00-01-ecosystem-map/`, then break it on purpose: stop Keto and watch what Oathkeeper returns; point `check_session_url` at Kratos's admin port; delete the tuple. Then start the Kratos sub-module with [[01 - What Kratos Is]]. Labs [[Lab 07 - Kratos End to End]], [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] and [[Lab 11 - Protecting an API with Oathkeeper]] build each arrow of the map for real.

**Next:** [[01 - What Kratos Is]]
