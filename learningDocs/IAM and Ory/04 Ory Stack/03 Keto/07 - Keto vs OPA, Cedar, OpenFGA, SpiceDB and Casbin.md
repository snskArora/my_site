#iam-ory #ory-stack #keto

# Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin

> [!abstract] What you will learn
> - The two families of authorization tools: policy engines that evaluate rules over data you supply (Open Policy Agent, OPA, with its Rego language, and Cedar) and relationship stores that keep the graph themselves (Keto, OpenFGA, SpiceDB), plus Casbin, an embeddable library that sits between them.
> - One small model (nested groups, folder inheritance and a deny list) implemented in all six, run on 2026-11-29 with pinned versions, with identical decisions.
> - What each one makes easy and hard: where the data lives, how inheritance and exclusion are written, how you test, and whether "list what I can see" exists.
> - Where Keto v26.2.0 is weaker (no consistency tokens, no list-objects, no conditions) and where it fits best (an Ory stack that already uses Kratos and Oathkeeper).
> - A decision table for choosing.

## The problem

"Should we use Keto or OPA?" is a common question with a confused premise. OPA and Cedar answer "given these facts, does this policy allow this request?"; you must bring the facts. Keto, OpenFGA and SpiceDB answer "given the relationships I store, is this subject related to this object?"; they are databases with a rule language. Casbin is a library you embed, with a configurable model and policy rows. Comparing them feature by feature without that split leads to designs that ship the whole relationship graph to a policy engine on every request, or that try to encode time-of-day rules in a relationship store.

## The two families

| | Policy engines | Relationship stores |
|---|---|---|
| Examples | OPA (Rego), Cedar | Ory Keto (OPL, the Ory Permission Language), OpenFGA, SpiceDB |
| Stores your authorization data? | No: you pass input and data (or load bundles) | Yes: relationship tuples in their own database |
| Natural strength | Rules over attributes and context | Sharing, groups, hierarchies |
| Inheritance through hierarchies | You compute it (graph built-ins, entity parents) | Built into the model language |
| "Who can see X?" / "What can Y see?" | Only over the data you loaded | Expand, list objects, reverse indexes (product-dependent) |
| Typical deployment | Sidecar or library next to each service | Central service with its own database |

Sources: OPA describes itself as "an open source, general-purpose policy engine that enables unified, context-aware policy enforcement across the entire stack" ([OPA README, v1.23.0](https://github.com/open-policy-agent/opa/blob/v1.23.0/README.md)). The cedar-go README: "Cedar is a language for writing and enforcing authorization policies in your applications" ([cedar-go README, v1.9.4](https://github.com/cedar-policy/cedar-go/blob/v1.9.4/README.md)). OpenFGA "is a high-performance, flexible authorization/permission engine inspired by Google Zanzibar" ([OpenFGA README, v1.23.0](https://github.com/openfga/openfga/blob/v1.23.0/README.md)). SpiceDB "is the most mature open source project inspired by Google's internal authorization system: Zanzibar" ([SpiceDB README, v1.57.1](https://github.com/authzed/spicedb/blob/v1.57.1/README.md)). Casbin "is a powerful and efficient open-source access control library for Golang projects" built on "the PERM metamodel (Policy, Effect, Request, Matchers)" ([Casbin README, v2.135.0](https://github.com/casbin/casbin/blob/v2.135.0/README.md)). All six are Apache-2.0 licensed open source projects (GitHub repository metadata and READMEs, read 2026-11-29).

## One model, six tools

The shared model:

- `Group:eng` has members Asha and Mallory; `Group:all` contains `Group:eng` (nested groups).
- `Folder:A` is viewable by members of `Group:all`.
- `Doc:readme` is in `Folder:A`, is viewable directly by Ravi, and bans Mallory.
- `Doc:secret` is in `Folder:B`, which nobody can view.

Expected decisions: Asha may view `readme` (nested group, inherited from the folder); Ravi may (direct); Mallory may not (banned, although she is in the group); Asha may not view `secret`; `dev-1`, who appears nowhere, may not view `readme`.

### Ory Keto (OPL)

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Group implements Namespace {
  related: {
    members: (User | SubjectSet<Group, "members">)[]
  }
}

class Folder implements Namespace {
  related: {
    viewers: (User | SubjectSet<Group, "members">)[]
  }
}

class Doc implements Namespace {
  related: {
    parent: Folder[]
    viewers: (User | SubjectSet<Group, "members">)[]
    banned: User[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.related.parent.traverse((f) => f.related.viewers.includes(ctx.subject))) &&
      !this.related.banned.includes(ctx.subject),
  }
}
```

```text
Group:eng#members@User:asha
Group:eng#members@User:mallory
Group:all#members@Group:eng#members
Folder:A#viewers@Group:all#members
Doc:readme#parent@Folder:A
Doc:readme#viewers@User:ravi
Doc:readme#banned@User:mallory
Doc:secret#parent@Folder:B
```

### OpenFGA (modeling language, offline tests with the `fga` CLI)

```text
model
  schema 1.1

type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define viewer: [user, group#member]

type doc
  relations
    define parent: [folder]
    define banned: [user]
    define viewer: [user, group#member] or viewer from parent
    define can_view: viewer but not banned
```

```yaml
name: docs-and-folders
model_file: ./model.fga
tuples:
  - {user: user:asha, relation: member, object: group:eng}
  - {user: user:mallory, relation: member, object: group:eng}
  - {user: group:eng#member, relation: member, object: group:all}
  - {user: group:all#member, relation: viewer, object: folder:A}
  - {user: folder:A, relation: parent, object: doc:readme}
  - {user: user:ravi, relation: viewer, object: doc:readme}
  - {user: user:mallory, relation: banned, object: doc:readme}
  - {user: folder:B, relation: parent, object: doc:secret}
tests:
  - name: view decisions
    check:
      - {user: user:asha, object: doc:readme, assertions: {can_view: true}}
      - {user: user:ravi, object: doc:readme, assertions: {can_view: true}}
      - {user: user:mallory, object: doc:readme, assertions: {can_view: false}}
      - {user: user:asha, object: doc:secret, assertions: {can_view: false}}
      - {user: user:dev-1, object: doc:readme, assertions: {can_view: false}}
    list_objects:
      - {user: user:asha, type: doc, assertions: {can_view: [doc:readme]}}
      - {user: user:mallory, type: doc, assertions: {can_view: []}}
```

### SpiceDB (schema, offline validation with the `zed` CLI)

```yaml
schema: |-
  definition user {}

  definition group {
    relation member: user | group#member
  }

  definition folder {
    relation viewer: user | group#member
    permission view = viewer
  }

  definition doc {
    relation parent: folder
    relation viewer: user | group#member
    relation banned: user
    permission view = (viewer + parent->view) - banned
  }
relationships: |-
  group:eng#member@user:asha
  group:eng#member@user:mallory
  group:all#member@group:eng#member
  folder:A#viewer@group:all#member
  doc:readme#parent@folder:A
  doc:readme#viewer@user:ravi
  doc:readme#banned@user:mallory
  doc:secret#parent@folder:B
assertions:
  assertTrue:
    - doc:readme#view@user:asha
    - doc:readme#view@user:ravi
  assertFalse:
    - doc:readme#view@user:mallory
    - doc:secret#view@user:asha
    - doc:readme#view@user:dev-1
```

### OPA (Rego, over data you supply)

```rego
package docsauthz

import rego.v1

default allow := false

# Edges from a group to the groups that contain it, so that graph.reachable walks upwards.
contained_in[g] := parents if {
	some g, _ in data.groups
	parents := {p | some p, parent in data.groups; g in parent.groups}
}

user_groups contains g if {
	some g, grp in data.groups
	input.user in grp.users
}

all_groups := graph.reachable(contained_in, user_groups)

viewer(doc) if input.user in doc.viewers

viewer(doc) if {
	some g in all_groups
	g in doc.viewer_groups
}

viewer(doc) if {
	folder := data.folders[doc.parent]
	some g in all_groups
	g in folder.viewer_groups
}

allow if {
	input.action == "view"
	doc := data.docs[input.doc]
	viewer(doc)
	not input.user in doc.banned
}
```

`data.json` carries the same facts as nested objects (groups with their users and sub-groups, folders with viewer groups, documents with parent, viewers and banned lists); it is in the demo folder.

### Cedar (cedar-go)

```cedar
permit (principal, action == Action::"view", resource)
when { principal in resource.viewers || principal in resource.folder.viewers };

forbid (principal, action == Action::"view", resource)
when { principal in resource.banned };
```

Cedar models membership as entity parents (`User:"asha"` has parent `Group:"eng"`, which has parent `Group:"all"`), and `in` follows parents transitively. The entities, `entities.json`:

```json
[
  {"uid": {"type": "User", "id": "asha"}, "parents": [{"type": "Group", "id": "eng"}], "attrs": {}},
  {"uid": {"type": "User", "id": "mallory"}, "parents": [{"type": "Group", "id": "eng"}], "attrs": {}},
  {"uid": {"type": "User", "id": "ravi"}, "parents": [], "attrs": {}},
  {"uid": {"type": "Group", "id": "eng"}, "parents": [{"type": "Group", "id": "all"}], "attrs": {}},
  {"uid": {"type": "Group", "id": "all"}, "parents": [], "attrs": {}},
  {"uid": {"type": "Folder", "id": "A"}, "parents": [], "attrs": {"viewers": [{"__entity": {"type": "Group", "id": "all"}}]}},
  {"uid": {"type": "Folder", "id": "B"}, "parents": [], "attrs": {"viewers": []}},
  {"uid": {"type": "Doc", "id": "readme"}, "parents": [{"type": "Folder", "id": "A"}], "attrs": {
    "folder": {"__entity": {"type": "Folder", "id": "A"}},
    "viewers": [{"__entity": {"type": "User", "id": "ravi"}}],
    "banned": [{"__entity": {"type": "User", "id": "mallory"}}]}},
  {"uid": {"type": "Doc", "id": "secret"}, "parents": [{"type": "Folder", "id": "B"}], "attrs": {
    "folder": {"__entity": {"type": "Folder", "id": "B"}}, "viewers": [], "banned": []}}
]
```

### Casbin (RBAC with resource groups)

```ini
[request_definition]
r = sub, obj, act

[policy_definition]
p = sub, obj, act, eft

[role_definition]
g = _, _
g2 = _, _

[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))

[matchers]
m = g(r.sub, p.sub) && g2(r.obj, p.obj) && r.act == p.act
```

```text
p, group:all, folder:A, view, allow
p, user:ravi, doc:readme, view, allow
p, user:mallory, doc:readme, view, deny
g, user:asha, group:eng
g, user:mallory, group:eng
g, group:eng, group:all
g2, doc:readme, folder:A
g2, doc:secret, folder:B
```

Cedar and Casbin run inside a 77-line Go program, `goauthz/main.go`, that loads these files and asks the five questions (the program is in the demo folder; it calls `cedar.NewPolicySetFromBytes`, `PolicySet.IsAuthorized`, `casbin.NewEnforcer` and `Enforcer.Enforce`).

`run.sh` runs all six. Tool binaries (OPA, `fga`, `zed`) come from `tools.sh`, which downloads pinned releases and verifies their SHA-256 sums:

```bash
#!/usr/bin/env bash
# Downloads the pinned comparison tools into demos/bin and verifies their SHA-256 checksums.
set -euo pipefail
cd "$(dirname "$0")"
BIN=../../bin
mkdir -p "$BIN"
TMP=$(mktemp -d -p .)
trap 'rm -rf "$TMP"' EXIT
fetch() { curl -sSL -o "$TMP/$2" "$1"; echo "$3  $TMP/$2" | sha256sum -c --quiet; }
fetch https://github.com/open-policy-agent/opa/releases/download/v1.23.0/opa_linux_amd64_static opa \
  5a3fe2aee94c370a5cdf59acca2101e2a48ae17d2cf911d45f0af6cdd3fe4e6a
install -m 755 "$TMP/opa" "$BIN/opa"
fetch https://github.com/openfga/cli/releases/download/v0.9.0/fga_0.9.0_linux_amd64.tar.gz fga.tgz \
  c09b7e843d7015200b91d6a072c2667d04baa8b1792720700ab7c3f99e23a1e9
tar -xzf "$TMP/fga.tgz" -C "$TMP" fga && install -m 755 "$TMP/fga" "$BIN/fga"
fetch https://github.com/authzed/zed/releases/download/v1.2.1/zed_1.2.1_linux_amd64_gnu.tar.gz zed.tgz \
  600dbe497ddabb26372aeb69b7a15ff8624a41925f1e47146177132635f4b752
tar -xzf "$TMP/zed.tgz" -C "$TMP" zed && install -m 755 "$TMP/zed" "$BIN/zed"
echo "installed opa, fga and zed into $BIN"
```

Output (captured 2026-11-29; two consecutive runs were identical):

```text
Versions: Keto v26.2.0 (container), fga v0.9.0, zed v1.2.1, OPA 1.23.0, cedar-go v1.9.4, casbin v2.135.0
== Ory Keto (relationship store + OPL)
keto    asha     view doc:readme  -> Allowed
keto    ravi     view doc:readme  -> Allowed
keto    mallory  view doc:readme  -> Denied
keto    asha     view doc:secret  -> Denied
keto    dev-1    view doc:readme  -> Denied
== OpenFGA (relationship store + modeling language), offline model tests
# Test Summary #
Tests 1/1 passing
Checks 5/5 passing
ListObjects 2/2 passing
== SpiceDB (relationship store + schema), offline validation
Success! - 8 relationships loaded, 5 assertions run, 0 expected relations validated
== OPA (policy engine, Rego)
opa     asha     view doc:readme  -> true
opa     ravi     view doc:readme  -> true
opa     mallory  view doc:readme  -> false
opa     asha     view doc:secret  -> false
opa     dev-1    view doc:readme  -> false
== Cedar (policy language, cedar-go)
cedar   asha     view doc:readme  -> allow determining policies [policy0]
cedar   ravi     view doc:readme  -> allow determining policies [policy0]
cedar   mallory  view doc:readme  -> deny  determining policies [policy1]
cedar   asha     view doc:secret  -> deny  determining policies []
cedar   dev-1    view doc:readme  -> deny  determining policies []
== Casbin (access-control library, RBAC with resource groups)
casbin  asha     view doc:readme  -> allow
casbin  ravi     view doc:readme  -> allow
casbin  mallory  view doc:readme  -> deny
casbin  asha     view doc:secret  -> deny
casbin  dev-1    view doc:readme  -> deny
```

### Reading the output

All six agree on all five requests. The differences are in what it took to get there:

- **Exclusion.** Keto writes `&& !banned` (parenthesised, see [[04 - The Ory Permission Language]]); OpenFGA `but not banned`; SpiceDB `- banned`; Rego `not input.user in doc.banned`; Cedar a separate `forbid` policy, which overrode the matching `permit` (Mallory's deny names `policy1` as the determining policy); Casbin a `deny` row with the effect `some(allow) && !some(deny)`.
- **Nested groups.** The three relationship stores follow `group#member` subject sets natively. Cedar follows entity parents with `in`. Casbin's role manager follows `g` chains. OPA needed `graph.reachable` over an edge map computed by hand.
- **Inheritance from the folder.** Keto `traverse`, OpenFGA `viewer from parent`, SpiceDB `parent->view`, Cedar an attribute path (`resource.folder.viewers`), Casbin a resource-grouping role (`g2`), OPA a lookup through `data.folders`.
- **Testing.** OpenFGA and SpiceDB test models offline from one YAML file (`fga model test`, `zed validate`), and OpenFGA's test also checked **ListObjects** ("which documents can Asha view?": `[doc:readme]`). Keto needs a running server for every test ([[06 - Keto Modeling Cookbook]], [[08 - Keto APIs, Deployment and Testing]]). OPA has its own test runner (`opa test`, not used here); Cedar and Casbin are tested through your own code.
- **Where the facts live.** Keto, OpenFGA and SpiceDB stored the relationships. OPA, Cedar and Casbin were handed files; in production you must keep those copies current.

## Comparison table

| | Keto v26.2.0 | OpenFGA v1.23.0 | SpiceDB v1.57.1 | OPA v1.23.0 | Cedar (cedar-go v1.9.4) | Casbin v2.135.0 |
|---|---|---|---|---|---|---|
| Kind | Relationship store | Relationship store | Relationship store | Policy engine | Policy language and engine | Embedded library |
| Model language | OPL (TypeScript subset) | OpenFGA DSL (domain-specific language) | SpiceDB schema | Rego | Cedar | PERM `.conf` plus policy rows |
| Exclusion | `!` (fails open at traversal limits, [[05 - Check, Expand, List and Graph Traversal]]) | `but not` | `-` | `not` | `forbid` overrides `permit` | deny effect |
| Context and attribute conditions | None (`ctx.subject` only) | Not covered by this demo | "caveated relationships combine ... ABAC & ReBAC" (README) | Native | Native | Matchers over request fields |
| List what a subject can access | No | ListObjects (tested above) | "Reverse Indexes" (README) | Over loaded data only | Not built in | Over loaded policy only |
| Consistency tokens | No (snaptokens "not yet implemented") | Not verified here | "consistency configured per-request" (README) | n/a | n/a | n/a |
| Offline model testing | No | `fga model test` | `zed validate` | `opa test` | Your code | Your code |
| Fits the Ory stack | Native: Oathkeeper `remote_json`, Ory SDKs (software development kits) | Via HTTP or gRPC (Google's remote procedure call protocol) | Via gRPC | Via its REST API | As a Go or Rust library | As a library |

Cells marked "not verified here" or quoted from a README were not tested in this chapter's demo; check them against each project's documentation before relying on them.

> [!question] Verify against current documentation
> Feature lists move quickly. OpenFGA conditions, SpiceDB caveats and consistency modes, Cedar schema validation (the cedar-go README lists the validator as experimental in `x/exp/schema`) and OPA's data-loading options all change between releases. For Keto, OPA, cedar-go and Casbin the table names the versions that ran on 2026-11-29. For OpenFGA and SpiceDB it names the README versions read that day; the demo itself ran the `fga` CLI v0.9.0, which embeds the OpenFGA engine v1.22.1, and `zed` v1.2.1, which embeds a SpiceDB v1.56.1 pre-release build (`go version -m` on the binaries).

## How it looks in Ory

Ory's open-source answer is Keto, and its advantages are integration rather than features: the same release train and versioning as Kratos and Hydra, Oathkeeper's `remote_json` authorizer posting straight to Keto's check endpoint ([[09 - Integrating Keto into Apps and Gateways]]), Ory's Go SDK (`github.com/ory/keto-client-go/v26`), and one operational style (YAML config, `migrate`, Helm chart). Its gaps, all verified in this module, are no consistency tokens, an Expand that ignores rewrites, no list-objects, no request context, silent traversal limits, and minimal write validation.

Combining is normal. A common shape is Keto for relationships plus a small policy engine (or plain code) for context rules, both called by the same enforcement point ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| A policy engine's decisions lag behind sharing changes | Relationship data copied into OPA, Cedar or Casbin and refreshed periodically |
| Every request ships megabytes of group data to the engine | Graph data used with a policy engine instead of a relationship store |
| "Time of day" or "device" rules modelled as relationships | Context rules forced into a relationship store |
| Migrating a model between ReBAC products changes decisions | Different operator semantics, precedence or limits; test with the same decision table |
| "List what I can see" is slow or missing | Product without list-objects (Keto) used for a UI that needs it |

## Debugging

- **Keep one decision table** (like the five requests above) and run it against any candidate tool. Disagreements are where the semantics differ.
- **Ask where each fact lives and how fresh it is.** Most cross-tool bugs are stale copies, not wrong rules.
- **Read the explanation each tool gives.** Cedar returns the determining policy IDs, OPA can explain evaluation (`opa eval --explain`), and the relationship stores have Expand or debug traces.

## When to use which

| Situation | Choose |
|---|---|
| You run Kratos and Oathkeeper and need sharing, groups and hierarchies at modest scale | Keto |
| You need list-objects, consistency tokens or conditions in the relationship store | OpenFGA or SpiceDB |
| Infrastructure and platform policy (Kubernetes admission, continuous integration, API gateway rules over request attributes) | OPA |
| Application policy over attributes, with a small analyzable language and explicit forbid rules | Cedar |
| A single Go (or other supported language) service needing simple RBAC or access control lists (ACLs) without a separate server | Casbin |
| Sharing plus context rules | A relationship store plus a policy engine or plain code at the same enforcement point |

## Key takeaways

- Policy engines (OPA, Cedar) evaluate rules over facts you supply; relationship stores (Keto, OpenFGA, SpiceDB) keep the facts and traverse them; Casbin is an embedded library with a configurable model.
- The same model gave identical decisions in all six tools; the differences were where data lives, how exclusion and inheritance are written, and how you test.
- OpenFGA and SpiceDB test models offline and offer reverse lookups; Keto v26.2.0 needs a running server for tests and has no list-objects.
- Keto's strength is integration with the Ory stack; its gaps are consistency tokens, list-objects, context conditions and silent limits.
- Mix families deliberately: relationships in a store, context rules in code or an engine, one enforcement point.

## Common misconceptions

- **"OPA and Keto are alternatives."** They answer different questions; many systems use both.
- **"All Zanzibar-inspired systems behave the same."** Exclusion, limits, precedence, consistency and list operations differ.
- **"A policy engine removes the need for a relationship database."** The relationships still have to live somewhere and reach the engine fresh.
- **"Casbin is a server like Keto."** It is a library inside your process.
- **"Cedar permits and forbids are evaluated in order."** A matching `forbid` wins over any `permit`, as Mallory's decision showed.

## Self-check questions

1. What is the main architectural difference between a policy engine and a relationship store?
2. How did each of Keto, OpenFGA, SpiceDB and Cedar express "banned"?
3. Which tools in the demo could test a model offline, and which also checked ListObjects?
4. Why did OPA need `graph.reachable`?
5. Name three Keto v26.2.0 gaps relative to OpenFGA or SpiceDB that this module verified or that their READMEs advertise.
6. When would you combine Keto with OPA or Cedar?

> [!success]- Answers
> 1. A policy engine evaluates rules over input and data you provide and stores no authorization data of its own; a relationship store keeps the relationship graph in its own database and computes answers by traversing it.
> 2. Keto `&& !this.related.banned.includes(ctx.subject)`, OpenFGA `viewer but not banned`, SpiceDB `(viewer + parent->view) - banned`, Cedar a separate `forbid ... when { principal in resource.banned }` policy.
> 3. OpenFGA (`fga model test`) and SpiceDB (`zed validate`) tested offline; OpenFGA's test also checked ListObjects.
> 4. Rego has no built-in notion of nested group membership; the policy had to compute the transitive closure of the "contained in" edges itself.
> 5. No consistency tokens (Keto snaptokens are "not yet implemented"), no list-objects or reverse index, no request context or conditions; also an Expand that ignores rewrites and silent traversal limits.
> 6. When decisions need both relationships (sharing, groups, hierarchy) and context or attributes (time, device, classification): Keto answers the relationship part, the engine or code answers the context part, at the same enforcement point.

## Exercises

1. Add "contractors may view only during business hours" to the model in each tool. Which ones need data or context they do not have?
2. Add a ListObjects assertion for Ravi to `store.fga.yaml` and predict the answer before running it.
3. Write an `opa test` file for `policy.rego` with the five decisions.
4. Write a Cedar schema for the entities and validate the policies with the Rust `cedar` CLI (cedar-go's validator is experimental). Record the version you used.

## What changed in your mental model?

Before: authorization tools compete on features, and one of them should do everything. After: they split into engines that judge facts and stores that keep facts. Keto is a store with a TypeScript-shaped rule language and tight Ory integration, weaker than OpenFGA or SpiceDB on consistency, reverse lookups and testing. Pairing a store with an engine is often the right answer, provided every fact has one home.

## Can you explain this to a teammate?

A teammate wants to replace Keto with OPA "because Rego is more powerful". Explain in two minutes what OPA would need to be given on every decision for the documents-and-groups model, how fresh that data would be, and when OPA is the better choice.

## Red-team this design

> A platform team loads the entire relationship graph from Keto into OPA every 15 minutes as a bundle, "so that services can make decisions locally". Services evaluate Rego with the bundle and the request. Revocations are written to Keto. A second team, meanwhile, migrated its model from SpiceDB to Keto by translating the schema line by line, keeping `a + b & c` style expressions as `a || b && c`.

What can go wrong?

> [!success]- Discussion
> - **Stale bundle**: revoked users keep access for up to 15 minutes in every service, the new enemy problem with a long window ([[02 - Zanzibar in Plain English]]). Decisions that protect new content should call Keto, or the bundle must be pushed on every revocation.
> - **Bundle size and exposure**: every service holds the whole graph, including relationships it has no business knowing.
> - **Line-by-line translation**: operator precedence and semantics differ between products; Keto evaluates `||` and `&&` left to right. Re-test with a decision table rather than trusting the translation.
> - **Two sources of truth** (Keto and the bundle) make audits ambiguous.

## Common interview and system-design question

*"Compare OPA and a Zanzibar-style system for application authorization."* A strong answer separates policy evaluation from relationship storage, explains that a policy engine needs facts delivered fresh while a relationship store keeps and traverses them, and gives cases for each: OPA for infrastructure and context rules, Zanzibar-style for sharing and hierarchy. It covers list operations, consistency, testing and operational cost, and proposes combining them at one enforcement point with a single home for each fact.

## What to build next

Deploy Keto properly with [[08 - Keto APIs, Deployment and Testing]], then wire it into an application and a gateway in [[09 - Integrating Keto into Apps and Gateways]]. The architecture pattern [[08 - API Gateway Authorization]] shows where each tool fits in front of APIs.

**Next:** [[08 - Keto APIs, Deployment and Testing]]
