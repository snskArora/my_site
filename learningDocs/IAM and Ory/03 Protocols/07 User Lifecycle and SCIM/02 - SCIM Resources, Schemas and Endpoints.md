#iam-ory #protocols #polis

# SCIM resources, schemas and endpoints

> [!abstract] What you will learn
> - What SCIM 2.0 (System for Cross-domain Identity Management) is for, who plays which role, and why it exists alongside SSO protocols.
> - The resource model from RFC 7643: `User`, `Group`, the common attributes `id`, `externalId` and `meta`, and the enterprise extension.
> - Attribute characteristics (`required`, `caseExact`, `mutability`, `returned`, `uniqueness`) and why they decide most interoperability bugs.
> - The endpoints from RFC 7644: `/Users`, `/Groups`, `/Bulk`, `/Me`, `.search` and the three discovery endpoints.
> - A captured walk through a working SCIM server written in Python with FastAPI: discovery, create, groups, read-only attributes, case-insensitive uniqueness.
> - Where SCIM lives in the Ory stack: not in open-source Kratos, but in Ory Polis Directory Sync, and what Polis's SCIM endpoint does and does not implement.

## The problem

Single sign-on answers "who is this person, right now?" at login time. It does not tell an application that a person exists before their first login, that they changed department, or that they left. An application that only learns about users from SSO logins cannot show Asha in a share dialog before she has logged in, cannot assign her work on day one, and cannot remove her access when she leaves, because a leaver simply stops logging in ([[01 - Joiner, Mover, Leaver]]).

Before SCIM, every SaaS vendor shipped its own user-management API, and every identity provider shipped a connector per vendor. SCIM standardises the shape of a user and a group and the HTTP calls to create, read, update and delete them, so that Entra ID, Okta, Google Workspace, JumpCloud or your own lifecycle engine can provision any application that speaks it.

SCIM 2.0 is three RFCs from September 2015: RFC 7642 (concepts and use cases), RFC 7643 (core schema) and RFC 7644 (protocol). Later RFCs extend it: RFC 9865 (October 2025) adds cursor-based pagination, RFC 9944 (May 2026) adds device schema extensions, and RFC 9967 (May 2026) defines SCIM events as Security Event Tokens ([[07 - Audit Trails and Identity Events]]).

## The roles

| Role | SCIM name | In this book | What it does |
|---|---|---|---|
| The source of identity data | SCIM client (provisioning client) | The customer's Entra ID or Okta; your lifecycle engine; the scripted client in [[Lab 15 - SCIM Provisioning]] | Sends `POST`, `PUT`, `PATCH`, `DELETE` |
| The application that receives users | SCIM service provider (server) | Your SaaS app, or Ory Polis in front of it | Stores the resources, enforces the schema, answers queries |

The direction surprises people: the identity provider is the *client*, and the application runs the *server*. The application must expose an HTTPS endpoint that the customer's directory can reach, and must authenticate the directory's calls.

```mermaid
sequenceDiagram
    participant D as "Customer directory (SCIM client)"
    participant S as "app.example.com/scim/v2 (SCIM service provider)"
    D->>S: GET /ServiceProviderConfig
    S-->>D: 200 patch, bulk, filter, sort, etag support
    D->>S: POST /Users (Authorization: Bearer ...)
    S-->>D: 201 Created, Location, ETag, id
    D->>S: PATCH /Groups/{id} add member
    S-->>D: 200 or 204
    Note over D,S: Later: PATCH active=false, or DELETE /Users/{id}
```

SCIM does not define authentication. RFC 7644 §2 lists TLS client authentication, HOBA and bearer tokens as options and leaves the choice to the deployment ([RFC 7644 §2](https://www.rfc-editor.org/rfc/rfc7644#section-2)). In practice almost every directory sends a static bearer token that an administrator pasted into a form, even though RFC 7644 §7.4 says "Bearer tokens MUST have a limited lifetime that can be determined directly or indirectly (e.g., by checking with a validation service) by the service provider" ([RFC 7644 §7.4](https://www.rfc-editor.org/rfc/rfc7644#section-7.4)). Treat that token as a high-value credential: it can create administrators in your application.

## The resource model

A SCIM resource is a JSON object with the media type `application/scim+json` ([RFC 7644 §3.1](https://www.rfc-editor.org/rfc/rfc7644#section-3.1)). Every resource lists the schemas it uses in a `schemas` array, which "MUST contain at least one value, which SHALL be the base schema for the resource", with extension schemas listed alongside ([RFC 7643 §3.3](https://www.rfc-editor.org/rfc/rfc7643#section-3.3)).

### Common attributes

Every resource has three common attributes ([RFC 7643 §3.1](https://www.rfc-editor.org/rfc/rfc7643#section-3.1)):

- **`id`**: assigned by the service provider. It "MUST be unique across the SCIM service provider's entire set of resources", is "stable, non-reassignable", and "MUST NOT be specified by the client".
- **`externalId`**: assigned by the client, "an identifier for the resource as defined by the provisioning client". The server "MUST always interpret the externalId as scoped to the provisioning domain" and does not enforce its uniqueness. This is how the directory finds its own user again without storing your `id`, and how you link a SCIM user to an identity you already have ([[05 - Identity Resolution]]).
- **`meta`**: read-only metadata: `resourceType`, `created`, `lastModified`, `location` and an optional `version`, which "must be the same as the entity-tag (ETag) HTTP response header". Weak ETags carry the `W/` prefix.

### `User`

The core user schema is `urn:ietf:params:scim:schemas:core:2.0:User` ([RFC 7643 §4.1](https://www.rfc-editor.org/rfc/rfc7643#section-4.1)). The attributes you will meet in every integration:

| Attribute | Meaning and traps |
|---|---|
| `userName` | "A service provider's unique identifier for the user, typically used by the user to directly authenticate". REQUIRED, unique, and **case-insensitive** |
| `name` | Complex: `givenName`, `familyName`, `formatted`, and more |
| `displayName`, `title`, `userType` | Plain strings |
| `active` | "A Boolean value indicating the user's administrative status. The definitive meaning of this attribute is determined by the service provider." Most directories send `active: false` to suspend, not `DELETE` |
| `emails`, `phoneNumbers`, `addresses` | Multi-valued, each value with `value`, `type` and `primary`. "The primary attribute value "true" MUST appear no more than once" ([RFC 7643 §2.4](https://www.rfc-editor.org/rfc/rfc7643#section-2.4)) |
| `password` | `writeOnly`, never returned. The cleartext or hashed value "SHALL NOT be returnable" |
| `groups` | **Read-only** on the user. "group membership changes MUST be applied via the "Group" Resource" |
| `roles`, `entitlements` | Multi-valued strings with no standard meaning |

### `Group`

`urn:ietf:params:scim:schemas:core:2.0:Group` has a required `displayName` and a multi-valued `members`, where each member's `value` is the `id` of a User or Group ([RFC 7643 §4.2](https://www.rfc-editor.org/rfc/rfc7643#section-4.2)). RFC 7643 is explicit that it defines no authorization model: "the semantics of group membership, and any behavior or authorization granted as a result of membership, are defined by the service provider". Mapping a SCIM group to a role in your app is your decision, and a security decision.

### Extensions

Extensions add attributes without changing the core schema. Their attributes sit inside a JSON object named after the extension's URN. The one every enterprise directory uses is `urn:ietf:params:scim:schemas:extension:enterprise:2.0:User`, with `employeeNumber`, `costCenter`, `organization`, `division`, `department` and `manager` ([RFC 7643 §4.3](https://www.rfc-editor.org/rfc/rfc7643#section-4.3)). In paths and filters an extension attribute is written fully qualified, for example `urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department` ([RFC 7644 §3.10](https://www.rfc-editor.org/rfc/rfc7644#section-3.10)).

### Attribute characteristics

Every attribute has characteristics, and their defaults are: not required, `caseExact` false, `mutability` `readWrite`, `returned` `default`, `uniqueness` `none`, type `string` ([RFC 7643 §2.2](https://www.rfc-editor.org/rfc/rfc7643#section-2.2)). Section 7 defines the values:

| Characteristic | Values | What it changes |
|---|---|---|
| `mutability` | `readOnly`, `readWrite`, `immutable`, `writeOnly` | `readOnly` "SHALL NOT be modified"; `immutable` may be set once; `writeOnly` values "SHALL NOT be returned" |
| `returned` | `always`, `never`, `default`, `request` | Whether a value appears in responses, and whether `attributes=` can suppress it |
| `uniqueness` | `none`, `server`, `global` | Whether a duplicate gets a 409 |
| `caseExact` | true or false | Case sensitivity in comparisons, filters and uniqueness |

Attribute *names* are always case-insensitive ([RFC 7643 §2.1](https://www.rfc-editor.org/rfc/rfc7643#section-2.1)): `userName`, `username` and `USERNAME` are the same attribute.

## The endpoints

RFC 7644 §3.2 defines the endpoints relative to a base URL such as `https://app.example.com/scim/v2` ([RFC 7644 §3.2](https://www.rfc-editor.org/rfc/rfc7644#section-3.2)):

| Endpoint | Methods | Purpose |
|---|---|---|
| `/Users`, `/Groups` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` | The resources ([[03 - SCIM Operations, Filtering and Pagination]]) |
| `/Me` | Same | Alias for the resource of the authenticated subject |
| `/Bulk` | `POST` | Many operations in one request |
| `[prefix]/.search` | `POST` | Queries sent in a body instead of the URL |
| `/ServiceProviderConfig` | `GET` | Which optional features the server supports |
| `/ResourceTypes` | `GET` | Which resource types exist and at which endpoints |
| `/Schemas` | `GET` | The full attribute definitions |

The method table in the same section adds a rule that catches people coming from REST frameworks: "PUT MUST NOT be used to create new resources."

The discovery endpoints let a client adapt instead of guessing. `ServiceProviderConfig` says whether `patch`, `bulk`, `filter`, `changePassword`, `sort` and `etag` are supported, with limits such as `maxResults` and `maxOperations` ([RFC 7643 §5](https://www.rfc-editor.org/rfc/rfc7643#section-5)). The same section recommends making `authenticationSchemes` "publicly accessible without prior authentication". In practice the big directories do not read discovery at all; they send a fixed dialect, and you test against each one.

## Seeing it: a SCIM server and a client meeting it for the first time

The demo is a small SCIM 2.0 service provider in Python with FastAPI: in-memory, one bearer token, implementing discovery, Users, Groups with the enterprise extension, filters, sorting, pagination, PATCH, PUT, DELETE, ETags and Bulk. It is about 800 lines (`server.py` in the demo folder) and is reused in the next chapter. Its attribute definitions follow RFC 7643; for example:

```python
SCHEMAS = {
    CORE_USER: {"id": CORE_USER, "name": "User", "description": "User Account", "attributes": [
        a("userName", required=True, uniqueness="server"),
        a("name", "complex", sub=[a("formatted"), a("familyName"), a("givenName")]),
        a("displayName"), a("title"), a("userType"),
        a("active", "boolean"),
        a("password", mutability="writeOnly", returned="never"),
        a("emails", "complex", multi=True, sub=MULTI_SUB),
        a("groups", "complex", multi=True, mutability="readOnly", ...),
    ]},
    ...
}
```

> [!warning] Toy code
> The server keeps everything in memory, checks one shared bearer token, and runs over plain HTTP on 127.0.0.1. A real SCIM endpoint needs TLS, a per-tenant credential, persistence, rate limits and audit logging.

The client, `discover.py` (standard library only, through a 60-line helper `scimclient.py` that prints each request and response), plays a directory meeting the server for the first time:

```python
print("== 1. Discovery: what does this service provider support?")
c.call("GET", "/ServiceProviderConfig", token=None, show_body=...)
c.call("GET", "/ResourceTypes", show_body=...)
_, _, sch = c.call("GET", "/Schemas", show_body=False)   # then prints each attribute's characteristics

print("\n== 2. Without the bearer token")
c.call("GET", "/Users", token=None)

print("\n== 3. Create Asha (core User + enterprise extension); the client also sends id and groups")
asha = {
    "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User", ENT],
    "id": "i-choose-my-own-id",
    "externalId": "00u1asha",
    "userName": "asha@example.com",
    "name": {"givenName": "Asha", "familyName": "Rao"},
    "displayName": "Asha Rao",
    "emails": [{"value": "asha@example.com", "type": "work", "primary": True}],
    "password": "correct-horse-battery-staple",
    "groups": [{"value": "admins"}],
    ENT: {"employeeNumber": "1042", "department": "Finance"},
}
_, h, created = c.call("POST", "/Users", asha)

print("\n== 4. Create the Finance group with Asha as a member")
c.call("POST", "/Groups", {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"], "displayName": "Finance",
                           "members": [{"value": aid, "$ref": created["meta"]["location"], "display": "Asha Rao"}]})

print("\n== 5. Read Asha back: 'groups' is now filled in by the server")
...
print("\n== 6. Try to write the read-only 'groups' attribute directly")
...
print("\n== 7. Same userName with different case")
...
print("\n== 8. An attribute that is in no schema")
...
```

`run.sh` generates a random bearer token, starts `server.py` on 127.0.0.1:20810, runs `discover.py` and prints the server's request log.

Output (Python 3.13.5, FastAPI 0.165.0, Uvicorn 0.55.0, captured 2026-11-29; a second run differed only in the random IDs and timestamps):

```text
== 1. Discovery: what does this service provider support?
> GET /ServiceProviderConfig
< 200
  {"patch": {"supported": true}, "bulk": {"supported": true, "maxOperations": 100, "maxPayloadSize": 1048576}, "filter": {"supported": true, "maxResults": 200}, "changePassword": {"supported": false}, "sort": {"supported": true}, "etag": {"supported": true}}
> GET /ResourceTypes
< 200
  [{"name": "User", "endpoint": "/Users", "schema": "urn:ietf:params:scim:schemas:core:2.0:User", "schemaExtensions": [{"schema": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User", "required": false}]}, {"name": "Group", "endpoint": "/Groups", "schema": "urn:ietf:params:scim:schemas:core:2.0:Group", "schemaExtensions": []}]
> GET /Schemas
< 200
  schema urn:ietf:params:scim:schemas:core:2.0:User
    userName        string    required uniqueness=server
    name            complex   
    displayName     string    
    title           string    
    userType        string    
    active          boolean   
    password        string    mutability=writeOnly returned=never
    emails          complex   multiValued
    groups          complex   multiValued mutability=readOnly
  schema urn:ietf:params:scim:schemas:extension:enterprise:2.0:User
    employeeNumber  string    
    costCenter      string    
    organization    string    
    division        string    
    department      string    
    manager         complex   
  schema urn:ietf:params:scim:schemas:core:2.0:Group
    displayName     string    required
    members         complex   multiValued

== 2. Without the bearer token
> GET /Users
< 401
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "401", "detail": "Missing or invalid bearer token"}

== 3. Create Asha (core User + enterprise extension); the client also sends id and groups
> POST /Users
< 201
  {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:User", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"], "id": "fd506be9-29ff-4652-a039-21518b391fd9", "externalId": "00u1asha", "userName": "asha@example.com", "displayName": "Asha Rao", "name": {"givenName": "Asha", "familyName": "Rao"}, "emails": [{"value": "asha@example.com", "type": "work", "primary": true}], "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": {"employeeNumber": "1042", "department": "Finance"}, "active": true, "meta": {"resourceType": "User", "created": "2026-11-29T10:02:57.104Z", "lastModified": "2026-11-29T10:02:57.104Z", "location": "http://127.0.0.1:20810/scim/v2/Users/fd506be9-29ff-4652-a039-21518b391fd9", "version": "W/\"1\""}}
  id assigned by the server: fd506be9-29ff-4652-a039-21518b391fd9  (sent: i-choose-my-own-id)
  password in response: False   groups in response: False

== 4. Create the Finance group with Asha as a member
> POST /Groups
< 201
  {"id": "4a82c230-d2e2-4ad5-a521-d4718f3947e0", "displayName": "Finance", "members": [{"value": "fd506be9-29ff-4652-a039-21518b391fd9", "$ref": "http://127.0.0.1:20810/scim/v2/Users/fd506be9-29ff-4652-a039-21518b391fd9", "display": "Asha Rao"}]}

== 5. Read Asha back: 'groups' is now filled in by the server
> GET /Users/fd506be9-29ff-4652-a039-21518b391fd9
< 200
  {"id": "fd506be9-29ff-4652-a039-21518b391fd9", "userName": "asha@example.com", "groups": [{"value": "4a82c230-d2e2-4ad5-a521-d4718f3947e0", "$ref": "http://127.0.0.1:20810/scim/v2/Groups/4a82c230-d2e2-4ad5-a521-d4718f3947e0", "display": "Finance", "type": "direct"}], "meta": {"resourceType": "User", "created": "2026-11-29T10:02:57.104Z", "lastModified": "2026-11-29T10:02:57.104Z", "location": "http://127.0.0.1:20810/scim/v2/Users/fd506be9-29ff-4652-a039-21518b391fd9", "version": "W/\"1\""}}

== 6. Try to write the read-only 'groups' attribute directly
> PATCH /Users/fd506be9-29ff-4652-a039-21518b391fd9
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Attribute 'groups' is readOnly", "scimType": "mutability"}

== 7. Same userName with different case
> POST /Users
< 409
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "409", "detail": "userName 'ASHA@example.com' is already in use", "scimType": "uniqueness"}

== 8. An attribute that is in no schema
> POST /Users
< 400
  {"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "400", "detail": "Unknown attribute 'favouriteColour' for User", "scimType": "invalidSyntax"}
```

### Reading the output

**Discovery.** `ServiceProviderConfig` answered without a token (the client called it with `token=None`), as RFC 7643 §5 recommends for the authentication schemes. `/ResourceTypes` names each endpoint and its extensions; `/Schemas` gives every attribute's characteristics, which is the machine-readable version of the tables above.

**Create.** The response is `201` with a server-assigned `id`, ignoring the client's `"id": "i-choose-my-own-id"`. RFC 7644 §3.3 says attributes whose mutability is `readOnly` "SHALL be ignored" in a create, and `groups` was dropped for the same reason. The `password` was accepted (hashed with scrypt in the toy server) but never returned. `meta.version` is `W/"1"`, the weak ETag the next chapter uses for optimistic concurrency.

**Groups.** Membership is written on the Group (`POST /Groups` with `members`) and *appears* on the User (`groups` with `type: direct`). Trying to `PATCH` `groups` on the user failed with `scimType: mutability`, because RFC 7643 makes `groups` read-only on the User.

**Uniqueness is case-insensitive.** `ASHA@example.com` collided with `asha@example.com` (409, `uniqueness`) because `userName` has `caseExact: false`. A server that compares `userName` case-sensitively will happily create the duplicate, and the identity resolution chapter shows what that costs ([[05 - Identity Resolution]]).

**Unknown attributes.** The toy server rejects attributes that no schema defines. That is a choice, not a rule: RFC 7644 §3.3 notes that "the server is free to alter and/or ignore POSTed content". Real directories send vendor attributes you did not ask for, so most production servers ignore unknown attributes and log them; rejecting them breaks provisioning for the whole tenant.

## How it looks in Ory

> [!info] Standard versus implementation
> SCIM provisioning into Kratos is an Ory Network and Ory Enterprise License feature ([Ory docs: SCIM](https://www.ory.com/docs/kratos/manage-identities/scim), read 2026-11-29). Open-source Kratos v26.2.0 has no SCIM endpoint. The open-source route is **Ory Polis Directory Sync**: Polis runs the SCIM service provider for each customer directory and sends signed webhook events to your application, which then calls Kratos's admin API ([[04 - Provisioning Strategies]], [[02 - Polis Directory Sync]]).

What Polis's SCIM endpoint looks like, from its source at the v26.2.0 tag and the captured run in [[04 - Provisioning Strategies]]:

| Aspect | Polis v26.2.0 (`boxyhq/jackson:26.2.0`) |
|---|---|
| Endpoint | One per directory: `<external URL>/api/scim/v2.0/<directory id>/Users` and `/Groups` |
| Authentication | A random bearer secret per directory, generated when the directory is created (`createRandomSecret(16)` in `npm/src/directory-sync/scim/DirectoryConfig.ts`; 22 characters in the captured run) |
| Resource types | Only `Users` and `Groups`; anything else gets 404 (`handle` in `npm/src/directory-sync/request.ts`). No `/ServiceProviderConfig`, `/Schemas`, `/ResourceTypes` or `/Bulk` |
| Duplicate check | By email, not `userName` (`DirectoryUsers.create`) |
| Which email | `emails[0].value`, falling back to `userName`; the `primary` flag is not consulted (`extractStandardUserAttributes` in `npm/src/directory-sync/scim/utils.ts`) |
| Group create | `members` in the create body are not stored; the response always has `"members": []`. Membership arrives through `PATCH` (`DirectoryGroups.create`) |
| Raw attributes | The whole SCIM body is kept as `raw`, so extension attributes reach your webhook unchanged |

Those choices fit the major directories, which create groups and then patch members, but a hand-written SCIM client that relies on full RFC 7644 behaviour will be surprised. [[Lab 15 - SCIM Provisioning]] drives Polis with a scripted client.

## In the homelab

There is no external directory pushing users into the homelab, so there is nothing to receive SCIM from. SCIM becomes relevant in the optional B2B extension of the capstone ([[14 - Extending to Multi-Tenant B2B]]), where a customer's directory provisions users into your product through Polis.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Duplicate users differing only in case | `userName` compared case-sensitively |
| The directory's first sync fails for every user | Server rejects an attribute the directory always sends (vendor extension, `userType`, `roles`) |
| Group memberships never appear | The app expects `groups` on the User, but directories send membership through `PATCH /Groups` |
| The directory reports success but users cannot log in | `active` defaulted to `false`, or the app ignores `active` |
| A user's email is wrong after an update | The app reads `emails[0]` instead of the `primary` email (or the reverse) |
| `PUT` to a new URL creates a user | The server treats `PUT` as upsert, which RFC 7644 §3.2 forbids |

## Debugging

- **Log raw requests per tenant** (minus secrets). Every directory has its own dialect, and the request body is the only reliable documentation of it.
- **Call discovery yourself** with `curl` to see what your server claims to support; directories that do read it will act on those claims.
- **Check characteristics first.** Most "it works in Okta but not in Entra ID" bugs are case sensitivity, mutability or a multi-valued attribute sent as a single value.
- **Compare `externalId` across systems** when a user seems to exist twice.

## When to use SCIM

| Need | Use |
|---|---|
| Users must exist in your app before first login, or be removed when they leave the customer | SCIM from the customer's directory |
| Only need identity at login time, no pre-provisioning | Just-in-time provisioning through SSO ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) |
| Internal directory is LDAP or Active Directory and the app is on-premises | LDAP synchronisation may be simpler ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |
| You are the identity provider pushing to SaaS apps | SCIM client in your lifecycle engine |
| Real-time security signals (session revoked, credential compromised) | Shared Signals and CAEP, not SCIM ([[07 - Audit Trails and Identity Events]]) |

## Key takeaways

- SCIM standardises users, groups and the HTTP calls to manage them. The identity provider is the client; the application runs the server.
- Every resource has a server-assigned `id`, a client-assigned `externalId` and read-only `meta` with an optional ETag.
- `userName` is required, unique and case-insensitive. `groups` on a User is read-only; membership is written on the Group.
- Attribute characteristics (`mutability`, `returned`, `uniqueness`, `caseExact`) decide most interoperability problems.
- Discovery endpoints describe the server's features, but large directories send a fixed dialect anyway; test against each.
- Open-source Kratos has no SCIM. Ory Polis receives SCIM and turns it into webhook events; its endpoint implements a pragmatic subset.

## Common misconceptions

- **"SCIM is an SSO protocol."** SCIM moves user records; SSO protocols log people in. You usually need both.
- **"The identity provider hosts the SCIM endpoint."** The application hosts it; the identity provider calls it.
- **"`externalId` is unique."** The server does not enforce it; it is scoped to one provisioning client.
- **"We can set group membership on the user."** `groups` on a User is read-only by the RFC.
- **"Discovery means clients will adapt to our server."** Many clients never call it.

## Self-check questions

1. Which side of a SCIM integration runs the HTTP server, and why does that matter for networking and security?
2. What is the difference between `id` and `externalId`, and who assigns each?
3. Why did creating `ASHA@example.com` fail in the demo?
4. Why can a client not add a user to a group by patching the user's `groups` attribute?
5. What does `ServiceProviderConfig` tell a client, and why is it reasonable to serve it without authentication?
6. Name three ways Polis's SCIM endpoint differs from the full RFC 7644 feature set.

> [!success]- Answers
> 1. The application (service provider) runs the server and the directory is the client. The application must expose an internet-reachable HTTPS endpoint and authenticate the directory's requests with a credential that can create and delete users.
> 2. `id` is assigned by the service provider, stable and never reassigned; `externalId` is assigned by the provisioning client to find its own record and is scoped to that client.
> 3. `userName` has `caseExact: false` and must be unique, so the server compares it case-insensitively and returned 409 with `scimType: uniqueness`.
> 4. RFC 7643 defines `groups` on the User as read-only; "group membership changes MUST be applied via the "Group" Resource".
> 5. Which optional features (PATCH, Bulk, filter, sort, ETag, password change) and limits the server supports, and its authentication schemes. RFC 7643 §5 recommends making the authentication schemes public so a client can discover how to authenticate before it has credentials.
> 6. Any three of: no discovery endpoints or Bulk; duplicate check by email rather than `userName`; email taken from `emails[0]` without checking `primary`; members in a Group create body are ignored; filters other than `eq` are not supported ([[03 - SCIM Operations, Filtering and Pagination]]); `DELETE` returns 200 instead of 204.

## Exercises

1. Add a `costCenter`-based extension of your own (`urn:ietf:params:scim:schemas:extension:examplecorp:2.0:User`) to `server.py`, expose it in `/Schemas` and `/ResourceTypes`, and create a user that uses it.
2. Change the toy server to ignore and log unknown attributes instead of rejecting them. Which RFC sentence supports each behaviour?
3. Make `userName` case-sensitive in the toy server, create `asha@example.com` and `Asha@example.com`, and list the downstream problems this causes in an app that uses email as the login name.
4. Read the `Group` schema representation in RFC 7643 §8.7.1 and compare its `members` sub-attributes with what Polis stores.

## What changed in your mental model?

Before: provisioning is a vendor-specific API, or something SSO takes care of. After: SCIM is a small, schema-driven CRUD protocol where the directory pushes and the application serves. Its rules about identifiers, case, mutability and group membership look minor and cause most integration bugs. In the Ory stack, SCIM is received by Polis, not Kratos.

## Can you explain this to a teammate?

Your product manager asks why customers want "SCIM" when you already support "SAML SSO". Explain in two minutes, using the joiner and leaver cases, what SCIM gives the customer that SSO cannot, and who has to run what.

## Red-team this design

> A SaaS app adds SCIM. It exposes `/scim/v2/Users` with one global bearer token shared by all customers. It maps the SCIM `roles` attribute straight to app roles, so a value of `admin` makes the user an app administrator. `userName` is compared case-sensitively. It ignores `active`. Group memberships are read from `groups` on the User.

What can go wrong?

> [!success]- Discussion
> - **One token for all tenants:** any customer (or anyone who steals one customer's configuration) can read and modify every other customer's users. Use a credential per directory, scoped to its tenant.
> - **`roles` mapped to admin:** any administrator of any customer's directory can create app administrators, and so can anyone who obtains the token. Map only to tenant-scoped roles, and require an explicit allow-list per tenant.
> - **Case-sensitive `userName`:** duplicate users, split histories, and possibly two accounts for one person with different permissions.
> - **Ignoring `active`:** suspended users keep access; most directories suspend with `active: false` rather than deleting.
> - **Membership from the User:** directories write membership on the Group, so memberships never arrive, and someone "fixes" it by granting access manually.

## Common interview and system-design question

*"How would you add SCIM provisioning to a multi-tenant SaaS product?"* A strong answer separates roles (the customer's directory is the client), gives each tenant its own SCIM base URL and credential, stores `externalId` per tenant, compares `userName` case-insensitively, honours `active`, takes membership from Groups and maps groups to tenant-scoped roles through explicit configuration, ignores and logs unknown attributes, and records every change for audit. Strong candidates mention discovery, ETags and the difference between suspend and delete, and consider using an existing receiver (such as Ory Polis) instead of implementing every directory's dialect.

## What to build next

Continue with [[03 - SCIM Operations, Filtering and Pagination]], which drives the same server through every operation a directory uses. Then [[Lab 15 - SCIM Provisioning]] points the scripted client at Ory Polis.

**Next:** [[03 - SCIM Operations, Filtering and Pagination]]
