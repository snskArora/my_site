#iam-ory #ory-stack #keto

# Authorization models: RBAC, ABAC, ReBAC and PBAC

> [!abstract] What you will learn
> - What an authorization model is, and the four families you will meet in practice: role-based (RBAC), attribute-based (ABAC), relationship-based (ReBAC) and policy-based (PBAC) access control.
> - What each model can see when it makes a decision, and therefore which rules it cannot express.
> - One written access policy implemented four ways (plain Python for RBAC and ABAC, Ory Keto v26.2.0 for ReBAC, Open Policy Agent for PBAC), run against the same six requests, with the wrong answers marked.
> - Where Ory Keto sits: a ReBAC system with no attributes and no request context, so time-of-day or device rules live somewhere else.
> - Role explosion, attribute smuggling and policy sprawl: the three ways each model degrades as a system grows.
> - How to choose, and why most real systems combine two models.

## The problem

Authentication answers "who is this?" ([[02 - Authentication, Authorization and Auditing]]). Every request after that needs a second answer: "may this subject do this action on this object?" Most applications start with an `if user.is_admin` and a `WHERE owner_id = ?`. That works until the first customer asks to share one document with one outside auditor, or to stop contractors editing after hours, or to give a whole team access to a folder and everything inside it. Each request adds another special case to code that is scattered across handlers, and nobody can answer the auditor's question: "who can read this file, and why?"

An **authorization model** is the shape of the data and rules that a decision is computed from. Picking one is picking what your system is able to *see* when it decides. A model that cannot see the time cannot enforce office hours. A model that cannot see "this document is inside that folder" cannot express inheritance without copying permissions onto every document. The Authorization Cheat Sheet of OWASP (the Open Worldwide Application Security Project) says the choice "has significant implications for the entire SDLC and should be made as early as possible" (SDLC: software development life cycle) ([OWASP Authorization Cheat Sheet, "Prefer Attribute and Relationship Based Access Control over RBAC"](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#prefer-attribute-and-relationship-based-access-control-over-rbac)).

## The vocabulary

- **Subject**: who is asking. A user, a service, a device. NIST (the US National Institute of Standards and Technology) calls it "a human user or NPE" (non-person entity) ([NIST SP 800-162 §2.2](https://doi.org/10.6028/NIST.SP.800-162)).
- **Object** (or resource): what is being accessed. A document, a folder, a repository, an API route.
- **Action** (or operation, permission, relation): what the subject wants to do. View, edit, share, delete.
- **Policy decision point (PDP)**: the component that computes allow or deny. NIST SP 800-162 §2.4.3 defines it as the component that "computes access decisions by evaluating the applicable" digital and meta policies. Keto and OPA are PDPs.
- **Policy enforcement point (PEP)**: the component that asks the PDP and then lets the request through or stops it. Your API middleware, or a gateway such as Oathkeeper ([[09 - Integrating Keto into Apps and Gateways]]).

Keeping the PDP separate from the PEP is the whole point of using Keto, OPA or Cedar: the rules live in one place, and every service enforces the same answer.

## The four models

### RBAC: role-based access control

Users get roles; roles get permissions. OWASP's definition: "access is granted or denied based upon the roles assigned to a user. Permissions are not directly assigned to an entity; rather, permissions are associated with a role and the entity inherits the permissions of any roles assigned to it." Roles can form a hierarchy (admin includes editor includes viewer).

What it sees: the subject's roles and the action. What it does not see: which object, unless you encode the object into the role name (`finance-editor`, `project-42-viewer`), and nothing about time, device or location.

How it degrades: **role explosion**. Every new combination of "who" and "which resources" becomes a new role. OWASP lists it under speed and management problems: "'role explosion' can occur when a system defines too many roles."

### ABAC: attribute-based access control

A rule is evaluated over attributes of the subject, the object, the action and the environment. NIST SP 800-162 §2.2 defines ABAC as "an access control method where subject requests to perform operations on objects are granted or denied based on assigned attributes of the subject, assigned attributes of the object, environment conditions, and a set of policies that are specified in terms of those attributes and conditions." In §2 NIST also notes, about access control lists (ACLs), that "ACLs and RBAC are in some ways special cases of ABAC in terms of the attributes used. ACLs work on the attribute of 'identity'. RBAC works on the attribute of 'role'."

What it sees: anything you can supply as an attribute, including the time of day and the device. What it handles badly: facts that are *relationships between specific objects*, such as "Asha shared this one document with this one auditor" or "this document is in a folder that is in a folder that Ravi owns". You can force those into attributes (`doc.shared_with = [...]`), but then every share is an edit to the object's attribute list, and inheritance means copying lists down a tree.

How it degrades: **attribute smuggling**. Relationships get stored as ever-growing attribute lists, and the rule language turns into a graph query written by hand.

### ReBAC: relationship-based access control

Permissions are derived from a graph of relationships between objects and subjects. OWASP: "ReBAC is an access control model that grants access based on the relationships between resources", and "some systems also support algebraic operators like AND and NOT to express policies like 'if this user has relationship X but not relationship Y with the object, then grant access'." Google's Zanzibar paper made the model famous at scale ([[02 - Zanzibar in Plain English]]); Ory Keto, OpenFGA and SpiceDB implement it.

What it sees: stored relationships such as "Asha is a member of team finance", "team finance members are editors of folder finance", "document q3-plan is in folder finance", plus rules that walk them. What it does not see: attributes of the request. In Keto v26.2.0 the only field of the request context is the subject. The Ory Permission Language (OPL) specification in the Keto source says so and promises more later: "The context will contain more fields in the future, e.g., the IP range or geolocation, the time of day, or the security level of the device making the request" (`docs/ory_permission_language_spec.md` at the v26.2.0 tag).

How it degrades: **graph sprawl**. Every business event must be mirrored as a relationship write, deep hierarchies make checks expensive ([[05 - Check, Expand, List and Graph Traversal]]), and stale relationships keep granting access until somebody deletes them.

### PBAC: policy-based access control

"Policy-based" is less a separate model than a way of delivering one: authorization rules written as code in a dedicated policy language, versioned, tested and evaluated by a general engine. Open Policy Agent describes itself as "an open source, general-purpose policy engine that enables unified, context-aware policy enforcement across the entire stack" ([OPA README at v1.23.0](https://github.com/open-policy-agent/opa/blob/v1.23.0/README.md)). AWS's Cedar is another such language ([[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]). A PBAC policy can combine roles, attributes and relationships, provided somebody hands the engine the data.

What it sees: whatever input and data you pass to the engine. What it costs: the engine usually does not store your relationship graph; you either ship the data to it (and keep it fresh) or query a graph store first.

How it degrades: **policy sprawl**. Hundreds of rules, written by different teams, with no single place that answers "who can see this?"

> [!info] Standard versus implementation
> RBAC has a standard (ANSI/INCITS 359; SP 800-162 cites its 2012 edition). ABAC has a NIST definition (SP 800-162) and a standard language (OASIS XACML, the eXtensible Access Control Markup Language). ReBAC and PBAC have no standard: each product (Keto, OpenFGA, SpiceDB, OPA, Cedar) defines its own language and semantics. Never assume that two ReBAC systems evaluate the same model the same way; [[04 - The Ory Permission Language]] shows one place where Keto differs from what its TypeScript syntax suggests.

## One policy, four models

The written policy for a small company's document system on `app.example.com`:

> A person may edit a document if they are an admin, or if they belong to the team that owns the document's folder; contractors may edit only during business hours (09:00 to 18:00). A document owner may share a single document with someone outside the company for viewing.

The facts: Asha is an employee in the finance team. Mallory is a contractor who is also in the finance team. Ravi is an admin. An external auditor has been given view access to one document, `q3-plan`, which lives in the `finance` folder. Another document, `salaries`, lives in the `hr` folder.

```mermaid
flowchart LR
    asha["User asha"] -->|member| fin["Team finance"]
    mallory["User mallory"] -->|member| fin
    fin -->|"members are editors"| ff["Folder finance"]
    ravi["User ravi"] -->|admin| org["Org acme"]
    org -->|org| ff
    org -->|org| hr["Folder hr"]
    ff -->|parent| q3["Doc q3-plan"]
    hr -->|parent| sal["Doc salaries"]
    aud["User auditor"] -->|viewer| q3
```

Each model gets the same six requests:

1. **RBAC** in plain Python: roles `admin` and `finance-editor`, with the folder baked into the role name.
2. **ABAC** in plain Python: a rule over the user's team and employment type, the folder's owning team and the hour.
3. **ReBAC** in Ory Keto v26.2.0: ten relationships and a permission model in the Ory Permission Language (OPL).
4. **PBAC** in OPA v1.23.0: a Rego policy that reads the same facts as data.

The Keto model, `namespaces.ts` (each `class` is a namespace; `related` declares stored relationships; `permits` declares computed permissions, covered in [[04 - The Ory Permission Language]]):

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Team implements Namespace {
  related: {
    members: User[]
  }
}

class Org implements Namespace {
  related: {
    admins: User[]
  }
}

class Folder implements Namespace {
  related: {
    org: Org[]
    editors: (User | SubjectSet<Team, "members">)[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      this.related.editors.includes(ctx.subject) ||
      this.related.org.traverse((o) => o.related.admins.includes(ctx.subject)),
  }
}

class Doc implements Namespace {
  related: {
    parents: Folder[]
    viewers: User[]
  }
  permits = {
    edit: (ctx: Context): boolean => this.related.parents.traverse((f) => f.permits.edit(ctx)),
    view: (ctx: Context): boolean => this.permits.edit(ctx) || this.related.viewers.includes(ctx.subject),
  }
}
```

The OPA policy, `policy.rego`:

```rego
package authz

import rego.v1

default allow := false

business_hours if {
	input.hour >= 9
	input.hour < 18
}

team_owns_folder if {
	some team in data.users[input.user].teams
	data.folders[data.docs[input.doc].folder].owner_team == team
}

allow if "admin" in data.users[input.user].roles

allow if {
	input.action in {"view", "edit"}
	team_owns_folder
	data.users[input.user].type == "employee"
}

allow if {
	input.action in {"view", "edit"}
	team_owns_folder
	data.users[input.user].type == "contractor"
	business_hours
}

allow if {
	input.action == "view"
	input.user in data.docs[input.doc].shared_with
}
```

The RBAC and ABAC functions and the Keto call, from `models.py` (Python 3.13 standard library; the full file, with the facts and the relationship loader, is in the demo folder):

```python
RBAC_USER_ROLES = {"asha": ["finance-editor"], "ravi": ["admin"], "mallory": ["finance-editor"], "auditor": []}
RBAC_ROLE_PERMS = {
    "admin": {("edit", "*"), ("view", "*")},
    "finance-editor": {("edit", "folder:finance"), ("view", "folder:finance")},
}

def rbac(user, action, doc, hour):
    scope = "folder:" + DOCS[doc]["folder"]
    return any((action, s) in RBAC_ROLE_PERMS[r] for r in RBAC_USER_ROLES[user] for s in ("*", scope))

def abac(user, action, doc, hour):
    u, folder = USERS[user], FOLDERS[DOCS[doc]["folder"]]
    if "admin" in u["roles"]:
        return True
    same_team = folder["owner_team"] in u["teams"]
    working_hours = 9 <= hour < 18
    return action in ("view", "edit") and same_team and (u["type"] == "employee" or working_hours)

# ... keto(), user() and load_relationships() omitted ...

def rebac(user_id, action, doc, hour):
    body = {"namespace": "Doc", "object": doc, "relation": action, "subject_set": user(user_id)}
    return keto("POST", KETO_READ + "/relation-tuples/check/openapi", body)["allowed"]
```

`run.sh` starts the official `oryd/keto:v26.2.0` image (Podman users set `DOCKER_HOST` to the Podman socket), then runs the script:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
OPA=${OPA:-${TOOLS:-../../bin}/opa}
NAME=u14-keto-0301
$DOCKER rm -f $NAME >/dev/null 2>&1
$DOCKER run -d --name $NAME --network host -e SQA_OPT_OUT=true -v "$PWD:/config:ro" \
  docker.io/oryd/keto:v26.2.0 serve -c /config/keto.yml >/dev/null
for i in $(seq 1 40); do curl -sf http://127.0.0.1:21401/health/ready >/dev/null && break; sleep 0.5; done
echo "OPA: $($OPA version | head -1)"
echo "Keto: $(curl -s http://127.0.0.1:21401/version)"
python3 -I models.py "$OPA"
rm -f data.json
$DOCKER rm -f $NAME >/dev/null
```

`SQA_OPT_OUT=true` turns off Keto's usage telemetry, which is on by default (`oryx/metricsx/middleware.go` reads the `--sqa-opt-out` flag, the `sqa.opt_out` config keys and the `SQA_OPT_OUT` environment variable). The OPA binary comes from `../03-07-comparisons/tools.sh`, which downloads pinned releases and checks their SHA-256 sums.

Output (Ory Keto v26.2.0 container, OPA v1.23.0, Python 3.13, captured 2026-11-29; two consecutive runs were identical):

```text
OPA: Version: 1.23.0
Keto: {"version":"v26.2.0"}
loaded 10 relationships into Keto
request                                policy RBAC     ABAC     ReBAC    PBAC    
asha edit q3-plan @11:00               allow  allow    allow    allow    allow     (team member, office hours)
ravi edit salaries @11:00              allow  allow    allow    allow    allow     (admin)
mallory edit q3-plan @11:00            allow  allow    allow    allow    allow     (contractor, office hours)
mallory edit q3-plan @23:00            deny   allow X  deny     allow X  deny      (contractor, 23:00)
auditor view q3-plan @11:00            allow  deny  X  deny  X  allow    allow     (one-off share)
asha edit salaries @11:00              deny   deny     deny     deny     deny      (other team's folder)
X = the model's answer differs from the written policy
```

### Reading the output

- **The easy cases agree.** Team member, admin and "other team's folder" come out right everywhere. Any model handles the cases its designer thought of first.
- **Mallory at 23:00.** RBAC allows: a role has no notion of time. Keto allows: its check API has no request context beyond the subject, so "contractor" and "23:00" are invisible to it. ABAC and OPA deny, because the hour is an input.
- **The auditor.** RBAC denies, because nobody created a role for "may view exactly q3-plan" (and creating one per share is role explosion). ABAC denies, because the attribute rule speaks about teams, not about individual shares. Keto allows from a single relationship, `Doc:q3-plan#viewers@User:auditor`. OPA allows because the share is in its data (`shared_with`), which means somebody had to put a relationship into an attribute list and keep it current.
- **No single model got everything right except PBAC**, and PBAC only because the policy was given every fact, including the relationship. That is the honest summary of the trade-off: the more a model can see, the more data you must hand it on every decision.

## How it looks in Ory

Ory's authorization component is Keto, and it is a ReBAC system. In Keto v26.2.0:

- Data is relationship tuples (`Doc:q3-plan#viewers@User:auditor`), stored in SQL ([[03 - Namespaces, Relations, Tuples and Subject Sets]]).
- Rules are OPL `permits` functions built from `includes`, `traverse`, `||`, `&&` and `!` over relationships ([[04 - The Ory Permission Language]]). The parser accepts only `ctx.subject` from the context (`parseComputedSubjectSet` and `parseTupleToSubjectSet` in `schema/parser.go` match the literal tokens `ctx`, `.`, `subject`), so there are no attribute or time conditions.
- The decision API is `check` ("is this subject related to this object by this relation?") ([[05 - Check, Expand, List and Graph Traversal]]).

The Ory route for attribute rules is to keep them in the enforcing service (or in a policy engine next to it) and combine both answers, which the next section shows.

> [!question] Verify against current documentation
> Ory Network may add features ahead of the open-source release. This chapter describes the open-source Keto v26.2.0 source and container. If you read Ory's documentation website, check whether a feature exists in v26.2.0 before relying on it.

## Combining models in practice

The common, robust pattern is **ReBAC for "which objects", attributes for "under which conditions"**:

```mermaid
sequenceDiagram
    participant C as Client
    participant A as api.example.com (PEP)
    participant K as Keto (PDP for relationships)
    C->>A: PUT /docs/q3-plan (session token)
    A->>A: authenticate, load subject attributes (type=contractor)
    A->>K: check Doc:q3-plan#edit@User:mallory
    K-->>A: allowed=true
    A->>A: attribute rule: contractor and hour >= 18, deny
    A-->>C: 403 Forbidden
```

The order matters for reasoning, not for security: both checks must pass. Write the attribute rule once (a small function, or OPA/Cedar if you have many) and keep it next to the Keto call so that both are visible in one review.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Hundreds of roles named after projects and folders | RBAC used for object-level access: role explosion |
| Documents carry growing `shared_with` lists that must be copied to children | Relationships forced into ABAC attributes |
| A rule about time, device or IP "is in Keto" but never fires | Keto v26.2.0 has no request context beyond the subject |
| Nobody can answer "who can see this document?" | Decision logic spread across handlers, or policies without a relationship store |
| Access persists after someone leaves a team | Relationships (or role assignments) not removed on the business event |
| Two services disagree about the same permission | Each service implements its own copy of the rules instead of asking one PDP |

## Debugging

- **Write the policy in English first**, with the expected decision for a handful of named requests, exactly like the table above. Then run every model you are considering against it. The disagreements are your requirements.
- **For each wrong answer, ask what the model could not see.** Missing time means missing context; missing a one-off share means missing relationships.
- **Log the inputs of every decision** (subject, object, action, and any attributes) at the PEP. A decision you cannot replay is a decision you cannot debug.

## When to use which model

| Situation | Model |
|---|---|
| Small internal tool, a few coarse capabilities (admin, staff, read-only) | RBAC |
| Rules about context: time, location, device posture, data classification | ABAC, or PBAC with an engine such as OPA or Cedar |
| Users share individual objects; folders, projects, organizations and teams nest | ReBAC (Keto, OpenFGA, SpiceDB) |
| Many teams writing many rules that must be versioned, tested and audited | PBAC |
| Object sharing plus context conditions | ReBAC for relationships plus an attribute check in the service (or PBAC over ReBAC answers) |

## Key takeaways

- An authorization model decides what your system can see when it decides. Missing inputs become impossible rules.
- RBAC sees roles; ABAC sees attributes and environment; ReBAC sees relationships between specific objects and subjects; PBAC sees whatever data you pass to a policy engine.
- Each degrades in its own way: role explosion, attribute smuggling, graph sprawl, policy sprawl.
- In the demo only the policy engine matched the written policy on every request, and only because it was handed every fact, including relationships.
- Ory Keto v26.2.0 is pure ReBAC: its OPL context holds only the subject, so time, device and IP rules belong in the service or a policy engine.
- Separate the decision point from the enforcement point, and keep the combined rule visible in one place.

## Common misconceptions

- **"ABAC is a superset, so it is always better."** It can express relationships only by turning them into attributes that you must maintain; one-off shares and inheritance become data-management problems.
- **"ReBAC replaces roles."** Roles survive as relationships (`Org:acme#admins@User:ravi`). ReBAC makes roles scoped to objects cheap.
- **"Keto can do time-of-day rules with the right OPL."** Not in v26.2.0: the context contains only the subject.
- **"PBAC is a fourth model like the others."** It is a delivery style: rules as code in a policy engine. The rules inside can be role, attribute or relationship based.
- **"Choosing a product chooses the semantics for us."** ReBAC products differ in operators, limits and evaluation order. Test the model, not the brochure.

## Self-check questions

1. What can an RBAC decision see, and what can it not see?
2. Why did RBAC and ABAC deny the auditor while Keto allowed?
3. Why did Keto allow Mallory at 23:00, and where should that rule live?
4. What does NIST SP 800-162 mean when it says ACLs and RBAC are special cases of ABAC?
5. What is the difference between a policy decision point and a policy enforcement point, and which is Keto?
6. Name the degradation pattern of each of the four models.

> [!success]- Answers
> 1. The subject's roles and the requested action (and whatever scope is encoded in role names). It cannot see individual objects unless every object gets its own role, and it cannot see the environment (time, device, location).
> 2. The share is a relationship between one document and one person. RBAC would need a role for that one document; the ABAC rule only talks about teams. Keto stores the relationship directly as `Doc:q3-plan#viewers@User:auditor`.
> 3. Keto v26.2.0's check receives no context beyond the subject, so it cannot see "contractor" or "23:00". The rule belongs in the enforcing service (or a policy engine) and must pass in addition to the Keto check.
> 4. An ACL decides on the attribute "identity" and RBAC on the attribute "role"; ABAC generalises this to any attributes combined by a Boolean policy.
> 5. The PDP computes the decision; the PEP asks the PDP and enforces the answer on the request. Keto is a PDP; your API middleware or a gateway is the PEP.
> 6. RBAC: role explosion. ABAC: relationships smuggled into attribute lists. ReBAC: graph sprawl and stale relationships. PBAC: policy sprawl.

## Exercises

1. Add the rule "contractors may never share documents" to all four models in the demo. Which ones need new data, and what kind?
2. Add a second auditor who may view every document in the `finance` folder, including future ones. Count the changes needed in each model.
3. Change `models.py` so the ReBAC path also applies the business-hours rule after Keto answers, and confirm that the Mallory-at-23:00 row turns correct.
4. Move the auditor share out of OPA's `data.json` and instead have the Rego policy receive Keto's answer as input. What did you gain and lose?

## What changed in your mental model?

Before: authorization models are interchangeable styles, and a powerful enough one handles everything. After: each model is defined by what it can see. Roles cannot see objects or time; attributes see context but handle relationships poorly; relationship graphs see sharing and hierarchy but not the request's context; policy engines see whatever you feed them. Real systems pair a relationship store with a small attribute check, and keep both in view.

## Can you explain this to a teammate?

A teammate proposes "let's just use roles, it's simpler". Using the demo table, explain in two minutes which two requests roles get wrong, why, and what a minimal fix would look like with Keto plus one attribute check.

## Red-team this design

> A SaaS product stores per-user permissions as a JSON column `permissions: ["doc:123:edit", "doc:456:view", ...]` on the user row, copied from folder settings when a document is created. Admins are users with `"*"` in the list. Contractors' after-hours restriction is enforced by the frontend hiding the edit button. Sharing with an external email address adds that email to the document's permission list; the email is later matched against the logged-in user's email claim.

What can go wrong?

> [!success]- Discussion
> - **Copied permissions go stale.** Moving a document to another folder, or removing someone from a team, does not update the copied lists. Inheritance must be computed, not copied.
> - **`"*"` is an unscoped superuser** that also covers every future resource type and tenant. Scope admin rights to an organization object.
> - **Frontend-only enforcement.** Hiding a button enforces nothing; any API client can edit after hours. The attribute rule must run on the server.
> - **Email-based sharing** trusts whatever email the identity provider asserts, possibly unverified, and breaks when people change addresses. Share with a stable subject identifier after the recipient has an account.
> - **Unbounded per-user lists** grow without limit and make "who can see document 123?" a full table scan. A relationship store answers both directions.

## Common interview and system-design question

*"Design authorization for a Google-Drive-like product."* A strong answer separates authentication from authorization, names the decision point and the enforcement points, and picks ReBAC for objects that nest and get shared (folders, documents, teams, organizations), with inheritance computed rather than copied. It adds attribute conditions (link sharing expiry, organization policies, device posture) as a separate check, explains the "list what I can see" problem ([[05 - Check, Expand, List and Graph Traversal]]), and covers consistency when access is revoked ([[02 - Zanzibar in Plain English]]). Strong candidates mention testing the model with expected decisions and logging every decision's inputs.

## What to build next

Read [[02 - Zanzibar in Plain English]] for the system that made ReBAC practical at scale, then build the cookbook models in [[06 - Keto Modeling Cookbook]]. The pattern chapter [[07 - Fine-Grained Permissions with Keto]] and [[Lab 10 - Multi-Tenant Authorization in Keto]] put the model behind a real API.

**Next:** [[02 - Zanzibar in Plain English]]
