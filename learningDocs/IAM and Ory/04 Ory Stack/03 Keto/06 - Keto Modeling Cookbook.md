#iam-ory #ory-stack #keto

# Keto modeling cookbook

> [!abstract] What you will learn
> - Tested Ory Permission Language (OPL) recipes for the models you will actually need: documents in nested folders, groups inside groups, organizations and nested teams, GitHub-like repositories with a role ladder, and multi-tenant SaaS with a tenant guard.
> - How to write an expected-decision test suite for a model and run it against a real Keto v26.2.0 in seconds.
> - Why the default `max_read_depth` of 5 is too small for these realistic models, measured: 7 of 25 legitimate decisions fail at depth 5 and all pass at 10.
> - How a one-line refactor leaks a document across tenants, and how the test suite catches it.
> - How to avoid policy sprawl: what goes into relationships, what goes into permissions, and what stays out of Keto.

## The problem

Every team that adopts Keto writes the same handful of models, and most get one of them subtly wrong: inheritance that flows the wrong way through nested teams, a tenant check that covers three of four branches, a role ladder that silently runs out of depth. The rules read correctly. The only way to know they behave correctly is to state the expected decisions and test them against a real Keto, after every change. This chapter gives you both: the recipes and the test harness.

## Design principles first

1. **Relationships are facts about the world; permissions are questions your API asks.** `owners`, `members`, `parents`, `tenant` are facts. `view`, `edit`, `share`, `admin` are questions. Write only facts; compute questions ([[04 - The Ory Permission Language]]).
2. **One link per hop.** A document points at its folder, a folder at its parent, a team at its organization. Inheritance is a `traverse`, never a copied list.
3. **Groups are subject sets.** Share with `Group:acme-finance#members`, never with each member.
4. **Guard every branch of a tenant-scoped permission.** Wrap the whole union in parentheses and `&&` the tenant check once.
5. **Prefer strict mode** (`experimental_strict_mode: true`) and declare every subject set in type unions.
6. **Budget depth.** Every hop, `traverse` and `this.permits` call consumes depth. Count the longest path and set `limit.max_read_depth` above it ([[05 - Check, Expand, List and Graph Traversal]]).

## The model

One file holds all recipes so that they can be tested together. `namespaces.ts`:

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

// Recipe: group membership, including groups inside groups.
class Group implements Namespace {
  related: {
    members: (User | SubjectSet<Group, "members">)[]
  }
}

// Recipe: organizations and teams. Admins are members; teams nest under a parent team.
class Org implements Namespace {
  related: {
    admins: User[]
    members: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    administer: (ctx: Context): boolean => this.related.admins.includes(ctx.subject),
    member: (ctx: Context): boolean =>
      this.related.members.includes(ctx.subject) || this.permits.administer(ctx),
  }
}

class Team implements Namespace {
  related: {
    org: Org[]
    maintainers: User[]
    // A child team is stored as a member of its parent team: Team:parent#members@Team:child#members.
    members: (User | SubjectSet<Team, "members"> | SubjectSet<Group, "members">)[]
  }
  permits = {
    member: (ctx: Context): boolean =>
      this.related.members.includes(ctx.subject) || this.related.maintainers.includes(ctx.subject),
  }
}

// Recipe: GitHub-like repositories with role inheritance admin > maintain > write > triage > read.
class Repo implements Namespace {
  related: {
    org: Org[]
    admins: (User | SubjectSet<Team, "members">)[]
    maintainers: (User | SubjectSet<Team, "members">)[]
    writers: (User | SubjectSet<Team, "members">)[]
    triagers: (User | SubjectSet<Team, "members">)[]
    readers: (User | SubjectSet<Team, "members"> | SubjectSet<Org, "members">)[]
    admin_teams: Team[]
    writer_teams: Team[]
  }
  permits = {
    admin: (ctx: Context): boolean =>
      this.related.admins.includes(ctx.subject) ||
      this.related.admin_teams.traverse((t) => t.permits.member(ctx)) ||
      this.related.org.traverse((o) => o.permits.administer(ctx)),
    maintain: (ctx: Context): boolean => this.related.maintainers.includes(ctx.subject) || this.permits.admin(ctx),
    write: (ctx: Context): boolean =>
      this.related.writers.includes(ctx.subject) ||
      this.related.writer_teams.traverse((t) => t.permits.member(ctx)) ||
      this.permits.maintain(ctx),
    triage: (ctx: Context): boolean => this.related.triagers.includes(ctx.subject) || this.permits.write(ctx),
    read: (ctx: Context): boolean => this.related.readers.includes(ctx.subject) || this.permits.triage(ctx),
  }
}

// Recipe: multi-tenant SaaS. Every resource names its tenant, and every permission requires
// membership of that tenant, so a mistaken share across tenants grants nothing.
class Tenant implements Namespace {
  related: {
    admins: User[]
    members: User[]
  }
  permits = {
    member: (ctx: Context): boolean =>
      this.related.members.includes(ctx.subject) || this.related.admins.includes(ctx.subject),
  }
}

// Recipe: documents in nested folders, with owners, editors and viewers inherited downwards.
class Folder implements Namespace {
  related: {
    tenant: Tenant[]
    parents: Folder[]
    owners: User[]
    editors: (User | SubjectSet<Group, "members">)[]
    viewers: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      (this.related.owners.includes(ctx.subject) ||
        this.related.editors.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.permits.edit(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.permits.edit(ctx) ||
        this.related.parents.traverse((p) => p.permits.view(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
  }
}

class Doc implements Namespace {
  related: {
    tenant: Tenant[]
    parents: Folder[]
    owners: User[]
    editors: (User | SubjectSet<Group, "members">)[]
    viewers: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      (this.related.owners.includes(ctx.subject) ||
        this.related.editors.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.permits.edit(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.permits.edit(ctx) ||
        this.related.parents.traverse((p) => p.permits.view(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    // Only owners may change sharing; editors may not re-share.
    share: (ctx: Context): boolean =>
      (this.related.owners.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.related.owners.includes(ctx.subject))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
  }
}
```

### Recipe: groups inside groups

`Group.members` accepts users and other groups' members. `Group:acme-all#members@Group:acme-finance#members` makes every finance member a member of `acme-all`. Checks follow the chain automatically, one depth unit per level.

### Recipe: organizations and nested teams

`Org` separates `admins` from `members`, and `member` includes `administer` so admins never need a second row. A child team is stored as a member of its parent team: `Team:platform#members@Team:sre#members`. Members of `sre` are then members of `platform` and receive everything granted to `platform`; members of `platform` gain nothing on `sre`. Writing it the other way round (a `parent` relation on the child, with `member` traversing to the parent's `member`) is the classic mistake: it makes parent members members of every child. The test "asha is not a member of Team:sre" in the suite below exists to catch exactly that mistake.

### Recipe: GitHub-like repositories and role inheritance

`Repo` has one stored relation per role and one permission per role, each permission including the next stronger one: `read` includes `triage` includes `write` includes `maintain` includes `admin`. Teams are attached with `admin_teams` and `writer_teams` (traversing to `Team.member`) or as subject sets (`SubjectSet<Team, "members">`). Organization admins are repository admins through `org.traverse(...)`. Organization-wide read is opt-in per repository: `Repo:api#readers@Org:acme#members`.

Keto has no wildcard subject ("everyone"), so a public repository cannot be expressed as a relationship. Keep a `public` flag in your application and skip the Keto check for public reads, or write a relationship to a group that every signed-in user belongs to.

### Recipe: documents in nested folders

`Folder.parents` and `Doc.parents` point one level up; `edit` and `view` traverse to the parent's permission, so access granted high in the tree flows down any number of levels (until depth runs out). `share` is deliberately narrower: only owners of the document or of its immediate folder may share, so editors cannot re-share.

### Recipe: multi-tenant SaaS

Every `Folder` and `Doc` names its `tenant`, and every permission ends in `&& this.related.tenant.traverse((t) => t.permits.member(ctx))` around a fully parenthesised union. A relationship that accidentally shares an Acme document with a Globex user grants nothing, because the Globex user is not an Acme member. The same guard makes Acme's admin powerless inside Globex. [[Lab 10 - Multi-Tenant Authorization in Keto]] builds on this recipe, and [[11 - Threat Model - Multi-Tenant SaaS]] analyses the threats around it.

## The test data

`relationships.txt`, loaded with the Keto command-line interface (CLI) (`keto relation-tuple parse ... | keto relation-tuple create -f -`):

```text
// Tenants
Tenant:acme#admins@User:ravi
Tenant:acme#members@User:asha
Tenant:acme#members@User:dev-1
Tenant:globex#members@User:mallory
// Groups, one nested inside another
Group:acme-finance#members@User:asha
Group:acme-all#members@Group:acme-finance#members
Group:acme-all#members@User:ravi
// Folders and documents (tenant acme)
Folder:acme-root#tenant@Tenant:acme
Folder:acme-root#owners@User:ravi
Folder:finance#tenant@Tenant:acme
Folder:finance#parents@Folder:acme-root
Folder:finance#editors@Group:acme-finance#members
Folder:finance-2026#tenant@Tenant:acme
Folder:finance-2026#parents@Folder:finance
Doc:q3-plan#tenant@Tenant:acme
Doc:q3-plan#parents@Folder:finance-2026
Doc:q3-plan#owners@User:asha
Doc:budget#tenant@Tenant:acme
Doc:budget#parents@Folder:finance-2026
Doc:budget#owners@User:ravi
Doc:board-memo#tenant@Tenant:acme
Doc:board-memo#parents@Folder:acme-root
Doc:board-memo#viewers@Group:acme-all#members
// A mistaken cross-tenant share
Doc:q3-plan#viewers@User:mallory
// Tenant globex
Doc:globex-plan#tenant@Tenant:globex
Doc:globex-plan#owners@User:mallory
// GitHub-like organization, nested teams and repositories
Org:acme#admins@User:ravi
Org:acme#members@Group:acme-all#members
Team:platform#org@Org:acme
Team:platform#members@User:asha
Team:sre#org@Org:acme
Team:platform#members@Team:sre#members
Team:sre#members@User:dev-1
Repo:api#org@Org:acme
Repo:api#writer_teams@Team:platform
Repo:api#triagers@User:contractor-1
Repo:api#readers@Org:acme#members
Repo:infra#org@Org:acme
Repo:infra#admin_teams@Team:sre
```

Note the deliberate mistake, `Doc:q3-plan#viewers@User:mallory`: Mallory belongs to tenant `globex`.

## The test harness

`cookbook_test.py` states the expected decision for every case and checks each against Keto. It exits non-zero on any failure, so it can gate a deployment:

```python
"""Model tests: expected decisions for each cookbook recipe, checked against Keto. Exit code 1 on any failure."""
import json
import sys
import urllib.request

READ = f"http://127.0.0.1:{sys.argv[1]}"

CASES = [
    # recipe, object, permission, user, expected
    ("folders", "Doc:q3-plan", "edit", "asha", True),        # owner
    ("folders", "Doc:q3-plan", "share", "asha", True),       # owner may share
    ("folders", "Doc:budget", "edit", "asha", True),         # editor via group on grandparent folder
    ("folders", "Doc:budget", "share", "asha", False),       # editors may not re-share
    ("folders", "Doc:q3-plan", "edit", "ravi", True),        # owns the root folder
    ("folders", "Folder:finance-2026", "view", "asha", True),
    ("groups", "Doc:board-memo", "view", "asha", True),      # acme-all contains acme-finance contains asha
    ("groups", "Doc:board-memo", "edit", "asha", False),
    ("tenancy", "Doc:q3-plan", "view", "mallory", False),    # shared by mistake, but she is not in tenant acme
    ("tenancy", "Doc:globex-plan", "view", "mallory", True),
    ("tenancy", "Doc:globex-plan", "view", "asha", False),
    ("tenancy", "Doc:globex-plan", "view", "ravi", False),   # acme's admin has no power in globex
    ("teams", "Team:platform", "member", "dev-1", True),     # child team member counts in parent team
    ("teams", "Team:sre", "member", "asha", False),          # but not the other way round
    ("repos", "Repo:api", "write", "dev-1", True),
    ("repos", "Repo:api", "admin", "dev-1", False),
    ("repos", "Repo:infra", "admin", "dev-1", True),
    ("repos", "Repo:infra", "read", "dev-1", True),          # admin > maintain > write > triage > read
    ("repos", "Repo:infra", "admin", "asha", False),
    ("repos", "Repo:api", "read", "asha", True),
    ("repos", "Repo:api", "triage", "contractor-1", True),
    ("repos", "Repo:api", "write", "contractor-1", False),
    ("repos", "Repo:api", "admin", "ravi", True),            # organization admin
    ("repos", "Repo:infra", "read", "ravi", True),
    ("repos", "Repo:api", "read", "mallory", False),
]

def allowed(obj, perm, user):
    ns, oid = obj.split(":")
    body = {"namespace": ns, "object": oid, "relation": perm,
            "subject_set": {"namespace": "User", "object": user, "relation": ""}}
    req = urllib.request.Request(READ + "/relation-tuples/check/openapi", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as resp:
        return json.load(resp)["allowed"]

failures = 0
for recipe, obj, perm, user, want in CASES:
    got = allowed(obj, perm, user)
    ok = got == want
    failures += not ok
    if not ok or "-v" in sys.argv:
        print(f"{'PASS' if ok else 'FAIL'}  {recipe:<8} {user:<13} {perm:<7} {obj:<20} expected {'allow' if want else 'deny':<5} got {'allow' if got else 'deny'}")
print(f"{len(CASES) - failures}/{len(CASES)} passed")
sys.exit(1 if failures else 0)
```

`run.sh` starts three `oryd/keto:v26.2.0` containers, all in strict mode, loads the same relationships into each, and runs the suite against each:

| Instance | Model | `limit.max_read_depth` |
|---|---|---|
| `good` | `namespaces.ts` | 10 |
| `default-depth` | `namespaces.ts` | 5 (default) |
| `regressed` | `namespaces-regressed.ts` | 10 |

`namespaces-regressed.ts` is the same model after a "tidy-up" of `Doc.view` that moved the tenant guard so that it covers only the inherited branch:

```diff
     view: (ctx: Context): boolean =>
-      (this.related.viewers.includes(ctx.subject) ||
-        this.permits.edit(ctx) ||
-        this.related.parents.traverse((p) => p.permits.view(ctx))) &&
-      this.related.tenant.traverse((t) => t.permits.member(ctx)),
+      this.related.tenant.traverse((t) => t.permits.member(ctx)) &&
+      this.related.parents.traverse((p) => p.permits.view(ctx)) ||
+      this.related.viewers.includes(ctx.subject) ||
+      this.permits.edit(ctx),
```

Output (Ory Keto v26.2.0 containers, Python 3.13, captured 2026-11-29; two consecutive runs were identical):

```text
relationships loaded: 39
== namespaces.ts, limit.max_read_depth 10
PASS  folders  asha          edit    Doc:q3-plan          expected allow got allow
PASS  folders  asha          share   Doc:q3-plan          expected allow got allow
PASS  folders  asha          edit    Doc:budget           expected allow got allow
PASS  folders  asha          share   Doc:budget           expected deny  got deny
PASS  folders  ravi          edit    Doc:q3-plan          expected allow got allow
PASS  folders  asha          view    Folder:finance-2026  expected allow got allow
PASS  groups   asha          view    Doc:board-memo       expected allow got allow
PASS  groups   asha          edit    Doc:board-memo       expected deny  got deny
PASS  tenancy  mallory       view    Doc:q3-plan          expected deny  got deny
PASS  tenancy  mallory       view    Doc:globex-plan      expected allow got allow
PASS  tenancy  asha          view    Doc:globex-plan      expected deny  got deny
PASS  tenancy  ravi          view    Doc:globex-plan      expected deny  got deny
PASS  teams    dev-1         member  Team:platform        expected allow got allow
PASS  teams    asha          member  Team:sre             expected deny  got deny
PASS  repos    dev-1         write   Repo:api             expected allow got allow
PASS  repos    dev-1         admin   Repo:api             expected deny  got deny
PASS  repos    dev-1         admin   Repo:infra           expected allow got allow
PASS  repos    dev-1         read    Repo:infra           expected allow got allow
PASS  repos    asha          admin   Repo:infra           expected deny  got deny
PASS  repos    asha          read    Repo:api             expected allow got allow
PASS  repos    contractor-1  triage  Repo:api             expected allow got allow
PASS  repos    contractor-1  write   Repo:api             expected deny  got deny
PASS  repos    ravi          admin   Repo:api             expected allow got allow
PASS  repos    ravi          read    Repo:infra           expected allow got allow
PASS  repos    mallory       read    Repo:api             expected deny  got deny
25/25 passed
exit code 0
== namespaces.ts, default limit.max_read_depth (5)
FAIL  folders  asha          edit    Doc:budget           expected allow got deny
FAIL  folders  ravi          edit    Doc:q3-plan          expected allow got deny
FAIL  folders  asha          view    Folder:finance-2026  expected allow got deny
FAIL  groups   asha          view    Doc:board-memo       expected allow got deny
FAIL  tenancy  mallory       view    Doc:globex-plan      expected allow got deny
FAIL  repos    dev-1         read    Repo:infra           expected allow got deny
FAIL  repos    ravi          read    Repo:infra           expected allow got deny
18/25 passed
exit code 1
== namespaces-regressed.ts (a careless refactor of Doc.view), limit.max_read_depth 10
FAIL  tenancy  mallory       view    Doc:q3-plan          expected deny  got allow
24/25 passed
exit code 1
```

### Reading the output

**The model passes all 25 cases at depth 10.** Each recipe behaves as described: the mistaken cross-tenant share grants Mallory nothing, nested teams pass membership upwards only, and the role ladder gives `dev-1` read on `infra` because they administer it.

**At the default depth of 5, seven legitimate decisions fail**, all as silent denials. Look at which ones: Ravi editing `q3-plan` (owner of the root folder, three folders up), Asha viewing `board-memo` (two nested groups inside the tenant-guarded `view` rule), even Mallory viewing her own `globex-plan`. That last one is a direct owner, but `view` calls `edit`, which evaluates a parenthesised union and then traverses to the tenant and into `Tenant.member`: each step costs depth. The role ladder fails too: `read` to `triage` to `write` to `maintain` to `admin` to `admin_teams` to `Team.member` is longer than five. A sweep over the same suite (a Keto built from the v26.2.0 tag, repeated with the `oryd/keto:v26.2.0` container on 2026-12-04) found the pass count rising with depth (18 at 5, 20 at 6, 22 at 7 and 8, 23 at 9) and reaching 25 of 25 at 10.

> [!warning] Trap: the default depth is a test of your model, not a safe default
> Tenant guards, role ladders and `this.permits` chains spend depth quickly. A model that passes in a unit test with flat data can deny real users once the data is as deep as production. Measure the depth your model needs with tests on realistic data, set `limit.max_read_depth` above it, and remember that the limit also bounds the cost of a hostile, deliberately deep graph.

**The regressed model leaks.** Only one case fails, and it is the worst one: Mallory, from tenant `globex`, can view Acme's `q3-plan`. Keto reads the regressed rule left to right as `((tenant && parents) || viewers) || edit`, so the `viewers` branch has no tenant guard, and the mistaken share now works. The rule still looks plausible in review, and every other test passes. Without a negative test for the cross-tenant share, this ships.

## Avoiding policy sprawl

Sprawl in a Keto deployment shows up as hundreds of permissions with overlapping meanings, relationships written to permission names, and per-user rows copied from group memberships. To avoid it:

| Put this | Here | Not here |
|---|---|---|
| Who belongs to which group, team, tenant | Relationships | Copied onto every object |
| Which object is inside which | One `parents` (or `org`, `tenant`) row per object | Lists of inherited users |
| What an action requires | One `permits` function per API action | In each service's code |
| Role inheritance | Permissions calling the next role's permission | Duplicate rows per role |
| Time, IP, device, data classification | The calling service or a policy engine | Keto (no context fields) |
| Public or anonymous access | An application flag checked before Keto | A magic subject |
| Per-object exceptions | A relationship (`viewers`, `banned`) | A new permission |

And keep the inventory small: a permission should exist only if some code calls it. Review the model like code, with the test suite in the same pull request.

## How it looks in Ory

- Load relationships in bulk with the CLI (`keto relation-tuple create -f -`, gRPC on the write port) or `PATCH /admin/relation-tuples` (one transaction).
- Validate the model with `POST /opl/syntax/check` before loading it, then run the decision tests ([[08 - Keto APIs, Deployment and Testing]]).
- The test harness talks only to the public check endpoint, so the same suite runs against a local container, a staging cluster or production (read-only).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Members of a parent team gain access to child-team resources | Team inheritance modelled downwards (parent traversal) instead of child-as-member-of-parent |
| Cross-tenant shares work | Tenant guard applied to only some branches, often because of missing parentheses |
| Deep or role-ladder permissions deny real users | `max_read_depth` below the model's longest path |
| Editors can re-share documents | `share` defined as `edit` instead of an owners-only permission |
| A "public" document needs a relationship per user | No wildcard subjects; use an application flag |
| Every new feature adds a permission | Permissions created for screens rather than for API actions |

## Debugging

- **Write the failing case into the test table first**, with the expected decision, then fix the model until it passes.
- **Run the suite at a high depth and at your production depth.** A case that passes only at the high depth is a depth problem, not a logic problem.
- **For a leak, isolate the branch**: temporarily give each operand its own permission and test the leaking user against each one ([[04 - The Ory Permission Language]]).

## When to use which recipe

| Product shape | Recipes |
|---|---|
| Internal wiki or drive | Folders and documents, groups |
| B2B (business-to-business) SaaS | Multi-tenant guard on every resource, plus folders and groups inside each tenant |
| Developer platform | Organizations, nested teams, repositories with a role ladder |
| Consumer sharing app | Documents with direct shares, no tenant guard, a `banned` deny list of users |
| Homelab or small team | Groups and a few resources; default depth is enough |

## Key takeaways

- Write facts as relationships and actions as permissions; inheritance is one link per hop plus `traverse`.
- Store a child team as a member of its parent team; the reverse grants parent members access to every child.
- Guard every branch of a tenant-scoped permission by parenthesising the union and `&&`-ing the tenant check once.
- Realistic models need more than the default depth of 5: this one needed 10. Measure yours.
- An expected-decision test suite, including negative cross-tenant cases, catches leaks that code review misses.

## Common misconceptions

- **"Inheritance means copying permissions down."** It means one parent link and a traversal.
- **"A tenant guard on the main branch is enough."** Every branch of the union needs it.
- **"If the tests pass with small data, the depth is fine."** Depth depends on the data's shape; test with realistic depth.
- **"Roles need separate relationships per level."** One relationship plus permissions that include each other.
- **"Keto can model public access with a wildcard."** v26.2.0 has no wildcard subject.

## Self-check questions

1. How is the relationship "members of sre are members of platform" stored, and why not as `Team:sre#parent@Team:platform` with a traversal to the parent?
2. Why did Mallory's view of her own `globex-plan` fail at depth 5?
3. Which single relationship did the regressed model turn into a leak, and why?
4. How do you give organization members read access to one repository but not to another?
5. Where should a rule like "documents classified as restricted need a managed device" live?
6. What makes `share` narrower than `edit` in this model?

> [!success]- Answers
> 1. `Team:platform#members@Team:sre#members`. A `parent` relation with `member` traversing to the parent's `member` would make every member of the parent a member of the child, which is the opposite direction.
> 2. `view` calls `edit` and then the tenant guard, which traverses to the tenant and evaluates `Tenant.member`; together these steps exceed five depth units, so the branch was cut off and reported as not a member.
> 3. `Doc:q3-plan#viewers@User:mallory`, the mistaken cross-tenant share. The regressed rule puts the `viewers` branch outside the tenant guard (Keto reads it as `((tenant && parents) || viewers) || edit`), so the share grants access.
> 4. Write `Repo:<id>#readers@Org:acme#members` on the repositories that should be readable organization-wide, and not on the others.
> 5. In the calling service or a policy engine, because Keto's context has only the subject.
> 6. `share` checks only the document's owners and the immediate parent folder's owners (plus the tenant guard), not editors or the full inherited `edit` permission.

## Exercises

1. Add a `commenter` role between `viewers` and `editors` to `Doc` and `Folder`, with tests for each role.
2. Add a third tenant and a test proving that a folder moved between tenants by mistake does not leak.
3. Add an `archived` state to repositories so that nobody can `write`, while `read` still works. What has to live outside Keto?
4. Find the smallest `max_read_depth` your own model needs by running the suite in a loop with increasing depth.

## What changed in your mental model?

Before: a permission model is right when it reads right. After: a model is right when a table of expected decisions, including the negative cross-tenant ones, passes against a real Keto at production depth. Direction of inheritance, parentheses around tenant guards and the depth budget are where models break, and only tests show it.

## Can you explain this to a teammate?

A teammate's refactor of `Doc.view` "only reorders the conditions". Using the regressed output, explain in two minutes how the reordering removed the tenant guard from one branch, and why only one test failed.

## Red-team this design

> A B2B product's model gives `Doc.view` to `viewers || editors || owners || parents.traverse(view)` and adds the tenant check only to `parents.traverse`. Teams are modelled with `Team:child#parent@Team:parent` and `member = members || parent.traverse(member)`. Keto runs with default limits. The test suite contains only positive cases ("Asha can view her document").

What can go wrong?

> [!success]- Discussion
> - **Cross-tenant leak**: direct shares (`viewers`, `editors`, `owners`) bypass the tenant guard, so a mistaken or malicious share crosses tenants.
> - **Team inheritance reversed**: members of a parent team become members of every child team, typically granting a whole department access to a small team's resources.
> - **Depth**: deep folders and nested teams exceed 5 and deny real users silently, which leads someone to "fix" access with direct shares, widening the leak above.
> - **Positive-only tests** cannot detect any of this. Add negative cases for other tenants, for parent-team members on child resources, and for deep paths.

## Common interview and system-design question

*"Model GitHub's organization, team and repository permissions in a relationship-based system."* A strong answer writes concrete relations (organization admins and members, team members with nested teams stored as child members of the parent, repository roles from read to admin as permissions that include each other), explains how organization-wide base permissions are attached per repository, and states what does not fit (public repositories, conditions such as "only from the corporate network") and where it goes instead. Strong candidates propose a test table of expected decisions and mention traversal cost of deep role ladders.

## What to build next

Compare these recipes with the same model in other systems in [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]. Then deploy and test them properly with [[08 - Keto APIs, Deployment and Testing]], and use the multi-tenant recipe in [[Lab 10 - Multi-Tenant Authorization in Keto]].

**Next:** [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]
