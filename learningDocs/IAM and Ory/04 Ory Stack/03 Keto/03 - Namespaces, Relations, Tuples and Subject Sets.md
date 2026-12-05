#iam-ory #ory-stack #keto

# Namespaces, relations, tuples and subject sets

> [!abstract] What you will learn
> - Keto's data model: namespaces, objects, relations, subject IDs and subject sets, and how they map to Zanzibar's tuples.
> - The text notation, the JSON form, and how the Keto command-line interface (CLI) converts between them.
> - What Keto actually stores in its database: two tables, deterministic UUIDs (universally unique identifiers), and a string table that never shrinks.
> - The difference between a bare subject ID and a `User:asha` subject set, and why mixing them silently denies access.
> - What the write API validates and what it accepts without complaint, verified against Keto v26.2.0: unknown relations, undeclared subject types, duplicates, and a tuple that breaks checks for a whole object.
> - Rules for choosing object IDs, subject forms and namespaces that keep the data model safe.

## The problem

A relationship store is only as good as the facts in it. Keto computes permissions by walking relationships ([[02 - Zanzibar in Plain English]]); if your application writes `asha` in one place and `User:asha` in another, or stores email addresses as object IDs, or writes a relationship the model does not know about, the graph is wrong and every check built on it is wrong too. Most Keto bugs in practice are data bugs, not rule bugs, and the write API accepts more than you might expect.

## The vocabulary

| Term | Meaning | Example |
|---|---|---|
| **Namespace** | A type of object. One Ory Permission Language (OPL) `class` per namespace | `Doc`, `Folder`, `Team`, `User` |
| **Object** | An instance inside a namespace, identified by a string | `q3-plan` in `Doc` |
| **Relation** | A named relationship declared in the namespace's `related` block (stored) or `permits` block (computed) | `viewers`, `parents`, `view` |
| **Subject ID** | A bare string with no namespace | `asha` |
| **Subject set** | "All subjects that have relation R on object O in namespace N", written `N:O#R` | `Team:finance#members` |
| **Subject set with empty relation** | A reference to one object itself, written `N:O` | `User:asha`, `Folder:finance` |
| **Relationship (relation tuple)** | One stored fact: object, relation, subject | `Doc:q3-plan#viewers@User:ravi` |

Ory's documentation calls tuples "relationships" in newer pages; the API paths still say `relation-tuples`. They are the same thing.

The text notation is Zanzibar's: `namespace:object#relation@subject`. Read it right to left as a sentence: "subject is in relation of namespace:object". `Folder:finance#viewers@Team:finance#members` reads "members of Team:finance are viewers of Folder:finance".

```mermaid
flowchart LR
    asha["User:asha"] -->|"members"| team["Team:finance"]
    mallory["User:mallory"] -->|"members"| team
    team -->|"Team:finance#members are viewers"| folder["Folder:finance"]
    folder -->|"parents"| doc["Doc:q3-plan"]
    ravi["User:ravi"] -->|"viewers"| doc
    bare["subject ID asha"] -->|"viewers"| doc
```

## Subject IDs versus subject sets

Keto accepts two kinds of subject:

- **`subject_id`**: an opaque string. It belongs to no namespace and the model cannot type-check it.
- **`subject_set`**: `{namespace, object, relation}`. With a relation (`Team:finance#members`) it is a group of subjects; with an empty relation (`User:asha`) it points at one object.

They are different subjects. A relationship written to `asha` does not match a check for `User:asha`, and the reverse. Pick one form for users and use it everywhere. Prefer `User:<id>` subject sets: OPL can declare and type-check them (`viewers: User[]`), and Ory's strict-mode guide recommends migrating away from subject IDs ([Ory docs: Strict mode](https://www.ory.com/docs/keto/guides/strict-mode), read 2026-11-29).

> [!question] Verify against current documentation
> That guide says strict mode "returns an explicit error at check time" for subject IDs. That describes Ory Network. In open-source Keto v26.2.0 with `experimental_strict_mode: true`, a test check with a bare subject ID against a declared relation returned `{"allowed":true}` and no error (tested 2026-11-29 with a binary built from the v26.2.0 tag).

## Seeing it: what Keto accepts and what it stores

The demo runs `oryd/keto:v26.2.0` with a SQLite file database so that the tables can be inspected afterwards. The model, `namespaces.ts`:

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Team implements Namespace {
  related: {
    members: User[]
  }
}

class Folder implements Namespace {
  related: {
    viewers: (User | SubjectSet<Team, "members">)[]
  }
}

class Doc implements Namespace {
  related: {
    parents: Folder[]
    viewers: (User | SubjectSet<Team, "members">)[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) ||
      this.related.parents.traverse((f) => f.related.viewers.includes(ctx.subject)),
  }
}
```

The relationships, `tuples.txt`, in text notation. The last line deliberately uses a bare subject ID:

```text
// object#relation@subject, one relationship per line
Team:finance#members@User:asha
Team:finance#members@User:mallory
Folder:finance#viewers@Team:finance#members
Doc:q3-plan#parents@Folder:finance
Doc:q3-plan#viewers@User:ravi
Doc:q3-plan#viewers@asha
```

`keto.yml` (the database is a SQLite file inside the container, copied out with `docker cp` for inspection):

```yaml
dsn: sqlite:///tmp/keto.db?_fk=true
serve:
  read: {host: 127.0.0.1, port: 21421}
  write: {host: 127.0.0.1, port: 21422}
  metrics: {host: 127.0.0.1, port: 21423}
  opl: {host: 127.0.0.1, port: 21424}
namespaces:
  location: file:///config/namespaces.ts
log:
  level: warn
```

The key steps of `run.sh` (the full script, and `inspect_db.py`, which prints the two tables, are in the demo folder):

```bash
$DOCKER run -d --name $NAME --network host -e SQA_OPT_OUT=true -v "$PWD:/config:ro" --entrypoint sh \
  docker.io/oryd/keto:v26.2.0 -c 'keto migrate up -y -c /config/keto.yml >/dev/null && exec keto serve -c /config/keto.yml' >/dev/null
keto() { $DOCKER exec -i $NAME keto "$@"; }
remote="--read-remote 127.0.0.1:21421 --write-remote 127.0.0.1:21422 --insecure-disable-transport-security"

keto relation-tuple parse -f /config/tuples.txt
keto relation-tuple parse -f /config/tuples.txt --format json | keto relation-tuple create -f - $remote -q
curl -s "$R/relation-tuples?namespace=Doc&object=q3-plan" | python3 -I -m json.tool --compact
curl -s "$R/relation-tuples?subject_set.namespace=Team&subject_set.object=finance&subject_set.relation=members" | python3 -I -m json.tool --compact
# ... section 4 runs this for each subject:
  printf '%-14s view Doc:q3-plan -> %s\n' "$s" "$(keto check $s view Doc:q3-plan $remote)"
# ... section 7: one PUT per questionable write (put wraps curl -X PUT $W/admin/relation-tuples), for example
put "relation 'owners' not in the model"         '{"namespace":"Doc","object":"q3-plan","relation":"owners","subject_set":{"namespace":"User","object":"asha","relation":""}}'
```

Output (Ory Keto v26.2.0 container, SQLite, Python 3.13, captured 2026-11-29; a second run was identical except for the UUIDs and shard IDs, which are random per database):

```text
== 1. Text notation, parsed by the Keto CLI
NAMESPACE	OBJECT	RELATION NAME	SUBJECT			
Team		finance	members		User:asha		
Team		finance	members		User:mallory		
Folder		finance	viewers		Team:finance#members	
Doc		q3-plan	parents		Folder:finance		
Doc		q3-plan	viewers		User:ravi		
Doc		q3-plan	viewers		asha			
Team:finance#members@User:asha
Team:finance#members@User:mallory
Folder:finance#viewers@Team:finance#members
Doc:q3-plan#parents@Folder:finance
Doc:q3-plan#viewers@User:ravi
Doc:q3-plan#viewers@asha

== 2. List (no graph traversal): every relationship whose object is Doc:q3-plan
{"relation_tuples":[{"namespace":"Doc","object":"q3-plan","relation":"parents","subject_set":{"namespace":"Folder","object":"finance","relation":""}},{"namespace":"Doc","object":"q3-plan","relation":"viewers","subject_set":{"namespace":"User","object":"ravi","relation":""}},{"namespace":"Doc","object":"q3-plan","relation":"viewers","subject_id":"asha"}],"next_page_token":""}
== 3. List by subject: what is Team:finance#members directly related to?
{"relation_tuples":[{"namespace":"Folder","object":"finance","relation":"viewers","subject_set":{"namespace":"Team","object":"finance","relation":"members"}}],"next_page_token":""}
== 4. Check (graph traversal) with the CLI
User:asha      view Doc:q3-plan -> Allowed
User:mallory   view Doc:q3-plan -> Allowed
User:ravi      view Doc:q3-plan -> Allowed
asha           view Doc:q3-plan -> Allowed
User:evil      view Doc:q3-plan -> Denied
== 5. The same check with a bare subject ID versus a User subject set (REST)
{"allowed":false}
  <- subject_id mallory
{"allowed":true}
  <- subject_set User:mallory
== 6. What Keto stores
keto_relation_tuples: 6 rows
  shard_id namespaceobject     relation subject_id subject_set_namespace, _object, _relation
  f787d37a Doc      e8c86a50.. parents  NULL       Folder be4e319a.. ''
  c81cc5af Doc      e8c86a50.. viewers  NULL       User 9f1c3d83.. ''
  3891e603 Doc      e8c86a50.. viewers  3ac7d1fb.. NULL
  8d68b129 Folder   be4e319a.. viewers  NULL       Team be4e319a.. 'members'
  c788e0eb Team     be4e319a.. members  NULL       User 3ac7d1fb.. ''
  09c3a438 Team     be4e319a.. members  NULL       User 7999ce15.. ''
keto_uuid_mappings: 5 rows
  3ac7d1fb-1eb5-5955-8aa8-8cf5ed6e104e  ->  asha
  be4e319a-11ec-5237-9595-58871d3c9882  ->  finance
  7999ce15-1a7f-5a44-af2d-f9710425b10d  ->  mallory
  e8c86a50-ad87-5854-9e94-58f5f53da6cd  ->  q3-plan
  9f1c3d83-cdf3-5e51-a81f-f84131c2eeba  ->  ravi
== 7. What the write API accepts without complaint (non-strict and strict alike)
unknown namespace Nope                         -> 404
relation 'owners' not in the model             -> 201
subject type Doc not declared for members      -> 201
the same relationship a second time            -> 201
subject_id AND subject_set in one request      -> 201
Doc:q3-plan#viewers now lists:
  {'namespace': 'User', 'object': 'ravi', 'relation': ''}
  {'namespace': 'User', 'object': 'ravi', 'relation': ''}
  asha
Doc:memo#viewers now lists:
  {'subject_id': 'x'}
== 8. A subject set pointing at a relation that does not exist (checking Folder:finance#viewers@User:ravi)
before: {"allowed":false}
 [200]
Folder:finance#viewers@Team:finance#leads      -> 201
after:  {"error":{"code":400,"status":"Bad Request","reason":"relation \"leads\" does not exist","message":"The request was malformed or contained invalid parameters"}}
 [400]
== 9. Delete Doc:q3-plan's relationships, then look at the tables again
204
keto_relation_tuples: 6 rows
keto_uuid_mappings: 7 rows
  e8c86a50-ad87-5854-9e94-58f5f53da6cd  ->  q3-plan
```

### Reading the output

**Sections 1 to 3: notation and List.** The CLI parses text notation into the JSON the API uses (the second block is `relation-tuple create` echoing what it wrote; `-q` did not silence it). List returns stored rows that match a filter, by object or by subject. It does no traversal: asking about `Team:finance#members` returns only the one direct relationship, not the document reachable through the folder.

**Section 4: Check traverses.** Asha and Mallory reach `Doc:q3-plan` through `Team:finance#members`, the folder, and `parents`. Ravi is a direct viewer. The bare `asha` is allowed only because of the bare `Doc:q3-plan#viewers@asha` row.

**Section 5: the trap.** Checking `subject_id: "mallory"` returns false even though Mallory can view the document: her membership is stored as `User:mallory`, a different subject. The same mismatch in the other direction is equally silent. Nothing in the response says "you used the wrong form".

**Section 6: the tables.** Keto stores two tables (the full schema, from the migrations under `internal/persistence/sql/migrations/sql/`, has `networks` and `schema_migration` too):

- `keto_relation_tuples`: namespace and relation as plain strings; object and subject as UUIDs; a random `shard_id` as part of the primary key; and a `commit_time`. A database `CHECK` constraint forces exactly one of `subject_id` or the three `subject_set_*` columns.
- `keto_uuid_mappings`: UUID to original string. The UUIDs are version 5, derived from the string and the network ID (`uuid.NewV5(p.NetworkID(ctx), ...)` in `internal/persistence/sql/uuid_mapping.go`). That is why `Team:finance` and `Folder:finance` share one UUID (same string), and why UUIDs differ between two databases (different network IDs).

**Section 7: weak write validation.** Only the namespace is checked. A relation that the model does not declare (`owners`), a subject type the model does not allow (`Doc` as a team member), an exact duplicate (now listed twice) and a request carrying both `subject_id` and `subject_set` (the subject set was silently dropped) all return `201 Created`. The primary key is `(shard_id, nid)` with a random shard, so nothing stops duplicates; a later delete by query removes all copies. A separate test with `experimental_strict_mode: true` accepted the same writes; strict mode changes how checks *read* the graph, not what writes accept ([[04 - The Ory Permission Language]]).

**Section 8: one bad row breaks a whole object.** Before the bad write, "can Ravi view Folder:finance?" was a clean `false`. After writing a subject set that points at `Team:finance#leads`, a relation the model does not declare, the same check fails with `400 relation "leads" does not exist`. Every check on `Folder:finance#viewers` that has to expand subject sets now errors, for every user who is not found earlier in the walk. One careless or malicious write is a denial of service for that object. (Asha's check would still succeed, because the traversal finds her through `Team:finance#members` and stops before reaching the bad row.)

**Section 9: deletes do not forget strings.** Deleting every relationship of `Doc:q3-plan` removed its rows, but its entry in `keto_uuid_mappings` stayed, and the mapping table grew to seven rows. Nothing in v26.2.0 garbage-collects it.

> [!danger] Production-critical: never use personal data as object or subject IDs
> Every string you write is kept in `keto_uuid_mappings` in clear text, even after the relationships are deleted. If you use email addresses or names as IDs, a user's erasure request under the Digital Personal Data Protection Act, 2023 or the EU General Data Protection Regulation (GDPR) is not satisfied by deleting their relationships. Use opaque identifiers: Kratos identity UUIDs for users, database primary keys or random IDs for objects.

> [!warning] Trap: the write API is your validation layer's responsibility
> Keto v26.2.0 checks only that the namespace exists. Validate relation names and subject types in the code that writes relationships (or generate writes from a typed helper), and run the model tests in [[06 - Keto Modeling Cookbook]] after migrations.

## How it looks in Ory

- **REST** write API (default port 4467): `PUT /admin/relation-tuples` creates one relationship; `PATCH /admin/relation-tuples` applies a list of `insert` and `delete` actions in one transaction; `DELETE /admin/relation-tuples?...` deletes everything matching a query (routes in `internal/relationtuple/handler.go`).
- **REST** read API (default port 4466): `GET /relation-tuples?namespace=&object=&relation=&subject_id=` or `subject_set.namespace=&subject_set.object=&subject_set.relation=`, paginated with `page_size` (default 100, maximum 500 in `oryx/pagination/keysetpagination_v2/paginator.go`) and `page_token`.
- **gRPC** (Google's remote procedure call protocol) on the same ports: `WriteService.TransactRelationTuples`, `ReadService.ListRelationTuples`. The Keto CLI uses gRPC ([[08 - Keto APIs, Deployment and Testing]]).
- **Deletes are broad.** `DELETE /admin/relation-tuples?namespace=Group` deletes every relationship in the namespace; only a request with no namespace at all is refused (`400 query parameters must specify at least one of the following: namespace`, tested 2026-11-29).

## Modeling rules that keep the data clean

1. **One subject form for people**: `User:<kratos identity id>`, everywhere, including checks.
2. **Opaque IDs** for objects and subjects. No emails, names or anything you would need to erase.
3. **Object references use empty-relation subject sets**: `Doc:q3-plan#parents@Folder:finance`.
4. **Groups use subject sets with a relation**: `Folder:finance#viewers@Team:finance#members`, never a copy of each member.
5. **Write relationships only from server code** that validates relation names and subject types against the model.
6. **Deletes always include object and relation**, and code review treats any namespace-only delete as a production change.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Check returns false for a user who clearly has access | Relationship stored as `User:asha`, check sent with `subject_id: "asha"`, or the reverse |
| Check on one object suddenly returns 400 `relation "..." does not exist` | A subject set pointing at an undeclared relation was written for that object |
| List shows the same relationship twice | Duplicate writes; Keto does not deduplicate |
| A relationship "disappears" from a request | Both `subject_id` and `subject_set` were sent; the subject set was dropped |
| Erased user's email still in the database | Strings stay in `keto_uuid_mappings` after deletes |
| A whole namespace emptied | `DELETE /admin/relation-tuples?namespace=...` with no object or relation |

## Debugging

- **List before you check.** `GET /relation-tuples?namespace=Doc&object=q3-plan` shows exactly what is stored, including the subject form.
- **Translate every reported problem into text notation** (`Doc:q3-plan#viewers@User:ravi`) and walk the graph by hand with List queries, one hop at a time.
- **For 400 errors on checks**, list the object's relationships and look for subject sets whose relation is not in the model.
- **Inspect the database read-only** when in doubt: `keto_relation_tuples` joined to `keto_uuid_mappings` on the UUID columns gives you readable rows.

## When to use which subject form

| Need | Use |
|---|---|
| A specific user | `User:<id>` subject set with an empty relation |
| Everyone in a group, now and in future | `Team:<id>#members` subject set |
| One object pointing at its parent | `Folder:<id>` subject set with an empty relation, in a relation such as `parents` |
| A machine client or API key with no namespace in your model | Add a namespace for it (`Service:<id>`) rather than a bare subject ID |
| Legacy data with bare subject IDs | Migrate to subject sets; until then, check with the same form you wrote |

## Key takeaways

- A relationship is `namespace:object#relation@subject`; a subject is either a bare ID or a subject set, and the two never match each other.
- Subject sets with a relation are groups; with an empty relation they reference one object.
- Keto stores namespace and relation as strings and objects and subjects as UUIDv5 values mapped back to strings in `keto_uuid_mappings`, which is never cleaned up.
- The v26.2.0 write API validates only the namespace: undeclared relations, wrong subject types, duplicates and ambiguous subjects are all accepted.
- One subject set pointing at an undeclared relation makes checks on that object fail with 400.
- Use opaque IDs, one subject form, and server-side validation of every write.

## Common misconceptions

- **"`asha` and `User:asha` are the same user."** They are different subjects; mixing them silently denies.
- **"Keto rejects relationships that the model does not declare."** It accepts them; at best they are ignored, at worst they break checks.
- **"Deleting a user's relationships removes them from Keto."** Their ID string remains in the mapping table.
- **"List answers who has access."** List returns stored rows only; access via groups and parents needs Check (or careful traversal).
- **"Writing the same relationship twice is idempotent."** It creates two rows.

## Self-check questions

1. Read `Folder:finance#viewers@Team:finance#members` aloud as a sentence.
2. Why did `subject_id: "mallory"` return false while `User:mallory` returned true?
3. Which two tables hold Keto's data, and why do `Team:finance` and `Folder:finance` share a UUID?
4. Name four writes that Keto v26.2.0 accepted in the demo even though the model does not allow them.
5. How can a single relationship cause checks on an object to return 400?
6. Why are emails a bad choice for object or subject IDs in Keto?

> [!success]- Answers
> 1. "Members of Team:finance are viewers of Folder:finance."
> 2. Her relationships are stored with the subject set `User:mallory`; a bare subject ID is a different subject, so no path exists from `mallory`.
> 3. `keto_relation_tuples` (with UUIDs for objects and subjects) and `keto_uuid_mappings` (UUID to string). The UUIDs are UUIDv5 of the string under the network ID, so the same string `finance` gives the same UUID whatever the namespace.
> 4. A relation not in the model (`Doc#owners`), a subject type not declared (`Doc` as a team member), an exact duplicate, and a request with both `subject_id` and `subject_set`.
> 5. If it is a subject set pointing at an undeclared relation (`Team:finance#leads`), any check that has to expand it fails with `relation "leads" does not exist`.
> 6. Strings stay in `keto_uuid_mappings` in clear text forever, so personal data survives deletion, and emails change while identifiers should not.

## Exercises

1. Rewrite `tuples.txt` so every user subject is a `User:` subject set, rerun, and confirm that the bare-ID check now behaves consistently.
2. Write a small validator in Python that reads the OPL relation names per namespace and rejects relationship JSON with an undeclared relation or subject type before it reaches Keto.
3. Reproduce section 8, then repair the object by deleting the bad relationship with a precise `DELETE` query. Confirm the check returns to a clean false.
4. Write a read-only SQL query against a Keto database that prints all relationships in text notation by joining the mapping table.

## What changed in your mental model?

Before: Keto stores whatever the model allows and rejects the rest. After: Keto stores almost whatever you send, as strings turned into UUIDs, and the model only shapes how checks read the graph. Subject forms must match exactly, bad rows can break checks, and identifiers live forever in the mapping table. The data model's integrity is the writer's job.

## Can you explain this to a teammate?

A teammate's check returns false for a user who "is definitely in the team". Walk them through, in two minutes, how to find the cause with List queries and text notation, and name the two subject-form mistakes that produce exactly this symptom.

## Red-team this design

> The app writes relationships straight from the browser's requests through a thin proxy to Keto's write API, using whatever relation name the frontend sends. Users are identified by email address. Shares are written as `subject_id` with the email; group memberships as `User:<email>`. Offboarding deletes `?namespace=Team&subject_id=<email>`.

What can go wrong?

> [!success]- Discussion
> - **Client-controlled writes**: any user can write any relationship, including `owners` on someone else's document, or a subject set pointing at an undeclared relation to break checks on an object. Writes must come from server code that authorizes the change.
> - **Emails as IDs**: personal data remains in `keto_uuid_mappings` after deletion, and email changes break every relationship.
> - **Mixed subject forms**: shares use bare IDs, memberships use `User:` sets, so checks with one form miss relationships in the other.
> - **Offboarding by subject ID** misses all `User:<email>` memberships, so the person keeps access through groups.

## Common interview and system-design question

*"How would you represent users, groups and folder inheritance in a Zanzibar-style store?"* A strong answer writes concrete tuples: users as `User:<id>`, groups as `Team:<id>#members` subject sets, parent links as `Doc:<id>#parents@Folder:<id>`, and explains that inheritance is computed by rules, not copied. It covers identifiers (opaque, stable, no personal data), deduplication and validation on write, and how deletes cascade (or do not) when objects are removed. Strong candidates mention that the data model's integrity is enforced in the writing service.

## What to build next

Read [[04 - The Ory Permission Language]] to see how rules read this data, then [[05 - Check, Expand, List and Graph Traversal]] for what each read costs. [[Lab 10 - Multi-Tenant Authorization in Keto]] uses these rules for a tenant-aware model.

**Next:** [[04 - The Ory Permission Language]]
