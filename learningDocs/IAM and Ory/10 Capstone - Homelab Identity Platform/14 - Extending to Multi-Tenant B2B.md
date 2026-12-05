#iam-ory #capstone #polis

# Extending to multi-tenant B2B

> [!abstract] What you will learn
> - What the optional business-to-business (B2B) extension adds to the homelab capstone: customer organizations (tenants), per-customer SAML and OIDC connections through Ory Polis, SCIM directory sync, tenant-scoped permissions in Keto, and a tenant admin dashboard, all built around open-source Kratos, which has no organizations.
> - How to run Polis with hardened settings, and a captured comparison of Polis 26.2.0 with default and hardened settings: with defaults, one customer's connection sends its authorization code to a callback path registered for another customer.
> - The tenant mapping options: how a login finds its tenant, whether an identity belongs to one tenant or many, and where the tenant is recorded so that neither the user nor another customer's identity provider can change it.
> - Tenant-qualified object IDs in Keto, captured: a relationship writer that refuses unqualified and foreign IDs, and what happens when two tenants' apps bypass it and create the same object name.
> - Pool versus silo storage, captured on PostgreSQL 18.7: a forgotten tenant filter, row-level security, the table-owner bypass, and a database per tenant.
> - How the extension would fit the homelab (Polis's exposure through the tunnel, its database on CloudNativePG, its admin API behind NetworkPolicy), and the decisions it leaves to you.

## The problem

Chapter 01 decision D7 asks whether to build this chapter at all: on the homelab, locally only, or not. It exists because the original brief's capstone had B2B requirements that a self-hosted personal platform does not: customer organizations, per-customer SAML and OIDC connections, SCIM provisioning and a tenant admin dashboard. If you build them, the capstone stops being "one owner and a few named people" and becomes a small multi-tenant SaaS (software as a service) product with customers who bring their own identity providers (IdPs).

Open-source Kratos v26.2.0 has no tenant concept. Organizations, per-organization SAML and OIDC connections and SCIM inside Kratos are Ory Network and Ory Enterprise License (OEL) features ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]), and open-source Kratos does not accept SAML from browsers. The open-source route, which this book follows (constraint N1 of [[01 - Capstone Requirements and Inventory]]), is Ory Polis: it turns each customer's SAML (Security Assertion Markup Language) or OIDC (OpenID Connect) IdP into an OAuth 2.0 and OpenID Connect provider that Kratos uses as a `generic` provider, and it runs a SCIM (System for Cross-domain Identity Management, RFC 7643 and RFC 7644) server per customer that calls your webhook ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]]).

The architecture is [[04 - Multi-Tenant B2B SaaS with Customer IdPs]], verified end to end there with Keycloak as two customers' IdPs. The threats are in [[11 - Threat Model - Multi-Tenant SaaS]] and, for the SAML leg, [[08 - Threat Model - Enterprise SAML Federation]]. This chapter does not repeat them. It applies them to the capstone: which settings Polis must run with, which tenant mapping fits, how Keto IDs and the databases keep tenants apart, what changes in the homelab, and what you must decide.

> [!danger] Production-critical
> Module 08 found two unresolved weaknesses in Polis 26.2.0's SAML response validation that lead to account takeover, and a disclosure decision for you is pending in the action items. Read [[08 - Threat Model - Enterprise SAML Federation]] (residual risks R1 and R2 and its controls) before any Polis connection accepts a real customer's logins, and decide D3 below with it.

## What the extension adds

| Piece | New or changed | Covered in |
|---|---|---|
| Polis (one instance, one SSO connection and optionally one SCIM directory per tenant) | New Deployment, database and Secret | [[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]] |
| Kratos | One `generic` OIDC provider entry and one Jsonnet mapper per tenant; tenant written into `metadata_public` | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]], [[07 - Social Sign-In and Account Linking]] |
| Your app (the tool or API the customers use) | Tenant discovery, the tenant check on every request, a SCIM webhook, a tenant admin dashboard | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |
| Keto | `Tenant` namespace, tenant-guarded rules, tenant-qualified object IDs | [[06 - Keto Modeling Cookbook]], [[Lab 10 - Multi-Tenant Authorization in Keto]] |
| Databases | Pool, silo or a mix for tenant data; a database for Polis | This chapter |
| Hydra | Unchanged for the homelab tools; if customers' machines call your API, client registration per tenant with the tenant in the client metadata | [[04 - Capstone API Contracts]] |

```mermaid
flowchart LR
    subgraph Cust["Customers (trusted only for their own people)"]
        AI["Acme IdP: SAML"]
        GI["Globex IdP: OIDC or SAML"]
        AD["Acme directory: SCIM client"]
    end
    subgraph Edge["Cloudflare tunnel or Envoy Gateway"]
        E["TLS, rate limits, header reset"]
    end
    subgraph Ident["Identity namespace"]
        K["Kratos: one provider per tenant"]
        P["Polis: one connection per tenant"]
        PA["Polis admin API, internal only"]
        KT["Keto: tenant-guarded model"]
    end
    subgraph AppNS["App namespace"]
        APP["App: discovery, tenant check, SCIM webhook, tenant admin dashboard"]
        DB[("Tenant data: pool or silo")]
    end
    B["Customer employees' browsers"] --> E
    E --> APP
    E --> K
    E --> P
    B <-->|"SAML or OIDC login"| AI
    K -->|"code for tokens"| P
    AD -->|"SCIM, per-tenant token"| E
    P -->|"signed webhook"| APP
    APP -.->|"onboarding"| PA
    APP --> KT
    APP --> DB
```

## Polis with hardened settings

Polis's defaults are made for getting started, not for customers' logins. Module 04 and Module 08 established the settings below against `boxyhq/jackson:26.2.0`; the demo in this chapter checks two of them again with the capstone's callback URLs.

| Setting | Default in 26.2.0 | Hardened value | Why | Source |
|---|---|---|---|---|
| `SAML_AUDIENCE` | `https://saml.boxyhq.com` | A fresh value no other service provider extends, for example `urn:uuid:<random>` | See control C2 and residual risk R2 | [[08 - Threat Model - Enterprise SAML Federation]] |
| `OPENID_REDIRECT_EXACT_MATCH` | Off: scheme, host and port compared, path ignored | `true`, with exact Kratos callback URLs per connection | Codes go only to the registered path (demo, part 1) | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| `CLIENT_SECRET_VERIFIER` | `dummy` | A long random value | The token endpoint accepts the verifier as a secret for some client ID forms | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| `SSO_TRACES_REDACT` | Off: failed-login traces keep the full SAML response and profile | `true` | A stored SAML response is a usable login | [[04 - Reading SAML Messages]], [[08 - Threat Model - Enterprise SAML Federation]] (C8) |
| `IDP_ENABLED` | Unset (off) | Leave unset | No IdP-initiated logins | [[08 - Threat Model - Enterprise SAML Federation]] (C3) |
| `JACKSON_API_KEYS` | None | Long random keys from a Secret; admin API never routed | Whoever holds a key changes which IdP speaks for a tenant | [[08 - Threat Model - Enterprise SAML Federation]] (C7) |
| `DB_ENGINE`, `DB_URL`, `DB_ENCRYPTION_KEY` | Configure | `sql` engine on PostgreSQL, an encryption key from a Secret | Connections, client secrets and SCIM tokens at rest | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| Polis OIDC signing key (`OPENID_RSA_PRIVATE_KEY`) | Configure | From a Secret, backed up with the database | It mints ID tokens Kratos accepts for every tenant (residual risk R5) | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |

Two operating facts belong with these settings. Polis fetches a connection's `metadataUrl` only when the connection is created or updated, so when a customer's IdP rotates its signing certificate, someone must `PATCH /api/v1/sso` ([[05 - Enterprise SSO with SAML and OIDC]] captured the failed login and the fix). And SCIM webhook receivers must verify the signature with its timestamp, because a captured webhook is otherwise replayable ([[02 - Polis Directory Sync]]).

> [!question] Verify against current documentation
> The Ory Helm chart index used by this book (`k8s.ory.sh/helm/charts`, chart 0.65.0) has no Polis chart. Whether BoxyHQ or Ory publish an official Polis chart, and which values it exposes, was not checked; the homelab section below assumes you write a Deployment yourself.

## Tenant mapping options

Three questions decide how a customer's employee becomes a member of a tenant. [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] sets them out with the PrintShop example; here are the capstone's options.

**How a login finds its tenant (discovery).** Identifier-first (the email domain picks the tenant from a table of domains each customer has proved it controls), a tenant URL (`/login/acme`), or a tenant picker. Discovery only chooses where to send the browser. The pattern's captured run showed Mallory editing the hidden `provider` field to log in through a different connection; what stopped her was the per-connection mapper, not discovery.

**Whether an identity belongs to one tenant or many.** Option A creates one Kratos identity per (connection, subject): the identifier is `acme:<NameID>`, so the same person at two customers has two identities, and no session ever spans tenants. Option B has one identity per person with memberships in several tenants: it fits a consultant who works for two customers, but needs an "active tenant" in server-side state and a membership check that is never skipped.

**Where the tenant is recorded.** It must be somewhere the user cannot write and another tenant's IdP cannot influence:

| Store | Who writes it | Fits | Never |
|---|---|---|---|
| Kratos `metadata_public.tenant`, written as a constant by the connection's mapper | Kratos, at registration through that connection | Option A | Traits: users edit them through settings ([[11 - Threat Model - Multi-Tenant SaaS]], T3) |
| A membership table in the app's database | The app: invitation, SSO connection or verified domain | Option B | The email domain alone (T4) |
| Keto `Tenant:<id>#members` | The relationship writer only | Either, as the source for authorization | Writes from anywhere that can reach Keto's write port (T6) |

The mapper that writes the tenant also enforces the rule that a connection may only vouch for its customer's verified domains. `demos/10-capstone/14-b2b/mapper.jsonnet.tmpl` is the pattern's mapper turned into a template that the onboarding script fills per tenant; the pattern's run showed it stopping a Globex IdP administrator who asserted an Acme address.

**Customer IdPs that speak OIDC.** They can go through Polis like SAML ones (one place for every customer connection) or straight to Kratos as a `generic` provider ([[05 - Enterprise SSO with SAML and OIDC]] ran both). Either way, each customer gets its own Kratos provider entry and mapper, because Kratos's provider list is static configuration: adding a tenant is a configuration change rolled out to Kratos. That per-tenant step is exactly what Kratos organizations automate in Ory Network and OEL.

## Keto: tenant-qualified IDs

Keto's object IDs are global strings. Two tenants that each create a workspace called `reports` share one Keto object, with every relationship of both ([[11 - Threat Model - Multi-Tenant SaaS]], T5). Four rules keep tenants apart in Keto, and the demo checks the first two:

1. **Object IDs carry the tenant or are opaque.** `Workspace:acme/reports` or a server-generated UUID with a `tenant` relation, never a human-chosen name and never an ID the client supplies.
2. **One relationship writer.** All writes go through one service that checks the object's tenant against the caller's tenant. Keto's write API authenticates nobody, so its port is reachable only from that service (NetworkPolicy), as chapter 03 required for the platform model.
3. **Every permission carries the tenant guard.** The demo's `namespaces.ts` requires membership of the object's tenant in both `view` and `edit`, so a share across tenants by mistake grants nothing.
4. **Cross-tenant negative tests in CI** against the real Keto, at the production `max_read_depth`, on every model change ([[11 - Threat Model - Multi-Tenant SaaS]], C7).

Subjects stay what chapter 03 chose: Kratos identity IDs, never emails, because Keto keeps mapped strings after relationships are deleted. The B2B namespaces (`Tenant`, `Workspace`) live next to chapter 03's platform namespaces (`Group`, `Tool`, `Dag`); the platform's own administrators are not members of any customer tenant.

## Pool versus silo

Tenant data can share tables (pool), live in a database per tenant (silo), or mix the two, for example a schema per tenant in one database (sometimes called bridge). These are industry terms, not a standard.

| | Pool | Silo |
|---|---|---|
| Shape | One set of tables with a `tenant` column | A database (or cluster) and a role per tenant |
| Isolation | Logical: every query must carry the tenant, or row-level security (RLS) enforces it | Physical: a role cannot even connect to another tenant's database |
| A forgotten `WHERE tenant = …` | Leaks every tenant's rows (demo) unless RLS is on | Cannot leak: the connection is already per tenant |
| Cost in the homelab | One CloudNativePG `Database` | One `Database` (or `Cluster`) per tenant, roles and Secrets per tenant |
| Backups and deletion | One backup; deleting a tenant is a set of `DELETE`s across every table | Backup and deletion per tenant; a restore can be per tenant |
| Migrations | Once | Once per tenant |

PostgreSQL's row security has two properties the demo shows and the documentation states ([PostgreSQL 18, §5.9 Row Security Policies](https://www.postgresql.org/docs/18/ddl-rowsecurity.html), read 2026-12-03). It fails closed: "If no policy exists for the table, a default-deny policy is used, meaning that no rows are visible or can be modified." And it does not apply to the table's owner by default: "Table owners normally bypass row security as well, though a table owner can choose to be subject to row security with ALTER TABLE ... FORCE ROW LEVEL SECURITY." An app that connects as the role that owns its tables, which migrations make convenient, gets no protection from RLS until the table is forced.

The Ory stores themselves are pool by necessity in open source: one Kratos, one Polis and one Keto serve every tenant. A silo for Kratos would mean a Kratos deployment, a hostname and a `base_url` per tenant. That is possible and is the strongest isolation, but it multiplies every operating task of [[13 - Operating Identity in the Homelab]] by the number of tenants.

## SCIM and the tenant admin dashboard

**SCIM.** Each customer that wants provisioning gets a Polis directory with its own SCIM endpoint and bearer token. Polis calls your webhook with signed events; your handler verifies the signature and its age, finds the identity by `<provider>:<NameID>` (the provider comes from the directory's tenant, never from the address in the event), sets it `inactive` and deletes its sessions ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]], deprovisioning, captured). [[13 - Operating Identity in the Homelab]]'s `offboard` runbook is the same sequence; journal it the same way, so a restore does not bring a customer's leaver back. Most IdPs deactivate rather than delete ([[02 - Polis Directory Sync]]).

**The tenant admin dashboard.** Customers' administrators need to see their members, their SSO connection and their directory, and to configure them. It is a page in your app, and three rules from [[11 - Threat Model - Multi-Tenant SaaS]] (C9, C10) shape it: tenant admins are authorized by Keto (`Tenant:acme#admins`), they grant only tenant-scoped roles, and every action is recorded with tenant and actor. The dashboard calls Polis's admin API on the server with the API key; the key never reaches a browser. Polis also offers setup links that let a customer administrator configure their own connection without the key ([[01 - Ory Polis - Enterprise SSO as OAuth]]), which is decision D10.

## Seeing it: onboarding, Keto IDs and storage

`demos/10-capstone/14-b2b/` checks the three places where this chapter adds something to the pattern's verified run. Nothing contacts a real IdP: `run.sh` generates each customer's SAML metadata (an entity ID, a self-signed signing certificate, a single sign-on URL on `idp.<tenant>`) locally.

- **Part 1, onboarding into Polis twice.** `polis.py` onboards Acme and Globex the way your onboarding automation would: one `POST /api/v1/sso` per tenant, product `homelab`, the exact Kratos callback `https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/<tenant>` as the only redirect URL, and from each connection a Kratos provider entry plus a mapper generated from `mapper.jsonnet.tmpl`. It then probes the admin API's key check and Polis's authorize endpoint with Acme's client ID and four redirect URIs. It runs against Polis with default settings and again with the hardened settings above.
- **Part 2, Keto.** `keto_check.py` writes the B2B model's relationships through a relationship writer that refuses unqualified and foreign object IDs, checks four permissions, then writes directly to Keto as two careless apps would.
- **Part 3, PostgreSQL.** `pool_silo.py` runs a forgotten-filter query against a pooled table, adds RLS, tries the table owner, forces RLS, and finally tries a silo role on the other tenant's database.

The relationship writer's check, from `keto_check.py`:

```python
def write(as_tenant, t):
    """The only writer your app uses: object IDs must be '<tenant>/<id>' (or the tenant itself) and belong to the caller."""
    body = parse(t)
    oid = body["object"]
    owner = oid if body["namespace"] == "Tenant" else oid.split("/", 1)[0] if "/" in oid else None
    if owner is None:
        return f"refused: object id '{oid}' is not tenant-qualified"
    if owner != as_tenant:
        return f"refused: tenant {as_tenant} may not write objects of tenant {owner}"
    return str(keto_put(t))
```

The RLS policy the pooled table gets:

```sql
alter table docs enable row level security;
create policy tenant_isolation on docs using (tenant = current_setting('app.tenant', true));
```

`current_setting(..., true)` returns NULL instead of an error when the app has not set `app.tenant` for the request (PostgreSQL 18, §9.28: "throws an error unless missing_ok is supplied and is true (in which case NULL is returned)"), and `tenant = NULL` matches no row.

> [!warning] Toy code
> Polis runs with an in-memory database and a throwaway API key; the IdPs never exist; Keto runs in memory; the relationship writer is a function, not a service with its own authentication; the people's IDs are made-up UUIDs. The point is the boundary behaviour, which is the same in a real deployment.

Run it with `demos/10-capstone/14-b2b/run.sh` (Docker or Podman, with `DOCKER_HOST` set to the Podman socket for Podman; Python 3; openssl). Output (Polis 26.2.0 from `boxyhq/jackson:26.2.0`, Keto v26.2.0 from `oryd/keto:v26.2.0`, `postgres:18.7-alpine`, Python 3.13.5, rootless Podman 5.4.2, captured 2026-12-03; a second run produced byte-identical output, because client IDs, keys and secrets are never printed):

```text
run on 2026-12-03: Polis 26.2.0 (boxyhq/jackson:26.2.0), Keto v26.2.0, PostgreSQL 18.7, Python 3.13.5

== Polis with default settings (SAML_AUDIENCE default, origin-only redirect matching)
  POST /api/v1/sso acme    -> 200, tenant=acme.example.com product=homelab redirect=<kratos callback>/acme
  POST /api/v1/sso globex  -> 200, tenant=globex.example.net product=homelab redirect=<kratos callback>/globex
  Kratos provider entries written: acme, globex; mappers: tmp.acme.jsonnet, tmp.globex.jsonnet
  admin API, no key:                               401
  admin API, wrong key:                            401
  admin API, right key:                            200, 1 connection(s) for acme
  authorize with acme's client_id, acme's own callback            -> 302 to idp.acme.example.com (IdP login starts)
  authorize with acme's client_id, globex's callback, same host   -> 302 to idp.acme.example.com (IdP login starts)
  authorize with acme's client_id, another path on the auth host  -> 302 to idp.acme.example.com (IdP login starts)
  authorize with acme's client_id, another host                   -> 302 /error

== Polis hardened (fresh urn:uuid audience, OPENID_REDIRECT_EXACT_MATCH, random CLIENT_SECRET_VERIFIER, SSO_TRACES_REDACT)
  POST /api/v1/sso acme    -> 200, tenant=acme.example.com product=homelab redirect=<kratos callback>/acme
  POST /api/v1/sso globex  -> 200, tenant=globex.example.net product=homelab redirect=<kratos callback>/globex
  Kratos provider entries written: acme, globex; mappers: tmp.acme.jsonnet, tmp.globex.jsonnet
  admin API, no key:                               401
  admin API, wrong key:                            401
  admin API, right key:                            200, 1 connection(s) for acme
  authorize with acme's client_id, acme's own callback            -> 302 to idp.acme.example.com (IdP login starts)
  authorize with acme's client_id, globex's callback, same host   -> 302 /error
  authorize with acme's client_id, another path on the auth host  -> 302 /error
  authorize with acme's client_id, another host                   -> 302 /error

== Keto: the relationship writer (strict mode, tenant-guarded model)
  as acme   write Tenant:acme#members@User:asha                  -> 201
  as acme   write Workspace:acme/reports#tenant@Tenant:acme      -> 201
  as acme   write Workspace:acme/reports#editors@User:asha       -> 201
  as globex write Tenant:globex#members@User:gita                -> 201
  as globex write Tenant:globex#admins@User:mallory              -> 201
  as globex write Workspace:globex/reports#tenant@Tenant:globex  -> 201
  as globex write Workspace:globex/reports#editors@User:mallory  -> 201
  as acme   write Workspace:acme/reports#viewers@User:gita       -> 201
  as globex write Tenant:acme#members@User:mallory               -> refused: tenant globex may not write objects of tenant acme
  as globex write Workspace:reports#editors@User:mallory         -> refused: object id 'reports' is not tenant-qualified
  checks:
    Asha, Acme member and editor                         asha     edit  Workspace:acme/reports     ALLOW
    Gita (Globex), shared on Acme's workspace by mistake gita     view  Workspace:acme/reports     deny
    Mallory on Acme's workspace                          mallory  edit  Workspace:acme/reports     deny
    Mallory on Globex's own workspace                    mallory  edit  Workspace:globex/reports   ALLOW
== Keto itself accepts any ID: two tenants' apps both create 'reports', bypassing the writer
  PUT Workspace:reports#tenant@Tenant:acme           -> 201
  PUT Workspace:reports#editors@User:asha            -> 201
  PUT Workspace:reports#tenant@Tenant:globex         -> 201
  PUT Workspace:reports#editors@User:mallory         -> 201
    Asha on 'reports'                                    asha     edit  Workspace:reports          ALLOW
    Mallory on 'reports', which is also Acme's workspace mallory  edit  Workspace:reports          ALLOW

== Pool: one table, a tenant column, the app role app_rw
  query that forgets the tenant (where id = 'q3-plan'):       acme|Acme Q3 plan, globex|Globex Q3 plan
  after ENABLE ROW LEVEL SECURITY and a policy on current_setting('app.tenant'):
    same query, app.tenant = acme:                            acme|Acme Q3 plan
    same query, app.tenant not set:                           rows: 0
    insert a globex row while app.tenant = acme:              ERROR: new row violates row-level security policy for table "docs"
    the table owner, app.tenant = acme:                       acme|Acme Q3 plan, globex|Globex Q3 plan
    the table owner after FORCE ROW LEVEL SECURITY:           acme|Acme Q3 plan
== Silo: a database and a role per tenant, CONNECT revoked from PUBLIC
  acme_app connects to t_acme:                                t_acme
  acme_app connects to t_globex:                              FATAL: permission denied for database "t_globex", DETAIL:  User does not have CONNECT privilege.
```

### Reading the output

- **Onboarding.** Both Polis instances created one connection per tenant with the exact callback for that tenant's Kratos provider, and the script wrote the matching Kratos provider entries and mappers. The admin API refused requests without a key and with a guessed key (`401`) and listed Acme's one connection with the right key. Any service that holds that key can change which IdP speaks for a tenant, which is why the key lives only in the onboarding automation and the dashboard's server side.
- **Default Polis, the redirect check.** With Acme's client ID, Polis started Acme's IdP login for Acme's callback, but also for **Globex's** callback path and for an arbitrary path on the auth host. Only a different host was refused. With origin-only matching, the code from an Acme login can be sent to any path on `auth.lab.sanskararora.in`: another tenant's callback, a UI page, or whatever else that host serves, which is the redirect hole [[01 - Ory Polis - Enterprise SSO as OAuth]] found, now shown between two tenants.
- **Hardened Polis.** The same four requests: only Acme's exact callback started a login; the other three went to Polis's `/error` page. Per-tenant exact callbacks make the connection-to-provider binding hold at Polis as well as in Kratos's mappers.
- **Keto, the writer.** The eight legitimate writes succeeded. Globex's attempt to add Mallory to Acme's tenant was refused because the object belongs to another tenant, and an unqualified `Workspace:reports` was refused before it reached Keto. The checks: Asha edits her workspace; Gita, shared onto Acme's workspace by a mistaken write, is denied by the tenant guard; Mallory is denied on Acme's workspace and allowed on Globex's own.
- **Keto without the writer.** Keto accepted all four direct writes (`201`): it has no idea what a tenant is. Two apps that both named a workspace `reports` produced one object with two tenants and two editors, and Mallory could edit Acme's workspace, because the tenant guard was satisfied through Globex. The guard in the model protects against mistaken shares, not against colliding IDs; the writer and qualified IDs protect against those.
- **Pool.** The query without a tenant filter returned both tenants' rows to the app role. With RLS enabled and a policy on `app.tenant`, the same query returned only Acme's row; with the setting unset it returned nothing; and inserting a Globex row while acting for Acme was refused by the policy's implicit `WITH CHECK`. The table owner still saw both rows until `FORCE ROW LEVEL SECURITY`, exactly as the documentation says.
- **Silo.** With `CONNECT` revoked from `PUBLIC`, Acme's role connected to its own database and was refused at connection time on Globex's. No query, filter or policy was involved.

## How it looks in Ory

| Need | Open-source Ory v26.2.0 | OEL or Ory Network | You build |
|---|---|---|---|
| Organizations, tenant on the identity | None | Kratos organizations | Tenant in `metadata_public` by mapper, or an app membership table |
| Per-customer SAML | Polis connection per tenant, Kratos `generic` provider per tenant | Kratos per-organization SAML | Onboarding automation that creates both and rolls out Kratos's configuration |
| Per-customer OIDC | Kratos `generic` provider per tenant, or through Polis | Kratos per-organization OIDC | As above |
| SCIM | Polis directory sync and webhook | SCIM in Kratos | The webhook handler that deactivates identities and deletes sessions |
| Tenant-scoped permissions | Keto with a tenant-guarded model | Same Keto | The relationship writer and cross-tenant tests |
| Tenant admin dashboard | Polis admin API and setup links | Ory Console for organizations | The dashboard and its Keto-based authorization |

The Kratos side is unchanged from the capstone: the same deployment from [[06 - Deploying Kratos and Hydra with Flux]], with provider entries and mappers added per tenant. Hydra is untouched unless customers' machines call your API.

## In the homelab

Nothing here has been applied, and nothing should be until chapter 01 D7 chooses option A. If it does, the extension would add, as files you apply:

- **Polis.** A Deployment and Service in the identity namespace (or its own namespace), with every setting of the hardened table from one Secret, a CloudNativePG `Database` for it, and the admin API port reachable only from the onboarding automation and the app's dashboard (NetworkPolicy). Polis's SAML assertion consumer endpoint must be reachable by customers' employees' browsers, which in this homelab means a public hostname through the Cloudflare tunnel (chapter 01 D3, chapter 02 D2). The tunnel terminates TLS at Cloudflare, so Cloudflare sees every SAML response (residual risk R6 of [[08 - Threat Model - Enterprise SAML Federation]]).
- **Kratos.** Provider entries and mappers per tenant in the chart values or in the Secret, so that client secrets stay out of Git, and a public auth hostname for customers' logins (chapter 02 D3 option C or D). The cookie stays host-only on the auth host, never on a domain tenants can serve content under ([[11 - Threat Model - Multi-Tenant SaaS]], C12); chapter 02 D3 C as written puts it on `sanskararora.in`, so customer logins fit D (a separate, host-only deployment) or a changed C (D9 below).
- **Keto.** The `Tenant` and `Workspace` namespaces next to chapter 03's, if chapter 03 D6 put Keto in at all, and the relationship writer as the only caller of the write port.
- **Tenant data.** Pool: one `Database` with RLS and an app role that does not own the tables. Silo: a `Database` and role per tenant, `CONNECT` revoked from `PUBLIC`, Secrets per tenant created by a script in the style of `scripts/16-ory-secrets.sh`.
- **Operations.** Every tenant multiplies the onboarding, rotation (Polis connections, SCIM tokens, webhook secrets) and offboarding work of [[13 - Operating Identity in the Homelab]]. A customer leaving needs the tenant deletion runbook of [[11 - Threat Model - Multi-Tenant SaaS]] (C15), including Keto relationships and Polis connections.

## Failure modes

| Symptom | Likely cause |
|---|---|
| An Acme login's code arrives at another path on the auth host | Polis running with origin-only redirect matching; set `OPENID_REDIRECT_EXACT_MATCH=true` |
| A customer's IdP administrator signs in as another customer's employee | Shared Kratos provider, or a mapper without the verified-domain rule |
| A user moves themselves into another tenant | Tenant stored in traits, or taken from the URL or email domain |
| A tenant's member can edit another tenant's workspace | Colliding unqualified Keto object IDs; writes that bypass the relationship writer |
| The pooled app reads every tenant's rows despite RLS | The app connects as the table owner without `FORCE ROW LEVEL SECURITY`, or as a role with `BYPASSRLS` |
| The pooled app sees no rows at all | `app.tenant` not set for the request (fail-closed policy); a connection pool that resets settings |
| A customer's logins fail after their certificate rollover | Polis never re-fetched the metadata; `PATCH /api/v1/sso` |
| A leaver keeps working after their IdP removed them | No SCIM directory, webhook failing signature or age checks, or the handler not deleting sessions |
| A restore brings back a customer's leavers | Webhook deactivations not journalled ([[13 - Operating Identity in the Homelab]]) |
| Failed-login traces hold SAML responses | `SSO_TRACES_REDACT` unset |

## Debugging

- **Probe every connection's redirect check** after onboarding: the exact callback must start the IdP login, and the other tenants' callbacks must not. Polis's `/error` page is the expected answer.
- **Read the identity, not the session.** `GET /admin/identities?credentials_identifier=acme:<NameID>` on Kratos's admin port shows which provider created it and what `metadata_public.tenant` says.
- **Explain a Keto decision with expand.** `GET /relation-tuples/expand` on `Workspace:acme/reports` shows every tenant and editor behind it; two tenants on one object is the collision.
- **Test RLS as the app's real role.** `set role app_rw; set app.tenant = 'acme'; select ...` in a session; then the same as the owner. If the owner sees more, check `FORCE`.
- **Watch the webhook.** Log every SCIM event's tenant, type and verification result; a deactivation that never reaches Kratos is invisible otherwise.

## When to use which

| Situation | Fits | Why |
|---|---|---|
| A handful of customers, small data, one operator | Pool with RLS, one Kratos, one Polis | Least to run; RLS turns a forgotten filter into no rows |
| A customer contractually requires separate storage | Silo for that customer's data | The boundary is a connection permission, not a query |
| People who work for several customers | Identity mapping B (one identity, memberships) | Option A would give them several accounts |
| Customers who must never share a session | Identity mapping A | Tenant is a property of the identity |
| Customers with OIDC IdPs only | Kratos `generic` providers directly, or Polis for one onboarding path | Polis adds a component but unifies onboarding |
| Customers with SAML IdPs | Polis, hardened, with D3 decided | Open-source Kratos has no browser SAML |
| Learning the B2B mechanics without customers | Run pattern 04 and this demo locally (chapter 01 D7 option B) | No public Polis, no customer data |

## Decisions for you

Every decision below is yours and applies only if chapter 01 D7 builds this chapter. Each lists options with trade-offs and names the open items it closes.

### D1. Where the extension runs

Closes, with chapter 01 D7: "Only if building capstone 14 (B2B)" items of [[08 - Threat Model - Enterprise SAML Federation]] and [[11 - Threat Model - Multi-Tenant SaaS]].

| Option | Pros | Cons |
|---|---|---|
| A. On the homelab, public | Real operation with real customer IdPs | Polis on the internet with unresolved findings (D3); every tenant adds operating work |
| B. Locally, with pattern 04's Keycloak IdPs and this demo | Same learning, no exposure | No real-world operation |
| C. On the homelab, LAN-only with test IdPs | Practises deployment and operations on real infrastructure | Real customers' browsers could never reach it |

### D2. Polis's exposure

Closes: "Polis behind Cloudflare tunnel or LAN-only" ([[08 - Threat Model - Enterprise SAML Federation]], [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]).

| Option | Pros | Cons |
|---|---|---|
| A. Public through the tunnel, on its own hostname | Customers' browsers reach the assertion consumer endpoint | Cloudflare sees SAML responses (R6); Polis's public surface on the internet |
| B. Public through Envoy Gateway, if chapter 02 D2 routes the tunnel through it | Rate limits and header hygiene in one place | Depends on that routing change |
| C. LAN-only | Nothing public | Only test IdPs and LAN browsers can log in |

### D3. SAML audience and the replay finding

Closes: "Only if building capstone 14 (B2B): SAML_AUDIENCE value; ... build an ACS replay filter or accept residual risk R1 in writing" ([[08 - Threat Model - Enterprise SAML Federation]]); depends on the Polis disclosure decision in the action items.

| Option | Pros | Cons |
|---|---|---|
| A. Unique `urn:uuid:` audience, build and test the replay filter described in that chapter's control C1 | Closes the known gap on your side | Security-critical code you write and maintain until an upstream fix |
| B. Unique audience, accept R1 in writing with a date, until an upstream fix | No custom code | Account takeover by response replay stays possible |
| C. No SAML customers until Polis fixes it; OIDC customers only | No exposure to the SAML findings | Customers with SAML-only IdPs cannot be served |

### D4. Tenant discovery

| Option | Pros | Cons |
|---|---|---|
| A. Identifier-first by verified domain | One login page; what users expect | A verified-domain process to run; reveals which domains have SSO |
| B. Tenant URL (`/login/acme`) | No typing; works for addresses outside the domain | Per-tenant URLs to hand out; cookie care with subdomains ([[11 - Threat Model - Multi-Tenant SaaS]] T13) |
| C. Tenant picker | Simple | Shows every customer's name |

### D5. Identity-to-tenant mapping

Closes: "identity-to-tenant mapping (per connection+subject vs one person with memberships)" ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]]).

| Option | Pros | Cons |
|---|---|---|
| A. One identity per (connection, subject) | Tenant is fixed by the connection; no cross-tenant session | Consultants get one account per customer |
| B. One identity per person, memberships in the app or Keto | One account per person | An active-tenant state and a membership check on every request, never skipped |

### D6. Where the tenant is recorded

Closes: "DECIDE pool vs silo storage, where tenant lives, Keto ID scheme, cookie scope" ([[11 - Threat Model - Multi-Tenant SaaS]]), the "where tenant lives" part.

| Option | Pros | Cons |
|---|---|---|
| A. Kratos `metadata_public.tenant` from the connection's mapper | Visible in `whoami`, not user-writable | Only one tenant per identity (fits D5 A) |
| B. App membership table | Many tenants per identity; invitations | The app's database becomes a security source of truth |
| C. Keto `Tenant#members` as the only record | One store for membership and authorization | Every request depends on Keto; its write port is the membership control |

### D7. Keto object ID scheme

The "Keto ID scheme" part of the same item.

| Option | Pros | Cons |
|---|---|---|
| A. `<tenant>/<id>` composite IDs, checked by the relationship writer (the demo) | Readable; the writer can check ownership from the ID alone | Renaming a tenant renames every object |
| B. Server-generated UUIDs plus a `tenant` relation on every object | Opaque; no collisions by construction | The writer must look up the tenant relation to check ownership |
| C. Both: UUIDs inside a tenant prefix | Collision-free and checkable | Longer IDs |

### D8. Pool or silo for tenant data

The "pool vs silo storage" part of the same item.

| Option | Pros | Cons |
|---|---|---|
| A. Pool with RLS (`FORCE`d, app role not the owner) | One database to run, migrate and back up | Every new table needs its policy; a bug in policy setup is cross-tenant |
| B. Silo: a CloudNativePG `Database` and role per tenant | A connection-level boundary; per-tenant restore and deletion | Migrations, Secrets and backups per tenant |
| C. Pool by default, silo for customers who require it | Cost follows requirement | Two code paths for data access |

### D9. Cookie scope for customer logins

The "cookie scope" part of the same item; depends on chapter 02 D3.

| Option | Pros | Cons |
|---|---|---|
| A. Host-only cookie on the auth host and the app on its own host, tokens or a backend for frontend (BFF) between them | No tenant-controlled host receives the session | The app cannot use forward-auth with the Kratos cookie |
| B. Cookie on a parent domain shared by the app and auth host, no tenant content served under it | Forward-auth works | Any content under that domain can toss or receive the session ([[11 - Threat Model - Multi-Tenant SaaS]] T13) |
| C. Per-tenant subdomains with per-tenant cookies | Tenants separated in the browser | Several auth hostnames, which means several Kratos `base_url`s |

### D10. The tenant admin dashboard

| Option | Pros | Cons |
|---|---|---|
| A. Your dashboard, authorized by Keto `Tenant#admins`, calling Polis's admin API server-side | One place for members, connection and directory | You build and secure it ([[11 - Threat Model - Multi-Tenant SaaS]] T9, C9) |
| B. Polis setup links for connection and directory configuration, your dashboard for members only | Customers configure SSO themselves without the API key | Two tools for customer administrators |
| C. Operator-only onboarding, no customer self-service | Smallest attack surface | Every change is your work |

### Summary list

- [ ] D1: where (A homelab public, B local, C homelab LAN-only).
- [ ] D2: Polis exposure (A tunnel, B through Envoy, C LAN-only).
- [ ] D3: SAML audience and replay (A build the filter, B accept R1 in writing, C OIDC customers only).
- [ ] D4: discovery (A identifier-first, B tenant URL, C picker).
- [ ] D5: mapping (A per connection and subject, B one identity with memberships).
- [ ] D6: tenant record (A `metadata_public`, B app table, C Keto).
- [ ] D7: Keto IDs (A composite, B UUID plus relation, C both).
- [ ] D8: storage (A pool with forced RLS, B silo, C mixed).
- [ ] D9: cookie scope (A host-only, B shared parent, C per-tenant subdomains).
- [ ] D10: tenant admin (A own dashboard, B Polis setup links plus members page, C operator-only).

## Key takeaways

- The B2B extension adds tenants around open-source Kratos with Polis, per-tenant Kratos providers and mappers, a tenant-guarded Keto model, a SCIM webhook and a tenant admin dashboard; Kratos organizations are not available in open source.
- Run Polis hardened. With default settings, Acme's connection sent its login towards Globex's callback path and any other path on the auth host; with exact matching, only Acme's exact callback worked.
- The tenant must come from the connection (or an invitation), be stored where the user cannot write it, and be checked on every request; discovery is routing, not security.
- Keto knows nothing about tenants. Tenant-qualified or opaque object IDs, one relationship writer and a tenant guard in every permission keep tenants apart; the demo showed a collision giving Mallory edit rights on Acme's workspace when the writer was bypassed.
- In a pool, RLS turns a forgotten tenant filter into "only this tenant's rows" or "no rows", but table owners bypass it until `FORCE ROW LEVEL SECURITY`. A silo enforces the boundary at connection time.
- Every tenant multiplies onboarding, rotation and offboarding work; build the extension only after the capstone's operating model works.

## Common misconceptions

- **"Polis checks that the redirect URI matches the registered one."** By default it compares only scheme, host and port; another tenant's callback on the same host passed.
- **"The email domain tells us the tenant."** Anyone can type any address, and another customer's IdP can assert any address unless the mapper refuses it.
- **"Keto isolates tenants because the model has a tenant guard."** The guard stops mistaken shares; colliding object IDs give two tenants one object.
- **"RLS protects the table from the application."** Not if the application connects as the table owner and the table is not forced, or as a role with `BYPASSRLS`.
- **"Silo means one Kratos per tenant."** Tenant data can be siloed while the identity layer stays shared; a Kratos per tenant is a separate, much more expensive choice.
- **"SCIM deprovisioning ends access."** Only if your webhook handler deactivates the identity and deletes its sessions, and if the event arrives and verifies.

## Self-check questions

1. Why did Polis with default settings start Acme's IdP login when the redirect URI was Globex's callback, and which setting changed that?
2. What did the relationship writer refuse, and what would Keto have done with the same writes?
3. Why could Mallory edit `Workspace:reports` although the model has a tenant guard?
4. Why did the table owner see both tenants' rows after RLS was enabled, and what fixed it?
5. What does `current_setting('app.tenant', true)` return when the app forgot to set the tenant, and what did the policy then return?
6. Which identity-to-tenant mapping makes a cross-tenant session impossible, and what does it cost?
7. Why must Polis be public if real customers log in, and what does the tunnel then see?

> [!success]- Answers
> 1. Polis compared only scheme, host and port by default, and Globex's callback is on the same host. `OPENID_REDIRECT_EXACT_MATCH=true` added the path, so only Acme's registered callback was accepted.
> 2. A Globex write onto Acme's `Tenant` object and an unqualified `Workspace:reports`. Keto would have accepted both with `201`, as the direct writes showed: it has no notion of tenants.
> 3. Two tenants' apps created the same object ID, so `Workspace:reports` had both Acme and Globex as tenants. Mallory is a Globex admin, so the guard (membership of a tenant of the object) was satisfied through Globex.
> 4. PostgreSQL lets table owners bypass row security by default. `ALTER TABLE ... FORCE ROW LEVEL SECURITY` made the owner subject to the policy.
> 5. NULL instead of an error; `tenant = NULL` matches no row, so the query returned zero rows (fail closed).
> 6. One identity per (connection, subject): the tenant is a property of the identity set by the connection. People who work for several customers get one account per customer.
> 7. Customers' employees' browsers post SAML responses to Polis's assertion consumer endpoint from wherever they are, so it must be reachable from the internet. The Cloudflare tunnel terminates TLS, so Cloudflare sees every SAML response in clear (R6).

## Exercises

1. Add a third tenant to `tenants.json` and rerun. Then change the onboarding so that one connection lists two redirect URLs, and test with hardened Polis whether the second one is accepted (the Polis chapter left this as read from source, not captured).
2. Change the Keto model to option B of D7 (UUIDs plus a `tenant` relation) and rewrite the relationship writer's ownership check. What does it now have to read before every write?
3. Add a second table to the pooled database without a policy, enable RLS on it and query it as `app_rw`. Compare with the documentation's default-deny sentence.
4. Run pattern 04's demo ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]]) with `OPENID_REDIRECT_EXACT_MATCH` removed and send Acme's authorization to Globex's callback in the scripted browser. Where does the login fail, and what did Kratos log?
5. Write the tenant offboarding runbook for this homelab: Polis connection and directory, Kratos identities of that tenant, Keto relationships, tenant data (pool and silo variants), and the journal entry.

## What changed in your mental model?

Before: B2B means "add SAML". After: B2B means tenants everywhere, and every store has its own way of forgetting them. Polis keeps connections apart only with exact redirects; Kratos keeps identities apart only through per-connection providers and mappers; Keto keeps objects apart only with tenant-qualified IDs and one writer; the database keeps rows apart only with forced row security or separate databases. Open-source Ory gives you the parts, and the tenant boundary is the code and configuration you put between them.

## Can you explain this to a teammate?

A teammate says: "We'll add Polis with defaults, map tenants by email domain, name Keto objects after what users type, and keep all customer data in one table with a tenant column." Using the four parts of the demo, explain in two minutes what each of those choices lets one customer do to another, and what the hardened version of each is.

## Red-team this design

> The homelab gains a B2B mode: Polis runs with its defaults behind the tunnel, one Kratos provider `polis` serves every customer, and the app reads the tenant from the email domain of the session's identity. Keto objects are named after what users type, and the app writes to Keto's write port directly. Customer data lives in one table with a tenant column and RLS enabled; the app connects as the role that ran the migrations. A customer's IdP rotates its certificate quarterly. SCIM webhooks are accepted if the signature header is present.

What can go wrong?

> [!success]- Discussion
> - **Polis defaults:** origin-only redirect matching (part 1), the default audience, a `dummy` verifier and unredacted traces, plus the residual risks in [[08 - Threat Model - Enterprise SAML Federation]].
> - **One provider for every customer:** any customer's IdP can assert any address; the tenant cannot come from the connection.
> - **Tenant from the email domain:** a customer IdP administrator asserts another customer's address and joins that tenant.
> - **User-named Keto objects, direct writes:** colliding IDs give one tenant edit rights on another's objects (part 2).
> - **RLS with the owner role:** the owner bypasses RLS, so a forgotten filter leaks every tenant's rows (part 3).
> - **Quarterly certificate rotation:** logins fail until someone patches the connection, because Polis does not re-fetch metadata.
> - **Webhook "signature present":** replayed or forged events deactivate or reactivate people.
> - **Better design:** hardened Polis, one connection and provider per tenant with a domain-checking mapper, tenant from the connection in `metadata_public`, qualified Keto IDs through one writer, RLS forced with a non-owner app role (or silos), a metadata update procedure, and webhook verification with timestamps.

## Common interview and system-design question

*"Design single sign-on for a B2B SaaS product where each customer brings its own IdP and wants SCIM provisioning."* A strong answer separates routing (home-realm discovery by verified domain or tenant URL) from trust (one connection per customer, with the tenant fixed by the connection and an IdP allowed to vouch only for its customer's verified domains). It stores the tenant where users cannot edit it, checks the session's tenant against the requested tenant on every request, and keeps tenant isolation in every store: exact redirect matching at the SAML bridge, tenant-qualified or opaque object IDs and one writer for the permission store, and row-level security or separate databases for data. It handles leavers through SCIM events that end sessions, verifies webhooks, rotates per-tenant secrets, and plans tenant onboarding, certificate rollover and tenant deletion as runbooks. Strong candidates explain pool versus silo trade-offs, the table-owner bypass of row-level security, and what the open-source stack lacks compared with commercial organization features.

## What to build next

If chapter 01 D7 says B, run [[Lab 10 - Multi-Tenant Authorization in Keto]], [[Lab 13 - SAML SSO Through Polis]] and [[Lab 15 - SCIM Provisioning]], then this chapter's demo with your own third tenant (exercise 1). If it says A, decide D2 and D3 first, and write the tenant offboarding runbook (exercise 5) before onboarding the first customer. Then the [[Glossary]] collects every term the book uses.

**Next:** [[Glossary]]
