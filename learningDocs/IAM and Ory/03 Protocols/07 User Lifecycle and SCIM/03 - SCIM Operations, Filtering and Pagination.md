#iam-ory #protocols #polis

# SCIM operations, filtering and pagination

> [!abstract] What you will learn
> - Every operation a provisioning client uses: create, read, replace (`PUT`), patch (`PATCH`), delete, and bulk, with the exact RFC 7644 rules for each.
> - SCIM's filter language: attribute operators, logical operators, grouping, complex attribute filters such as `emails[type eq "work"]`, and the case-sensitivity rules that decide what matches.
> - Pagination with `startIndex` and `count`, why it is not stateful, and the cursor-based pagination RFC 9865 added in 2025.
> - `PATCH` paths with value filters, atomicity, and the `primary` flag; why `PUT` silently deletes what you leave out.
> - Concurrency with ETags (`If-Match`, 412) and the SCIM error format with its `scimType` keywords.
> - A captured run of all of it against the Python SCIM server from the previous chapter, and what Ory Polis's SCIM endpoint does with the same requests.

## The problem

Knowing the resource model ([[02 - SCIM Resources, Schemas and Endpoints]]) is half the job. The other half is how a directory actually changes those resources over months: it creates users in bulk on the first sync, looks them up by its own ID, changes one attribute when someone moves, flips `active` when someone is suspended, adds and removes group members one at a time, and occasionally deletes. Every one of those operations has rules about what happens to the attributes you did not mention, what to do when two writers collide, and how to report errors. Get them wrong and the symptoms are quiet: a `PUT` that erased a user's manager, a membership change that never applied, a filter that missed a user because of letter case.

## Operations at a glance

| Operation | Request | Success | RFC 7644 |
|---|---|---|---|
| Create | `POST /Users` | `201 Created`, `Location`, full resource | §3.3 |
| Read one | `GET /Users/{id}` | `200`, or `304` with `If-None-Match` | §3.4.1, §3.14 |
| Query | `GET /Users?filter=...` or `POST /Users/.search` | `200` with a `ListResponse` | §3.4.2, §3.4.3 |
| Replace | `PUT /Users/{id}` | `200`, full resource | §3.5.1 |
| Patch | `PATCH /Users/{id}` with `PatchOp` | `200` with the resource, or `204` | §3.5.2 |
| Delete | `DELETE /Users/{id}` | `204 No Content` | §3.6 |
| Bulk | `POST /Bulk` with `BulkRequest` | `200` with per-operation results | §3.7 |

## Querying

### Filters

Filtering is optional for a server, advertised in `ServiceProviderConfig`. A filter is a set of expressions of the form `attribute operator value`, combined with `and`, `or`, `not` and parentheses ([RFC 7644 §3.4.2.2](https://www.rfc-editor.org/rfc/rfc7644#section-3.4.2.2)).

| Operators | Meaning |
|---|---|
| `eq`, `ne` | Equal, not equal |
| `co`, `sw`, `ew` | Contains, starts with, ends with |
| `pr` | Present: "a non-empty or non-null value" |
| `gt`, `ge`, `lt`, `le` | Ordering; "Boolean and Binary attributes SHALL cause a failed response (HTTP status code 400) with "scimType" of "invalidFilter"" |
| `and`, `or`, `not ( )` | Logic; "not" binds tighter than "and", which binds tighter than "or" |
| `attr[ ... ]` | Complex attribute filter: the inner expression must match within one value of a multi-valued attribute |

Rules worth memorising from the same section:

- Attribute names and operators are case-insensitive; "`filter=userName Eq "john"`" and "`filter=Username eq "john"`" are the same.
- String comparison follows the attribute's `caseExact`: `userName` matches regardless of case, `externalId` does not.
- On a multi-valued attribute, "the filter matches if any of the values of the specified attribute match".
- Values are JSON literals: strings in double quotes, `true`, `false`, `null`, numbers.
- An unknown operator must get "an HTTP 400 error with a "scimType" error of "invalidFilter"", with the RFC's own example message "The operator 'regex' is not supported."

### Sorting and pagination

`sortBy` and `sortOrder` (`ascending` by default) are optional ([RFC 7644 §3.4.2.3](https://www.rfc-editor.org/rfc/rfc7644#section-3.4.2.3)). Index pagination uses `startIndex` (1-based, default 1) and `count`; the response carries `totalResults`, `itemsPerPage` and `startIndex` in a `ListResponse` ([RFC 7644 §3.4.2.4](https://www.rfc-editor.org/rfc/rfc7644#section-3.4.2.4)). A `count` of 0 returns only `totalResults`. The RFC warns that "Because pagination is not stateful, clients MUST be prepared to handle inconsistent results": if a user is created between page 1 and page 2, a page boundary shifts, and a client can skip or repeat a user.

RFC 9865 (October 2025) adds cursor-based pagination for servers built on databases or APIs that already page by cursor ([RFC 9865 §2](https://www.rfc-editor.org/rfc/rfc9865#section-2)). The client sends `cursor` (empty for the first page) and `count`; the server returns an opaque `nextCursor` on every page except the last, and optionally `previousCursor`. The client "MUST query the same service provider endpoint with all query parameters and values being identical to the initial query with the exception of the cursor value". New error keywords cover `invalidCursor`, `expiredCursor` and `invalidCount`.

### Attribute selection and POST search

`attributes=` returns only the named attributes (plus those whose `returned` is `always`, such as `id`); `excludedAttributes=` removes attributes from the default set ([RFC 7644 §3.4.2.5](https://www.rfc-editor.org/rfc/rfc7644#section-3.4.2.5)). When a filter would put personal data in a URL that ends up in access logs, a client may instead `POST` to `/.search` with a `SearchRequest` body ([RFC 7644 §3.4.3](https://www.rfc-editor.org/rfc/rfc7644#section-3.4.3)).

## Changing resources

### `PUT` replaces

`PUT` "is used to replace a resource's attributes" and "MUST NOT be used to create new resources" ([RFC 7644 §3.5.1](https://www.rfc-editor.org/rfc/rfc7644#section-3.5.1)). For `readWrite` attributes left out of the body, "The service provider MAY assume that any existing values are to be cleared". `readOnly` values sent by the client are ignored, `immutable` ones must match. A client that `PUT`s a partial object, perhaps because it only knows a few attributes, erases the rest.

### `PATCH` modifies

`PATCH` sends a `PatchOp` with a list of operations, each `add`, `remove` or `replace`, applied in order ([RFC 7644 §3.5.2](https://www.rfc-editor.org/rfc/rfc7644#section-3.5.2)). The `path` can be an attribute (`title`), a sub-attribute (`name.familyName`), an extension attribute (`urn:...:enterprise:2.0:User:department`), or a value filter that selects specific values of a multi-valued attribute (`emails[value eq "asha@example.com"].type`). The rules that matter most:

- "A PATCH request, regardless of the number of operations, SHALL be treated as atomic. If a single operation encounters an error condition, the original SCIM resource MUST be restored".
- `path` is optional for `add` and `replace` (the value is then an object of attributes) and required for `remove`; a `remove` without one fails with `noTarget` ([§3.5.2.2](https://www.rfc-editor.org/rfc/rfc7644#section-3.5.2.2)).
- A `replace` whose value filter matches nothing "SHALL indicate failure by returning HTTP status code 400 and a "scimType" error code of "noTarget"" ([§3.5.2.3](https://www.rfc-editor.org/rfc/rfc7644#section-3.5.2.3)).
- Setting `primary` to `true` on one value "SHALL cause the server to automatically set "primary" to "false" for any other values".
- Removing a value that is not there (for example a non-member from a group) should succeed with no change.

### `DELETE`

On success the server "SHALL return a successful HTTP status code 204 (No Content)". It may keep the data internally, but "MUST return a 404 (Not Found) error code for all operations associated with the previously deleted resource" and "SHOULD NOT consider the deleted resource in conflict calculation", so the same `userName` can be created again ([RFC 7644 §3.6](https://www.rfc-editor.org/rfc/rfc7644#section-3.6)).

### Bulk

A `BulkRequest` carries many operations. New resources get a client-chosen `bulkId`, and later operations can refer to them as `"bulkId:asha"`; "The service provider MUST replace the string "bulkId:qwerty" with the permanent resource id once created" ([RFC 7644 §3.7.2](https://www.rfc-editor.org/rfc/rfc7644#section-3.7.2)). The server "MUST continue performing as many changes as possible and disregard partial failures" unless the client sets `failOnErrors` ([§3.7](https://www.rfc-editor.org/rfc/rfc7644#section-3.7)), and it must publish `maxOperations` and `maxPayloadSize`, answering 413 when either is exceeded ([§3.7.4](https://www.rfc-editor.org/rfc/rfc7644#section-3.7.4)).

### Concurrency with ETags

When a server supports versioning, every resource has an ETag in the `ETag` header and in `meta.version` ([RFC 7644 §3.14](https://www.rfc-editor.org/rfc/rfc7644#section-3.14)). A client that read version `W/"1"` sends `If-Match: W/"1"` with its change; if someone else changed the resource in between, the server answers `412 Precondition Failed` ("Failed to update. Resource has changed on the server", Table 8 in §3.12) instead of silently overwriting.

### Errors

Errors use the schema `urn:ietf:params:scim:api:messages:2.0:Error` with `status` (the HTTP status as a string), an optional `scimType` and an optional `detail` ([RFC 7644 §3.12](https://www.rfc-editor.org/rfc/rfc7644#section-3.12)). The `scimType` keywords for 400 responses are `invalidFilter`, `tooMany`, `uniqueness`, `mutability`, `invalidSyntax`, `invalidPath`, `noTarget`, `invalidValue`, `invalidVers` and `sensitive`. A duplicate on create is 409 with `uniqueness` (§3.3).

## Seeing it: a directory's life in twelve requests

`ops.py` (standard library, reusing `scimclient.py` from the previous chapter) drives the toy SCIM server from [[02 - SCIM Resources, Schemas and Endpoints]] through a first bulk sync, queries, a mover, a concurrent writer, failures and two kinds of leaver. The interesting parts:

```python
ops = [
    {"method": "POST", "path": "/Users", "bulkId": "asha", "data": user("asha@example.com", ...)},
    {"method": "POST", "path": "/Users", "bulkId": "ravi", "data": user("ravi@example.com", ...)},
    {"method": "POST", "path": "/Users", "bulkId": "meera", "data": user("meera@example.com", ...)},
    {"method": "POST", "path": "/Users", "bulkId": "kabir", "data": user("kabir@example.com", ...)},
    {"method": "POST", "path": "/Users", "bulkId": "dup", "data": user("Asha@Example.com", ...)},
    {"method": "POST", "path": "/Groups", "bulkId": "fin", "data": {"schemas": [G], "displayName": "Finance",
        "members": [{"value": "bulkId:asha"}, {"value": "bulkId:meera"}]}},
]
c.call("POST", "/Bulk", {"schemas": [BULK], "Operations": ops})

# 5. Mover, with optimistic concurrency
_, h, cur = c.call("GET", f"/Users/{ids['asha']}")
etag = h["etag"]
c.call("PATCH", f"/Users/{ids['asha']}", {"schemas": [PATCH], "Operations": [
    {"op": "replace", "path": f"{ENT}:department", "value": "Treasury"},
    {"op": "add", "path": "emails", "value": [{"value": "asha@treasury.example.com", "type": "work", "primary": True}]},
    {"op": "replace", "path": 'emails[value eq "asha@example.com"].type', "value": "other"},
    {"op": "replace", "path": "title", "value": "Senior Analyst"},
]}, headers={"If-Match": etag})

# 7. Atomicity: the second operation fails, so the first must not stick
c.call("PATCH", f"/Users/{ids['asha']}", {"schemas": [PATCH], "Operations": [
    {"op": "replace", "path": "title", "value": "SHOULD NOT STICK"},
    {"op": "replace", "path": 'emails[type eq "fax"].value', "value": "x@example.com"}]})

# 9. Group membership
c.call("PATCH", f"/Groups/{ids['fin']}", {"schemas": [PATCH], "Operations": [
    {"op": "add", "path": "members", "value": [{"value": ids["kabir"]}]},
    {"op": "remove", "path": f'members[value eq "{ids["meera"]}"]'}]})

# 10. PUT with only two attributes
c.call("PUT", f"/Users/{ids['kabir']}", {"schemas": [U], "userName": "kabir@example.com", "active": True})

# 11. Suspend Meera; 12. delete Ravi and re-create him
c.call("PATCH", f"/Users/{ids['meera']}", {"schemas": [PATCH], "Operations": [
    {"op": "replace", "value": {"active": False}}]})
c.call("DELETE", f"/Users/{ids['ravi']}")
```

Steps 2, 3 and 4 run the filters, bad filters and pages shown in the output. `run.sh` generates a bearer token, starts `../07-02-scim-server/server.py` on 127.0.0.1:20810 and runs `ops.py`.

Output (Python 3.13.5, FastAPI 0.165.0, Uvicorn 0.55.0, captured 2026-11-29; a second run differed only in the random resource IDs):

```text
== 1. Bulk: create four users and a group that references two of them by bulkId
> POST /Bulk
< 200
   {'method': 'POST', 'bulkId': 'asha', 'location': 'c216e555...', 'status': '201'}
   {'method': 'POST', 'bulkId': 'ravi', 'location': 'ac3f29f5...', 'status': '201'}
   {'method': 'POST', 'bulkId': 'meera', 'location': '5d805881...', 'status': '201'}
   {'method': 'POST', 'bulkId': 'kabir', 'location': '9910fae2...', 'status': '201'}
   {'method': 'POST', 'bulkId': 'dup', 'status': '409', 'response': {'schemas': ['urn:ietf:params:scim:api:messages:2.0:Error'], 'status': '409', 'detail': "userName 'Asha@Example.com' is already in use", 'scimType': 'uniqueness'}}
   {'method': 'POST', 'bulkId': 'fin', 'location': 'd0c279f2...', 'status': '201'}

== 2. Filters
  filter: userName eq "ASHA@example.com"
> GET /Users?filter=userName%20eq%20%22ASHA%40example.com%22&attributes=userName
< 200
  {"totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "userNames": ["asha@example.com"]}
  filter: name.familyName sw "M"
> GET /Users?filter=name.familyName%20sw%20%22M%22&attributes=userName
< 200
  {"totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "userNames": ["ravi@example.com"]}
  filter: emails co "mail.example.net"
> GET /Users?filter=emails%20co%20%22mail.example.net%22&attributes=userName
< 200
  {"totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "userNames": ["asha@example.com"]}
  filter: emails[type eq "work" and value ew "@example.com"] and not (title pr)
> GET /Users?filter=emails%5Btype%20eq%20%22work%22%20and%20value%20ew%20%22%40example.com%22%5D%20and%20not%20%28title%20pr%29&attributes=userName
< 200
  {"totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "userNames": ["meera@example.com"]}
  filter: urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department eq "Finance"
> GET /Users?filter=urn%3Aietf%3Aparams%3Ascim%3Aschemas%3Aextension%3Aenterprise%3A2.0%3AUser%3Adepartment%20eq%20%22Finance%22&attributes=userName
< 200
  {"totalResults": 2, "startIndex": 1, "itemsPerPage": 2, "userNames": ["asha@example.com", "meera@example.com"]}
  filter: externalId eq "00u1kabir" or externalId eq "00u1meera"
> GET /Users?filter=externalId%20eq%20%2200u1kabir%22%20or%20externalId%20eq%20%2200u1meera%22&attributes=userName
< 200
  {"totalResults": 2, "startIndex": 1, "itemsPerPage": 2, "userNames": ["meera@example.com", "kabir@example.com"]}
  filter: externalId eq "00U1KABIR"
> GET /Users?filter=externalId%20eq%20%2200U1KABIR%22&attributes=userName
< 200
  {"totalResults": 0, "startIndex": 1, "itemsPerPage": 0, "userNames": []}
  filter: active eq true and meta.created ge "2026-01-01T00:00:00Z"
> GET /Users?filter=active%20eq%20true%20and%20meta.created%20ge%20%222026-01-01T00%3A00%3A00Z%22&attributes=userName
< 200
  {"totalResults": 4, "startIndex": 1, "itemsPerPage": 4, "userNames": ["asha@example.com", "ravi@example.com", "meera@example.com", "kabir@example.com"]}

== 3. Bad filters
  filter: userName regex "^a"
> GET /Users?filter=userName%20regex%20%22%5Ea%22
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "The operator 'regex' is not supported.", "scimType": "invalidFilter"}
  filter: active gt true
> GET /Users?filter=active%20gt%20true
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Operator gt is not allowed on boolean attributes", "scimType": "invalidFilter"}
  filter: userName eq asha
> GET /Users?filter=userName%20eq%20asha
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Comparison value 'asha' is not a JSON string, number, boolean or null", "scimType": "invalidFilter"}
  filter: favouriteColour eq "teal"
> GET /Users?filter=favouriteColour%20eq%20%22teal%22
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Unknown attribute 'favouriteColour'", "scimType": "invalidFilter"}

== 4. Pagination and sorting (2 per page, sorted by userName)
> GET /Users?sortBy=userName&startIndex=1&count=2&attributes=userName
< 200
  {"totalResults": 4, "startIndex": 1, "itemsPerPage": 2, "userNames": ["asha@example.com", "kabir@example.com"]}
> GET /Users?sortBy=userName&startIndex=3&count=2&attributes=userName
< 200
  {"totalResults": 4, "startIndex": 3, "itemsPerPage": 2, "userNames": ["meera@example.com", "ravi@example.com"]}
> GET /Users?count=0
< 200
  {"totalResults": 4, "startIndex": 1, "itemsPerPage": 0, "userNames": []}

== 5. Mover: PATCH Asha from Finance to Treasury, make a new primary email, fix her title
> GET /Users/c216e555-4c93-4dc6-b530-942b1f5dd844
< 200
  {"id": "c216e555-4c93-4dc6-b530-942b1f5dd844", "userName": "asha@example.com", "active": true, "externalId": "00u1asha", "emails": ["asha@example.com (primary)", "asha.rao@mail.example.net"], "enterprise": {"department": "Finance", "employeeNumber": "1042"}, "groups": ["Finance"], "version": "W/\"1\""}
> PATCH /Users/c216e555-4c93-4dc6-b530-942b1f5dd844 [If-Match: W/"1"]
< 200
  {"id": "c216e555-4c93-4dc6-b530-942b1f5dd844", "userName": "asha@example.com", "active": true, "externalId": "00u1asha", "emails": ["asha@example.com", "asha.rao@mail.example.net", "asha@treasury.example.com (primary)"], "enterprise": {"department": "Treasury", "employeeNumber": "1042"}, "groups": ["Finance"], "version": "W/\"2\""}

== 6. A second writer still holding the old ETag
> PATCH /Users/c216e555-4c93-4dc6-b530-942b1f5dd844 [If-Match: W/"1"]
< 412
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "412", "detail": "If-Match W/\"1\" does not match current version W/\"2\""}

== 7. Atomicity: one bad operation, nothing applied
> PATCH /Users/c216e555-4c93-4dc6-b530-942b1f5dd844
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Filter in path 'emails[type eq \"fax\"].value' matched nothing", "scimType": "noTarget"}
> GET /Users/c216e555-4c93-4dc6-b530-942b1f5dd844?attributes=title
< 200
  {"title": "Senior Analyst"}

== 8. Remove without a path, and remove a required attribute
> PATCH /Users/c216e555-4c93-4dc6-b530-942b1f5dd844
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "remove requires a path", "scimType": "noTarget"}
> PATCH /Users/c216e555-4c93-4dc6-b530-942b1f5dd844
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "userName is required and cannot be removed", "scimType": "mutability"}

== 9. Group membership: add Kabir, remove Meera
> PATCH /Groups/d0c279f2-6f4b-4662-8a81-9798baf97599
< 200
  {"displayName": "Finance", "members": ["c216e555...", "9910fae2..."], "version": "W/\"2\""}

== 10. PUT replaces everything: attributes left out are gone
> PUT /Users/9910fae2-6517-408c-8f35-b81a2f89c498
< 200
  {"id": "9910fae2-6517-408c-8f35-b81a2f89c498", "userName": "kabir@example.com", "active": true, "groups": ["Finance"], "version": "W/\"2\""}

== 11. Leaver, the gentle way: deactivate Meera
> PATCH /Users/5d805881-61ce-44a5-9e27-da8532d78547
< 200
  {"id": "5d805881-61ce-44a5-9e27-da8532d78547", "userName": "meera@example.com", "active": false, "externalId": "00u1meera", "emails": ["meera@example.com (primary)"], "enterprise": {"department": "Finance", "employeeNumber": "1077"}, "version": "W/\"2\""}
> GET /Users?filter=active%20eq%20false&attributes=userName
< 200
  {"totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "userNames": ["meera@example.com"]}

== 12. Leaver, the final way: delete Ravi, then look for him
> DELETE /Users/ac3f29f5-5a1a-40b4-b333-a3d52869aa40
< 204
> GET /Users/ac3f29f5-5a1a-40b4-b333-a3d52869aa40
< 404
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "404", "detail": "Resource ac3f29f5-5a1a-40b4-b333-a3d52869aa40 not found"}
> GET /Users?filter=userName%20eq%20%22ravi@example.com%22
< 200
  {"totalResults": 0, "startIndex": 1, "itemsPerPage": 0, "userNames": []}
  re-create a user with the deleted userName:
> POST /Users
< 201
  {"id": "a0d8c513-374d-4f5a-951a-b769651f9d4e", "userName": "ravi@example.com"}
  same id as before? False
```

### Reading the output

**Bulk.** The response is `200` overall with a status per operation. The duplicate `Asha@Example.com` failed with 409 `uniqueness`, and the server carried on, as §3.7 requires. The Finance group referenced two users that did not exist when the request was sent; `bulkId:asha` and `bulkId:meera` were replaced with their new IDs.

**Filters.** `userName eq "ASHA@example.com"` found `asha@example.com` because `userName` is case-insensitive, while `externalId eq "00U1KABIR"` found nothing because `externalId` is case-exact. `emails co "mail.example.net"` matched on any of Asha's emails. The complex filter `emails[type eq "work" and value ew "@example.com"] and not (title pr)` selected Meera, the only user with a work email at `example.com` and no title. The extension attribute was addressed by its full URN.

**Bad filters.** Each failure is a 400 with `invalidFilter`: an unknown operator (the RFC's own `regex` example), an ordering operator on a boolean, an unquoted string (not a JSON literal), and an attribute in no schema.

**Pagination.** Two pages of two, sorted by `userName`, with `totalResults: 4`. `count=0` returns only the total, which is how a client sizes a sync cheaply.

**Mover.** Four operations in one atomic request: the extension attribute changed, a new primary email was added, and the old email's `primary` flag was turned off automatically. The version went from `W/"1"` to `W/"2"`.

**Concurrency.** A second writer still holding `W/"1"` got `412`, not a silent overwrite.

**Atomicity.** The first operation (title to "SHOULD NOT STICK") was valid; the second matched nothing (`noTarget`). The title afterwards is still "Senior Analyst": the whole request was rolled back.

**`PUT`.** Kabir's `PUT` contained only `userName` and `active`. His emails, `externalId` and enterprise attributes are gone. His `groups` survived only because membership lives on the Group.

**Two leavers.** Meera was suspended (`active: false`) and stays queryable; Ravi was deleted, returns 404, disappears from queries, and his `userName` was free to reuse, with a new `id`.

## How it looks in Ory

Open-source Kratos has no SCIM endpoint; Ory Polis receives SCIM for each customer directory ([[02 - SCIM Resources, Schemas and Endpoints]]). Polis v26.2.0 supports the operations the major directories send, with a narrow query surface:

| Feature | Polis v26.2.0 behaviour | Evidence |
|---|---|---|
| Create, read, `PUT`, `PATCH`, `DELETE` on Users and Groups | Supported | `DirectoryUsers.handleRequest`, `DirectoryGroups.handleRequest` in `npm/src/directory-sync/scim/` |
| Filters | Only `attr eq "value"`: the code splits the filter on `'eq '` and searches by the value (`DirectoryUsers.getAll`). `userName sw "a"` returned **HTTP 500 Internal Server Error** in the captured run in [[04 - Provisioning Strategies]] | Source and captured output |
| Pagination | `startIndex` and `count` (offset based) | `DirectoryUsers.getAll` |
| `PATCH` | Parses `active`, name, email and a limited `attr[x eq "y"].sub` path form; membership via Group `PATCH` | `parseUserPatchRequest`, `applySCIMFilterUpdate` in `utils.ts` |
| `DELETE` | Returns **200 with the deleted user's body**, not 204 | Captured output in [[04 - Provisioning Strategies]] |
| ETags | Sends an `ETag` header, but it is not a version: the Group `PATCH` in the captured run returned the same ETag as the create | Captured output |
| Bulk, `.search`, discovery | Not implemented (404); `sortBy` is not read at all, so results come back unsorted | `request.ts`, `pages/api/scim/v2.0/[...directory].ts` (passes only `count`, `startIndex` and `filter`) |

These gaps rarely matter for Entra ID or Okta, which look users up with `userName eq` or `externalId eq` and page with `startIndex`. They matter if you write your own SCIM client against Polis, or if a less common directory uses `sw` or `co`.

> [!warning] Trap: a filter Polis does not understand returns 500, not 400
> RFC 7644 asks for `400` with `invalidFilter` so the client can fall back. A 500 looks like an outage, and many clients retry it. If you put your own SCIM client in front of Polis, use only `eq` filters.

## In the homelab

Not applicable until the optional B2B chapter of the capstone ([[14 - Extending to Multi-Tenant B2B]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| A user's manager, phone or extension attributes vanish after a sync | The client sent a partial `PUT`; the server cleared what was left out |
| A change sometimes disappears | Two writers without `If-Match`; the second overwrote the first |
| A sync skips or duplicates users | Index pagination over a changing set; use a stable sort, or cursors (RFC 9865) |
| Lookups by `externalId` fail for some users | Case changed somewhere; `externalId` is case-exact |
| A `PATCH` partly applied | Server not atomic; the RFC requires all-or-nothing |
| A user has two primary emails | Server does not clear the other `primary` flags |
| Re-provisioning a deleted user fails with 409 | Server still counts deleted resources in uniqueness checks |
| Directory reports errors on every group change against Polis | It uses a filter other than `eq` |

## Debugging

- **Replay the exact request** with `curl` and the directory's body; most SCIM bugs reproduce from one request.
- **Check `scimType`**, not just the status. `noTarget`, `mutability` and `invalidPath` point to different fixes.
- **Diff the resource before and after** a `PUT` or `PATCH` to see what was dropped.
- **Watch for 412s** in logs; they mean two writers, which may be two directories configured for the same tenant.
- **Test filters with odd case** (`ASHA@...`) and with extension URNs.

## When to use which operation

| Change | Use | Why |
|---|---|---|
| One or two attributes | `PATCH` with paths | Does not touch anything else |
| The client owns the full record and wants to assert it | `PUT` with every attribute | Replaces; anything omitted is cleared |
| Suspend | `PATCH` `active` to `false` | Reversible; keeps history |
| Terminate after retention | `DELETE` | Frees identifiers |
| Initial load of thousands of users | `Bulk` if supported, otherwise paced `POST`s | Fewer round trips; respect `maxOperations` |
| Group membership | `PATCH /Groups/{id}` with `add` or `remove` on `members` | `groups` on the User is read-only |

## Key takeaways

- `PATCH` is atomic and targeted; `PUT` replaces and clears what you omit; `DELETE` returns 204 and frees the `userName`.
- Filters respect each attribute's `caseExact`; `userName` is case-insensitive and `externalId` is not. Multi-valued attributes match on any value.
- Index pagination is not stateful; RFC 9865 adds opaque cursors with `nextCursor`.
- ETags with `If-Match` turn lost updates into 412s.
- Errors carry a `scimType`; unknown filter operators must give 400 `invalidFilter`.
- Polis implements the operations directories send, but only `eq` filters (others crash with 500), no Bulk or discovery, and 200 on `DELETE`.

## Common misconceptions

- **"`PUT` updates the fields I send."** It replaces the resource; fields you do not send may be cleared.
- **"A failed `PATCH` may have partly applied."** Not on a conforming server; the RFC requires the original resource to be restored.
- **"Filters are case-sensitive like SQL."** They follow each attribute's `caseExact`.
- **"Deleting a user and creating it again gives the same `id`."** The server assigns a new one.
- **"`startIndex` pagination gives a consistent snapshot."** It does not; the RFC says so explicitly.

## Self-check questions

1. What happened to Kabir's attributes in step 10, and why did his group membership survive?
2. Why did `userName eq "ASHA@example.com"` match but `externalId eq "00U1KABIR"` did not?
3. In step 7, why is the title still "Senior Analyst"?
4. What does `If-Match` protect against, and which status code tells the client it lost the race?
5. Write a filter that finds users whose work email ends in `@example.com` and who are in the Finance department of the enterprise extension.
6. What are the two problems with index-based pagination over a changing user set, and how does RFC 9865 address them?

> [!success]- Answers
> 1. The `PUT` contained only `userName` and `active`, so his emails, `externalId` and enterprise attributes were cleared (RFC 7644 §3.5.1 lets the server assume omitted `readWrite` values are to be cleared). Membership is stored on the Group, which the `PUT` did not touch.
> 2. `userName` has `caseExact: false`, so comparison ignores case; `externalId` has `caseExact: true`.
> 3. `PATCH` is atomic. The second operation failed with `noTarget`, so the server restored the original resource, undoing the first operation.
> 4. A lost update: two writers reading the same version and the second overwriting the first. The loser gets `412 Precondition Failed`.
> 5. `emails[type eq "work" and value ew "@example.com"] and urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department eq "Finance"`.
> 6. Users created or deleted between pages shift page boundaries, so a client can skip or repeat users; and offsets are expensive on large tables. RFC 9865's opaque `nextCursor` lets the server keep a stable position (for example a database cursor or keyset), and adds `invalidCursor` and `expiredCursor` errors.

## Exercises

1. Add RFC 9865 cursor pagination to `server.py`: accept `cursor`, return `nextCursor` (for example the last `id` seen, base64url-encoded), and show that creating a user between pages no longer causes a skip.
2. Implement `POST /Users/.search` with a `SearchRequest` body and explain when a client should prefer it.
3. Make the toy server non-atomic (apply operations directly to the stored resource) and rerun step 7. What does the client now believe, and what is actually stored?
4. Point `ops.py` at Ory Polis (see [[Lab 15 - SCIM Provisioning]]) and record which steps fail and how.

## What changed in your mental model?

Before: SCIM is CRUD over HTTP. After: each verb has precise semantics about what happens to the attributes you did not mention, how failures roll back, and how concurrent writers are detected; filters inherit case rules from the schema; and pagination is a best-effort view. Real receivers, Polis included, implement a pragmatic subset, so you test against what directories actually send.

## Can you explain this to a teammate?

A teammate's sync job uses `PUT` with the four attributes it knows about, every hour. Explain in two minutes, using step 10 of the output, what that job is doing to every user record, and what it should do instead.

## Red-team this design

> A SCIM server applies `PATCH` operations one by one directly to the database and returns 200 if the last one succeeded. It compares `userName` with case-sensitive SQL. It ignores `If-Match`. It treats `PUT` to an unknown `id` as a create. It answers any filter it cannot parse by returning all users.

What can go wrong?

> [!success]- Discussion
> - **Non-atomic `PATCH`:** partial changes, such as a group removal applied but the matching addition not, leave a user with neither old nor new access, or with both. The client thinks the request failed or succeeded based on the last operation only.
> - **Case-sensitive `userName`:** duplicates for the same person; identity resolution breaks downstream.
> - **No `If-Match`:** two directories (or a directory and an admin tool) overwrite each other silently.
> - **`PUT` as create:** violates RFC 7644 §3.2; a typo in an `id` creates a ghost user with whatever attributes were sent, possibly privileged ones.
> - **Unparseable filter returns all users:** a client looking up `userName eq "x"` with a dialect the server misreads receives every user and may update the wrong one, or treat the first result as a match. Return 400 `invalidFilter` instead.

## Common interview and system-design question

*"A customer reports that some of their users' attributes keep disappearing after your SCIM integration syncs. How do you investigate?"* A strong answer asks for the raw requests, checks whether the directory uses `PUT` or `PATCH`, explains that a partial `PUT` clears omitted attributes, looks for concurrent writers and missing `If-Match`, checks whether the server's `PATCH` is atomic and handles value-filter paths, and checks case sensitivity on lookups. Strong candidates propose logging request bodies per tenant, ETag support, and a regression test that replays the directory's real request sequence.

## What to build next

Read [[04 - Provisioning Strategies]], which puts SCIM next to just-in-time provisioning, scheduled sync and events, and runs SCIM through Ory Polis into Kratos.

**Next:** [[04 - Provisioning Strategies]]
