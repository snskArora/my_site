#iam-ory #threat-models #kratos

# Threat model: multi-tenant SaaS

> [!abstract] What you will learn
> - What is worth protecting in a product that serves many customer organisations from one deployment: each tenant's data, the membership that says who belongs to which tenant, the relationships in Keto, and the shared identity services every tenant depends on.
> - Where the trust boundaries are when the most important one, between one tenant and another, is not a network line but a check in every request.
> - Sixteen attack vectors, from a missing tenant filter and a tenant taken from a header to a user editing her own organisation in Kratos, colliding Keto object IDs, an unauthenticated Keto write API, tenant-admin escalation, support tooling and incomplete tenant offboarding.
> - The controls for each, on which side of which boundary they run, and the signals you can actually collect.
> - A captured run against Kratos v26.2.0 and Keto v26.2.0 (with the multi-tenant model from the Keto cookbook) showing four ways the tenant guard fails without any bug in Ory.
> - The residual risks of sharing one identity and authorisation stack between customers.

## The system under review

PrintShop is a business-to-business (B2B) software-as-a-service (SaaS) product: one deployment serves many customer organisations, called tenants. Acme (`acme.example.com`) and Globex (`globex.example.net`) are two of them. Each tenant has members, its own documents and folders, a tenant administrator who invites people and sets roles, and optionally its own single sign-on connection. The application runs at `app.example.com`, with tenant subdomains `acme.app.example.com` and `globex.app.example.com`. Its stack is open-source Ory, as in [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]:

- **Kratos** (`auth.example.com`) holds one identity per person and the session. Kratos has no tenant concept in open source: organizations are an Ory Network and Ory Enterprise License (OEL) feature ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]), so the application stores the tenant itself.
- **Keto** decides access with relationships in the shape of the multi-tenant recipe of [[06 - Keto Modeling Cookbook]]: every document and folder has a `tenant` relation, and every permission requires membership of that tenant (the "tenant guard").
- **Polis** brings customer SAML and OIDC identity providers and SCIM provisioning (System for Cross-domain Identity Management) in, one connection per tenant ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]]).
- A **PostgreSQL** database holds documents with a `tenant_id` column; a search index and a cache sit beside it.
- A **support console** lets PrintShop's support staff look into any tenant.

Asha is a member of Acme. Ravi is Acme's tenant administrator. Mallory is a member, and in some vectors the tenant administrator, of Globex: in B2B the most important attacker is another paying customer.

**In scope:** how the tenant of a request is established, how it is stored on identities, how Keto relationships encode it, how the application and its storage enforce it, the tenant-admin plane, support access, shared capacity and tenant offboarding. **Out of scope, with the model that covers it:** the SAML leg of customer SSO, including a customer IdP asserting another tenant's addresses ([[08 - Threat Model - Enterprise SAML Federation]]); the OIDC leg ([[09 - Threat Model - OIDC Federation]]); session cookie theft ([[02 - Threat Model - Session Cookies]]); PrintShop's own platform administrators and the Ory admin APIs in general ([[12 - Threat Model - Privileged and Admin Users]]); API tokens issued to tenants' integrations ([[03 - Threat Model - OAuth Clients]], [[13 - Threat Model - API Keys and Service Accounts]]).

**Assumptions.** Kratos v26.2.0 and Keto v26.2.0 with their defaults, Keto in strict mode with `max_read_depth` 10 as the cookbook recommends. Self-service registration is open (customers trial the product), and new members can also arrive through SSO or SCIM. One shared database with a tenant column ("pool" model), the most common and the cheapest; "silo" (a database per tenant) changes some ratings and is noted where it matters.

The data flow diagram. Flows F1 to F11.

```mermaid
flowchart LR
    subgraph BZ["Zone: users' browsers (untrusted)"]
        BR(["Asha (Acme) or Mallory (Globex)"])
    end
    subgraph AZ["Zone: application (app.example.com)"]
        APP["App and API: resolves tenant, enforces it"]
        TAD["Tenant admin console"]
    end
    subgraph IZ["Zone: identity and authorisation"]
        KR["Kratos public and admin"]
        KT["Keto read 4466, write 4467"]
        PO["Polis: SSO and SCIM per tenant"]
    end
    subgraph DZ["Zone: data"]
        DB[("PostgreSQL: rows with tenant_id")]
        IX[("Search index, cache, exports")]
    end
    subgraph CZ["Zone: customers' IdPs and directories"]
        CI(["Acme IdP, Globex IdP, their SCIM clients"])
    end
    subgraph SZ["Zone: PrintShop support"]
        SUP(["Support console"])
    end
    BR -->|"F1 request with session, tenant hint (subdomain, header, path)"| APP
    APP -->|"F2 whoami: identity, traits, metadata"| KR
    APP -->|"F3 check: may user X do P on object O"| KT
    APP -->|"F4 queries with tenant filter"| DB
    APP -->|"F5 search, cache reads"| IX
    BR -->|"F6 invite, set roles, configure SSO"| TAD
    TAD -->|"F7 write relationships and metadata"| KT
    CI -->|"F8 SAML or OIDC login, SCIM pushes"| PO
    PO -->|"F9 OIDC to Kratos, webhooks to provisioning"| KR
    SUP -->|"F10 read any tenant, impersonate"| DB
    SUP -->|"F11 identity look-ups and changes"| KR
```

Every request carries two claims that the server must not mix up: who the user is (from Kratos) and which tenant the request is about (from the URL or a header). The whole model is about the second one.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Each tenant's business data: documents, folders, rows in PostgreSQL, search entries, exports | The thing customers buy isolation for; cross-tenant disclosure is the failure B2B contracts are written about |
| A2 | Tenant membership: which tenant each identity belongs to and with which role | Every isolation decision starts here; whoever can change it can join any tenant |
| A3 | Keto relationships and the permission model (OPL, the Ory Permission Language) | They decide every check; one wrong row or rule crosses tenants |
| A4 | Kratos identities and sessions, shared by all tenants | A session is accepted on every tenant's subdomain unless the app checks membership |
| A5 | Tenant configuration: SSO connections, SCIM tokens, verified domains, role definitions | Changes who can sign in to a tenant |
| A6 | Shared capacity of Kratos, Keto, the database and the app | One tenant's load or attack is every tenant's outage |
| A7 | Audit records with tenant and actor | Needed to tell a customer exactly who saw their data |

## 2. Actors

| ID | Actor | Position and capability |
|---|---|---|
| P1 | Asha, a member of Acme | Uses the app at `acme.app.example.com` |
| P2 | Ravi, Acme's tenant administrator | Invites members, assigns roles, configures Acme's SSO |
| P3 | PrintShop support staff | Read access to every tenant through the support console |
| M1 | Mallory as a member of Globex | A legitimate, authenticated user of another tenant; can craft any request, change IDs, headers and subdomains |
| M2 | Mallory as Globex's tenant administrator | Can do everything the tenant admin console allows for Globex, and tries to reach beyond it |
| M3 | Mallory registering a new account | Open self-service registration; chooses any email address |
| M4 | A compromised internal workload | Network reach to Keto's write port, Kratos's admin port or the database |
| M5 | A support agent acting outside their remit, or whose account is phished | Sees all tenants |

## 3. Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Browser to the application | F1, F6 | That the tenant named by the subdomain, path, header or body is a tenant this user belongs to; that an object ID belongs to that tenant |
| B2 | Application to Keto | F3, F7 | That relationship writes come only from the application, or that the model still contains every tenant guard |
| B3 | Application to its data stores | F4, F5 | That every query, cache key and index lookup includes the tenant |
| B4 | Tenant to tenant | All flows, logically | That one tenant's members, admins, IdP or data can never reach another's |
| B5 | Customers' IdPs and SCIM clients to Polis and Kratos | F8, F9 | That a customer's IdP or directory speaks only for its own tenant |
| B6 | Support staff to all tenants | F10, F11 | That support access is needed, authorised and recorded |
| B7 | Tenant administrators to the tenant admin plane | F6, F7 | That a tenant admin's change stays inside their tenant and inside the roles a tenant may grant |
| B8 | Tenants to shared capacity | All flows | That one tenant's traffic is bounded |
| B9 | Application to Kratos | F2 | That anything in an identity which the user can edit is a security attribute |

B4 is the boundary this model is named after. It has no box on the diagram, because it lives in code: in every query, every Keto rule and every place the app decides which tenant a request is about.

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector | Assets |
|---|---|---|---|
| T1 | B1, B3, B4; I, E | **Missing tenant filter (cross-tenant IDOR).** Mallory (M1) requests `/api/docs/8812`, an ID from Acme. The handler loads the row by primary key and checks only that she is logged in, or checks Keto with an object ID that was never tied to a tenant. IDOR (insecure direct object reference) is the most common multi-tenant bug | A1 |
| T2 | B1, B4; S, E | **Tenant taken from the client.** The app reads the tenant from the subdomain, an `X-Tenant` header or a path segment and uses it without checking that Mallory is a member. She requests `acme.app.example.com` with her Globex session, which Kratos accepts on any subdomain, and sees Acme's dashboard | A1, A2 |
| T3 | B9, B4; T, E | **Tenant stored in Kratos traits.** The app reads the tenant from `traits.tenant`. Traits are the user's own data: Mallory changes hers from `globex` to `acme` with one settings-flow request (verified) | A2 |
| T4 | B1, B5, B4; S, E | **Tenant from the email domain.** The app assigns new users to the tenant whose domain matches their email. Mallory registers `ravi.it@acme.example.com`; Kratos gives her a session with the address unverified, and the app places her in Acme (verified). A customer IdP can assert any domain too ([[08 - Threat Model - Enterprise SAML Federation]], T5 there) | A2 |
| T5 | B2, B4; E | **Keto object IDs collide across tenants.** Keto's object IDs are global strings. Globex's app creates its own document named `q3-plan` and writes `Doc:q3-plan#tenant@Tenant:globex` and `Doc:q3-plan#owners@User:mallory`. Acme already has `Doc:q3-plan`. Both tenants' rows now describe one object, so Mallory may edit and share Acme's document (verified) | A1, A3 |
| T6 | B2; T, E | **Writes to Keto from the wrong place.** Keto's write API authenticates nobody (verified here and in [[08 - Keto APIs, Deployment and Testing]]): a workload with network reach (M4) adds `Tenant:acme#members@User:mallory`, and every tenant guard now lets her through. The same happens when the app writes relationships from unchecked input, for example a tenant admin's "share with user X" where X or the object belongs to another tenant | A2, A3 |
| T7 | B2, B4; E | **The tenant guard disappears from the model.** A refactor of an OPL rule leaves one branch without the tenant check; every test except a cross-tenant negative test still passes, and a mistaken share across tenants starts working ([[06 - Keto Modeling Cookbook]], verified there). A deny list with nested groups can fail open at Keto's depth or width limits ([[05 - Check, Expand, List and Graph Traversal]]) | A1, A3 |
| T8 | B2, B8; D | **Authorisation outage or silent denials.** At Keto's default `max_read_depth` of 5, tenant guards spend depth quickly and legitimate users are silently denied ([[06 - Keto Modeling Cookbook]]). A model that fails to parse at startup leaves Keto running with no namespaces, ready, and denying everything ([[08 - Keto APIs, Deployment and Testing]]) | A6 |
| T9 | B7, B4; E | **Tenant-admin escalation.** Mallory (M2) uses Globex's admin console to grant a platform-wide role, invite an existing Acme user into Globex to read their profile, add a relationship on an object outside Globex, or claim `acme.example.com` as a verified domain for Globex's SSO so that Acme's people are routed to her IdP ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) | A2, A3, A5 |
| T10 | B6, B4; I, E | **Support tooling crosses every tenant.** The support console reads any tenant's data and calls Kratos's admin API, which has no authentication of its own and can export every tenant's password hashes ([[10 - Admin APIs and Identity Management]]). A phished or curious agent (M5) is a cross-tenant breach | A1, A4 |
| T11 | B3, B4; I | **Shared caches, indexes and exports.** A cache key `doc:8812` or `dashboard:summary` without the tenant, a search index queried without a tenant filter, a CSV export job that reuses a previous tenant's temporary file, or logs and analytics that mix tenants | A1 |
| T12 | B8; D | **Noisy neighbour.** One tenant's integration loops on the API, or an attacker targets one tenant's login. Open-source Kratos has no rate limiting, and Keto's latency grows with every hop of a deep model ([[05 - Check, Expand, List and Graph Traversal]]): one tenant's load becomes everyone's outage | A6 |
| T13 | B1, B4; S | **Sessions and cookies across tenant subdomains.** With `session.cookie.domain` set to `app.example.com` so that one login covers every tenant subdomain, any host under it that a tenant can influence (a custom landing page, an uploaded HTML file served from a tenant subdomain) can receive or overwrite the session cookie. A person who belongs to two tenants carries one session for both, and the app must decide which tenant each request is for | A4 |
| T14 | B5, B4; S, E | **Federation and provisioning cross tenants.** A Polis connection mapped to the wrong tenant, one Kratos provider shared by several tenants, a leaked per-tenant SCIM token, or a replayed directory-sync webhook creates or changes members of another tenant ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]]) | A2, A5 |
| T15 | B6, B7, B2; R | **Unattributable cross-tenant actions.** Audit records lack the tenant, the acting user or the support agent; Keto writes carry no actor because Keto authenticates nobody. After T6, T9 or T10 you cannot tell a customer who saw their data | A7 |
| T16 | B3, B2, B4; I | **Incomplete tenant offboarding.** A customer leaves and asks for deletion. Rows are deleted, but Keto keeps every object and subject string in `keto_uuid_mappings` after the relationships are gone ([[03 - Namespaces, Relations, Tuples and Subject Sets]]), Kratos identities and Polis connections remain, and backups and the search index still hold the data | A1, A3 |

## 5. Impact

Ratings follow [[00 - How These Threat Models Work#Conventions]]: a first deployment with Kratos and Keto v26.2.0 defaults and an application written without a tenant-isolation framework.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Another customer's documents read or changed | High: one forgotten check in one handler | Critical |
| T2 | Mallory works inside Acme's tenant | High where the tenant comes from the request | Critical |
| T3 | Mallory is an Acme member as far as the app knows | High: one request, no special position (verified) | Critical |
| T4 | Mallory joins Acme by choosing an address | High with open registration (verified) | High |
| T5 | Mallory edits and shares another tenant's document | Medium: needs a naming collision, common with human-chosen names or sequential IDs | High |
| T6 | Anyone with reach to Keto's write port joins any tenant | Medium: needs internal reach, or one unchecked write path in the app | Critical |
| T7 | A rule change exposes every tenant's shared objects | Medium | Critical |
| T8 | Users denied legitimately, or everyone denied after a bad deploy | Medium | Medium |
| T9 | A tenant admin reaches other tenants' people or data | Medium | High |
| T10 | All tenants' data and identities exposed through one account | Medium | Critical |
| T11 | Fragments of other tenants' data in responses, search results or files | Medium | High |
| T12 | All tenants slow or down | Medium | Medium |
| T13 | Session theft across tenants, or actions in the wrong tenant | Low to Medium: needs tenant-influenced content on a subdomain | High |
| T14 | Members created, changed or signed in to the wrong tenant | Medium | High |
| T15 | No credible answer to "who accessed our data" | High | Medium |
| T16 | A former customer's data and personal data retained against contract and law | High: happens by default | Medium |

## 6. Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1, T11 | **Tenant scoping in the data layer, not in each handler.** Every table has `tenant_id`; the app sets the current tenant once per request and the database enforces it (PostgreSQL row-level security policies, or a repository layer that refuses a query without a tenant). Cache keys, index queries and temporary files include the tenant ID. Silo (a database per tenant) makes the database boundary physical | Database and data-access layer (B3) | An integration test runs every API endpoint as a Globex user with Acme's object IDs and expects 404 |
| C2 | T2, T13 | **Resolve the tenant on the server and check membership on every request.** Take the tenant from the URL only as a hint; confirm that the session's identity is a member (Keto `Tenant:<id>#member`) before anything else; for people in two tenants, keep the active tenant in server-side state and show it in the UI | Application (B1) | Mallory's Globex session on `acme.app.example.com` gets 403 |
| C3 | T3 | **Tenant and role never in traits.** Keep them in `metadata_admin` (invisible to the user) or `metadata_public` (readable, not writable by the user), or only in Keto and your database; the settings flow ignores metadata (verified) ([[02 - Identity Schemas and Traits]]) | Kratos schema and app (B9) | Section 1: a settings request changing `metadata_public` leaves it unchanged |
| C4 | T4, T9 | **Membership by invitation, SSO connection or verified domain, never by an unverified address.** Join a tenant through an invite accepted by a logged-in user, through that tenant's SSO connection (tenant from the connection, not the address), or through a domain the tenant proved with a DNS record; require a verified address before domain-based joining ([[04 - JIT Provisioning, Account Linking and Domain Claiming]], [[06 - Recovery and Verification]]) | Application and Kratos verification (B1, B5) | Section 2: an unverified `@acme.example.com` registration joins no tenant |
| C5 | T5 | **Globally unique, opaque object IDs in Keto.** Use UUIDs (or `tenant/object` composite IDs generated by the server), never human names or per-tenant sequences; never let a client choose a Keto object ID ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) | Application (B2) | Section 4: with tenant-qualified IDs Mallory's own document and Acme's never meet |
| C6 | T6, T15 | **Keto's write port is private, and writes go through one typed service.** No route and a NetworkPolicy allowing only the relationship-writing service; that service validates that subject and object belong to the acting tenant, refuses writes to `Tenant:*#members` except from the invite and provisioning paths, and logs actor, tenant and tuple | Network and a relationship service (B2) | From an application pod, `PUT /admin/relation-tuples` on 4467 cannot connect; section 5 must fail |
| C7 | T7 | **Cross-tenant negative tests on every model change.** Keep the cookbook's tenancy cases (a mistaken share across tenants must stay denied) in CI (continuous integration) against the real Keto, at production depth; keep negated relations flat ([[06 - Keto Modeling Cookbook]], [[05 - Check, Expand, List and Graph Traversal]]) | CI (B2) | The regressed model from the cookbook fails the pipeline |
| C8 | T8 | Set `limit.max_read_depth` above the deepest path the model produces, measured on realistic data; gate deployments on the OPL syntax check; a readiness probe that calls `GET /namespaces` ([[08 - Keto APIs, Deployment and Testing]]) | Keto deployment (B2) | A deploy with a broken model never becomes ready |
| C9 | T9 | **The tenant admin plane is a separate, smaller permission set.** Tenant admins grant only tenant-scoped roles; platform roles are not in the list; invitations create a pending membership the invitee accepts; domain claims require DNS proof and a support review if the domain is already claimed | Application (B7) | Globex's admin cannot grant `platform-admin` or claim `acme.example.com` |
| C10 | T10, T15 | **Support access is just-in-time and recorded.** Access to a tenant requires a ticket, is time-limited, is visible to the customer (an "access log" page), and impersonation shows a banner; the support console calls Kratos's admin API through a proxy that authenticates and logs the agent ([[12 - Threat Model - Privileged and Admin Users]]) | Support console and proxy (B6) | A support read without a ticket is refused; the customer's access log shows every support session |
| C11 | T12 | Per-tenant rate limits and quotas at the gateway (login, API, exports), per-tenant concurrency limits for heavy jobs, Keto check latency monitored by tenant | Gateway (B8) | One tenant at 10x its quota gets 429 while others stay within latency targets |
| C12 | T13 | Keep the Kratos session cookie host-only on `auth.example.com` or `app.example.com`, never on a parent domain that tenants can serve content under; serve tenant-uploaded content from a separate registrable domain | Kratos configuration, hosting (B1) | No tenant-controlled host receives the session cookie |
| C13 | T14 | One Polis connection and one Kratos provider per tenant, tenant derived from the provider; per-tenant SCIM tokens rotated; directory-sync webhooks verified with timestamp and replay window ([[02 - Polis Directory Sync]], [[08 - Threat Model - Enterprise SAML Federation]]) | Polis, Kratos mapper, provisioning service (B5) | A SCIM call with Acme's token cannot change a Globex member |
| C14 | T15 | Every audit record carries tenant, actor (user, admin or support agent), action and object; Keto writes are attributed by the relationship service from C6 | Application, relationship service (B2, B6, B7) | One support read produces one record visible to that tenant |
| C15 | T16 | A tenant deletion runbook: database rows, search index, cache, Keto relationships, Kratos identities that belong only to that tenant, Polis connections, and backups by retention; opaque IDs so that `keto_uuid_mappings` holds no personal data | Operations (B3, B2) | A deletion drill leaves no tenant name or member address in any store except expiring backups |

> [!danger] Production-critical
> In open-source Ory, nothing knows about tenants: Kratos accepts a session on every subdomain and lets users edit their traits, and Keto treats object IDs as global strings and accepts writes from anyone who can reach port 4467. Tenant isolation exists only if your application resolves the tenant on the server, keeps it out of traits, uses opaque IDs and writes relationships through one guarded path. Section 1 and sections 4 and 5 of the verification show each of these going wrong.

## 7. Detection signals

| ID | Vectors | Signal | Where it comes from |
|---|---|---|---|
| D1 | T1, T2 | 403 or 404 responses where the requested object's or subdomain's tenant differs from the session's tenant, by user | Application logs with both tenant IDs |
| D2 | T3 | Any change of a tenant-related trait (should be impossible after C3; before it, any change at all) | Kratos settings events; a periodic diff of identities |
| D3 | T4 | New members of a tenant whose email address is unverified, or who joined by domain without an invite | Membership events joined with Kratos `verifiable_addresses` |
| D4 | T5 | Keto objects with more than one `tenant` relationship | A daily Keto query over `tenant` rows grouped by object |
| D5 | T6 | Writes to `Tenant:*#members` not made by the invite or provisioning paths; any connection to port 4467 from an unexpected source | Relationship service log; network flow logs |
| D6 | T7 | A change in the decision-test results between model versions; cross-tenant allows in production check logs | CI; sampled check logging |
| D7 | T8 | Sudden rise in denials for one namespace; `GET /namespaces` missing an expected namespace | Application metrics; readiness probe |
| D8 | T9 | Tenant admins granting roles outside the tenant role list; domain claims for domains already claimed | Admin console audit log |
| D9 | T10 | Support sessions without a ticket; one agent opening many tenants in an hour | Support console and proxy logs |
| D10 | T11 | Responses whose objects carry a tenant ID different from the request's | A response-side assertion in the API layer that logs mismatches |
| D11 | T12 | Request rate, login failures and Keto latency per tenant above baseline | Gateway and Keto metrics labelled by tenant |
| D12 | T13 | Session cookies arriving on hosts outside the expected list | Edge logs (cookie names only, never values) |
| D13 | T14 | SCIM changes to members outside the token's tenant; webhook signatures with old timestamps | Provisioning service logs |
| D14 | T15 | Audit records missing tenant or actor | A schema check on the audit pipeline |
| D15 | T16 | Any record in any store tagged with a deleted tenant after the runbook's deadline | The deletion drill's scanner |

## 8. Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Isolation is application logic (T1, T2, T11) | In a pooled design every new endpoint, cache or index can forget the tenant; C1 narrows it, tests catch some, silo removes some at a cost | The product's engineering owner, by choosing pool or silo |
| R2 | One Kratos, Keto and Polis for all tenants (T10, T12) | A compromise or outage of a shared service affects every tenant at once | The platform owner |
| R3 | Keto accepts any write that reaches it (T6) | Keto v26.2.0 has no authentication and validates only the namespace on writes; the network and the relationship service are the only guards | The platform owner |
| R4 | A tenant's own administrator or IdP is trusted for that tenant (T9, T14) | PrintShop cannot vet each customer's admins or joiner-leaver process | Each customer, by contract |
| R5 | Support staff can see customer data (T10) | Support needs it; C10 makes it visible, not impossible | PrintShop's head of support, with customers' agreement |
| R6 | Backups keep deleted tenants' data (T16) | Restorable backups must not be edited | The data protection officer, by setting retention |

## Verifying the model: tenant guards in Kratos and Keto

The script runs Kratos v26.2.0 (built from the tag) with an identity schema that stores the tenant in a trait, the anti-pattern of T3, and Keto v26.2.0 loaded with the multi-tenant model and relationships from [[06 - Keto Modeling Cookbook]] (`demos/04-ory/03-06-cookbook/namespaces.ts` and `relationships.txt`, mounted read-only). Files are in `demos/08-threat-models/11-multi-tenant-saas/`: `run.sh`, `probe.py` (Python standard library), `kratos.yml`, `identity.schema.json` and `keto.yml`.

```bash
cd "demos/08-threat-models/11-multi-tenant-saas"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/kratos
```

The tenant guard under test, from the cookbook's `Doc` namespace: every permission is a parenthesised union of the usual ways in, and-ed with membership of the document's tenant.

```typescript
view: (ctx: Context): boolean =>
  (this.related.viewers.includes(ctx.subject) ||
    this.permits.edit(ctx) ||
    this.related.parents.traverse((p) => p.permits.view(ctx))) &&
  this.related.tenant.traverse((t) => t.permits.member(ctx)),
```

`traverse` is true if *any* `tenant` row leads to membership. That is the property sections 4 and 5 use.

Output (Kratos v26.2.0 built from the tag, Keto v26.2.0 image, Python 3.13, containers under Podman 5.4.2, captured 2026-11-29):

```text
Kratos master (built from the v26.2.0 tag), Keto v26.2.0, relationships from 03-06-cookbook: 39
== 1. Kratos: where the tenant lives decides who can change it
  Mallory after registration (admin set metadata) traits.tenant=globex  metadata_public={'tenant': 'globex'} email=mallory@globex.example.net verified=False
  settings flow, traits.tenant -> acme: HTTP 200, state=success
  settings flow, metadata_public.tenant -> acme: HTTP 200, state=success
  Mallory now                                  traits.tenant=acme    metadata_public={'tenant': 'globex'} email=mallory@globex.example.net verified=False
== 2. Kratos: tenant from the email domain
  Mallory registers ravi.it@acme.example.com: HTTP 200, session issued: True
  the new identity                             traits.tenant=acme    metadata_public=None email=ravi.it@acme.example.com verified=False
  an app that maps the email domain to a tenant puts it in: acme
== 3. Keto: the cookbook's tenant-guarded model (namespaces.ts from 03-06-cookbook)
  Asha, Acme member and owner                                    asha     edit  Doc:q3-plan        ALLOW
  Mallory, Globex member, shared on q3-plan by mistake           mallory  view  Doc:q3-plan        deny
  Mallory on Globex's own document                               mallory  edit  Doc:globex-plan    ALLOW
== 4. Keto: object IDs are global. Globex's app creates its own document called q3-plan
  write Doc:q3-plan#tenant@Tenant:globex                   -> 201
  write Doc:q3-plan#owners@User:mallory                    -> 201
  Mallory on 'her' q3-plan, which is also Acme's                 mallory  edit  Doc:q3-plan        ALLOW
                                                                 mallory  share Doc:q3-plan        ALLOW
  Asha, Acme's owner, still                                      asha     edit  Doc:q3-plan        ALLOW
  -- with tenant-qualified IDs the two documents never meet:
  Mallory on Globex's globex/q3-plan                             mallory  edit  Doc:globex/q3-plan ALLOW
  Mallory on Acme's q3-plan                                      mallory  edit  Doc:q3-plan        deny
== 5. Keto: the write API authenticates nobody. Mallory adds herself to tenant acme
  PUT Tenant:acme#members@User:mallory with a made-up Authorization header -> 201
  Mallory, through the mistaken share, now that the guard passes mallory  view  Doc:q3-plan        ALLOW
  Mallory on Acme's board memo (needs acme-all)                  mallory  view  Doc:board-memo     deny
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1 (T3, C3).** Mallory changed her own `traits.tenant` from `globex` to `acme` with an ordinary settings-flow request, and Kratos answered `state=success`: traits are the user's data, and the schema's only rule for `tenant` is "a string". The same request with `metadata_public` was also answered with success, but the metadata did not change, which matches [[02 - Identity Schemas and Traits]]: there is no self-service write path to metadata. An app that reads the tenant from traits is now serving Acme's data to Mallory; one that reads it from metadata, Keto or its own database is not.
- **Section 2 (T4, C4).** Open registration accepted `ravi.it@acme.example.com` and issued a session at once, with the address `verified=False`. Kratos did its job (it marks the address unverified); the domain-to-tenant mapping in the app is what turned an unverified string into membership of Acme.
- **Section 3** is the baseline from the cookbook: the tenant guard works. Mallory was shared on Acme's `q3-plan` by mistake (`Doc:q3-plan#viewers@User:mallory` is in the relationships), and she is still denied, because she is not a member of `Tenant:acme`.
- **Section 4 (T5, C5).** Globex's documents use the same namespace and Keto object IDs are plain strings. Two writes for Globex's "own" `q3-plan` attached a second tenant and a second owner to Acme's object. The guard's `traverse` found a tenant (Globex) of which Mallory is a member, and her ownership satisfied the rest: she could edit and share Acme's document, while Asha kept her access, so nothing looked broken to Acme. With tenant-qualified IDs, `globex/q3-plan` and `q3-plan` are different objects and the leak disappears. Opaque UUIDs give the same result without encoding the tenant in the ID.
- **Section 5 (T6, C6).** The write port accepted a membership row with a made-up `Authorization` header it never looked at. Mallory became a member of `Tenant:acme`, the guard passed, and the mistaken share from section 3 started to work. The board memo stayed denied because it also needs the `acme-all` group: the guard is necessary but not sufficient, and so is its integrity. Anyone who can write relationships decides who is in which tenant.

Two runs gave identical output; the script has no random values in its output (identity IDs are not printed).

## How it looks in Ory

| Component | Setting or behaviour in v26.2.0 | What it means for tenants | Vector |
|---|---|---|---|
| Kratos | No tenant or organization concept in open source; organizations are Ory Network and OEL features ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]) | The application owns tenant membership | All |
| Kratos | Traits editable through the settings flow; `metadata_public` readable, not writable by the user; `metadata_admin` invisible to the user | Tenant and role belong in metadata or outside Kratos | T3 |
| Kratos | Registration with an unverified address yields a session (with the `session` hook) | Never derive membership from an unverified address | T4 |
| Kratos | One session per identity, accepted wherever the cookie is sent; `session.cookie.domain` unset by default | Keep the cookie host-only; check membership per request | T2, T13 |
| Kratos | Admin API unauthenticated; no rate limiting (baseline) | Network controls; a gateway with per-tenant limits | T10, T12 |
| Keto | Object and subject IDs are global strings; strings stay in `keto_uuid_mappings` after deletes | Opaque, unique IDs; no personal data in IDs | T5, T16 |
| Keto | Write API unauthenticated; writes validate only the namespace ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) | Private write port, one relationship service | T6 |
| Keto | `max_read_depth` default 5; depth and width cut-offs return "not a member", which flips to "allowed" under negation | Measure depth; flat deny lists | T7, T8 |
| Keto | No multi-tenant isolation inside one deployment beyond the model | One Keto per silo if the contract requires physical separation | R2 |
| Polis | Tenants and products are first-class; one connection per tenant; SCIM tokens per directory | One Kratos provider per connection; tenant from the provider | T14 |

In open source the tenant concept is yours to build around Kratos, Keto and Polis; [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] is the architecture and [[Lab 10 - Multi-Tenant Authorization in Keto]] the hands-on version. With Kratos organizations (Ory Network or OEL), SSO routing by domain moves into Kratos, but the application's own data isolation (T1, T2, T11) and its Keto model (T5 to T7) are unchanged.

> [!question] Verify against current documentation
> The Kratos and Keto rows were measured on v26.2.0 or read from its source in the chapters linked. Feature availability for organizations comes from Ory's pages read on 2026-11-29 and may change.

## In the homelab

The homelab has no tenants: one person's apps behind one login. This model applies only to the capstone's optional last chapter, [[14 - Extending to Multi-Tenant B2B]]. If you build it, the decisions this model raises are yours: pool or silo storage, where the tenant lives (metadata, Keto or the app database), which Keto object ID scheme to use, and whether the Kratos session cookie covers several hostnames.

## Security review checklist

- [ ] Every request resolves the tenant on the server and checks the session's membership before any data access; a Globex session on an Acme URL gets 403.
- [ ] No tenant, role or permission is stored in Kratos traits; rerun section 1 against your schema.
- [ ] Tenant membership comes only from invitations, the tenant's SSO connection or a DNS-verified domain with a verified address; rerun section 2.
- [ ] Every data access is tenant-scoped by the data layer (row-level security or an enforcing repository); cache keys, search queries and export files include the tenant.
- [ ] Keto object IDs are opaque and server-generated; no object has two `tenant` rows.
- [ ] Keto's write port has no route and a NetworkPolicy; all writes go through one service that validates tenant and logs the actor.
- [ ] Cross-tenant negative tests run in CI against the real Keto at production depth on every model change; Keto readiness checks the namespaces.
- [ ] Tenant admins cannot grant platform roles, claim already-claimed domains or write relationships outside their tenant.
- [ ] Support access is ticketed, time-limited, visible to the customer and logged with the agent's identity.
- [ ] Per-tenant rate limits and quotas exist at the gateway.
- [ ] The session cookie is host-only; tenant-uploaded content is served from a separate registrable domain.
- [ ] One Polis connection and one Kratos provider per tenant; SCIM tokens per tenant; webhook replay protection.
- [ ] Audit records carry tenant and actor; customers can see support access.
- [ ] A tenant deletion drill passes, including Keto mappings and the search index.

## Key takeaways

- In open-source Ory, tenants are an application concept. Kratos and Keto behave correctly and still let tenants mix, because the boundary is enforced by what your app reads and writes.
- A tenant stored in Kratos traits is a tenant the user chooses (verified); keep it in metadata, Keto or your database.
- Membership derived from an email domain lets anyone join a tenant by typing an address (verified); join by invitation, SSO connection or verified domain.
- Keto's tenant guard is only as good as its inputs: global object IDs let two tenants' rows describe one object, and an unauthenticated write port lets anyone become a member (both verified).
- The data layer, not each handler, should enforce the tenant; the most common cross-tenant bug is one forgotten filter.
- Shared services mean shared failures: support tooling, admin APIs and capacity need per-tenant limits, just-in-time access and audit.

## Common misconceptions

- **"Keto enforces tenant isolation."** Keto evaluates the relationships it is given. Section 4 shows a correct model leaking because of a naming collision, and section 5 because of a write.
- **"The user can't change their tenant, it's in their profile."** The profile is exactly what the user can change.
- **"Unguessable IDs prevent IDOR."** IDs leak through URLs, logs and shared links. Authorisation must check the tenant, whatever the ID looks like.
- **"Only a malicious customer is a threat."** Most cross-tenant leaks come from caches, exports and support tools, not from attackers.
- **"Ory Network organizations make my app multi-tenant."** They route sign-in per organization. Your data, queries and Keto model still have to keep tenants apart.

## Self-check questions

1. In section 1, why did changing `traits.tenant` succeed while changing `metadata_public` did not, although both requests got `state=success`?
2. What made Mallory's identity a member of Acme in section 2, and what would have stopped it?
3. Why did the two writes in section 4 give Mallory edit rights on Acme's document even though the model has a tenant guard?
4. Name two ways to choose Keto object IDs that prevent section 4.
5. In section 5, why did the board memo stay denied while `q3-plan` became visible?
6. Which control makes the data layer, rather than each API handler, responsible for the tenant filter, and why is that better?

> [!success]- Answers
> 1. Traits are the user's data, writable through the settings flow within the schema's rules; metadata has no self-service write path, so Kratos ignored the field and reported success for the rest of the request.
> 2. The application's mapping from email domain to tenant, applied to an address Kratos marked unverified. Requiring a verified address and a DNS-verified domain, or membership only by invitation or SSO connection, would have stopped it.
> 3. Keto object IDs are global, so Globex's rows attached a second `tenant` (Globex) and a second owner (Mallory) to the same `Doc:q3-plan`. The guard requires membership of *any* tenant related to the object, and Mallory is a member of Globex.
> 4. Opaque, server-generated UUIDs, or server-generated tenant-qualified IDs such as `globex/q3-plan`. Never IDs a client or a human chooses.
> 5. The board memo also needs membership of the `acme-all` group, which Mallory did not have. `q3-plan` had a mistaken share to her, and the tenant guard was the only thing stopping it until she wrote herself into `Tenant:acme`.
> 6. C1: row-level security or a repository layer that refuses unscoped queries. One mechanism covers every endpoint, including the ones written next year by someone who has never read this model.

## Exercises

1. Change `identity.schema.json` to remove `tenant` from traits and have the probe set it in `metadata_admin`; rerun section 1 and explain each line that changes.
2. Add a daily job that lists Keto objects with more than one `tenant` row (D4); run it after section 4.
3. Write the relationship service from C6 as a small Go program: it accepts "share document D with user U" from a logged-in user, checks with Keto that the actor may share D and that U is in D's tenant, then writes the tuple. Make section 5's write impossible through it.
4. Create a PostgreSQL table with `tenant_id` and a row-level security policy using `current_setting('app.tenant')`; show that a query without the setting returns no rows.
5. Extend the cookbook's tests with three more cross-tenant negative cases, including one for a user who is a member of both tenants.

## What changed in your mental model?

Before: multi-tenancy is a `tenant_id` column and an authorisation service that knows about tenants. After: in an open-source Ory stack nothing knows about tenants except your code, and the tenant boundary is crossed whenever a user-editable field, an unverified address, a colliding ID or an unguarded write feeds the decision. Isolation comes from a few structural choices (server-side tenant resolution, tenant in metadata or the database, opaque IDs, one guarded write path, scoping in the data layer) tested with cross-tenant negative cases.

## Can you explain this to a teammate?

A teammate says: "We have Keto with a tenant guard on every permission, so tenants can't see each other's data." In two minutes, use sections 3 to 5 of the output to explain why the guard held in section 3, how two ordinary writes broke it in section 4, how one unauthenticated write broke it in section 5, and the two controls that prevent both.

## Red-team this design

> PrintShop's first multi-tenant design: the tenant is a Kratos trait, set at registration from the email domain, and shown in the profile page so users can "fix it if it's wrong". Keto object IDs are document titles slugified (`q3-plan`). The app talks to Keto's write port directly from every API handler. The support console is the same app with a "super user" flag. The session cookie is set on `.app.example.com` so that tenant subdomains share a login, and tenants can upload custom HTML landing pages served at their subdomain. Caches are keyed by URL path.

What can go wrong?

> [!success]- Discussion
> - **Tenant in traits, from the email domain, user-editable** (T3, T4): anyone joins any tenant by registering with the right domain or editing the profile. Move membership to invitations, SSO connections or verified domains, stored outside traits.
> - **Slugified titles as Keto IDs** (T5): any two tenants with a document of the same title share it. Use opaque server-generated IDs.
> - **Every handler writes to Keto** (T6, T15): no single place validates tenants or records the actor, and every pod can reach port 4467. One relationship service, private write port.
> - **Super-user flag in the main app** (T10): any account with the flag sees every tenant, unlogged. Separate support console, just-in-time access, customer-visible audit.
> - **Parent-domain cookie plus tenant HTML on subdomains** (T13): tenant pages can receive or overwrite every user's session cookie. Host-only cookie, tenant content on a separate registrable domain.
> - **Path-keyed cache** (T11): `/dashboard` for Acme is served to Globex. Include the tenant in every cache key.
> - **Fix order:** take the tenant out of traits and stop domain-based joining, private Keto write port with one service, opaque IDs and a migration of existing tuples, cookie scope, cache keys, then support access.

## Common interview and system-design question

*"How would you design tenant isolation for a B2B SaaS product?"* A strong answer separates identity (who the user is) from tenancy (which tenant the request is about) and resolves the tenant on the server from the session's memberships, never from client input or editable profile fields. It chooses a storage model (pool with row-level security, bridge, or silo) and enforces the tenant in the data layer, cache keys and indexes. It models authorisation with the tenant in every rule, opaque object IDs and cross-tenant negative tests, protects the authorisation service's write path, scopes tenant admins to tenant roles, makes support access just-in-time and visible, adds per-tenant rate limits, and plans tenant offboarding. With Ory specifically, it says what open source lacks (organizations) and where Polis and Keto fit.

## What to build next

Do exercise 3 and rerun section 5 through your relationship service, then read [[12 - Threat Model - Privileged and Admin Users]], which takes the support console and the platform administrators from this model and gives them a model of their own.

**Next:** [[12 - Threat Model - Privileged and Admin Users]]
