#iam-ory #ory-stack #keto

# Zanzibar in plain English

> [!abstract] What you will learn
> - What Google's Zanzibar is, what problem it solved, and why its 2019 paper shaped every modern relationship-based authorization system.
> - The paper's core ideas in plain words: relation tuples, usersets, namespace configurations with userset rewrites, and the Check, Read, Expand, Write and Watch APIs.
> - The "new enemy" problem and the zookie protocol that prevents it, step by step.
> - How Zanzibar stays fast: snapshot reads, caching, request deduplication, hedging and the Leopard index.
> - Exactly which of these ideas Ory Keto v26.2.0 implements, which it implements differently, and which it does not implement, tested against the paper's own example.
> - What that means for your design: consistency, caching and auditing are partly your job when you run Keto.

## The problem

Google had hundreds of products, each with its own sharing model: Drive folders, Calendar events, YouTube channels, Cloud projects. Every team had built its own access control, with its own bugs and its own idea of what "shared with my team" meant. Objects from one product were embedded in another (a Drive file in a Calendar invite), and search had to show only results the user may see, which can mean "tens to hundreds of checks" for one results page.

The paper lists Zanzibar's goals: correctness ("it must ensure consistency of access control decisions to respect user intentions"), flexibility, low latency, high availability ("in the absence of explicit authorizations, client services would be forced to deny their users access") and large scale (Pang et al., *Zanzibar: Google's Consistent, Global Authorization System*, [USENIX ATC 2019](https://www.usenix.org/conference/atc19/presentation/pang), §1). At the time of writing it stored "more than two trillion ACLs" (access control lists) and served "millions of authorization checks per second" (§1).

You do not have Google's scale. You have Google's problem in miniature: several services that must agree on who may see what, sharing that nests, and revocations that must take effect. That is why Keto, OpenFGA and SpiceDB all start from this paper.

## Relation tuples: one row per fact

Zanzibar stores access control as **relation tuples**, written in the paper's text notation (§2.1):

```text
<tuple>   ::= <object>'#'<relation>'@'<user>
<object>  ::= <namespace>':'<object id>
<user>    ::= <user id> | <userset>
<userset> ::= <object>'#'<relation>
```

Read `doc:readme#owner@10` as "user 10 is an owner of doc:readme". The paper's Table 1:

| Tuple | Meaning |
|---|---|
| `doc:readme#owner@10` | User 10 is an owner of doc:readme |
| `group:eng#member@11` | User 11 is a member of group:eng |
| `doc:readme#viewer@group:eng#member` | Members of group:eng are viewers of doc:readme |
| `doc:readme#parent@folder:A#...` | doc:readme is in folder:A |

The third row is the important idea. The subject is not a user but a **userset**, "all users who have relation `member` on `group:eng`". That one feature unifies groups and ACLs: "Groups are simply ACLs with membership semantics" (§2.1), and groups can contain groups. The fourth row is a relationship between two objects that grants nothing on its own; rules decide what it means.

The paper explains the design choice: "Defining our data model around tuples, instead of per-object ACLs, allows us to unify the concepts of ACLs and groups and to support efficient reads and incremental updates" (§2.1). Sharing one document is one row. Removing someone from a group is one row. No list is copied anywhere.

## Namespace configuration and userset rewrites

Tuples alone would force you to write "owners are editors" as an extra tuple per document. Instead, each **namespace** (an object type) has a configuration with **userset rewrite rules**, "object-agnostic relationships" between relations (§2.3.1). The paper's Figure 1, for documents:

```text
name: "doc"
relation { name: "owner" }
relation {
  name: "editor"
  userset_rewrite {
    union {
      child { _this {} }
      child { computed_userset { relation: "owner" } }
} } }
relation {
  name: "viewer"
  userset_rewrite {
    union {
      child { _this {} }
      child { computed_userset { relation: "editor" } }
      child { tuple_to_userset {
        tupleset { relation: "parent" }
        computed_userset {
          object: $TUPLE_USERSET_OBJECT # parent folder
          relation: "viewer"
} } }
} } }
```

Three building blocks appear as leaves of a rewrite (§2.3.1):

- **`_this`**: users from tuples stored directly for this object and relation.
- **`computed_userset`**: another relation on the same object ("editors include owners").
- **`tuple_to_userset`**: follow a relation to other objects and take a relation there ("look up the parent folder of the document and inherit its viewers").

Leaves combine with union, intersection and exclusion. Section 4.5 adds that `tuple_to_userset` let clients "represent object hierarchy with only one relation tuple per hop" and "change ACL inheritance rules without having to update large numbers of tuples".

## The API

The paper describes five operations (§2.4):

| Operation | Plain meaning | Follows rewrites? |
|---|---|---|
| **Read** | Return stored tuples matching a filter ("all members of group:eng") | No: "Read results only depend on contents of relation tuples and do not reflect userset rewrite rules" (§2.4.1) |
| **Write** | Add or remove tuples, optionally with optimistic concurrency through a per-object "lock" tuple (§2.4.2) | n/a |
| **Watch** | Stream tuple changes in timestamp order, for clients that build secondary indexes (§2.4.3) | n/a |
| **Check** | "Does user U have relation R to object O?" (§1, §2.4.4) | Yes |
| **Expand** | Return the effective userset as a tree; "Unlike the Read API, Expand follows indirect references expressed through userset rewrite rules" (§2.4.5) | Yes |

Check is the hot path: Check peaked at roughly 4.2 million queries per second, Read at 8.2 million, Expand at 760 thousand and Write at 25 thousand over a sample week in December 2018 (§4). Reads outnumber writes by two orders of magnitude, which shapes everything below.

## The new enemy problem and zookies

Authorization is only correct if it respects the order in which people did things. The paper's two examples (§2.2):

> **Example A: Neglecting ACL update order.** 1. Alice removes Bob from the ACL of a folder; 2. Alice then asks Charlie to move new documents to the folder, where document ACLs inherit from folder ACLs; 3. Bob should not be able to see the new documents, but may do so if the ACL check neglects the ordering between the two ACL changes.
>
> **Example B: Misapplying old ACL to new content.** 1. Alice removes Bob from the ACL of a document; 2. Alice then asks Charlie to add new contents to the document; 3. Bob should not be able to see the new contents, but may do so if the ACL check is evaluated with a stale ACL from before Bob's removal.

Bob is the "new enemy": someone who was removed, and who must not see anything created after the removal. In a globally replicated database, a check evaluated on a slightly stale replica can still contain Bob.

Zanzibar's fix has two parts:

1. **Ordered timestamps.** Tuples live in Spanner, whose TrueTime timestamps respect causal order, and each check is evaluated at one snapshot timestamp (§2.2).
2. **Zookies.** When content is about to be saved, the client sends a *content-change check*, evaluated at the latest snapshot. The response carries a **zookie**, "an opaque byte sequence encoding a globally meaningful timestamp" (§2.4). The client stores the zookie with that content version. Later checks for that content send the zookie, and Zanzibar evaluates them at a snapshot "at least as fresh" as it (§2.2).

```mermaid
sequenceDiagram
    participant A as Alice's client (Docs app)
    participant Z as Zanzibar
    participant S as Docs storage
    A->>Z: Write: remove Bob from doc ACL (time T1)
    A->>Z: content-change Check for Alice's edit
    Z-->>A: allowed, zookie(T2), T2 > T1
    A->>S: save new content together with zookie(T2)
    Note over A,S: later, Bob tries to read the new content
    A->>Z: Check Bob, with zookie(T2)
    Z-->>A: evaluated at a snapshot >= T2, so Bob's removal is visible: denied
```

The "at least as fresh" rule gives Zanzibar freedom: most checks can be answered from already replicated data, and timestamps can be rounded up so that many checks share cache entries (§2.2, §3.2.5). Zookies are opaque on purpose, "to discourage our clients from choosing arbitrary timestamps and to allow future extensions" (§2.4).

## How Zanzibar stays fast

- **Evaluate checks as Boolean expressions**, with all leaves in parallel and early cancellation: "When the outcome of one node determines the result of a subtree, evaluation of other nodes in the subtree is cancelled" (§3.2.3).
- **Distributed caches with snapshot timestamps in the keys**, plus a lock table so that concurrent identical requests run once (the "cache stampede" problem, §3.2.5).
- **Hedged requests** to storage and to Leopard, sent only when the first request is slow (§3.2.7).
- **Leopard**, a specialized index for deeply nested groups. It flattens group-to-group membership so that "is U a member of G" becomes one set intersection, `(MEMBER2GROUP(U) ∩ GROUP2GROUP(G)) ≠ ∅` (§3.2.4).
- **Performance isolation**: per-client CPU quotas and limits on outstanding requests (§3.2.6).

The result: Check Safe latency peaked at roughly 3, 11, 20 and 93 ms at the 50th, 95th, 99th and 99.9th percentiles, and availability stayed above 99.999% for three years (§4.2, §4.3).

## Keto against the paper

The demo below writes the paper's Table 1 into Ory Keto v26.2.0, expresses Figure 1 in the Ory Permission Language (OPL), and probes Check, Expand and the zookie protocol. The model, `namespaces.ts`:

```ts
// Figure 1 and Table 1 of the Zanzibar paper (USENIX ATC 2019), written in the Ory Permission Language.
import { Namespace, Context } from "@ory/keto-namespace-types"

class user implements Namespace {}

class group implements Namespace {
  related: {
    member: (user | SubjectSet<group, "member">)[]
  }
}

class folder implements Namespace {
  related: {
    viewers: (user | SubjectSet<group, "member">)[]
  }
  permits = {
    view: (ctx: Context): boolean => this.related.viewers.includes(ctx.subject),
  }
}

class doc implements Namespace {
  related: {
    owner: user[]
    editors: user[]
    viewers: (user | SubjectSet<group, "member">)[]
    parent: folder[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      this.related.editors.includes(ctx.subject) || this.related.owner.includes(ctx.subject),
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) ||
      this.permits.edit(ctx) ||
      this.related.parent.traverse((f) => f.permits.view(ctx)),
  }
}
```

The translation is mechanical once you see it. Zanzibar's relation with `_this` plus a rewrite becomes two names in OPL: a stored relation in `related` (`editors`) and a computed permission in `permits` (`edit`). `computed_userset` becomes `this.permits.edit(ctx)` or `this.related.owner.includes(ctx.subject)`. `tuple_to_userset` becomes `this.related.parent.traverse((f) => f.permits.view(ctx))`. The Keto source documents the same mapping in `docs/ory_permission_language_spec.md` ("Implementation notes").

The probe for zookies is a small Go program, `zookie/main.go`, that talks gRPC (Google's remote procedure call protocol) to Keto using the `github.com/ory/keto/proto` module at the v26.2.0 commit:

```go
// Probes Keto's Zanzibar-style consistency tokens ("snaptokens", the paper's zookies) over gRPC.
package main

import (
	"context"
	"fmt"
	"log"

	rts "github.com/ory/keto/proto/ory/keto/relation_tuples/v1alpha2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

func dial(addr string) *grpc.ClientConn {
	c, err := grpc.NewClient(addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatal(err)
	}
	return c
}

func main() {
	ctx := context.Background()
	write := rts.NewWriteServiceClient(dial("127.0.0.1:21412"))
	check := rts.NewCheckServiceClient(dial("127.0.0.1:21411"))

	bob := &rts.Subject{Ref: &rts.Subject_Set{Set: &rts.SubjectSet{Namespace: "user", Object: "bob"}}}
	tuple := &rts.RelationTuple{Namespace: "folder", Object: "A", Relation: "viewers", Subject: bob}
	ask := func(label string, req *rts.CheckRequest) {
		req.Tuple = &rts.RelationTuple{Namespace: "doc", Object: "readme", Relation: "view", Subject: bob}
		res, err := check.Check(ctx, req)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Printf("%-52s allowed=%-5v snaptoken=%q\n", label, res.Allowed, res.Snaptoken)
	}

	tx, err := write.TransactRelationTuples(ctx, &rts.TransactRelationTuplesRequest{
		RelationTupleDeltas: []*rts.RelationTupleDelta{{Action: rts.RelationTupleDelta_ACTION_INSERT, RelationTuple: tuple}},
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("%-52s snaptokens=%q\n", "1. Alice adds Bob to folder:A#viewers", tx.Snaptokens)
	ask("2. content-change check (latest=true)", &rts.CheckRequest{Latest: true})

	if _, err := write.TransactRelationTuples(ctx, &rts.TransactRelationTuplesRequest{
		RelationTupleDeltas: []*rts.RelationTupleDelta{{Action: rts.RelationTupleDelta_ACTION_DELETE, RelationTuple: tuple}},
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Println("3. Alice removes Bob from folder:A#viewers")
	ask("4. check immediately after, no snaptoken", &rts.CheckRequest{})
	ask("5. check with a made-up snaptoken", &rts.CheckRequest{Snaptoken: "zookie-from-the-future"})
}
```

`run.sh` starts `oryd/keto:v26.2.0` with an in-memory database, writes the tuples over REST, runs eight checks, two expands and the probe. Excerpts (the full script is in the demo folder; `put` wraps `curl -X PUT $W/admin/relation-tuples`, `u` prints a `user` subject set):

```bash
put 'doc:readme#viewers@group:eng#member' '{"namespace":"doc","object":"readme","relation":"viewers","subject_set":{"namespace":"group","object":"eng","relation":"member"}}'
# ...
    printf '%-24s %s\n' "doc:readme#$rel@$id" "$(curl -s -X POST $R/relation-tuples/check/openapi \
      -d "{\"namespace\":\"doc\",\"object\":\"readme\",\"relation\":\"$rel\",\"subject_set\":$(u $id)}")"
# ...
curl -s "$R/relation-tuples/expand?namespace=doc&object=readme&relation=view"; echo
```

Output (Ory Keto v26.2.0 container, Go 1.27.4, captured 2026-11-29; two consecutive runs were identical):

```text
Keto {"version":"v26.2.0"}
== Table 1 tuples (plus a viewer on folder:A)
201 doc:readme#owner@10
201 group:eng#member@11
201 doc:readme#viewers@group:eng#member
201 doc:readme#parent@folder:A
201 folder:A#viewers@12
== Check: does user U have relation R on doc:readme?
doc:readme#edit@10       {"allowed":true}
doc:readme#edit@11       {"allowed":false}
doc:readme#edit@12       {"allowed":false}
doc:readme#edit@13       {"allowed":false}
doc:readme#view@10       {"allowed":true}
doc:readme#view@11       {"allowed":true}
doc:readme#view@12       {"allowed":true}
doc:readme#view@13       {"allowed":false}
== Expand doc:readme#viewers (a stored relation)
union doc:readme#viewers
  union group:eng#member
    leaf user:11
== Expand doc:readme#view (a permission defined by rewrites)
{"code":404,"status":"Not Found","message":"no relation tuple found"}

== Zookies (snaptokens) over gRPC
1. Alice adds Bob to folder:A#viewers                snaptokens=["not yet implemented"]
2. content-change check (latest=true)                allowed=true  snaptoken="not yet implemented"
3. Alice removes Bob from folder:A#viewers
4. check immediately after, no snaptoken             allowed=false snaptoken="not yet implemented"
5. check with a made-up snaptoken                    allowed=false snaptoken="not yet implemented"
```

### Reading the output

- **Check behaves like the paper.** User 10 (owner) can edit and view through the "owners are editors are viewers" chain. User 11 can view through the userset `group:eng#member`. User 12 can view through `tuple_to_userset`: doc's parent folder:A has 12 as a viewer. User 13 has nothing.
- **Expand does not.** Expanding the stored relation `viewers` walks stored usersets (it found `group:eng#member` and inside it user 11) but shows neither owner 10 nor folder viewer 12. Expanding the permission `view` returns 404. The paper's Expand "follows indirect references expressed through userset rewrite rules"; Keto's does not. The reason is in the source: `buildTreeRecursive` in `internal/expand/engine.go` only queries stored tuples for each subject set and never consults the OPL rewrites.
- **Zookies are placeholders.** Every snaptoken is the literal string `"not yet implemented"`. The source sets it in `internal/relationtuple/transact_server.go` and `internal/check/handler.go`, and the protobuf definitions mark the fields "This field is not implemented yet and has no effect" (`proto/ory/keto/relation_tuples/v1alpha2/check_service.proto`). A made-up token is silently ignored.
- **Step 4 still denied Bob.** In this deployment there is one database and no cache, so a check right after a delete sees the delete. Keto's consistency is "whatever your database returns now", not a protocol.

## What Keto does and does not take from Zanzibar

| Zanzibar idea (paper section) | Keto v26.2.0 |
|---|---|
| Relation tuples and usersets (§2.1) | Yes. Tuples with a subject ID or a subject set ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) |
| Namespace configs with userset rewrites (§2.3) | Yes, written in OPL: `includes`, `traverse`, `permits`, `||`, `&&`, `!` ([[04 - The Ory Permission Language]]) |
| Check (§2.4.4) | Yes, plus batch check (up to 10 tuples by default) |
| Read (§2.4.1) | Yes, as "list relationships" with filters and pagination |
| Expand following rewrites (§2.4.5) | Partly. Expands stored subject sets only; permissions return 404 |
| Write with lock tuples (§2.4.2) | Insert and delete, single or transactional batches; no conditional writes |
| Watch (§2.4.3) | No. The gRPC services are Check, Expand, Read, Write, Namespaces, Version and the OPL syntax check (`proto/ory/keto/...`) |
| Zookies, snapshot reads, external consistency (§2.2) | No. Snaptokens are `"not yet implemented"` |
| Distributed cache, lock table, hedging (§3.2.5, §3.2.7) | No. The check engine queries the database for each step (`internal/check`, `internal/persistence/sql/traverser.go`) |
| Leopard index for deep groups (§3.2.4) | No. Deep nesting costs one query per hop, bounded by `limit.max_read_depth` (default 5) ([[05 - Check, Expand, List and Graph Traversal]]) |
| Spanner, global replication (§3.1) | No. One SQL database (PostgreSQL, MySQL, CockroachDB or SQLite) per deployment |

> [!danger] Production-critical: you own the "new enemy" problem
> Keto gives no consistency tokens. With a single database and no caches in front of Keto, a check after a committed delete sees the delete, as the demo shows. The moment you add a cache of check results (in your service, in a gateway, or in a CDN, a content delivery network, in front of authorized responses), or point Keto at a lagging read replica, a removed user can keep access for the cache lifetime. Keep check results uncached for anything that protects new content, or make cache entries short-lived and invalidate them on relationship deletes.

## In the homelab

The homelab has one CNPG (CloudNativePG operator) PostgreSQL cluster in one place, which is the setting where Keto's lack of zookies matters least: run Keto against the primary, not a read replica, and do not cache check results in the gateway. The capstone revisits this when Keto protects homelab tools ([[10 Capstone - Homelab Identity Platform/_landing]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| A removed user still sees new documents for a few seconds or minutes | A check-result cache or a read replica in front of Keto; Keto has no zookies to bound staleness |
| "Who has access?" screen shows fewer people than can actually open the document | Keto's Expand ignores OPL rewrites (owners, inherited viewers) |
| Expand on a permission returns 404 `no relation tuple found` | Expand works only on stored relations, not on `permits` |
| A client stores snaptokens and passes them back, expecting freshness | The field has no effect in v26.2.0 |
| Deep group nesting is slow or silently denied | No Leopard-style index; each hop is a query, cut off at `max_read_depth` |

## Debugging

- **Test the rewrite semantics with Check, not Expand.** Expand answers a different, narrower question in Keto.
- **For "access did not go away" reports**, list every layer that can remember a decision: application caches, gateway caches, CDN caching of authorized responses, database replicas. Keto itself remembers nothing between requests.
- **Read the paper's §2 with the OPL model side by side.** Every Keto permission maps onto `_this`, `computed_userset` or `tuple_to_userset`; if one does not, it is probably modelled wrong.

## When to use Zanzibar-style authorization

| Situation | Fit |
|---|---|
| Many services must agree on sharing and hierarchy | Strong fit: one relationship store, one Check API |
| Revocation must be visible within milliseconds, across regions, at very large scale | Needs zookie-like consistency; Keto v26.2.0 does not provide it (SpiceDB advertises per-request consistency, "consistency configured per-request", in its [README at v1.57.1](https://github.com/authzed/spicedb/blob/v1.57.1/README.md)) |
| Single region, one database, moderate scale | Keto fits; keep caches out of the check path |
| Decisions depend mostly on request attributes | Not a ReBAC problem; see [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]] |

## Key takeaways

- Zanzibar stores authorization as relation tuples; usersets make groups and ACLs the same thing and let groups nest.
- Namespace configurations derive permissions from tuples with three leaves (`_this`, `computed_userset`, `tuple_to_userset`) combined by union, intersection and exclusion. OPL is a TypeScript-shaped syntax for the same idea.
- The new enemy problem is about ordering: a removed user must not see content created after the removal. Zanzibar solves it with ordered timestamps and zookies.
- Keto v26.2.0 implements tuples, rewrites, Check and Read faithfully. Its Expand ignores rewrites, and its snaptokens are the string `"not yet implemented"`.
- Keto has no Watch API, no caches, no Leopard and no global replication. Consistency is your database's consistency, and any cache you add is yours to invalidate.

## Common misconceptions

- **"Keto is an open-source Zanzibar."** It implements Zanzibar's data model and Check semantics, not its consistency protocol, caches, Watch API or index.
- **"Expand shows everyone who has access."** In Keto it shows only stored subject sets for a stored relation.
- **"Passing a snaptoken makes my check fresh."** The field is accepted and ignored.
- **"Zookies are for performance."** They are for correctness (ordering); the performance gain is that most checks can use slightly stale data safely.
- **"The new enemy problem cannot happen with one database."** It can, as soon as anything between the client and the database caches decisions.

## Self-check questions

1. Write the tuple meaning "members of group:eng are viewers of doc:readme" and explain why the subject is a userset.
2. Which rewrite leaf expresses "inherit viewers from the parent folder", and how does OPL write it?
3. Describe the new enemy problem with Example B from the paper.
4. How does a zookie prevent it, and why is it opaque?
5. In the demo, why did user 12 have view but not appear in Expand?
6. What did Keto return as snaptokens, and what does that mean for a design that caches check results?

> [!success]- Answers
> 1. `doc:readme#viewer@group:eng#member`. The subject `group:eng#member` stands for every user with relation `member` on `group:eng`, so membership changes need no edits to the document's tuples.
> 2. `tuple_to_userset` with tupleset relation `parent` and computed relation `viewer`. In OPL: `this.related.parent.traverse((f) => f.permits.view(ctx))`.
> 3. Alice removes Bob from a document's ACL, then has Charlie add new content. If Bob's later check is evaluated on a stale ACL from before his removal, he sees content created after he was removed.
> 4. The content-change check returns a zookie encoding a timestamp later than the ACL change; the client stores it with the content and sends it with later checks, which are evaluated at a snapshot at least that fresh, so the removal is visible. It is opaque so clients cannot pick arbitrary timestamps and so Google can change its contents.
> 5. User 12's access comes from the rewrite `parent.traverse(...)`, and Keto's Expand follows only stored subject sets, not rewrites.
> 6. The literal string `"not yet implemented"`. There is no consistency token, so any cache of check results can serve decisions from before a revocation; cache entries must be short-lived or invalidated on deletes, or avoided for sensitive paths.

## Exercises

1. Add a `commenter` relation to the demo model with "editors are commenters, viewers are not", following Figure 1's style, and verify it with checks for users 10 to 13.
2. Model the paper's Example A in the demo (folder ACL change, then a document moved into the folder) and confirm with checks that Bob loses access in the right order.
3. Put a five-second in-memory cache in front of the check call in your own client and reproduce the new enemy problem against Keto. Then remove the cache entry on delete and show the problem goes away.
4. Read §3.2.4 on Leopard and estimate how many database queries Keto needs for a check through eight levels of nested groups.

## What changed in your mental model?

Before: Zanzibar is "Google's permission database" and Keto is its open-source twin. After: Zanzibar is a data model (tuples and usersets), a rule language (rewrites), an API (Check, Read, Expand, Write, Watch) and a consistency protocol (zookies) on top of a globally ordered database. Keto takes the first three, with a narrower Expand, and leaves consistency to your single database and to you.

## Can you explain this to a teammate?

A teammate wants to cache Keto check results in Redis for five minutes "because Zanzibar caches too". Explain in two minutes why Zanzibar's caches are safe (snapshot timestamps in cache keys, zookies), why the same cache in front of Keto v26.2.0 reintroduces the new enemy problem, and what you would do instead.

## Red-team this design

> A document platform runs Keto against a PostgreSQL read replica "to keep load off the primary". The API caches every allowed check for ten minutes, keyed by user and document. The "Shared with" dialog lists users by calling Expand on `Doc:<id>#view`. When a user is removed from a team, the app deletes the membership tuple and shows "access removed" immediately.

What can go wrong?

> [!success]- Discussion
> - **Read replica lag**: checks can run against data from before a delete; Keto has no zookie to demand a fresher snapshot. Point Keto at the primary or accept and document the lag.
> - **Ten-minute allow cache**: a removed user keeps access to existing and new documents for up to ten minutes, the new enemy problem exactly. Do not cache allows on sensitive paths, or invalidate on deletes.
> - **Expand on a permission** returns 404 in Keto, and on stored relations it omits access derived from rewrites, so the dialog under-reports who has access. Build the dialog from List queries per relation plus your knowledge of the model.
> - **"Access removed" is shown before it is true** everywhere; the UI makes a promise the architecture does not keep.

## Common interview and system-design question

*"How does Google's Zanzibar keep authorization consistent, and what would you do without it?"* A strong answer explains tuples and usersets, the new enemy problem with a concrete example, and zookies with "at least as fresh" semantics on an externally consistent database. It then explains what changes on a single database without zookies: correctness depends on not caching decisions (or invalidating on deletes) and on reading from the primary. Strong candidates mention that Check, not Expand, is the source of truth, and that consistency must cover every cache layer.

## What to build next

Read [[03 - Namespaces, Relations, Tuples and Subject Sets]] to see how Keto stores tuples, then [[05 - Check, Expand, List and Graph Traversal]] for the cost of each operation. The comparison in [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]] shows which other Zanzibar-inspired systems implement consistency tokens.

**Next:** [[03 - Namespaces, Relations, Tuples and Subject Sets]]
