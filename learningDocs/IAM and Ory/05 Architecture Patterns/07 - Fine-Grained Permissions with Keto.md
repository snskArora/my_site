#iam-ory #patterns #kratos

# Fine-grained permissions with Keto

> [!abstract] What you will learn
> - When per-object permissions (sharing, folders, groups, owners) outgrow `if user.role == "admin"` in application code, and what moving them into Ory Keto buys and costs.
> - The architecture: the application as the only place that asks (enforcement) and the only place that writes relationships, Keto as the place that answers, and the trust boundaries around Keto's unauthenticated read and write ports.
> - The exact request flows for a check, a create, a share, a filtered list and an offboarding, and where identity, session and authorization decisions live.
> - The consistency problem between the application's database and Keto's relationships, with three options and their trade-offs.
> - What a captured run against Keto v26.2.0 shows about this design: a direct owner silently denied at the default depth, a deny rule the write API accepted and strict mode ignored, and an offboarding call that needs one request per namespace.
> - Failure modes with safe fallbacks, an implementation checklist and a security review checklist.

## The problem

Pattern 01 kept authorization in the application: an ownership check and a role from `metadata_public` ([[01 - Single Web App with Kratos Only]]). That holds until the product grows sharing. Asha shares a document with Ravi. Documents live in folders, and access to a folder flows down to everything inside it. Teams contain other teams. Kabir is an editor but has been blocked from one document. Each of these is a relationship between a person, a group and an object, and the question "may Ravi view `q3-plan`?" becomes a walk through a graph ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]).

Written by hand, that walk spreads through the code base as joins and recursive queries, each route implementing its own variant. Ory Keto, an implementation of Google's Zanzibar design ([[02 - Zanzibar in Plain English]]), takes the graph out of the application: the application stores relationships in Keto, describes the rules once in the Ory Permission Language (OPL, a small TypeScript-like language, [[04 - The Ory Permission Language]]), and asks Keto "does subject S have permission P on object O?" on every request.

This pattern is the architecture around that question. Keto answers correctly only if three things around it are right: who may write relationships, whether the application's data and Keto's relationships agree, and whether the model's traversal limits fit the data. The run below shows each of them going wrong without any error.

## Architecture

```mermaid
flowchart LR
    subgraph Device["Asha's device (untrusted)"]
        B["Browser or app: session cookie or token"]
    end
    subgraph AppZone["Application zone"]
        APP["App and API app.example.com: enforcement point, relationship writer"]
        ADB[("App database: documents, folders, outbox of relationship changes")]
    end
    subgraph IdZone["Identity zone"]
        KR["Kratos public API: whoami"]
    end
    subgraph AuthzZone["Authorization zone, private network only"]
        KREAD["Keto read API :4466: check, batch check, expand, list"]
        KWRITE["Keto write API :4467: create, patch, delete relationships"]
        KDB[("Keto database: relationships")]
        OPL["OPL model namespaces.ts, from git, syntax-checked in CI"]
    end
    B -->|"HTTPS"| APP
    APP -->|"who is this"| KR
    APP -->|"may S do P on O"| KREAD
    APP -->|"owner on create, share, offboard"| KWRITE
    APP --> ADB
    KREAD --> KDB
    KWRITE --> KDB
    OPL -.->|"loaded at start, reloaded on change"| KREAD
```

Kratos answers "who is this?" and nothing else. Keto answers "may this subject do this to this object?" and nothing else. The application sits between them: it turns the session into a subject (`User:<identity ID>`), the route into an object and a permission, asks Keto, and enforces the answer. It is also the only component that writes relationships, because only it knows when a document was created, shared or deleted.

A gateway can ask Keto too, as a coarse second layer ([[08 - API Gateway Authorization]]). It cannot replace the application's check: it sees a URL, not the object or the action, and it cannot write ownership ([[09 - Integrating Keto into Apps and Gateways]]).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha, Ravi, Kabir (users) | People with Kratos identities and relationships in Keto | Nothing by default | Naming the subject: the subject always comes from the session, never from a request field |
| Application | Enforcement point (PEP: policy enforcement point) and relationship writer | Choosing the object and permission for each route; writing relationships after its own permission check | Being the only copy of who may do what: Keto holds the relationships |
| Keto read API | Decision point (PDP: policy decision point) | Evaluating checks against the model and stored relationships | Telling you when it gave up: a depth or width cut-off is a plain "denied" ([[05 - Check, Expand, List and Graph Traversal]]) |
| Keto write API | Stores relationships | Storing exactly what it receives | Authenticating callers, or validating relations and subject types against the model ([[08 - Keto APIs, Deployment and Testing]], section 3 below) |
| OPL model | The rules | Being what was reviewed and tested | Meaning what TypeScript would mean: `\|\|` and `&&` associate left to right ([[04 - The Ory Permission Language]]) |
| Mallory (attacker) | An outside user, or a compromised pod inside the cluster | Nothing | |

Four trust boundaries:

1. **Device to application.** Everything the client sends is untrusted, including object IDs, `user_id` fields in share requests and relation names. The application maps routes to permissions itself and validates every relationship it writes.
2. **Application to Keto read.** Anyone who reaches the read port can ask any question and list relationships, which leaks who has access to what. It is a private-network interface.
3. **Application to Keto write.** The most powerful interface in this design. Keto v26.2.0 has no authentication on any listener: whoever reaches port 4467 can make themselves owner of anything (section 3 below). Network policy is the access control, and only the relationship writer may cross it.
4. **Application database to Keto database.** Two stores that must agree, with no transaction spanning them. A document without an owner relationship is inaccessible; a relationship for a deleted user is a ghost grant ([[11 - Threat Model - Multi-Tenant SaaS]]).

## Request flow

### Check on every object route

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant A as App
    participant K as Kratos
    participant P as Keto read
    B->>A: GET /docs/q3-plan (session cookie)
    A->>K: GET /sessions/whoami (Cookie)
    K-->>A: 200 identity.id = asha-id
    Note over A: route GET /docs/{id} needs permission view
    A->>P: POST /relation-tuples/check Doc q3-plan view, subject User asha-id
    P-->>A: 200 allowed or 403 denied
    alt allowed
        A-->>B: 200 document
    else denied
        A-->>B: 403 or 404
    else Keto error or timeout
        A-->>B: 503, never the document
    end
```

The route decides the permission, not the client: `GET /docs/{id}` needs `view`, `PUT` needs `edit`, `POST /docs/{id}/viewers` needs `share`. Use `/relation-tuples/check`, whose status code mirrors the decision (200 or 403); `/relation-tuples/check/openapi` always answers 200 with the decision in the body ([[08 - Keto APIs, Deployment and Testing]]).

### Create, share, list, offboard

| Operation | Application does | Keto calls |
|---|---|---|
| Create a document in a folder | Check `edit` on the folder; insert the row; record ownership and parent | Check, then `PATCH /admin/relation-tuples` with two inserts: `Doc:<id>#owners@User:<me>` and `Doc:<id>#parents@Folder:<f>` (one transaction in Keto) |
| Share | Check `share` on the document; validate that `user_id` is a real identity and the relation is one the model declares | `PUT /admin/relation-tuples` `Doc:<id>#viewers@User:<them>` |
| List "my documents" | Query candidate IDs from its own database; filter them | `POST /relation-tuples/batch/check`, ten tuples per request by default ([[05 - Check, Expand, List and Graph Traversal]]) |
| Delete a document | Delete the row; delete every relationship on the object | `DELETE /admin/relation-tuples?namespace=Doc&object=<id>` |
| Offboard a user | Delete or deactivate the Kratos identity; delete every relationship naming the user, in every namespace | One `DELETE` per namespace with `subject_set.namespace=User&subject_set.object=<id>` (section 5 below) |

Two details from Keto v26.2.0 shape these flows. List (`GET /relation-tuples`) returns stored rows, not computed access, so it cannot answer "which documents can Asha see?" through folders and groups; candidate filtering with batch checks can ([[05 - Check, Expand, List and Graph Traversal]]). And nothing links Kratos and Keto: Kratos has self-service hooks for registration, login, settings, recovery and verification ([[09 - Hooks, Webhooks and Customization]]), but deleting an identity through the admin API fires no webhook (the only trace is an OpenTelemetry span event, `NewIdentityDeleted` in `x/events/events.go`). Offboarding in Keto is the job of whatever code deletes the identity.

### Keeping the two stores in agreement

The application's database and Keto cannot share a transaction. Three designs are common; the choice belongs to whoever owns the product.

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Write-through with compensation | In the request: insert the row, write to Keto, delete the row if the Keto write fails ([[09 - Integrating Keto into Apps and Gateways]] does this) | Simple; the user sees an error at once if Keto is down | A crash between the two writes leaves an ownerless document or an orphaned relationship; needs a periodic reconciliation job anyway |
| B. Transactional outbox | Insert the row and a "relationship change" row in one database transaction; a relay applies pending changes to Keto with `PATCH` and marks them done | No lost writes; retries are safe because Keto accepts a duplicate insert without error ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) | A newly created document may be unreadable for the relay's delay; one more moving part to monitor |
| C. Keto as the only store for sharing | The application keeps no ACL (access control list) columns; Keto is the single source of truth for relationships | Nothing to reconcile | Every "who has access" screen depends on Keto; backups of Keto become as critical as the main database |

Whichever is chosen, deletions are the dangerous direction: a missed delete is a grant that outlives its reason. Schedule a reconciliation job that lists relationships per namespace and removes those whose object or subject no longer exists.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Who is this (identity) | Kratos | `identity.id` | Becomes the Keto subject `User:<identity ID>`, never an email address ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) |
| Is the session valid | Kratos | `whoami` | Fail closed on outage, as in pattern 01 |
| Which object and which permission this request concerns | **Application** | Route table: path value to object, method to permission | A gateway can only guess from the URL |
| May this subject do this (authorization) | Keto, enforced by the **application** | Check against OPL rules and stored relationships | The application must treat errors as "no" |
| What the rules are | OPL file in git | Reviewed, syntax-checked and decision-tested in CI (continuous integration) | Parenthesise every mix of `\|\|` and `&&` |
| Who has which relationship | Keto database, written only by the application | Write API behind network policy | The write API validates only the namespace |
| How deep the graph may be walked | Keto configuration | `limit.max_read_depth` (default 5), `limit.max_read_width` (default 100) | Set from measured needs (section 2 and 4 below) |
| Tokens | Nowhere new | The app's existing session or access token | Keto never sees a token; the gateway variant forwards the `Authorization` header, which Keto ignores and redacts in its logs ([[09 - Integrating Keto into Apps and Gateways]]) |

> [!info] Standard versus implementation
> Zanzibar is a paper, not a protocol ([[02 - Zanzibar in Plain English]]). The REST and gRPC APIs, OPL, strict mode, the depth accounting and the limits are Keto's own design. Other relationship engines (OpenFGA, SpiceDB) share the ideas but not the details ([[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]).

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Keto database | Relationship tuples, UUID mappings for object and subject strings | Read: a map of who can access what. Write: any permission for anyone | Separate database user; only Keto connects; encrypted backups ([[08 - Keto APIs, Deployment and Testing]]) |
| OPL model | Rules as code | Changing it changes every decision | Git review, CI syntax check and decision tests, deploy through the normal pipeline |
| Application database | Objects, plus an outbox of pending relationship changes (option B) | Objects themselves; the outbox reveals intended grants | Normal data controls |
| Keto configuration | DSN (data source name: the database connection string), limits, strict mode, `secrets.pagination` | The DSN is a database credential | Secret store; without a pagination secret Keto encrypts list page tokens with a fixed all-zero key ([[08 - Keto APIs, Deployment and Testing]]) |
| Decision cache (optional, in the app) | Recent allow and deny answers | Stale grants after a revocation | Avoid; if used, seconds only, never for `share`, `delete` or admin actions. Keto v26.2.0 has no consistency tokens to make a cache safe ([[02 - Zanzibar in Plain English]]) |

## Verifying the pattern

The verification script starts three Keto v26.2.0 containers with the same model and in-memory storage: `default` (strict mode, default limits), `tuned` (strict mode, `limit.max_read_depth: 12`) and `lenient` (strict mode off, depth 12, used only in section 3). A small "relationship writer" in Python writes the same relationships to all three and then runs the checks a CI pipeline for this pattern should run: syntax and readiness, an expected-decision table, the depth each decision needs, what the write API accepts, and offboarding.

The model (`namespaces.ts`) is the one this pattern recommends: folders that pass access down, groups that nest, a `blocked` relation that accepts users only (so that a deny never depends on a deep group, the fail-open case in [[05 - Check, Expand, List and Graph Traversal]]), and every mix of `||` and `&&` parenthesised:

```typescript
class Doc implements Namespace {
  related: {
    parents: Folder[]
    owners: User[]
    editors: (User | SubjectSet<Group, "members">)[]
    viewers: (User | SubjectSet<Group, "members">)[]
    blocked: User[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      (this.related.owners.includes(ctx.subject) ||
        this.related.editors.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.permits.edit(ctx))) &&
      !this.related.blocked.includes(ctx.subject),
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.permits.edit(ctx) ||
        this.related.parents.traverse((p) => p.permits.view(ctx))) &&
      !this.related.blocked.includes(ctx.subject),
    share: (ctx: Context): boolean =>
      this.related.owners.includes(ctx.subject) && !this.related.blocked.includes(ctx.subject),
  }
}
```

`Folder` has the same `edit` and `view` without `blocked`; `Group` has `members: (User | SubjectSet<Group, "members">)[]`. The "needs depth" column comes from repeating each check on the `tuned` instance with `?max-depth=1` up to `12` (a request may lower the limit, never raise it) and reporting the smallest value that allows. For expected denials, the same sweep confirms that no depth turns them into an allow. Subjects are short names here for readability; in production they are Kratos identity IDs.

Run it with `demos/05-patterns/07-keto-permissions/run.sh` (Docker, or Podman with `DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock`). Ports 23401 to 23412 on 127.0.0.1.

Captured on 2026-11-29 with `oryd/keto:v26.2.0` under Podman 5.4.2 and Python 3.13:

```text
== 1. CI gate and readiness: the model parses and the expected namespaces are loaded
  syntax check namespaces.ts          -> 0 error(s)
  syntax check namespaces.broken.ts   -> 1 error(s): namespace "Doc" did not declare relation "owner"
  GET /namespaces -> ['Doc', 'Folder', 'Group', 'User']
== 2. Expected-decision table on Keto with the default max_read_depth (5) and with max_read_depth 12 (both strict mode)
  relationship writes: [201, 201, 201, 201, 201, 201, 201, 201, 201]
  case                                                       want   depth 5  depth 12  needs depth / allowed at any depth 1-12?
  priya shares q3-plan (direct owner)                        allow  allow    allow     needs 2
  priya edits q3-plan (direct owner)                         allow  allow    allow     needs 4
  priya views q3-plan (direct owner)                         allow  deny (!)  allow     needs 7
  asha edits q3-plan (owns the root folder)                  allow  allow    allow     needs 4
  ravi views q3-plan (finance in all-staff, folder viewers)  allow  deny (!)  allow     needs 6
  asha shares q3-plan (share is direct owners only)          deny   deny     deny      never allowed
  ravi edits q3-plan                                         deny   deny     deny      never allowed
  kabir edits q3-plan (editor, but blocked)                  deny   deny     deny      never allowed
  kabir views q3-plan (blocked)                              deny   deny     deny      never allowed
  mallory views q3-plan (no relationship)                    deny   deny     deny      never allowed
  expected decisions that hold: depth 5 -> 8/10, depth 12 -> 10/10
== 3. What the write API accepts: the relationship writer must validate, not Keto
  PUT Doc:memo#owners@User:mallory with no credentials at all -> 201
  mallory views memo afterwards                                -> allow
  PUT Doc:q3-plan#approvers@User:mallory (relation not in OPL) -> 201
  PUT Doc:q3-plan#blocked@Group:contractors#members (blocked is User[] only) -> 201
  PUT Group:contractors#members@User:ravi                      -> 201
  ravi views q3-plan after his group was put in 'blocked'      -> allow (strict mode), deny (same model and data, strict mode off)
== 4. Depth budget: asha owns Folder:d1; Doc:deep-K sits under a chain of K folders
  depth needed for asha to edit Doc:deep-K -> K=1:3  K=2:4  K=3:5  K=4:6  K=5:7  K=6:8
  depth needed for asha to view Doc:deep-K -> K=1:4  K=2:5  K=3:6  K=4:7  K=5:8  K=6:9
== 5. Offboarding: delete every relationship whose subject is User:kabir
  DELETE without a namespace -> 400: query parameters must specify at least one of the following: namespace
  namespace Doc   : 2 row(s) for User:kabir, DELETE -> 204
  namespace Folder: 0 row(s) for User:kabir, DELETE -> 204
  namespace Group : 0 row(s) for User:kabir, DELETE -> 204
  namespace User  : 0 row(s) for User:kabir, DELETE -> 204
  rows left for User:kabir: 0; kabir edits q3-plan -> deny
```

### Reading the output

- **Section 1, the gate.** The OPL syntax endpoint (port 4469 by default, 23408 here) found the typo `owner` in the broken file, and `GET /namespaces` listed the four expected namespaces. Both belong in the pipeline: the first before deploy, the second as a smoke check after, because Keto started with a broken model reports ready and denies everything ([[08 - Keto APIs, Deployment and Testing]]).
- **Section 2, the central finding.** With the default depth of 5, Priya, the document's direct owner, could share and edit `q3-plan` but was **denied view**, and Ravi was denied view through his nested group. Both answers were a plain `403`. The sweep explains why: `view` needs depth 7 for Priya and 6 for Ravi. In Keto's engine every nested parenthesised group costs one unit of depth (`checkSubjectSetRewrite` in `internal/check/rewrites.go` recurses with `restDepth-1`), so does every hop out of an `||` of relations and permissions (the same function's shortcut) and every `traverse` (`checkTupleToSubjectSet`). `view` calls `edit`, which is itself a parenthesised group with a negation, so the owner's path is longer than it looks. The tuned instance passed all ten. The negative cases were denied at every depth from 1 to 12, so no cut-off turns a block into an allow in this model.
- **Section 3, the write API is not a validation layer.** A write with no credentials at all created an owner relationship, and Mallory could then view the document. A relation the model does not declare (`approvers`) was stored. Most important, a group written into `blocked`, which the model declares as `User[]`, was stored with `201`, and then **did nothing** in strict mode: Ravi, a member of `contractors`, could still view. With strict mode off, the same data blocked him. The reason is in `checkIsAllowed` in `internal/check/engine.go`: in strict mode Keto expands subject sets only for relations whose declared types include one (`containsSubjectSetExpand`). An application that writes a group into a user-only relation believes it has blocked a team, and has blocked no one.
- **Section 4, the budget.** Each folder level costs one unit. Asha needs depth 3 to edit a document one folder below hers and 9 to view one six folders down. Measure this for the deepest real hierarchy, add a margin, and set `limit.max_read_depth` from the result. Raising the limit also raises the cost of a hostile, deliberately deep graph, which is why it is a limit and not unlimited.
- **Section 5, offboarding.** A delete by subject alone was refused with `400`: Keto's `deleteRelations` (`internal/relationtuple/transact_server.go`) requires `namespace`. The writer looped over `GET /namespaces` and deleted per namespace; Kabir's two rows were gone and his editor access with them. Rows where Kabir appears inside a subject set of another object (a group he owns) need the same sweep on those objects.

The second run was identical: the script prints no random values.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Keto read API down or slow | Object routes fail | `503` after a short timeout; public routes keep working ([[09 - Integrating Keto into Apps and Gateways]] shows the application and the gateway both failing closed) | `if err != nil \|\| allowed`, or a long-lived decision cache used as an outage fallback |
| Keto write API down | Creates and shares fail | Option A: roll back the object and show an error. Option B: queue in the outbox and retry | Creating the object without its owner relationship and "fixing it later" by hand |
| Keto started with a broken model | Every check denies, health is green | Smoke check on `GET /namespaces` that fails the rollout; syntax gate in CI | Trusting `/health/ready` alone |
| Depth limit too small for the data | Some legitimate users silently denied (section 2) | Decision tests with realistic depth in CI; limit set from measurement (section 4) | Raising the limit to the maximum without measuring cost |
| Width limit reached (a relation with more than 100 subject sets) | Some members silently denied; under `!`, some blocked users allowed | Keep groups in deny relations out entirely; flatten wide relations ([[05 - Check, Expand, List and Graph Traversal]]) | Ignoring it because "no error is logged" (Keto logs it only at debug level) |
| Relationship writer writes an undeclared type | A block or grant silently has no effect in strict mode (section 3) | Validate relation and subject type against the model before every write | Relying on Keto's `201` as validation |
| Unparenthesised `\|\|` and `&&` | Over- or under-granting that reads correctly | Parenthesise; decision tests for every operand ([[04 - The Ory Permission Language]]) | Assuming TypeScript precedence |
| Missed delete on offboarding | Ghost access for a deleted or deactivated user | Per-namespace delete in the offboarding job; nightly reconciliation | Deleting only the Kratos identity |
| Write port reachable from other pods | Anyone in the cluster can grant themselves anything | NetworkPolicy that admits only the writer ([[08 - Keto APIs, Deployment and Testing]]) | "It is internal, so it is fine" |

## Implementation checklist

- [ ] The model lives in git as one OPL file; every mix of `||` and `&&` is parenthesised; deny relations (`blocked`) accept `User` only.
- [ ] `namespaces.experimental_strict_mode: true` is on, so stored rows on permission names cannot override rules ([[04 - The Ory Permission Language]]), and the writer knows that strict mode ignores subject sets in user-only relations.
- [ ] CI runs the OPL syntax check and an expected-decision table that covers every operand of every permission, including negative cases and cross-tenant cases where they apply ([[06 - Keto Modeling Cookbook]]).
- [ ] The depth each decision needs is measured on data as deep as production; `limit.max_read_depth` is set above the maximum with a margin and written down.
- [ ] Subjects are `User:<Kratos identity ID>`; object IDs are opaque (UUIDs) or tenant-qualified ([[11 - Threat Model - Multi-Tenant SaaS]]).
- [ ] One relationship writer, inside the application, validates relation names and subject types against the model and checks `share` (or equivalent) before every grant.
- [ ] The consistency option (write-through, outbox or Keto-only) is chosen and documented, with a reconciliation job for deletions.
- [ ] Every object route maps to exactly one permission in a route table; the check uses `/relation-tuples/check` or the SDK's `CheckPermission` and treats errors as `503`.
- [ ] Lists filter candidates with batch checks; no screen relies on List or Expand to show who has access through groups and folders.
- [ ] Offboarding deletes the user's relationships in every namespace, and deletion of an object deletes its relationships.
- [ ] Keto's read and write ports are on a private network with NetworkPolicy; only the writer reaches the write port; metrics are reachable only from monitoring (they answer on every port).
- [ ] Readiness includes a smoke check that the expected namespaces are loaded; `namespaces.location` uses an absolute `file:///` path.
- [ ] `secrets.pagination` is set and shared across replicas; telemetry opt-out decided (`SQA_OPT_OUT`).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Write port unreachable except from the writer | From an unrelated pod: `curl -X PUT http://keto:4467/admin/relation-tuples` must fail to connect | Section 3: an unauthenticated write made Mallory an owner |
| Read port not public | No ingress or tunnel route to 4466; same NetworkPolicy test | It enumerates relationships and serves metrics |
| Every object route checks | Route table review; a test that calls every route as a user with no relationships and expects `403` or `404` | Missing checks are the most common authorization bug |
| Errors fail closed | Stop Keto in staging; object routes must answer `503` | Fail-open on outage |
| Depth budget measured | CI output with a needs-depth column like section 2 | Silent denials for owners and nested groups |
| No deny depends on a group | Read the model: every `!` names a `User[]` relation | Fail-open under `!` at the limits, and strict mode ignoring group subjects (section 3) |
| Writer validates types | Unit test: writing a group into a user-only relation is rejected by the writer | Keto accepts it with `201` and ignores it |
| Precedence | Grep the model for `\|\|` and `&&` in one expression without parentheses | Keto reads `a \|\| b && c` as `(a \|\| b) && c` |
| Offboarding complete | After deleting a test user, list relationships per namespace for that subject: zero | Ghost grants |
| No decision cache for sensitive actions | Code review | Revocations must take effect at once |
| Keto logs do not leak tokens | `log.leak_sensitive_values` is not enabled | A gateway forwards users' `Authorization` headers to Keto |

## In the homelab

The homelab's tools (Grafana, Airflow, vmui) have their own role models or none, and a handful of people use them. A coarse rule ("member of `admins` may reach vmui") fits Kratos `metadata_public` plus a gateway rule, or Envoy Gateway's claim-based authorization, without Keto ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]). Keto earns its place only if you build your own application with sharing. Whether to deploy it at all is a capstone decision ([[02 - Capstone Architecture Options and Trust Boundaries]]); nothing has been deployed.

## When to use this pattern

| Situation | Use |
|---|---|
| A few global roles (admin, member) | Roles in `metadata_public` or app tables (pattern 01); no Keto |
| Owner-only objects | An ownership column and a check in the app |
| Sharing with individuals and groups, folder inheritance, nested teams | This pattern |
| Attribute rules (time of day, location, amount limits) | A policy engine such as OPA or Cedar, possibly next to Keto ([[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]) |
| Many tenants sharing one permission graph | This pattern with tenant guards and qualified IDs ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]], [[11 - Threat Model - Multi-Tenant SaaS]]) |
| A legacy service that cannot call Keto | A gateway check as a stopgap ([[08 - API Gateway Authorization]]) |

## Key takeaways

- The application is the enforcement point and the only relationship writer; Keto is the decision point and the store of relationships. A gateway adds a layer, never replaces the application's check.
- Keto authenticates nobody and validates only namespaces on write. The relationship writer must validate relation names and subject types, and the network must keep everyone else off the write port.
- In strict mode, a subject set written into a relation that declares only `User` is stored and then ignored: a "blocked group" blocks no one.
- Depth is consumed by every nested group, every hop out of an `||` and every `traverse`. In the run, a direct owner needed depth 7 to view; the default is 5. Measure, then configure.
- The application's database and Keto cannot share a transaction. Pick write-through, outbox or Keto-only deliberately, and reconcile deletions.
- Offboarding in Keto needs one delete per namespace, and nothing in Kratos triggers it.

## Common misconceptions

- **"A `403` from Keto means there is no path."** It can mean the walk ran out of depth or width. Section 2's owner was denied with a plain `403`.
- **"Keto rejects relationships that do not fit the model."** It accepted an undeclared relation and a group in a user-only relation with `201`.
- **"Strict mode is just a stricter version of the same answers."** It changes evaluation: it ignores subject sets where the model does not allow them, which changed Ravi's answer from deny to allow in section 3.
- **"The gateway checks Keto, so the service does not need to."** The gateway cannot see the object or the action, and cannot write ownership ([[09 - Integrating Keto into Apps and Gateways]]).
- **"Deleting the Kratos identity removes the user's access."** It removes the identity. Relationships stay until your code deletes them.
- **"We can show users who has access with Expand or List."** Both report stored rows only; access through folders and groups is invisible to them.

## Self-check questions

1. Why is the application, not Keto and not the gateway, the component that chooses the permission for a route?
2. In section 2, Priya could edit but not view her own document at depth 5. What in the model and in Keto's engine causes that?
3. Section 3 wrote `Doc:q3-plan#blocked@Group:contractors#members` and got `201`. Why did Ravi keep access in strict mode and lose it with strict mode off?
4. Compare write-through with compensation and a transactional outbox for keeping the application's database and Keto in agreement.
5. What must an offboarding job do in Keto v26.2.0, and why can it not be a single request?
6. Which two Keto ports must never be reachable from the internet, and what can each do in the wrong hands?

> [!success]- Answers
> 1. Only the application knows which object a request concerns and what action it performs (view versus share versus delete). The client must not choose, Keto only answers the question it is given, and a gateway sees only the URL.
> 2. `view` is a parenthesised group that calls `edit`, which is itself a parenthesised group with a negation. Keto charges one unit of depth for each nested group, each hop out of an `||` shortcut and each `traverse`, so the owner's path costs 7 units. At 5 the branch was cut off and reported as "not a member", a plain denial.
> 3. In strict mode, `checkIsAllowed` expands subject sets only for relations whose declared types include a subject set; `blocked` declares only `User`, so the group row is never followed and the negation sees "not blocked". With strict mode off, Keto expands the group, finds Ravi, and the negation denies.
> 4. Write-through is simple and gives immediate feedback, but a crash between the two writes leaves inconsistency that only reconciliation fixes. An outbox makes the relationship change part of the database transaction and retries until it lands, at the cost of a short delay before new grants work and one more component to watch.
> 5. List the namespaces, then delete with `namespace=<ns>` plus the user's subject in each, and also clean up subject sets that reference objects the user owned. Keto's delete handler requires the `namespace` parameter, so a delete by subject alone returns `400`.
> 6. The write port (4467) can create or delete any relationship, so it grants or revokes any permission. The read port (4466) answers any check and lists relationships, revealing who has access to what, and it also serves metrics.

## Exercises

1. Add a `Team` hierarchy five levels deep to the demo's data, rerun the sweep, and pick a `limit.max_read_depth` with a margin. Measure check latency at the new limit with 100 checks.
2. Write the relationship writer as a Go function that loads the OPL model's declared types (from a small hand-maintained table) and rejects a write whose relation or subject type is not declared. Make section 3's writes fail in your writer before they reach Keto.
3. Implement option B: an outbox table in SQLite, a relay that applies pending rows with `PATCH /admin/relation-tuples`, and a test that kills the relay between the database commit and the Keto write.
4. Rewrite `Doc.view` so that a direct owner needs less depth (for example, list `owners` directly in `view` instead of calling `edit`), rerun section 2, and compare the needs-depth column. What did you trade away?

## What changed in your mental model?

Before: move permissions into Keto and authorization is solved; Keto checks the model. After: Keto evaluates what it is given, within limits it does not report, and stores whatever reaches its write port. The pattern's real work is around it: a single validating writer behind network policy, a consistency strategy between two stores, a depth budget measured from data, decision tests in CI, and offboarding that your own code performs in every namespace.

## Can you explain this to a teammate?

A teammate wants to block the whole `contractors` group from a document by writing `Doc:<id>#blocked@Group:contractors#members`, and points out that Keto answered `201`. Using section 3 of the run, explain in two minutes what will happen in strict mode, why, and the two ways to achieve the intent safely.

## Red-team this design

> A documents product uses Keto for sharing. The frontend calls a thin proxy that forwards `PUT /admin/relation-tuples` to Keto's write port with whatever relation and subject the browser sends, "because the UI already hides invalid options". Keto runs with default limits; the model has folders up to eight levels deep and a `blocked` relation that accepts groups so that admins can block whole departments. Strict mode is on. When Keto is unreachable, the API serves documents from a one-hour decision cache. Offboarding deletes the Kratos identity. The team checks access in the "Shared with" panel using Expand.

What can go wrong?

> [!success]- Discussion
> - **Browser-driven writes:** any user can write any relationship through the proxy, including `owners` on other people's documents. The writer must be server-side, check `share` first, and validate relation and subject type.
> - **Default depth with eight-level folders:** owners of high folders are silently denied deep documents; even direct owners can be denied `view` (section 2). Measure and raise the limit.
> - **Groups in `blocked` under strict mode:** if the model declares groups, the block works only within depth and width limits, and a cut-off turns into an allow; if someone later narrows the type to `User[]`, existing group rows are silently ignored. Keep deny lists to direct users and expand departments into users in the writer.
> - **One-hour cache as outage fallback:** revoked access survives for an hour, and the cache becomes the authorization system during outages. Fail closed.
> - **Offboarding by Kratos deletion only:** every relationship of the departed user remains; a restored or reused identity ID would inherit them.
> - **Expand for "Shared with":** it shows stored rows only, so access through folders and groups is invisible and the panel misleads owners.

## Common interview and system-design question

*"Design permissions for a Google-Drive-like product."* A strong answer separates authentication (a session or token gives a user ID) from authorization, chooses relationship-based access control for sharing, folders and groups, and places a Zanzibar-style engine (Keto, OpenFGA, SpiceDB) as the decision point with the application as the enforcement point. It writes the model with explicit inheritance and a narrow deny relation, explains how list views are filtered (candidates plus batch checks, or a materialised index for very large lists), and covers the operational edges: who may write relationships and how the write path is protected, consistency between the application's database and the relationship store (outbox, reconciliation), traversal limits and their silent failures, the new enemy problem and caching, offboarding, and decision tests in CI. Strong candidates mention that the engine's API often authenticates nobody and must be isolated.

## What to build next

Do [[Lab 10 - Multi-Tenant Authorization in Keto]] to build a tenant-guarded version of this model end to end. Then read [[08 - API Gateway Authorization]], which adds a gateway layer in front of the same API, and [[11 - Threat Model - Multi-Tenant SaaS]] for the attacks on tenant guards.

**Next:** [[08 - API Gateway Authorization]]
