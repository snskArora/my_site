#iam-ory #ory-stack #keto

# Check, Expand, List and graph traversal

> [!abstract] What you will learn
> - The three read operations Keto v26.2.0 offers (Check, Expand, List) plus batch check, what question each one answers, and which one is the source of truth.
> - How a check walks the relationship graph, step by step, as implemented in Keto's source.
> - The two traversal limits, `max_read_depth` (default 5) and `max_read_width` (default 100), and what happens when a check hits them: silent denial, an off-by-one that explores 99 children, and an exclusion that turns into an allow.
> - What Expand returns and what it leaves out, and how List paginates.
> - Why "show me everything I can see" is the expensive question, and the patterns that answer it.
> - Measured latency per hop on a laptop, as an order of magnitude.

## The problem

A permission model is a graph. Asking "may Asha view this document?" means finding a path from the document to Asha through folders, teams and organizations. Every hop is at least one database query. The questions applications actually ask are more varied: "who can view this?", "which documents can Asha view?", "is Asha allowed on these 40 search results?". Each one has a different cost, and Keto answers some of them only partly. If you do not know where the limits are, you get the worst kind of bug: an answer that is wrong without an error.

## The read operations

| Operation | Question | REST (read port, default 4466) | Traverses the graph? |
|---|---|---|---|
| **Check** | Does subject S have relation R on object O? | `GET` or `POST /relation-tuples/check` (403 when denied) and `/relation-tuples/check/openapi` (always 200) | Yes, with Ory Permission Language (OPL) rewrites |
| **Batch check** | The same, for up to `limit.max_batch_check_size` (default 10) tuples | `POST /relation-tuples/batch/check` | Yes; up to `limit.batch_check_max_parallelization` (default 5) at once |
| **Expand** | Which subjects does the stored relation R on O contain, as a tree? | `GET /relation-tuples/expand` | Stored subject sets only, no rewrites |
| **List** | Which stored relationships match this filter? | `GET /relation-tuples` | No |

Routes are in `internal/check/handler.go`, `internal/expand/handler.go` and `internal/relationtuple/handler.go`; defaults in `embedx/config.schema.json`. Each operation also exists over gRPC (Google's remote procedure call protocol) on the same port. Ory's API overview says the Check API "resolves subject sets and relationships" and that the List API "can be used to" "list objects a user has access to" ([Ory docs: API overview](https://www.ory.com/docs/keto/concepts/api-overview), read 2026-11-29). The second statement needs care: List returns stored rows, so it finds documents shared with Asha directly, not documents she reaches through a team or folder.

Check is the source of truth. Expand and List are tools for building screens and audits, and both under-report access.

## How a check walks the graph

The check engine is `internal/check/engine.go` with rewrites in `internal/check/rewrites.go`. For a request `Doc:q3-plan#view@User:asha`:

1. **Load the relation's definition** from the OPL model. If `view` has a rewrite (it is a `permits` function), evaluate the rewrite.
2. **Direct lookup**: is the exact row stored? In lenient mode this also runs for permissions; in strict mode only for relations without a rewrite ([[04 - The Ory Permission Language]]).
3. **Subject-set expansion**: fetch every subject set stored in this relation (for example `Team:finance#members`) and, in the same SQL query, test whether the subject is a direct member of each one (`TraverseSubjectSetExpansion` in `internal/persistence/sql/traverser.go`). If one matches, stop. Otherwise recurse into each subject set, one level deeper.
4. **Rewrite evaluation**: `includes` and `this.permits.x` re-run the check for another relation on the same object; `traverse` lists the objects in a relation (for example the parent folders) and checks the target relation on each; `||`, `&&` and `!` combine the results.
5. **Concurrency**: independent branches run concurrently in a "checkgroup" and the first "is member" result cancels the rest (`internal/check/checkgroup/concurrent_checkgroup.go`). Inside one `||` or `&&` the operands run one after another and short-circuit (`or` and `and` in `internal/check/binop.go`).

Every recursion costs one unit of the remaining depth. There is no cache between requests: each check reads the database afresh ([[02 - Zanzibar in Plain English]]).

### The limits

- **`limit.max_read_depth`** (default 5, range 1 to 65535): how many levels a read may descend. A request can lower it with `max-depth`, never raise it: "global max-depth takes precedence when it is the lesser or if the request max-depth is less than or equal to 0" (`CheckRelationTuple`).
- **`limit.max_read_width`** (default 100): how many subject sets are followed from one relation. The schema describes both limits as "aiming to control the resource consumption. These limits are not a sufficient replacement for rate-limiting."

When a branch runs out of depth, the engine returns "membership unknown" for it. The checkgroup then finishes with "not a member" once all branches are done (`ResultNotMember` in `concurrent_checkgroup.go`), and the HTTP response is a plain `{"allowed":false}`. Nothing in the response tells you the answer was cut short.

## Seeing it: depth, width, exclusion, Expand, List, batch

The demo runs three `oryd/keto:v26.2.0` containers with the same model and data:

| Instance | Configuration |
|---|---|
| `default` | defaults (`max_read_depth` 5, `max_read_width` 100) |
| `strict` | `namespaces.experimental_strict_mode: true` |
| `deep` | `limit.max_read_depth: 20` |

The model, `namespaces.ts`: nested groups, and documents with a deny list.

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Group implements Namespace {
  related: {
    members: (User | SubjectSet<Group, "members">)[]
  }
}

class Doc implements Namespace {
  related: {
    viewers: (User | SubjectSet<Group, "members">)[]
    blocked: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) && !this.related.blocked.includes(ctx.subject),
  }
}
```

The data, written by `traverse.py` in one `PATCH` per instance:

- A chain of eight groups, `Group:c1` contains `c2` contains ... `c8`, and Asha and Mallory are direct members of `c8`.
- `Group:big` with 150 child groups `t000` to `t149`; each `tNNN` contains one grandchild group `lNNN`, which contains one user `uNNN`.
- `Doc:shallow` and `Doc:deep`, both with Mallory as a viewer. `Doc:shallow` blocks `Group:c8#members` (Mallory is a direct member). `Doc:deep` blocks `Group:c1#members` (Mallory is eight hops down).

The data and check helpers of `traverse.py` (Python 3.13 standard library; the full file, which also runs the Expand, List, batch and timing sections, is in the demo folder):

```python
def seed(read_port):
    tuples = []
    for i in range(1, 8):                                   # c1 -> c2 -> ... -> c8 -> asha, mallory
        tuples.append(t("Group", f"c{i}", "members", group(f"c{i+1}")))
    tuples += [t("Group", "c8", "members", user("asha")), t("Group", "c8", "members", user("mallory"))]
    for i in range(150):                                    # big -> t### -> l### -> u###
        tuples += [t("Group", "big", "members", group(f"t{i:03}")),
                   t("Group", f"t{i:03}", "members", group(f"l{i:03}")),
                   t("Group", f"l{i:03}", "members", user(f"u{i:03}"))]
    tuples += [t("Doc", "shallow", "viewers", user("mallory")), t("Doc", "shallow", "blocked", group("c8")),
               t("Doc", "deep", "viewers", user("mallory")), t("Doc", "deep", "blocked", group("c1"))]
    status, _ = call("PATCH", read_port + 1, "/admin/relation-tuples",
                     [{"action": "insert", "relation_tuple": x} for x in tuples])
    return len(tuples), status

def check(port, ns, obj, rel, subject, max_depth=None):
    q = f"?max-depth={max_depth}" if max_depth else ""
    status, body = call("POST", port, "/relation-tuples/check/openapi" + q, t(ns, obj, rel, subject))
    return body.get("allowed") if status == 200 else f"HTTP {status}"
```

`run.sh` starts the three containers (`keto-default.yml`, `keto-strict.yml`, `keto-deep.yml`, read ports 21440, 21444 and 21448), runs `python3 -I traverse.py` and removes the containers.

Output (Ory Keto v26.2.0 containers, in-memory SQLite, Python 3.13, AMD Ryzen 7 7445HS, captured 2026-11-29; a second run was identical except for the latency figures in section 7):

```text
seeded 463 relationships into 'default' (HTTP 204)
seeded 463 relationships into 'strict' (HTTP 204)
seeded 463 relationships into 'deep' (HTTP 204)

== 1. Depth. Group:cK#members@User:asha, where asha sits in c8 (K=8 means a direct member)
K  hops  default(max 5)  default ?max-depth=2  deep(max 20)
c8    1  allow           allow                 allow
c7    2  allow           allow                 allow
c6    3  allow           deny                  allow
c5    4  allow           deny                  allow
c4    5  allow           deny                  allow
c3    6  deny            deny                  allow
c2    7  deny            deny                  allow
c1    8  deny            deny                  allow

== 2. Width. Group:big has 150 child groups, each with one grandchild group holding one user
default  99 of 150 users found
strict   99 of 150 users found
deep     99 of 150 users found

== 3. Exclusion. view = viewers && !blocked. Mallory is a viewer of both docs and is blocked on both:
   Doc:shallow blocks Group:c8 (mallory is a direct member), Doc:deep blocks Group:c1 (mallory is 8 hops down)
default  shallow: deny    deep: allow
strict   shallow: deny    deep: allow
deep     shallow: deny    deep: deny 

== 4. Expand Group:c6#members (default instance)
-- max-depth=not set (global 5)
   union Group:c6#members
     union Group:c7#members
       union Group:c8#members
         leaf  User:asha
         leaf  User:mallory
-- max-depth=2
   union Group:c6#members
     leaf  Group:c7#members

== 5. List: direct relationships only, paginated
page 1: 60 tuples, next_page_token present
page 2: 60 tuples, next_page_token present
page 3: 30 tuples, next_page_token empty
groups listing User:u007 directly: ['l007']

== 6. Batch check
   Group:c8#members -> {'allowed': True}
   Group:c4#members -> {'allowed': True}
   Group:c1#members -> {'allowed': False}
   Nope:x#y -> {'allowed': False, 'error': 'The requested resource could not be found'}
   12 tuples -> HTTP 400 batch exceeds max size of 10

== 7. Latency of a single check by graph distance (default instance, 200 calls each, median)
   1 hop(s): median 0.50 ms, p95 0.80 ms
   3 hop(s): median 1.02 ms, p95 1.40 ms
   5 hop(s): median 1.60 ms, p95 2.19 ms
```

### Reading the output

**1. Depth.** With the default limit, Asha is found up to five hops away and silently denied at six, seven and eight. `?max-depth=2` lowered the limit for that request only. The `deep` instance found her at eight hops. The `false` answers look exactly like legitimate denials.

**2. Width.** Every one of the 150 users is a legitimate member of `Group:big`, two levels down. Only 99 were found, in every instance, including the one with depth 20. The cause is `checkExpandSubject` in `internal/check/engine.go`: when a relation has more subject sets than `max_read_width`, it logs "too many results, truncating" at debug level and keeps `results[:maxWidth-1]`, which is 99 entries, one fewer than the configured 100. The rows are ordered by their random `shard_id` (`ORDER BY current.shard_id` in `traverser.go`), so *which* 51 users are denied depends on random IDs assigned at write time, not on anything you control. Direct members of the first-level children would still be found, because the first hop tests all children in one SQL query; the truncation hits anything deeper.

**3. Exclusion turns into an allow.** On `Doc:shallow`, Mallory is blocked and denied everywhere. On `Doc:deep`, she is just as blocked, but eight hops down: the `default` and `strict` instances run out of depth inside `!this.related.blocked.includes(...)`, the cut-off branch becomes "not a member", the negation flips it to "member", and Mallory is **allowed**. Only the `deep` instance, which can reach her, denies. The same flip happens for any cut-off inside a negation (`checkInverted` in `internal/check/rewrites.go` inverts `NotMember`, and the checkgroup has already collapsed "unknown" into `NotMember`). The width limit has the same effect: a blocked user who sits among the 51 skipped children is not seen and the negation allows.

> [!danger] Production-critical: depth and width limits fail open under `!`
> In Keto v26.2.0, hitting `max_read_depth` or `max_read_width` returns a silent "not a member". Under a negation that becomes "allowed". A deny list that contains nested groups, or a large group, can stop denying without any error, in strict mode too. Keep negated relations flat (direct users, or one level of groups), keep groups in deny lists small, and set `max_read_depth` above the deepest path your model can produce. Test deny cases at your real depth.

> [!question] Verify against current documentation
> Ory's strict-mode guide (read 2026-11-29) says that in strict mode a limit hit returns `422 Unprocessable Entity` for a single check and `"error": "max depth reached"` in a batch. The open-source v26.2.0 strict instance above returned `{"allowed":true}` for Mallory on `Doc:deep`, with no error. That guide describes Ory Network.

**4. Expand** returns the stored membership tree of a *stored* relation: `c6` contains `c7` contains `c8` contains two users (their order can change between runs: `GetRelationTuples` in `internal/persistence/sql/relationtuples.go` pages by the random `shard_id`, the paginator key set in `internal/persistence/sql/persister.go`). With `max-depth=2`, the tree stops at a `leaf` that is a subject set (`Group:c7#members`), not a user: a leaf that names a subject set means "truncated here". Expand ignores OPL rewrites, so it cannot show access derived from `permits` ([[02 - Zanzibar in Plain English]]); `buildTreeRecursive` in `internal/expand/engine.go` only reads stored rows.

**5. List** paginated 150 rows as 60, 60, 30 with opaque `next_page_token`s. Page size defaults to 100 and is capped at 500 (`oryx/pagination/keysetpagination_v2/paginator.go`). A reverse query by subject found only the group that lists `User:u007` directly; List does not tell you that u007 is also, transitively, in `Group:big`. Ory's own guide is explicit: "the list API does **not** expand subject sets" ([Ory docs: List API](https://www.ory.com/docs/keto/guides/list-api-display-objects), read 2026-11-29).

**6. Batch check** returns one result per tuple in order, and per-tuple errors (an unknown namespace) do not fail the batch. Eleven or more tuples are rejected with `400 batch exceeds max size of 10`.

**7. Latency** (measured, one laptop, in-memory SQLite, HTTP from the same host): about half a millisecond per check plus roughly 0.3 ms per extra hop. A networked PostgreSQL adds a round trip per query, so expect each hop to cost about one database round trip. Treat these as orders of magnitude.

> [!info] Standard versus implementation
> Zanzibar evaluates leaves concurrently and handles deep nesting with a dedicated index (Leopard). Keto evaluates `||` and `&&` operands one after another, has no index, and cuts traversal off at fixed limits. The depth and width behaviour above is Keto's, not part of any standard.

## The "list what I can see" problem

"Which documents can Asha view?" is a reverse question. Zanzibar answered it with Expand plus secondary indexes built from the Watch API; OpenFGA and SpiceDB have dedicated list operations ([[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]). Keto v26.2.0 has none: no reverse-expand, no "list objects". The practical patterns:

| Pattern | How | Cost and caveats |
|---|---|---|
| **Filter candidates with batch check** | The app already knows the candidate set (search results, a folder's children, the 50 most recent documents); check them 10 at a time | Bounded by page size; correct; the demo in [[09 - Integrating Keto into Apps and Gateways]] does this |
| **Scope by structure** | List the user's direct groups and the folders shared with those groups, then list documents in those folders from your own database | Fast; you encode knowledge of the model in the query; must be kept in sync with the model |
| **Index on write** | When the app writes a relationship, also update its own "visible to" index | Fast reads; duplicate source of truth; must handle group changes |
| **List direct shares only** | `GET /relation-tuples?subject_set...=User:asha` for a "Shared with me" view | Exactly what users expect from that screen; misses inherited access by design |

Ory's guide gives the same advice: the application usually "has some context to determine what tuples to query", and repeatedly calling the list API without narrowing should be avoided because it "can quickly degrade the service quality for all users".

## In the homelab

A homelab model is small and shallow (a handful of users, groups for "admins" and "family", a few tools), so the default depth of 5 is enough and width never matters. The rule that does matter is the one about `!`: if you add a "blocked" relation, put users in it directly, not groups.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users deep in nested groups are denied without errors | `max_read_depth` reached (default 5) |
| Some members of a very large group are denied, a different set after reloading data | `max_read_width` truncation at 99 subject sets, ordered by random shard ID |
| A blocked user is allowed | Depth or width limit reached inside a `!` branch |
| "Who has access" screens miss people | Expand ignores rewrites; List does not traverse |
| `400 batch exceeds max size of 10` | Batch larger than `limit.max_batch_check_size` |
| Check latency grows with model complexity | Each hop is a database query; role ladders and `traverse` chains consume depth and time ([[06 - Keto Modeling Cookbook]]) |

## Debugging

- **Count hops by hand** for a failing check: write the path from object to subject in text notation, counting each subject-set hop, `traverse` and `this.permits` call. If the count approaches `max_read_depth`, raise the limit or flatten the model.
- **Retry with a deeper instance** (a test Keto with `max_read_depth: 20` against a copy of the data). If the answer changes, you hit the limit.
- **Turn on `log.level: debug`** temporarily: the engine logs "reached max-depth, therefore this query will not be further expanded" and "too many results, truncating".
- **Use the 403 variant of check** (`/relation-tuples/check`) only where a status code is wanted; in code, prefer `/check/openapi` and read the `allowed` field.

## When to use which operation

| Need | Use |
|---|---|
| Enforce a decision | Check (or batch check for a known candidate list) |
| "Shared with me" view | List by subject |
| Audit who is in a group or on a stored relation | Expand (knowing it ignores rewrites and is depth-limited) |
| "Everything Asha can see" | Candidate filtering with batch check, or structure-scoped queries; not available as one call |
| Debug a single permission path | List, hop by hop |

## Key takeaways

- Check is the only operation that applies the OPL rules; Expand reads stored subject sets, and List reads stored rows.
- Every hop is a database query, and the walk stops at `max_read_depth` (default 5) and `max_read_width` (default 100, which in practice follows 99 subject sets).
- Hitting a limit returns a silent `{"allowed":false}` for that branch. Under `!` that silence becomes an allow, in strict mode too.
- There is no "list objects" in Keto v26.2.0; filter known candidates with batch check (10 per call) or scope queries by the model's structure.
- Measured cost on a laptop: about half a millisecond plus a fraction of a millisecond per hop; on a real network, about one round trip per hop.

## Common misconceptions

- **"A denied check means no path exists."** It can mean the path was longer than the limit or wider than 99 subject sets.
- **"Strict mode reports limit hits."** Not in v26.2.0; it denied (and, under negation, allowed) silently.
- **"`max-depth` on the request lets me go deeper."** It can only lower the global limit.
- **"List shows what a user can access."** Only what is stored directly.
- **"Raising `max_read_width` to 100 means 100 children are explored."** The code keeps one fewer.

## Self-check questions

1. Which read operation applies OPL rewrites, and which two do not?
2. In the demo, why was Asha denied on `Group:c3` with the default configuration?
3. Why did only 99 of 150 users in `Group:big` pass, and why would the set of failing users change if the data were reloaded?
4. Explain step by step why Mallory was allowed on `Doc:deep`.
5. What does a `leaf` whose subject is a subject set mean in an Expand tree?
6. How would you implement "list documents Asha can see" with Keto v26.2.0?

> [!success]- Answers
> 1. Check (and batch check) apply rewrites; Expand and List do not.
> 2. The path from `c3` to Asha is six hops and the default `max_read_depth` is 5; the branch ran out of depth and was reported as not a member.
> 3. `checkExpandSubject` keeps `results[:maxWidth-1]`, 99 of the 150 child subject sets, so users under the other 51 are never reached. Rows are ordered by a random `shard_id` assigned on write, so reloaded data gets different IDs and a different 51.
> 4. `view = viewers && !blocked`. `viewers` found her. `blocked` contains `Group:c1#members`, and she is eight hops down; the default depth ran out, the branch returned "unknown", which the checkgroup turned into "not a member". The negation inverted that into "member", so `!blocked` was true and the `&&` allowed.
> 5. The expansion stopped at that node because of the depth limit; it is not a user.
> 6. Get the candidate set from the application (search results, a folder listing, recent documents) and filter it with batch checks of up to 10 tuples; or list the user's direct groups and query documents shared with those groups; or maintain an index on write.

## Exercises

1. Add a fourth instance with `max_read_width: 200` and confirm that all 150 users are found.
2. Rewrite the `Doc` model so that `blocked` accepts only `User` subjects, rerun section 3, and explain why the fail-open case can no longer occur.
3. Measure section 7 against a PostgreSQL database in a container (see [[08 - Keto APIs, Deployment and Testing]]) and compare the per-hop cost.
4. Write a "filter 45 candidate documents" function that batches checks 10 at a time and runs at most five batches concurrently. Measure it.

## What changed in your mental model?

Before: a check answers yes or no, and a no means no path. After: a check is a bounded graph walk whose "no" can mean "gave up". Depth and width limits silently deny, and under negation silently allow. Expand and List are partial views for screens and audits; Check is the only source of truth, and "list everything" is a design problem, not an API call.

## Can you explain this to a teammate?

A teammate added `&& !this.related.blocked.includes(ctx.subject)` with a `blocked` relation full of nested groups and says "Keto handles the rest". Using section 3 of the demo, explain in two minutes how a blocked user gets in and what the model should look like instead.

## Red-team this design

> A company models its org chart in Keto: `Group:company` contains every department group, each department contains teams, teams contain sub-teams, and people sit at the bottom, up to seven levels deep. Documents are viewable by `Group:company#members`. A `terminated` relation on each document lists `Group:offboarded#members`, which contains one group per month of departures. Keto runs with default limits. The "Who can see this?" panel calls Expand on `viewers`.

What can go wrong?

> [!success]- Discussion
> - **Depth**: people seven levels down are silently denied with the default limit of 5; raise it above the real depth or flatten the hierarchy (for example, write people directly into a company-wide group as well).
> - **Width**: if `Group:company` or `Group:offboarded` has more than 99 subject sets, some members are never reached.
> - **Fail-open deny list**: `terminated` is a negation over nested, possibly wide groups; cut-off branches let terminated people back in. Put terminated users directly into the deny relation, or better, delete their relationships on offboarding.
> - **Expand panel** shows the stored tree only, depth-limited, and nothing derived from rewrites; it misinforms owners about who can see a document.

## Common interview and system-design question

*"How would you show a user all the documents they can access, given a Zanzibar-style permission service?"* A strong answer explains why the reverse question is expensive (a check walks from object to subject), then gives options: filter candidates the application already has with batch checks, scope by structure (groups to folders to documents), or maintain a denormalized index updated on relationship writes (Zanzibar's approach with Watch and Leopard). It names consistency risks of indexes and mentions pagination and permission re-checks on open. Strong candidates point out traversal limits and that a "not allowed" from a bounded walk may be a truncation.

## What to build next

Use these costs to shape models in [[06 - Keto Modeling Cookbook]], where the default depth turns out to be too small for a realistic hierarchy. [[09 - Integrating Keto into Apps and Gateways]] implements candidate filtering with batch checks in Go.

**Next:** [[06 - Keto Modeling Cookbook]]
