#iam-ory #ory-stack #keto

# The Ory Permission Language

> [!abstract] What you will learn
> - What the Ory Permission Language (OPL) is: a small subset of TypeScript syntax that Keto parses into Zanzibar-style rewrite rules.
> - Every construct OPL v26.2.0 accepts: `class ... implements Namespace`, `related`, type unions, `SubjectSet<N, "r">`, `permits`, `includes`, `traverse`, calling other permissions, `||`, `&&`, `!`.
> - How to syntax-check and type-check a model through Keto's OPL API before deploying it.
> - A real trap, verified against Keto v26.2.0: `&&` does not bind tighter than `||` as it does in TypeScript, so an unparenthesised rule can deny an owner.
> - What strict mode changes, including the permission bypass it closes: a relationship written directly onto a permission.
> - Style rules that keep models readable and safe.

## The problem

Zanzibar's namespace configuration language (protocol-buffer text with `userset_rewrite`, `computed_userset` and `tuple_to_userset`, [[02 - Zanzibar in Plain English]]) is precise but hard to read. Ory chose a different surface. The specification in the Keto repository explains: "Most permissions are defined by normal developers who typically are most familiar with Web technologies like JavaScript or Typescript ... We therefore chose to define our permissions configuration language as a subset of the most common general-purpose programming language: JavaScript/TypeScript" (`docs/ory_permission_language_spec.md` at the v26.2.0 tag).

The benefit is a model you can read at a glance. The cost is that it *looks* like TypeScript without *being* TypeScript: Keto has its own parser (`schema/parser.go`), its own type checks and its own evaluation. Where the two differ, a model that reads correctly can evaluate differently, and nothing warns you.

## The language, construct by construct

A model is a list of classes. Each class is a namespace ([[03 - Namespaces, Relations, Tuples and Subject Sets]]). An illustrative model (not one of the demo files; it passes Keto v26.2.0's syntax check):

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
    parents: Folder[]
    owners: User[]
    viewers: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) ||
      this.permits.edit(ctx) ||
      this.related.parents.traverse((p) => p.permits.view(ctx)),
    edit: (ctx: Context): boolean =>
      this.related.owners.includes(ctx.subject) ||
      this.related.parents.traverse((p) => p.permits.edit(ctx)),
  }
}
```

| Construct | Meaning | Zanzibar equivalent | Parser node (`schema/parser.go`, `internal/namespace/ast`) |
|---|---|---|---|
| `class X implements Namespace {}` | Declares namespace `X` | `name: "X"` | `parseClass` |
| `related: { r: T[] }` | A stored relation `r` whose subjects may be of type `T` | relation with `_this` | `parseRelated`, `ast.Relation{Types}` |
| `(User \| SubjectSet<Group, "members">)[]` | Allowed subject types: a `User` object, or the subject set `Group:<id>#members` | n/a (Zanzibar configs are untyped) | `parseTypeUnion`, `matchSubjectSet` |
| `permits = { p: (ctx) => expr }` | A computed permission `p` | relation with `userset_rewrite` | `parsePermits`, `ast.Relation{SubjectSetRewrite}` |
| `this.related.r.includes(ctx.subject)` | Subject has relation `r` on this object (directly or through subject sets stored in `r`) | `computed_userset { relation: "r" }` | `ast.ComputedSubjectSet` |
| `this.permits.p(ctx)` | Subject has permission `p` on this object | `computed_userset { relation: "p" }` | `ast.ComputedSubjectSet` |
| `this.related.r.traverse((x) => x.permits.p(ctx))` | For each object in `r`, subject has `p` on it | `tuple_to_userset` | `ast.TupleToSubjectSet` |
| `this.related.r.traverse((x) => x.related.s.includes(ctx.subject))` | For each object in `r`, subject has `s` on it | `tuple_to_userset` | `ast.TupleToSubjectSet` |
| `a \|\| b`, `a && b` | Union, intersection | `union`, `intersection` | `ast.SubjectSetRewrite{Operation}` |
| `!a` | Negation (exclusion when combined with `&&`) | `exclusion` | `ast.InvertResult` |

Notes that the table hides:

- **`includes` is not "direct only".** Ory's reference calls it "direct membership", but Keto evaluates `includes` as a check of relation `r` on the same object, which also follows subject sets stored in `r` (`checkComputedSubjectSet` in `internal/check/rewrites.go` calls `checkIsAllowed` for the relation). `viewers.includes(ctx.subject)` is true for a member of a group whose subject set is a viewer.
- **`ctx` has one field.** The parser matches the literal tokens `ctx . subject`. There are no attributes, no time, no IP. The specification says "The context will contain more fields in the future" ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]).
- **The specification is older than the parser.** The grammar, examples and type-checking rules in `docs/ory_permission_language_spec.md` still call the operation `transitive` (only its built-in type declarations say `traverse`); the v26.2.0 parser accepts only `traverse` (and reports "expected 'traverse' or 'includes'" otherwise).
- **Parser limits** (`schema/limits.go`): at most 10 levels of nested `(` and `!` in one permission, and at most 10 recursions when type-checking `SubjectSet<...>` chains.
- **Relation names may be identifiers or string literals**, and permission names follow the same rule; underscores are allowed.

## Type checks

After parsing, Keto runs these checks (specification, "Type checking"; implemented in `schema/typechecks.go`):

- Every type name in `related` must be a declared class.
- In `SubjectSet<T, "r">`, `r` must be a relation of `T`.
- In `this.related.r.includes(...)` and `this.permits.p(ctx)`, `r` or `p` must exist on the current namespace.
- In `this.related.r.traverse((x) => x.permits.p(ctx))`, `p` must exist on *every* type that `r` allows.

## Seeing it: checks, precedence and strict mode

The demo runs two `oryd/keto:v26.2.0` containers with the same model, one in the default ("lenient") mode and one with `experimental_strict_mode: true`. It does three things:

1. Sends three files to the syntax-check endpoint: the real model, a file with type errors, and a file with a syntax error.
2. Writes five relationships and evaluates the same intended rule written two ways.
3. Writes a relationship directly onto a permission and checks it in both modes.

The model under test, `namespaces.ts`. Both permissions are meant to say "owners always; editors unless banned":

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Doc implements Namespace {
  related: {
    owners: User[]
    editors: User[]
    banned: User[]
  }
  permits = {
    // Intended: owners always, editors unless banned.
    edit_as_written: (ctx: Context): boolean =>
      this.related.owners.includes(ctx.subject) ||
      this.related.editors.includes(ctx.subject) && !this.related.banned.includes(ctx.subject),

    edit_parenthesised: (ctx: Context): boolean =>
      this.related.owners.includes(ctx.subject) ||
      (this.related.editors.includes(ctx.subject) && !this.related.banned.includes(ctx.subject)),
  }
}
```

`broken-types.ts` contains three deliberate type errors (a misspelt type `Usr`, a misspelt relation `owner`, and a `traverse` into a permission `Team` does not have):

```ts
class User implements Namespace {}

class Team implements Namespace {
  related: {
    members: User[]
  }
}

class Doc implements Namespace {
  related: {
    owners: User[]
    teams: Team[]
    reviewers: Usr[]
  }
  permits = {
    view: (ctx: Context): boolean => this.related.owner.includes(ctx.subject),
    edit: (ctx: Context): boolean => this.related.teams.traverse((t) => t.permits.edit(ctx)),
  }
}
```

`broken-syntax.ts` is the same file with the type errors fixed and `and true` appended to the `view` expression. The strict container's configuration differs from the lenient one only in ports and one line:

```yaml
namespaces:
  location: file:///config/namespaces.ts
  experimental_strict_mode: true
```

The core of `run.sh` (the full script and `show_errors.py`, which prints the error list, are in the demo folder):

```bash
for f in namespaces.ts broken-types.ts broken-syntax.ts; do
  echo "-- $f"
  curl -s -X POST http://127.0.0.1:21434/opl/syntax/check --data-binary @$f | python3 -I show_errors.py
done
# ... seed() writes the five relationships to each container:
  for t in "owners asha" "banned asha" "editors ravi" "editors mallory" "banned mallory"; do
# ... section 2, per user:
  ts=$(python3 -I -c "o,e,b=$2,$3,$4; print('allow' if (o or e and not b) else 'deny')")
# ... section 3, for the write port of each container:
  curl -s -o /dev/null -X PUT http://127.0.0.1:$W/admin/relation-tuples -d "{\"namespace\":\"Doc\",\"object\":\"plan\",\"relation\":\"edit_parenthesised\",\"subject_set\":$(u mallory)}"
```

The "TypeScript/Python would say" column evaluates the same Boolean expression in Python, where, as in TypeScript, `and` binds tighter than `or`.

Output (Ory Keto v26.2.0 containers, Python 3.13, captured 2026-11-29; two consecutive runs were identical):

```text
== 1. Syntax and type checks (POST /opl/syntax/check on the OPL port)
-- namespaces.ts
   no errors
-- broken-types.ts
   line 13, col 15: namespace "Usr" was not declared
   line 16, col 50: namespace "Doc" did not declare relation "owner"
   line 17, col 50: relation "edit" was not declared in namespace "Team"
-- broken-syntax.ts
   line 16, col 79: expected "this", got "and"

== 2. Operator precedence. Relationships: asha owner+banned, ravi editor, mallory editor+banned
user     TypeScript/Python would say    Keto: edit_as_written        Keto: edit_parenthesised
asha     allow                          deny                         allow               
ravi     allow                          allow                        allow               
mallory  deny                           deny                         deny                

== 3. A relationship written straight onto a permission: Doc:plan#edit_parenthesised@User:mallory
lenient mode: mallory edit_parenthesised -> allow
strict mode:  mallory edit_parenthesised -> deny
```

### Reading the output

**Section 1.** The syntax-check endpoint (`POST /opl/syntax/check`, served on the OPL port, default 4469) returns every type error with line and column, and stops at the first syntax error. Use it in continuous integration (CI) ([[08 - Keto APIs, Deployment and Testing]]).

**Section 2: precedence.** Asha is an owner (and, by an administrative mistake, also banned). In TypeScript, `owners || editors && !banned` means `owners || (editors && !banned)`, so an owner is always allowed. Keto denied her under `edit_as_written` and allowed her under `edit_parenthesised`. The reason is in `parsePermissionExpressions` in `schema/parser.go`: each `||` or `&&` makes the expression built so far the left child of a new node, strictly left to right, with no precedence between the two operators. Keto therefore read the rule as `(owners || editors) && !banned`.

> [!danger] Production-critical: always parenthesise mixed `||` and `&&`
> In Keto v26.2.0, `a || b && c` means `(a || b) && c`, not TypeScript's `a || (b && c)`. Neither Ory's OPL reference nor the specification in the repository states a precedence (checked 2026-11-29), and the syntax check accepts both forms silently. Depending on the rule, the difference over-grants or under-grants. Put parentheses around every group whenever a permission mixes the two operators, and test the cases that distinguish them.

**Section 3: strict mode.** Someone wrote `Doc:plan#edit_parenthesised@User:mallory`, a relationship stored on the *permission* name. In lenient mode Keto also checks stored relationships for permissions, so Mallory, who is banned, was allowed: the stored row bypassed the `!banned` rule. In strict mode the same check was denied. The engine code in `internal/check/engine.go` (`checkIsAllowed`) says it directly: "In strict mode, add a direct check only if there is no subject set rewrite for this relation." Remember from [[03 - Namespaces, Relations, Tuples and Subject Sets]] that the write API accepts such a row in both modes.

## Strict mode

The configuration key is `namespaces.experimental_strict_mode` (default `false`). Its schema description at v26.2.0: "EXPERIMENTAL: If strict mode is enabled, then relation tuples for permits are not checked directly (but the rewrites are applied). Similarly, subject sets are only expanded if they were declared with SubjectSet<...>. These stricter rules result in much faster checks with fewer queries to the underlying database. The behavior of strict mode might change while it is experimental" (`embedx/config.schema.json`).

| Behaviour | Lenient (default) | Strict |
|---|---|---|
| Stored relationship on a permission name | Grants the permission, bypassing its rule | Ignored |
| Subject sets stored in a relation whose type list has no `SubjectSet<...>` | Followed | Not followed |
| Database queries per check | More | Fewer |
| Writes that do not match the model | Accepted | Accepted (writes are not validated in either mode) |

> [!question] Verify against current documentation
> Ory's strict-mode guide (read 2026-11-29) says strict mode is the default for Ory Network projects created from July 2026 and that it returns explicit errors when depth or width limits are hit. In open-source Keto v26.2.0 it is opt-in and named "experimental", and limit hits are not reported as errors ([[05 - Check, Expand, List and Graph Traversal]]). Read Ory Network statements as Ory Network statements.

Turn strict mode on for new deployments. The permission bypass alone justifies it. Declare every subject set you write (`SubjectSet<Group, "members">`), or strict mode will stop following it.

## How it looks in Ory

- The model file is configured with `namespaces.location` (a `file://`, `http(s)://` or `base64://` URI, `internal/driver/config/opl_config_namespace_watcher.go`). A running Keto watches a `file://` location for changes, with a caveat about relative paths covered in [[08 - Keto APIs, Deployment and Testing]].
- `GET /namespaces` on the read port lists the namespaces Keto currently has loaded. It is the quickest way to confirm which model a running instance uses.
- The npm package `@ory/keto-namespace-types` provides TypeScript declarations for editor autocompletion. The `import` line is optional for Keto: the top-level loop in `parse` (`schema/parser.go`) acts only on the `class` keyword and skips every other token, so stray text between classes is also silently ignored.
- Negation (`!`) has a dangerous interaction with Keto's depth limit: when the negated part is cut off by `max_read_depth`, it counts as "not a member" and the negation turns it into "allowed". [[05 - Check, Expand, List and Graph Traversal]] demonstrates it; keep negated sub-graphs shallow.

## Style rules

1. **Parenthesise every mix of `||` and `&&`.** Keto's left-to-right rule is not TypeScript's.
2. **Name stored relations as nouns, permissions as verbs**: `viewers`, `owners`, `parents` versus `view`, `edit`, `share`. Never write relationships to verbs.
3. **One permission per action your API enforces**, defined in terms of other permissions (`view` includes `edit`) so that inheritance lives in one place.
4. **Declare subject sets explicitly** in type unions, and turn on strict mode.
5. **Keep exclusions (`!`) close to the leaves**: negate a direct relation (`banned`), not a deep traversal.
6. **Syntax-check in CI and test with expected decisions** ([[06 - Keto Modeling Cookbook]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| An owner is denied (or a banned editor allowed) by a rule that reads correctly | Mixed `||` and `&&` without parentheses; Keto evaluates left to right |
| A banned user is allowed despite `&& !banned` | A relationship was written directly onto the permission and strict mode is off |
| Group members lose access after enabling strict mode | The relation's type list does not declare `SubjectSet<Group, "members">` |
| Keto starts but every check denies | The model failed to parse at startup; see [[08 - Keto APIs, Deployment and Testing]] |
| `expected 'traverse' or 'includes'` | Using `transitive` (from the old specification) or another method name |
| `expression nested too deeply` | More than 10 nested parentheses or negations in one permission |

## Debugging

- **Syntax-check first**: `curl -s -X POST localhost:4469/opl/syntax/check --data-binary @namespaces.ts`.
- **Confirm the loaded model**: `GET /namespaces` on the read port.
- **Isolate a permission**: copy each operand into its own temporary permission (`dbg_owner`, `dbg_editor_not_banned`), deploy to a test instance and check each one. The operand that disagrees with your expectation is the bug.
- **List what is stored on permission names**: `GET /relation-tuples?namespace=Doc&relation=view` should return nothing.

## When to use which construct

| Need | Construct |
|---|---|
| Users or groups directly on an object | `related` relation with a type union, read with `includes` |
| One permission implies another on the same object | `this.permits.other(ctx)` |
| Inherit from a parent, organization or tenant | `this.related.parents.traverse((p) => p.permits.x(ctx))` |
| Require two conditions | `&&`, with parentheses |
| Deny list | `&& !this.related.banned.includes(ctx.subject)`, on a shallow relation |
| Conditions on time, IP or attributes | Not OPL; check in the service ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]) |

## Key takeaways

- OPL is TypeScript-shaped syntax for Zanzibar rewrites: `includes` and `this.permits` are computed usersets, `traverse` is tuple-to-userset, `||`, `&&` and `!` are union, intersection and negation.
- `includes` follows subject sets, not only direct rows; `ctx` holds only the subject.
- Keto's syntax-check endpoint reports type errors with positions; use it in CI.
- In Keto v26.2.0, `||` and `&&` have equal precedence and associate left to right. Parenthesise.
- In lenient mode a relationship written onto a permission grants it, bypassing the rule. Strict mode closes that hole; writes are unvalidated in both modes.

## Common misconceptions

- **"OPL is TypeScript, so TypeScript rules apply."** Only the syntax is borrowed; precedence differs, and only a tiny subset parses.
- **"`includes` means a direct relationship."** It also expands subject sets stored in that relation.
- **"A permission can only be granted by its rule."** Not in lenient mode, where a stored row on the permission name grants it.
- **"Strict mode validates writes."** It changes reads; writes are accepted as before.
- **"The syntax check catches logic bugs."** It catches syntax and type errors, not wrong rules.

## Self-check questions

1. Which OPL construct corresponds to Zanzibar's `tuple_to_userset`?
2. How does Keto v26.2.0 parse `a || b && !c`, and how do you make it mean what TypeScript means?
3. Why was Mallory allowed in lenient mode in section 3 of the demo?
4. What two things does strict mode change about how checks read the graph?
5. What does the syntax-check endpoint return for a file with a type error and a syntax error, and on which port does it live?
6. Why should a negation apply to a shallow relation?

> [!success]- Answers
> 1. `this.related.r.traverse((x) => x.permits.p(ctx))` (or `x.related.s.includes(ctx.subject)`).
> 2. As `(a || b) && !c`, because `||` and `&&` are applied left to right with equal precedence. Write `a || (b && !c)`.
> 3. A relationship was stored on the permission name `edit_parenthesised`; lenient mode checks stored relationships for permissions as well as their rules, so the row granted access without evaluating `!banned`.
> 4. It ignores stored relationships on permissions (only the rule counts), and it follows subject sets only where the relation declares `SubjectSet<...>`.
> 5. A JSON list of errors with start and end positions; it reports all type errors but stops at the first syntax error. It lives on the OPL port (default 4469).
> 6. Because a negated sub-check that is cut off by `max_read_depth` counts as "not a member", and the negation turns that into "allowed".

## Exercises

1. Write a permission with three operands mixing `||` and `&&` in a way where Keto's reading over-grants rather than under-grants. Prove it with relationships and checks.
2. Turn on strict mode in the cookbook model ([[06 - Keto Modeling Cookbook]]) and find which relationships stop working, if any.
3. Write a CI step that fails when any relationship is stored on a permission name (hint: list relationships per permission relation).
4. Add `this.related.r.transitive(...)` to the model and record the exact error message.

## What changed in your mental model?

Before: OPL is TypeScript for permissions, so it means what TypeScript would mean. After: OPL is a small language with TypeScript syntax and its own semantics. Operators associate left to right, `includes` expands groups, the context holds only the subject, and in the default mode a stored row on a permission name overrides its rule. Parentheses, strict mode and tests make the model mean what it says.

## Can you explain this to a teammate?

A teammate's code review comment says "the precedence is obvious, no need for parentheses". Using section 2 of the demo output, explain in two minutes why it is not obvious in Keto, and what Asha's row shows.

## Red-team this design

> A team's model has `edit: owners || editors && !suspended` and runs Keto in the default mode. A support tool lets agents fix access problems by writing a relationship directly on `Doc:<id>#edit@User:<id>`. The model file is copied from a wiki page that uses `transitive`. Nobody runs the syntax check; the deployment pipeline just restarts Keto with the new file.

What can go wrong?

> [!success]- Discussion
> - **Precedence**: Keto reads `(owners || editors) && !suspended`; a suspended owner loses access and, depending on intent, other combinations misbehave. Parenthesise and test.
> - **Support tool writes onto the permission**: in lenient mode every such row bypasses `!suspended` permanently and invisibly. Write to relations (`editors`) and turn on strict mode.
> - **`transitive`** fails to parse; with no syntax check, Keto starts with no model at all, and every check denies while health checks report ready ([[08 - Keto APIs, Deployment and Testing]]).
> - **No tests**: none of these is caught before production.

## Common interview and system-design question

*"How would you review a permission model written in a policy or relationship language?"* A strong answer checks the model compiles and type-checks, asks for a table of expected decisions covering every operand of every permission, looks for operator-precedence and negation pitfalls specific to the engine, verifies that grants can only come from relations (not from writes to computed permissions), and requires the model and tests to be versioned and run in CI. Strong candidates name the engine-specific semantics they verified rather than assuming the host language's rules.

## What to build next

Read [[05 - Check, Expand, List and Graph Traversal]] to see what these rules cost at runtime and how depth limits interact with `!`. Then apply the style rules in [[06 - Keto Modeling Cookbook]].

**Next:** [[05 - Check, Expand, List and Graph Traversal]]
