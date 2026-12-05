#iam-ory #capstone #kratos

# Capstone identity schema and data model

> [!abstract] What you will learn
> - Where every piece of identity data lives in the capstone: Kratos traits, `metadata_public`, `metadata_admin` and credentials; Kratos sessions; Keto relationships; Hydra clients and grants; and the Postgres databases under them.
> - Three candidate Kratos identity schemas for the homelab (email as the login identifier, GitHub plus passkeys with no password, username plus email), and what each one makes possible or impossible.
> - A candidate Keto permission model for per-tool and per-resource access, keyed by Kratos identity IDs, and the candidate set of Hydra clients with the server settings earlier modules asked for.
> - A captured validation against Kratos, Hydra and Keto v26.2.0: every schema loads and registers a test identity, each refuses what it should, login works only with the identifier the schema names, the Keto model answers the expected checks, and the client set passes the OAuth client audit.
> - The database layout options on the existing CloudNativePG cluster, and which Postgres roles should be reachable from the LAN.
> - The schema, groups, GitHub linking, passkey domain, session lifetime, Keto, client policy and database decisions, each as options with trade-offs and the open item it closes.

## The problem

The first two capstone chapters decided what must be protected and where the checks happen. This chapter decides what the identity platform stores. Getting the data model wrong is expensive in a specific way: the Kratos schema decides which identifiers people log in with, a passkey is bound forever to the domain chosen for it, a role stored in the wrong field is a self-service privilege escalation, and Keto relationships keyed by email addresses keep personal data after the person is deleted. All of these are cheap to choose and costly to change once identities, passkeys and relationships exist.

The model has four stores, each owned by one Ory component, plus the databases under them. Each section below presents candidates and their consequences; the captured run then validates every candidate against Ory v26.2.0 so that whichever you choose is known to load and work. The choices are yours, in "Decisions for you".

## The data model at a glance

```mermaid
flowchart LR
    subgraph KR["Kratos (database kratos)"]
        ID["Identity: id (UUID), schema_id, state"]
        TR["traits: user-editable, validated by the schema"]
        MP["metadata_public: admin-written, in every whoami"]
        MA["metadata_admin: admin-only"]
        CR["credentials: password hash, oidc github:numeric-id, passkeys, TOTP seed, lookup secrets"]
        SE["sessions"]
        ID --> TR
        ID --> MP
        ID --> MA
        ID --> CR
        ID --> SE
    end
    subgraph KE["Keto (database keto)"]
        TU["Relationships: Tool:grafana#admins@Group:platform-admins#members"]
    end
    subgraph HY["Hydra (database hydra)"]
        CL["OAuth clients: grafana, airflow, homelab-cli, ci-deployer"]
        GR["Login sessions, consent grants, token signatures, signing keys"]
    end
    ID -->|"subject = identity id"| TU
    ID -->|"subject = identity id"| GR
```

| Store | Holds | Who writes it | Who reads it | Covered in |
|---|---|---|---|---|
| Kratos traits | Profile data the schema defines (email, name, username) | The person, through self-service flows; admins | Everyone with the session | [[02 - Identity Schemas and Traits]] |
| Kratos `metadata_public` | Admin-assigned data the person may see, such as groups | Admin API only | The person (it is in `whoami`), the gateway, the consent app | Same |
| Kratos `metadata_admin` | Admin-only data: onboarding notes, upstream IDs | Admin API only | Admin API only | Same |
| Kratos credentials | Password hash, GitHub link, passkeys, TOTP seed, recovery codes | Self-service flows; admin import | Kratos; the admin API can export some ([[10 - Admin APIs and Identity Management]]) | [[12 - Kratos Persistence and Database Model]] |
| Kratos sessions | Session records, devices, authentication methods | Kratos | `whoami`, admin API | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| Keto relationships | Who relates to what (groups, tool roles, per-resource grants) | Your admin tooling through Keto's write API | Gateway, consent app, your tools | [[03 - Namespaces, Relations, Tuples and Subject Sets]] |
| Hydra | Clients, login sessions, consent grants, token signatures, JSON Web Keys | Admin API (clients), Hydra itself | Tools via OIDC; admin API | [[10 - Hydra Configuration, Database and Deployment]] |

Ory's documentation states the visibility rules for the two metadata fields: metadata "can't be updated or modified by the identity owner", and it warns that "Metadata is not validated using the identity's JSON schema" (quoted in [[02 - Identity Schemas and Traits]]). The first property is why roles never go in traits ([[12 - Threat Model - Privileged and Admin Users]]); the second is why the code that writes metadata must validate it itself.

## Candidate Kratos identity schemas

A Kratos identity schema is a JSON Schema for the traits, with an `ory.sh/kratos` extension on each trait that tells Kratos what the trait is for. In v26.2.0 the extension (defined in `embedx/identity_extension.schema.json`) can mark a trait as the identifier for `password`, `webauthn` or `code` credentials, the `display_name` of `passkey` credentials, the `account_name` shown in TOTP apps, and the address used for `verification` and `recovery` (`email` or `sms`). GitHub sign-in needs no trait at all: Kratos stores the GitHub link as an `oidc` credential identified by `github:<numeric GitHub user ID>` ([[07 - Social Sign-In and Account Linking]]).

Three candidates cover the login-method options from decision D4 of [[01 - Capstone Requirements and Inventory]]. All three use `additionalProperties: false`, so no unplanned trait (such as a `groups` trait a person could edit) can appear.

**S1: email is the login identifier.** Password, one-time code by email, passkey and TOTP all key off the email; verification and recovery go to it.

```json
{
  "$id": "https://schemas.lab.sanskararora.in/s1-email.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Person (S1: email is the login identifier)",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "maxLength": 320,
          "title": "Email",
          "ory.sh/kratos": {
            "credentials": {
              "password": { "identifier": true },
              "code": { "identifier": true, "via": "email" },
              "passkey": { "display_name": true },
              "totp": { "account_name": true }
            },
            "verification": { "via": "email" },
            "recovery": { "via": "email" }
          }
        },
        "name": { "type": "string", "maxLength": 100, "title": "Display name" }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

**S2: GitHub sign-in and passkeys, no password identifier.** The email trait keeps only `passkey`, `totp` and `verification`; nothing marks a password or code identifier, and there is no `recovery` address, so recovery is an admin-issued link ([[10 - Admin APIs and Identity Management]]).

**S3: username logs in, email only for verification and recovery.** A lower-case `username` with the pattern `^[a-z0-9][a-z0-9-]{2,31}$` is the password identifier, the passkey display name and the TOTP account name; the email is required but cannot be used to log in.

| Schema | Login methods it enables | Needs a mail sender | Pros | Cons |
|---|---|---|---|---|
| S1 email | Password, email code, passkey, TOTP, GitHub | Yes (verification, recovery, codes) | Meets requirement R3 literally | Passwords to protect: edge rate limits, `min_password_length` 15 and the rest of [[01 - Threat Model - Password Authentication]]; email ownership becomes account ownership |
| S2 GitHub plus passkeys | GitHub, passkey, TOTP | Only for verification, optional | No password to steal or stuff; smallest attack surface | GitHub outage or a lost GitHub account needs the passkey or an admin; recovery is manual |
| S3 username | Password by username, passkey, TOTP, GitHub | Yes (verification, recovery) | Login name independent of the email address; the pattern rules out look-alike Unicode names | Usernames can be guessed; the email cannot be used to log in, which surprises people |

> [!info] Standard versus implementation
> The trait rules are JSON Schema draft 7; the `ory.sh/kratos` extension, the `github:<id>` identifier and the lower-casing of identifiers are Kratos behaviour. Lower-casing is visible in the run below: `RAVI@EXAMPLE.COM` logs in as `ravi@example.com`, and a second identity that differs only in case is refused. Module 03 found that Kratos's lower-casing uses Go's `strings.ToLower`, under which a Kelvin sign collides with `k` ([[05 - Identity Resolution]]); S3's ASCII-only pattern avoids that class of collision for usernames.

## Candidate Keto permission model

Groups can live in Kratos `metadata_public` (an admin writes `{"groups": ["platform-admins"]}`, the consent app copies them into a claim, the gateway reads them from `whoami`), or in Keto. Keto pays off when a decision depends on a specific object ("who may trigger this DAG"), not only on a group. The candidate model, in the Ory Permission Language (OPL, a TypeScript subset, [[04 - The Ory Permission Language]]):

```typescript
import { Namespace, Context } from "@ory/keto-namespace-types"

// Subjects are Kratos identity IDs (UUIDs), never emails or usernames.
class User implements Namespace {}

class Group implements Namespace {
  related: {
    members: User[]
  }
}

// One object per tool: grafana, airflow, vmui, logs, jellyfin.
class Tool implements Namespace {
  related: {
    admins: (User | SubjectSet<Group, "members">)[]
    users: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    administer: (ctx: Context): boolean => this.related.admins.includes(ctx.subject),
    use: (ctx: Context): boolean => this.related.users.includes(ctx.subject) || this.permits.administer(ctx),
  }
}

// A per-resource rule inside one tool: who may trigger a given Airflow DAG.
class Dag implements Namespace {
  related: {
    tool: Tool[]
    operators: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    trigger: (ctx: Context): boolean =>
      this.related.operators.includes(ctx.subject) ||
      this.related.tool.traverse((t) => t.permits.administer(ctx)),
  }
}
```

Three rules from Module 04 shape it. Subjects are Kratos identity IDs, because Keto keeps the strings it maps after the relationships are deleted ([[08 - Keto APIs, Deployment and Testing]]). Groups do not nest in this candidate, because nested groups need a larger `max_read_depth`, and Keto denies silently when a check runs out of depth ([[06 - Keto Modeling Cookbook]]). Strict mode is on, so relationships can only be written onto declared relations ([[04 - The Ory Permission Language]]).

## Candidate Hydra clients and settings

Hydra is needed for every tool that speaks OIDC (Grafana, Airflow), for the gateway if it does OIDC itself (architecture option 1), for CLIs and for machine clients. The candidate set:

| Client | Type and authentication | Grants | Redirect URI | Exists only if |
|---|---|---|---|---|
| `grafana` | Confidential, `client_secret_basic` | `authorization_code`, `refresh_token` | `https://grafana.lab.sanskararora.in/login/generic_oauth` | D4 of chapter 02 is A |
| `airflow` | Confidential, `client_secret_basic` | Same | Airflow's callback, to be confirmed for 3.2.2 in [[09 - Grafana and Airflow via OIDC]] | Same |
| `gateway-vmui` | Confidential, `client_secret_basic` | Same | Envoy Gateway's OIDC callback, to be confirmed | D1 of chapter 02 is A |
| `homelab-cli` | Public (`none`) | `authorization_code` with loopback redirect, device code, `refresh_token` | `http://127.0.0.1/callback` (Hydra allows any port on a loopback IP, [[08 - Open Redirects, Fixation, Hijacking and Replay]]) | You build CLIs ([[10 - Securing Your Own Tools, APIs and CLIs]]) |
| `ci-deployer` | Confidential, `private_key_jwt` with an ES256 key | `client_credentials` | None | Machine access goes through Hydra ([[04 - Capstone API Contracts]]) |

The server settings carry the open items from Modules 03 and 04, so that whichever clients you keep start from a hardened base: `oauth2.pkce.enforced: true` (Hydra does not enforce PKCE by default, [[03 - Authorization Code Flow with PKCE]]), `strategies.scope: exact`, dynamic client registration left off, `clients.http.disallow_private_ip_ranges: true`, and `oauth2.device_authorization.user_code.entropy_preset: medium` (default device codes are mixed-case, [[07 - Device Authorization Flow]]). Whether access tokens are opaque or JWTs is decided with the API surface in [[04 - Capstone API Contracts]]; the candidate uses Hydra's default, opaque.

## Validating every candidate

`demos/10-capstone/03-identity-schema/` loads all three schemas into one Kratos (the configuration lists them by ID, and each identity names its `schema_id`), starts Keto with the OPL model in strict mode and Hydra with the candidate settings, and drives them with `verify.py` (Python 3 standard library). It then runs the OAuth client audit from [[03 - Threat Model - OAuth Clients]] against the registered clients and the Hydra configuration. The Kratos configuration enables password (minimum length 15), code, TOTP, lookup secrets, passkeys with the relying-party ID `auth.lab.sanskararora.in`, and a GitHub provider with placeholder credentials that is never contacted; it uses `ciphers.algorithm: xchacha20-poly1305`, which Module 04 asks for before any GitHub tokens are stored.

The core of `verify.py`:

```python
def create(schema, traits, groups, password=True, github=None):
    creds = {}
    if password:
        creds["password"] = {"config": {"password": PW}}
    if github:
        creds["oidc"] = {"config": {"providers": [{"provider": "github", "subject": github}]}}
    return call("POST", KA + "/admin/identities", {
        "schema_id": schema, "traits": traits, "metadata_public": {"groups": groups},
        "metadata_admin": {"onboarded_by": "admin-api"}, "credentials": creds})

# ...

def login(identifier):
    _, flow = call("GET", KP + "/self-service/login/api")
    code, body = call("POST", f"{KP}/self-service/login?flow={flow['id']}", {"method": "password", "identifier": identifier, "password": PW})
    if code == 200:
        return f"200 session for {body['session']['identity']['traits']}"
    msgs = [m["text"] for m in body.get("ui", {}).get("messages", [])] if isinstance(body, dict) else [str(body)[:80]]
    return f"{code} {'; '.join(msgs)}"
```

People: Ravi (an administrator, standing in for you) on S1, Asha (a household member) on S2, Kabir (an identity with no group) on S3. GitHub IDs `1001` to `1003` are made up.

Run it with `demos/10-capstone/03-identity-schema/run.sh` (it needs Kratos, Hydra and Keto from `demos/build-ory.sh`, or `ORY_BIN`). Output (Kratos, Hydra and Keto built from the v26.2.0 tag, Python 3.13.5, captured 2026-11-29; a second run produced byte-identical output, because no identity IDs or secrets are printed):

```text
run on 2026-11-29 with kratos, hydra and keto built from the v26.2.0 tag (keto reports v26.2.0), Python 3.13.5

== 1. Kratos loads the three candidate schemas (GET /schemas on the public port)
  s1-email: Person (S1: email is the login identifier)
  s2-github: Person (S2: GitHub sign-in and passkeys, no password identifier)
  s3-username: Person (S3: username logs in, email only for verification and recovery)

== 2. One test identity per schema (admin API), groups in metadata_public, GitHub link by numeric ID
  s1-email: HTTP 201, credential identifiers {'code': ['ravi@example.com'], 'oidc': ['github:1001'], 'password': ['ravi@example.com']}, metadata_public {'groups': ['platform-users', 'platform-admins']}
  s2-github: HTTP 201, credential identifiers {'oidc': ['github:1002']}, metadata_public {'groups': ['platform-users']}
  s3-username: HTTP 201, credential identifiers {'oidc': ['github:1003'], 'password': ['kabir']}, metadata_public {'groups': ['platform-users']}

== 3. What each schema refuses or does differently
  s3 username 'Kabir.Admin' (pattern ^[a-z0-9][a-z0-9-]{2,31}$): HTTP 400 I[#/traits/username] S[#/properties/traits/properties/username/pattern] does not match pattern "^[a-z0-9][a-z0-9-]{2,31}$"
  s1 with a 'groups' trait (additionalProperties false): HTTP 400 I[#/traits] S[#/properties/traits/additionalProperties] additionalProperties "groups" not allowed
  s2 identity imported WITH a password: HTTP 201, identifiers {'password': []}
    password login as mallory@example.com: 400 The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  s1 second identity 'RAVI@Example.com' (case differs only): HTTP 409 This identity conflicts with another identity that already exists.
  s2 identity for another email, GitHub ID 1001 already linked to ravi: HTTP 409 This identity conflicts with another identity that already exists.

== 4. Password login through an API flow, by schema
  s1 'ravi@example.com':  200 session for {'email': 'ravi@example.com', 'name': 'Ravi'}
  s1 'RAVI@EXAMPLE.COM':  200 session for {'email': 'ravi@example.com', 'name': 'Ravi'}
  s3 'kabir':             200 session for {'username': 'kabir', 'email': 'kabir@example.com'}
  s3 'kabir@example.com': 400 The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  s2 'asha@example.com':  400 The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.

== 5. Keto: the candidate permission model (strict mode), subjects are Kratos identity IDs
  OPL syntax/type check: 0 errors
  8 relationships written: HTTP [201]
  ravi (platform-admins)           grafana#use=allow  grafana#administer=allow  vmui#use=allow  backup_check#trigger=allow
  asha (household, DAG operator)   grafana#use=allow  grafana#administer=deny  vmui#use=deny  backup_check#trigger=allow
  kabir (no group)                 grafana#use=deny  grafana#administer=deny  vmui#use=deny  backup_check#trigger=deny

== 6. Hydra: register the candidate clients
  grafana       HTTP 201 auth client_secret_basic, grants authorization_code,refresh_token
  airflow       HTTP 201 auth client_secret_basic, grants authorization_code,refresh_token
  gateway-vmui  HTTP 201 auth client_secret_basic, grants authorization_code,refresh_token
  homelab-cli   HTTP 201 auth none, grants authorization_code,refresh_token,device_code
  ci-deployer   HTTP 201 auth private_key_jwt, grants client_credentials

== 7. Audit of the registered clients and hydra.yml (demos/08-threat-models/03-oauth-clients/audit.py)
  INFO   airflow        shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   airflow        no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   airflow        no owner recorded: nobody is accountable for this client
  INFO   ci-deployer    no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   ci-deployer    no owner recorded: nobody is accountable for this client
  INFO   gateway-vmui   shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   gateway-vmui   no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   gateway-vmui   no owner recorded: nobody is accountable for this client
  INFO   grafana        shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   grafana        no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   grafana        no owner recorded: nobody is accountable for this client
  INFO   homelab-cli    no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   homelab-cli    no owner recorded: nobody is accountable for this client
  5 clients audited: 0 HIGH, 0 MEDIUM, 13 INFO
  audit.py exit code: 0
```

### Reading the output

- **Sections 1 and 2, every schema loads and registers.** Kratos served all three schemas and created one identity on each. The credential identifiers show what each schema made possible: S1 gave Ravi a password identifier and a code identifier on his email; S2 gave Asha only the GitHub link (`github:1002`); S3 gave Kabir a password identifier on his username, not his email. Groups landed in `metadata_public`, where a person can read them but not change them.
- **Section 3, what the schemas refuse.** S3's pattern refused `Kabir.Admin`. S1 refused a `groups` trait, because `additionalProperties: false` stops anyone (including a self-service settings flow) from adding fields the schema does not declare. Two conflicts returned `409`: an email that differs only in case (identifiers are lower-cased before the uniqueness check), and a second identity claiming a GitHub ID already linked to Ravi, so one GitHub account can never sign in as two people.
- **Section 3, a silent no-op.** Importing a password onto an S2 identity succeeded with `201`, but the credential has no identifier (`{'password': []}`), so it can never be used to log in. Kratos does not reject credentials the schema gives no identifier to; an import script that assumes "201 means the password works" is wrong for S2.
- **Section 4, login follows the schema.** S1 logged in with the email in any case. S3 logged in with the username only; its email was refused. S2 had no password login at all. The error message is the same in each refusal, so a caller cannot tell which part was wrong.
- **Section 5, the Keto model.** The model passed Keto's syntax and type check in strict mode. Ravi's group membership made him administrator of Grafana and vmui and, through `traverse` from the DAG to its tool, allowed to trigger the DAG. Asha could use Grafana as a household member and trigger the one DAG she operates, but not administer anything or open vmui. Kabir, with an identity and no relationships, was denied everything. Subjects were the identity UUIDs from section 2.
- **Sections 6 and 7, the clients.** All five candidates registered under the hardened settings (PKCE enforced for every client, exact scopes). The audit found no HIGH or MEDIUM issues; its INFO lines are the three remaining choices for decision D7: shared secrets versus `private_key_jwt` for the tool clients, audience restriction, and recording an owner for each client.

## How it looks in Ory

- **Kratos** validates traits against the schema on every write (`identity/validator.go` uses the schema plus the extension in `embedx/identity_extension.schema.json`), derives credential identifiers from the extension, and lower-cases identifiers. Several schemas can be loaded at once (`identity.schemas`, one `default_schema_id` for self-service registration), which is how the run tested all three; in production you would normally keep one, plus a second only during a migration ([[02 - Identity Schemas and Traits]]).
- **Kratos sessions** carry the lifetime decisions: `session.lifespan` (default 24 hours), `session.cookie.persistent` (default true, which is why the cookie in the previous chapter's run had an `Expires` date), no idle timeout, and `session.whoami.required_aal` for MFA enforcement ([[05 - Sessions, Cookies and Tokens in Kratos]], [[08 - MFA, Passkeys and Step-Up in Kratos]]).
- **Keto** stores relationships, not identities; it never learns what an identity ID means. Its write API has no authentication, so its NetworkPolicy belongs with the admin-API decision of [[02 - Capstone Architecture Options and Trust Boundaries]].
- **Hydra** keys consent and login sessions by subject, which is the Kratos identity ID when Kratos is the login provider ([[09 - Hydra and Kratos Together]]). Each client has a `skip_consent` field (`client/client.go`); whether first-party tools skip the consent screen is decision D7.

## In the homelab

The lab's Postgres is the CloudNativePG cluster `pg` in namespace `databases`: two instances of Postgres 18.7, synchronous replication while both run, `grafana` as the bootstrap database and `airflow` added with a `Database` resource. A comment in `apps/homelab/postgres/cluster.yaml` records the convention: "Each application the user develops (and Airflow) gets its own schema named after its role, owned by that role." The additional Service `pg-lan` exposes the read-write primary at `10.10.10.3` to `192.168.0.0/24` and `10.10.0.0/16`, and the cluster has no backups ([[01 - Capstone Requirements and Inventory]], gap G8).

Following that convention, the Ory stores would be three roles and three databases (`kratos`, `hydra`, `keto`), each with a schema named after its role, created by `managed.roles` entries and `Database` resources. Every Ory component runs its own migrations against its own DSN ([[10 - Databases, Migrations and Backups]]). Nothing has been added to the lab repository.

> [!danger] Production-critical
> A read of the Kratos `sessions` table is a login: Kratos stores session tokens verbatim ([[04 - Sessions in Depth]]). Any role that can read the Kratos database, from anywhere `pg-lan` is reachable, can become any logged-in user. The same applies to Hydra's database together with `secrets.system`.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A person promotes themselves to admin through the settings page | Role or group stored in a trait instead of `metadata_public`, `metadata_admin` or Keto |
| Imported users cannot log in although the import returned `201` | The schema gives the imported credential no identifier (section 3, S2) |
| Two accounts for one person after a case change in their email | Identity matched outside Kratos without lower-casing; Kratos itself refuses case duplicates |
| Every passkey stops working after a hostname change | The passkey relying-party ID was tied to the old hostname (D4) |
| A Keto check is denied although the relationships look right | Depth limit reached silently, or a relationship written onto an undeclared relation that strict mode refused |
| A deleted person's email still appears in Keto's database | Emails used as Keto subjects; Keto keeps mapped strings after deletion |
| Grafana login fails after enabling PKCE enforcement in Hydra | Grafana's `use_pkce` still off |
| Everyone is logged out after every Helm upgrade | Secrets generated by the chart instead of supplied ([[09 - Running Ory on Kubernetes]]) |

## Debugging

- **Read the identity as Kratos stores it.** `GET /admin/identities/{id}?include_credential=password&include_credential=oidc` on the admin port shows the credential identifiers. An empty identifier list means the credential cannot be used.
- **Check the schema Kratos actually serves.** `GET /schemas` on the public port lists the loaded schemas; a typo in `url` shows up as a missing entry or a startup error.
- **Explain a Keto decision.** `GET /relation-tuples/expand` on the read port shows the tree behind a permission ([[05 - Check, Expand, List and Graph Traversal]]).
- **Audit clients after every change.** Re-run `audit.py` against the Hydra admin API; treat any HIGH finding as a failed deployment.

## When to use which store

| Data | Store | Why |
|---|---|---|
| Email, display name, username | Kratos traits | The person maintains them; the schema validates them |
| Platform groups (coarse: platform-users, platform-admins) | `metadata_public` or Keto (D2) | Admin-written; visible to the gateway and consent app |
| Onboarding notes, GitHub login name at onboarding, ticket references | `metadata_admin` | Admin-only, never in `whoami` |
| Per-tool roles and per-object grants (who may trigger this DAG) | Keto | Relationship questions, with a check API |
| Tool roles inside a tool that maps a claim (Grafana) | A `groups` claim built at consent from the source above | The tool keeps its own role model |
| OAuth clients, consent grants | Hydra | Only Hydra issues tokens |
| Secrets (`secrets.system`, `secrets.cookie`, client secrets) | Kubernetes Secrets or the planned key vault | Not identity data, but losing them breaks identity data ([[06 - Deploying Kratos and Hydra with Flux]]) |

## Decisions for you

Every decision below is yours. Each lists options with trade-offs and names the open item it closes.

### D1. Which identity schema

Closes: "DECIDE: keep Kratos password method at all, or GitHub-only" ([[01 - Threat Model - Password Authentication]]) at the data level; D4 of [[01 - Capstone Requirements and Inventory]] chooses the methods, this decision the schema that implements them.

| Option | Pros | Cons |
|---|---|---|
| A. S1 email | Every requirement from R2 to R4 (password, verification, recovery, TOTP, passkeys, GitHub) | Password hardening, a mail sender with SPF and DKIM, edge rate limits |
| B. S2 GitHub plus passkeys | No passwords; no mail sender needed except for verification | Manual recovery; GitHub becomes the main way in |
| C. S3 username | Login name independent of email; ASCII-only names | Email cannot log in; still needs password hardening and mail |

### D2. Where groups and roles live

Closes: "DECIDE capstone ... where groups come from (Kratos metadata_public, Keto, GitHub teams)" ([[12 - Self-Hosted Platform SSO]] decision 2); "Never keep tenant or role in Kratos traits" ([[11 - Threat Model - Multi-Tenant SaaS]]) is a rule all options follow.

| Option | Pros | Cons |
|---|---|---|
| A. `metadata_public.groups` only | One store; no Keto to run; visible in `whoami` for the gateway | Only coarse groups; per-object rules end up in each tool |
| B. Keto (the candidate model) | Per-tool and per-object rules; one check API for gateway, consent app and your tools | Another service on the login path; write API needs network isolation; depth limits to test |
| C. GitHub teams, copied at login | Teams already managed in GitHub | Depends on GitHub at every login; needs organisation scopes; stale until the next login |

### D3. How GitHub identities are trusted and linked

Closes: "DECIDE GitHub federation rules: ... accept unverified GitHub emails or not" ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]); "Kratos trusts the Jsonnet mapper for email verified" ([[09 - Threat Model - OIDC Federation]]). Who may register at all is decided in [[07 - Federating GitHub]].

| Option | Pros | Cons |
|---|---|---|
| A. Link only by numeric GitHub ID imported by an admin; mark email verified only from GitHub's verified flag | No linking by email; ID survives username changes; the run showed one GitHub ID cannot be linked twice | Admin needs each person's numeric ID |
| B. Accept GitHub's primary email as verified whenever GitHub returns one | Smoother onboarding | Trusts GitHub's email semantics; an unverified address could claim a Kratos identity's email |
| C. Never mark GitHub emails verified; require Kratos's own email verification | Kratos proves the address itself | Needs a mail sender; one more step for every person |

### D4. The passkey relying-party ID

Closes: "DECIDE passkey RP ID (domain passkeys are bound to)" ([[08 - MFA, Passkeys and Step-Up in Kratos]]). WebAuthn requires the relying-party ID to be the origin's domain or a registrable suffix of it, so the choice also decides which hosts can run passkey ceremonies.

| Option | Pros | Cons |
|---|---|---|
| A. `auth.lab.sanskararora.in` (the candidate) | Only the auth host can use the passkeys | Moving the auth host invalidates every passkey |
| B. `lab.sanskararora.in` | Survives moving the auth host within `*.lab` | Any `*.lab` page could start a ceremony for these credentials; a compromised LAN tool can request assertions |
| C. `sanskararora.in` | Works for a public auth host too | The CI-built public sites share the RP ID |

### D5. Session lifetimes, persistence and idle timeout

Closes: "DECIDE capstone session lifetimes (Kratos session.lifespan, Hydra remember_for, Grafana and Airflow sessions)" ([[05 - Session Lifetimes, Reauthentication and Step-Up]]); "Kratos has no idle session timeout and persistent cookies by default: decide session.lifespan / persistent settings" (Module 01); "DECIDE Kratos session.lifespan vs Hydra ttl.authentication_session" ([[10 - Hydra Configuration, Database and Deployment]]); "an absolute session cap for homelab CLIs (Hydra refresh lifetime is sliding)" ([[05 - Refresh Tokens and Rotation]]). NIST SP 800-63B-4 §2.2.3 says an AAL2 session SHOULD last no more than 24 hours, with an inactivity timeout of no more than 1 hour (quoted in [[05 - Session Lifetimes, Reauthentication and Step-Up]]).

| Option | Pros | Cons |
|---|---|---|
| A. Kratos defaults: 24-hour persistent session, no idle timeout | Comfortable; within NIST's AAL2 absolute limit | No idle timeout anywhere; survives browser restarts |
| B. Shorter, non-persistent Kratos session (for example 12 hours, `persistent: false`) plus idle timeout enforced at the gateway or UI | Closer to NIST's AAL2 guidance; closing the browser ends the session | More logins; the idle timeout is your code because Kratos has none |
| C. Long Kratos session with step-up (`required_aal`, privileged session age) for admin actions | Few prompts for viewing, fresh MFA for changes | Step-up mapping into Hydra's `acr` is glue you write ([[05 - Step-Up Authentication Challenge]]) |

### D6. Whether Keto is in the first version

Closes: the Keto deployment items ("Homelab Keto (if used): strict mode on, set max_read_depth from tests ...", [[08 - Keto APIs, Deployment and Testing]]).

| Option | Pros | Cons |
|---|---|---|
| A. Not in the first version; groups in `metadata_public` | Fewer moving parts at launch | Moving to Keto later means a migration of group data and every check |
| B. In the first version with the candidate model | One permission store from the start | Keto's operational rules (strict mode, depth tests, NetworkPolicy, no caching) all apply on day one |
| C. In the first version, only for per-object rules; groups stay in `metadata_public` | Keto only where it adds value | Two sources of authorization data to keep consistent |

### D7. Hydra client policy

Closes: "DECIDE how the Grafana client is registered (confidential, PKCE on)" ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]); "Decide first-party consent (show or skip)" ([[04 - Scopes, Consent and Grants]]); "DECIDE capstone machine auth: RFC 7523 JWT-bearer with Kubernetes service account tokens vs private_key_jwt" ([[07 - Threat Model - Machine-to-Machine Services]]); "DECIDE where the machine-credential inventory lives" ([[13 - Threat Model - API Keys and Service Accounts]]).

| Option | Pros | Cons |
|---|---|---|
| A. Tool clients with `client_secret_basic`, `skip_consent: true` for first-party tools, `ci-deployer` with `private_key_jwt`, owner recorded in each client's `owner` field | Simple for tools; no consent screen for your own tools; a key, not a shared secret, for machines | Tool secrets are shared secrets (audit INFO); secret rotation has no overlap in Hydra |
| B. Every confidential client on `private_key_jwt` | No shared secrets anywhere; audit clean | Grafana's and Airflow's support for `private_key_jwt` must be checked per version |
| C. Machines on RFC 7523 JWT-bearer with Kubernetes service account tokens instead of a stored key | No long-lived machine key at all | Hydra's JWT-bearer trust pins issuer and subject only; needs careful trust setup ([[02 - Kubernetes ServiceAccount Tokens]]) |

### D8. Database layout and Postgres role exposure

Closes: "DECIDE whether the Kratos DB role may connect via pg-lan (a read of the sessions table is a login)" ([[12 - Kratos Persistence and Database Model]]); "DECIDE: restrict kratos/hydra/keto roles on pg-lan with pg_hba, or leave them" ([[10 - Databases, Migrations and Backups]]).

| Option | Pros | Cons |
|---|---|---|
| A. Three databases on the existing `pg` cluster, roles restricted to in-cluster connections with `pg_hba` | Follows the lab's convention; one cluster to back up; LAN cannot reach identity data | Identity shares failure and resource limits with Grafana and Airflow |
| B. Three databases on the existing cluster, roles reachable through `pg-lan` | Direct SQL access from your workstation for debugging | Anyone with a role password on the LAN reads sessions, which are logins |
| C. A separate CloudNativePG cluster for identity, not exposed on the LAN | Isolation of data, resources and backups | Another cluster to run and back up on two nodes |

### Summary list

- [ ] D1: schema (A S1 email, B S2 GitHub plus passkeys, C S3 username).
- [ ] D2: groups and roles (A `metadata_public`, B Keto, C GitHub teams).
- [ ] D3: GitHub linking (A admin-imported numeric ID with verified-only email, B accept GitHub's email, C Kratos verifies emails).
- [ ] D4: passkey RP ID (A `auth.lab.sanskararora.in`, B `lab.sanskararora.in`, C `sanskararora.in`).
- [ ] D5: sessions (A Kratos defaults, B shorter non-persistent plus idle timeout, C long with step-up).
- [ ] D6: Keto (A later, B now with the candidate model, C now for per-object rules only).
- [ ] D7: Hydra clients (A secrets for tools and `private_key_jwt` for machines, B `private_key_jwt` everywhere, C JWT-bearer with service account tokens for machines).
- [ ] D8: databases (A existing cluster, roles in-cluster only, B existing cluster reachable on the LAN, C separate cluster).

## Key takeaways

- Four stores hold the capstone's identity data: Kratos (traits, metadata, credentials, sessions), Keto (relationships), Hydra (clients, grants, keys) and the Postgres databases under them. Each piece of data has exactly one right home.
- The identity schema decides the login identifiers: the run showed S1 logging in by email in any case, S3 only by username, and S2 not by password at all.
- Roles never go in traits. `additionalProperties: false` keeps unplanned fields out; groups go in `metadata_public` or Keto.
- Kratos accepted a password import that can never be used (no identifier in S2), so import scripts must verify identifiers, not status codes.
- Keto subjects are identity IDs, not personal data; the candidate model answered every expected check in strict mode.
- The candidate Hydra clients pass the OAuth client audit with PKCE enforced and exact scopes; the remaining choices are client authentication, consent and ownership.
- A readable Kratos sessions table is a set of logins, so which Postgres roles the LAN can reach is a security decision, not a convenience.

## Common misconceptions

- **"Traits are just profile fields, so any data can go there."** Traits are user-editable; anything that grants access does not belong there.
- **"Linking GitHub by email is fine because GitHub verifies emails."** The safe link is the numeric GitHub ID; email semantics differ between providers ([[07 - Social Sign-In and Account Linking]]).
- **"A 201 from the admin API means the user can log in."** Section 3: a password without an identifier is stored and unusable.
- **"Passkeys can be moved to a new domain later."** A passkey is bound to its relying-party ID; changing it means every person re-enrolls.
- **"Keto is the user directory."** Keto stores relationships between IDs; Kratos is the directory.

## Self-check questions

1. Why could Kabir not log in with his email, and what in his schema decided that?
2. What did `additionalProperties: false` prevent in section 3, and why does that matter for security?
3. Why did creating a second identity for GitHub ID `1001` fail, and what attack does that prevent?
4. Why does the Keto model use identity UUIDs as subjects instead of email addresses?
5. Which three choices do the audit's INFO lines leave open?
6. Why is "can the Kratos role connect over `pg-lan`" a security decision?

> [!success]- Answers
> 1. S3 marks only `username` as the password identifier; the email has `verification` and `recovery` but no credential role, so Kratos never derives a login identifier from it.
> 2. It refused a `groups` trait. Traits are editable by the person through the settings flow, so a role-like trait would be a self-service privilege escalation; with no undeclared fields allowed, such a trait cannot appear.
> 3. The `oidc` credential identifier `github:1001` must be unique, so Kratos returned `409`. It prevents one GitHub account from signing in as two identities, and prevents a second identity from capturing an existing person's GitHub link.
> 4. Keto keeps the strings it maps even after relationships are deleted, so emails would remain as personal data; and emails can change or be reused, while identity IDs are stable.
> 5. Shared secrets versus `private_key_jwt` for the tool clients, audience restriction of tokens, and recording an owner for each client.
> 6. Kratos stores session tokens verbatim, so reading the sessions table gives working logins for every logged-in person; whoever can reach that role over the LAN with its password can impersonate anyone.

## Exercises

1. Add a fourth schema that combines S2 with an optional `username` trait used only as a passkey display name, load it next to the others and rerun. What changes in section 2?
2. Write a migration script that moves an identity from S1 to S2 (`PATCH /admin/identities/{id}` with a new `schema_id`) and check whether its password credential survives and whether it still logs in.
3. Extend the Keto model so that a group can contain another group, set `max_read_depth` deliberately low, and find the depth at which Ravi's DAG permission is silently denied.
4. Register `grafana` with `skip_consent: true` and an `owner`, rerun the audit, and record which INFO lines disappear.

## What changed in your mental model?

Before: the identity data model is a user table with a role column. After: it is four stores with different writers and readers. The Kratos schema decides what people can log in with, and its extension keys turn traits into identifiers; metadata holds what only admins may set; Keto holds relationships keyed by stable IDs; Hydra holds clients and grants. Each choice has a cost to change later, which is why every candidate was validated before you choose.

## Can you explain this to a teammate?

A teammate wants to "just add a `role` field to the Kratos schema and check it in Grafana". Using section 3 of the run and the `metadata_public` rules, explain in two minutes why that is a privilege escalation, where the role should live instead, and how Grafana would still get it.

## Red-team this design

> The homelab schema has `email` (password identifier), `role` (string, default `viewer`) and `github_username` traits. GitHub accounts are linked by matching `github_username`. Keto relationships use emails as subjects. Passkeys use the relying-party ID `sanskararora.in`. Users are imported from Grafana with their passwords and the import script checks for `201`. The Kratos, Hydra and Keto roles all connect through `pg-lan` so that the owner can query them from a laptop.

What can go wrong?

> [!success]- Discussion
> - **`role` trait:** anyone changes their own role to `admin` through the settings flow.
> - **Linking by `github_username`:** GitHub usernames can be renamed and re-registered; a new owner of an old username inherits the link. Link by numeric ID.
> - **Emails as Keto subjects:** personal data stays in Keto after deletion, and a reused email inherits relationships.
> - **RP ID `sanskararora.in`:** the CI-built public sites share the passkey domain.
> - **Import checked by `201`:** credentials without identifiers import successfully and never work (section 3).
> - **Roles on `pg-lan`:** a LAN device with the Kratos role password reads session tokens, which are logins.
> - **Better design:** schema S1, S2 or S3 with `additionalProperties: false`; groups in `metadata_public` or Keto; GitHub links by numeric ID; Keto subjects are identity IDs; RP ID on the auth host; import scripts verify identifiers and a test login; identity roles reachable only inside the cluster.

## Common interview and system-design question

*"Design the identity data model for an internal platform with SSO, MFA and per-tool permissions."* A strong answer separates the stores: an identity service with a schema for user-editable profile data, admin-only metadata for roles or groups, credentials keyed by stable identifiers (the upstream provider's immutable user ID, not an email or username), and sessions; a relationship store for per-resource permissions keyed by identity IDs; an OAuth server holding client registrations and grants. It explains that user-editable fields must never grant access, that identifiers are normalised (case) and unique, that passkeys are bound to a domain chosen once, and that the database holding sessions must be treated as a credential store. Strong candidates validate the model with a test before committing to it and know how to migrate identities between schemas.

## What to build next

Run exercise 2 to learn how a schema change behaves on real identities before you choose D1. Then [[04 - Capstone API Contracts]] uses this model to define scopes, token formats and the API surface of your own tools.

**Next:** [[04 - Capstone API Contracts]]
