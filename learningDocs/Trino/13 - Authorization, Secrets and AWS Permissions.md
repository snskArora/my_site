#trino #security

# Authorization, Secrets and AWS Permissions

> [!abstract] What you will learn
> - What Trino's `default` access control allows, and why it isn't enough for shared data.
> - How to write file-based rules, and how catalog, schema, table, query and other rules combine.
> - How row filters, column masks and impersonation work.
> - How OPA, Ranger, catalog-level rules and several access controls fit together, and what happens when OPA fails.
> - Where secrets can leak on Kubernetes, including Helm release records.
> - Which S3, Glue and KMS actions Trino needs, and how to separate read, write and exchange access.
> - How to use S3 security mapping, and what to check before relying on Lake Formation.
> - Which records to keep for audit, and how to harden a cluster.

This file covers Trino 484, Helm chart 1.45.0 and Trino Gateway 22. **Authentication** proves who a user is. **Authorization** decides what that user can do. This file covers authorization. Logins, TLS (Transport Layer Security, which encrypts connections), user mapping and group providers are in [[12 - Authentication and TLS]]. Terms such as coordinator, worker and catalog are defined in [[01 - How Trino Works]].

The main text follows the official documentation. Where the 484 code does something else, see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Summary

- **Trino has three layers to protect.** Trino rules control SQL users. IAM (AWS Identity and Access Management) controls what Trino's AWS role can do. Kubernetes permissions control who can read or change the pods and their secrets. Each layer needs its own rules.
- **The `default` access control allows almost everything.** It blocks only impersonation and graceful shutdown requests. Users can read and change data, and can view and kill each other's queries.
- **File-based rules use the first match in each section.** If a section exists and nothing matches, access is denied. If a section is missing, the result depends on the section.
- **Catalog rules set an upper limit.** A user also needs a schema or table rule. `read-only` on a catalog blocks writes, even if a table rule allows `INSERT`.
- **A row filter or column mask must be on the first table rule that matches.** A broad rule placed above it hides it.
- **Several access controls are combined with AND.** Every one of them must allow the request.
- **OPA errors don't grant access.** If Trino can't get a valid answer to an authorization request, the action fails. A successful reply that returns no filter or mask applies none, so test those policies separately.
- **File rules don't cover table procedures.** File-based access control doesn't restrict `ALTER TABLE ... EXECUTE`. Use a read-only AWS role or a read-only catalog for people who must not change data.
- **Every user of a catalog normally shares one AWS role.** IAM can't see the Trino user. Use separate catalogs with separate roles, or S3 security mapping, to separate S3 access.
- **Don't put secrets in Helm values.** Helm stores the values in its release record, even if the chart also creates a Kubernetes Secret.

## How the layers fit together

```mermaid
flowchart TB
  user["Authenticated user and groups"] --> imp["Impersonation check, if the user changes"]
  imp --> q["Query rules"]
  q --> sys["System access control: every configured system must allow"]
  sys --> cat["Catalog-level access control, if configured"]
  cat --> sql["Row filters and column masks are added to the plan"]
  sql --> role["Trino's AWS role, or the role chosen by S3 security mapping"]
  role --> aws["IAM, bucket, key, VPC endpoint and Glue policies"]
```

| Layer | What it knows | What it can't do |
|---|---|---|
| Trino system access control | Trino user, groups, enabled roles, SQL objects and columns | Stop someone who reads S3 directly with other credentials |
| Catalog-level access control | The same kind of information, for one catalog | Override a denial from the system access control |
| IAM and resource policies | AWS role, action and resource | See Trino users, rows or columns, unless S3 security mapping uses different roles |
| Kubernetes RBAC (role-based access control, the rules for who can use the Kubernetes API) | Kubernetes identity, verb and object | Control SQL |

**Someone who can read the files in S3 doesn't need Trino.** Row filters and masks protect SQL queries only. Keep users' own AWS roles away from the same buckets.

## System access control

**System access control** applies to the whole cluster, before any catalog-level checks. Set it in `etc/access-control.properties`. The documentation says to configure it on the coordinator. Operations on one worker, such as graceful shutdown, must also be configured on **all workers**.

| Name | What it allows | Use it for |
|---|---|---|
| `default` | Everything except impersonation and triggering graceful shutdown. Used if you configure nothing. | A private test cluster |
| `allow-all` | Everything, including impersonation and shutdown | Avoid it on shared clusters |
| `read-only` | Reading data and metadata, and setting session properties. It blocks operations that write data or metadata. | A cluster that must never write. It doesn't separate users. |
| `file` | What the rules in a JSON file allow | A small or medium set of rules kept in Git |
| `opa` | What your OPA policies allow | Central policies written as code |
| `ranger` | What your Ranger policies allow | A company that already runs Apache Ranger |

> [!danger] `default` isn't a multi-user security policy
> Any user who can connect can use every catalog with Trino's own credentials, including the passwords for connected databases. They can also view and kill other users' queries. Configure authentication **and** an access control before other people use the cluster.

### Using several access controls

`access-control.config-files` lists several property files, separated by commas. It replaces the default `etc/access-control.properties`.

```properties
access-control.config-files=etc/file-based.properties,etc/opa.properties
```

- Each access control is checked until one denies the request. **A request is allowed only if none denies it.**
- A second system can't give back access that the first one denied. It can only restrict access further.
- Lists, such as schemas, are filtered by each system in turn.
- Row filters from the catalog and from every system are all collected. In the code, if two sources return a mask for the same column, the query fails with `INVALID_COLUMN_MASK`.

**Documented:** several systems are complex to maintain, and each query pays for every check. Use one system unless you need a separate, simple limit.

## File-based rules

### How matching works

1. Trino reads the section for the action, such as `tables`, from top to bottom.
2. Every condition in a rule must match. A condition that you leave out matches anything. Exceptions include `new_user`, which an impersonation rule requires.
3. The conditions are Java regular expressions and must match the **whole** value. `sales` doesn't match `sales_eu`, but `sales.*` does.
4. For `group`, one matching group is enough. For `role`, one **enabled** role is enough. Group rules need a group provider, covered in [[12 - Authentication and TLS]].
5. The first matching rule decides. Trino **doesn't combine** privileges, filters or masks from later rules in that section.
6. If the section exists but nothing matches, access is denied.

In 484, `{user}` in catalog, schema and table patterns is replaced with the current user name, matched literally. It works in catalog, schema, table, function, procedure and catalog session property rules. For example, `"schema": "{user}"` gives each user a schema with their own name.

**Rule of thumb:** write object and column names in rules in **lower case**, as Trino shows them. Check this by testing every filter and mask as a restricted user.

In the code, the JSON reader rejects field names it doesn't know. This catches many spelling mistakes. It doesn't catch a wrong object name or a rule in the wrong order.

### What happens when a section is missing

| Section | If the section is missing | If it exists but nothing matches |
|---|---|---|
| `catalogs` | All catalogs are allowed | Denied, except that everyone can use `system` unless an earlier rule says otherwise |
| `schemas` | Everyone owns every schema, within the catalog limits | Not an owner |
| `tables` | Everyone has all table privileges, within the catalog limits | Denied |
| `functions` | Only `system.builtin` functions are allowed | Denied, except for `system.builtin`, which is always allowed |
| `procedures` | Only procedures in `system.builtin` are allowed | Denied |
| `system_session_properties`, `catalog_session_properties` | Users can set any session property. Catalog properties also need access to the catalog. | Denied |
| `queries` | Everyone can run queries, and can view and kill anyone's queries | Denied, except that users can always view and kill their own queries |
| `impersonation` | Denied, unless the older `principals` rules exist. They are then assumed to handle it. | Denied |
| `system_information` | Denied | Denied |
| `authorization` | Denied. This section controls changing an object's owner. | Denied |

> [!warning] A missing section can mean full access
> A file that contains only `catalogs` still lets users do everything in the catalogs it allows. A file that contains only `tables` still lets everyone own schemas and view or kill any query. For a shared cluster, write the `catalogs`, `schemas`, `tables`, `queries`, `impersonation`, session property and `system_information` sections on purpose.

### Catalog, schema and table rules together

| Catalog `allow` value | Effect |
|---|---|
| `none` | No access |
| `read-only` | Reads are possible if the other rules allow them. Writes are blocked. |
| `all` | The catalog rule adds no limit. Schema and table rules still apply. |

Older files may use `true` for `all` and `false` for `none`. Change them to the text values, because they're easier to read.

A **schema** rule has only `owner`, set to `true` or `false`. A **table** rule lists zero or more privileges:

| Action | Catalog access | Other requirement |
|---|---|---|
| `SELECT` from a table | `read-only` | `SELECT` on the table and every column used |
| Create a view that others query with the creator's permissions (a `SECURITY DEFINER` view) | `all` | `OWNERSHIP` of the view, and `GRANT_SELECT` on its tables |
| `INSERT`, `DELETE` or `UPDATE` | `all` | The matching table privilege |
| Create, drop or alter a table or view | `all` | `OWNERSHIP` of the table or view |
| Refresh a materialized view | `all` | `UPDATE` on it |
| `CREATE SCHEMA` | `read-only` | Schema ownership |
| Drop or rename a schema | `all` | Schema ownership. A rename needs it for both names. |
| `SHOW SCHEMAS`, `SHOW TABLES` and `SHOW COLUMNS` | `read-only` | At least one permission on the object, or on something inside it. `SHOW CATALOGS` is always allowed, but lists only visible catalogs. |

> [!warning] `CREATE SCHEMA` needs more access in the 484 code
> The documentation's table says `read-only` catalog access is enough. The code needs `all`, so the statement fails with `read-only`. If users need to create schemas, give them `all` on that catalog and use narrow schema and table rules. See [the differences table](#where-documentation-and-code-differ-in-484).

File rules don't apply to `information_schema`. For the `system` catalog, control the catalog itself, its tables and its procedures. Many BI tools read `system.jdbc` and `system.metadata`, so test each tool. Only administrators need most of `system.runtime`.

### Column rules, row filters and masks

A **row filter** is an SQL condition that removes rows. A **column mask** is an SQL expression that replaces a column's value. Both belong to a table rule.

| Field | Meaning |
|---|---|
| `filter` | Boolean SQL expression. Only rows where it's true are returned. |
| `filter_environment.user` | User whose permissions are checked for subqueries in the filter |
| `columns[].allow` | `false` blocks the column. A query that selects it by name fails. |
| `columns[].mask` | Expression that replaces the value |
| `columns[].mask_environment.user` | User whose permissions are checked for subqueries in the mask |

- Put the restricted rule **above** every broader rule for the same user.
- Keep the expressions simple and quick. They run as part of every query on that table.
- If a user has write privileges too, decide whether the filter makes sense for their writes. **Rule of thumb:** use separate users or groups for reading protected data and for writing it, and test both.
- If a filter reads a lookup table, use a fixed environment user with `SELECT` on that table only.
- A **view** can also limit columns and rows. Give users access to the view, not to its tables. Anyone who can change the view can change the limit.

### Functions and procedures

A connector's raw query function is usually in its `system` schema. **Documented:** functions such as `query` can read **or change** data in the connected system. Don't give people `EXECUTE` on them just because they have `SELECT`. They send SQL directly to the database, so Trino table rules, filters and masks don't apply to what that SQL reads. Limit the database account too. See [[10 - Relational and Warehouse Connectors]].

| Statement | File-based rule |
|---|---|
| `SELECT function()` | `functions` |
| `CALL catalog.schema.procedure()` | `procedures` |
| `ALTER TABLE ... EXECUTE procedure` | **None** |

> [!danger] File rules don't restrict table procedures
> **Documented:** file-based access control doesn't support privileges for table procedures, so all of them are allowed. These include `ALTER TABLE ... EXECUTE` maintenance commands, described in [[09 - Table Formats]]. If people who should only read can reach a data lake catalog, give them a separate catalog whose AWS role is read-only. You can also use an access control that checks these operations, such as OPA. Test both allowed and denied commands.

## Queries, impersonation and other controls

### Who can view and kill queries

| Access control | View or kill another user's query |
|---|---|
| `default` or `allow-all` | Allowed for everyone |
| `read-only` | Viewing is allowed. Killing is denied in the code. |
| `file` without a `queries` section | Allowed for everyone |
| `file` with `queries` | The first matching rule needs `view` or `kill` |
| `opa` | OPA decides |
| `ranger` | In the code, the user needs the `impersonate` permission on the query's owner |

Users can **always** view and kill their own queries. The query text can contain personal data or a secret that someone typed, so limit `view` as carefully as data access.

There are two main ways to kill a query: the Web UI or REST API, and `CALL system.runtime.kill_query(...)`. The procedure also needs permission to run it. With file rules, add a `procedures` rule for `system.runtime.kill_query`, and allow `kill` in `queries`.

`queryOwner` limits a query rule to queries owned by matching users. It can't be used with `execute`, because a query has no owner until it starts.

### Impersonation

**Impersonation** means connecting as one user and running a query as another. A BI tool may do this to run each query as its real user. Users can also try it with `SET SESSION AUTHORIZATION`.

1. The tool logs in with its own identity.
2. It sends the name of the user to run as.
3. The access control checks whether the tool can impersonate that user.
4. The other rules then apply to the **new** user.

- The `default` access control denies impersonation.
- In a file rule, `original_user` is the caller and `new_user` is required. `allow` defaults to `true`.
- Impersonation rules can match a user or a role, **not a group**. The same is true for `system_information`.
- `new_user` can use text captured from `original_user`, such as `$1`. **Rule of thumb:** capture only simple names, such as `([a-z0-9_]+)`, and test names that should be refused. Prefer a fixed list for powerful service accounts.
- Don't let a service account impersonate administrators or `.*`. A stolen password would then give access to every user's data.
- **Don't write new `principals` rules.** They're deprecated. Use user mapping and impersonation rules instead.

Gateway routing and resource groups may also use the user name. An unrestricted impersonation rule can therefore affect those choices too. See [[07 - Workload Management and Multiple Clusters]].

### Session properties

A **session property** changes settings for one session. Some properties raise a query's priority or time limits. If you use limits from [[07 - Workload Management and Multiple Clusters]], control the properties that can change them.

- **Allow list:** allow the few properties that users need. Add a final `false` rule, or let the section deny everything else. This is safer, but it can break a client that sets other properties.
- **Block list:** deny properties such as `query_priority` and the time limits, and allow the rest. This is easier to start with, but check it at every upgrade because new properties are allowed automatically.

Set both the system and catalog sections. Catalog properties can also change how a connector works.

### System information and worker shutdown

`system_information` covers management access. `read` allows sensitive information such as `/v1/node` and `/v1/thread`. `write` allows a worker shutdown request, sent as `PUT /v1/info/state`. If the section is missing or nothing matches, both are denied. **Documented:** `GET /v1/info`, `GET /v1/info/state` and `GET /v1/status` are always public. Limit network access to them too.

| Access control | Can a user request a worker shutdown? |
|---|---|
| `default` | No |
| `allow-all` | Yes, anyone who can reach and authenticate to the worker |
| `file` | Only with `write` in the **worker's** `system_information` rules |
| `opa` | Only if OPA allows `WriteSystemInformation` |
| `ranger` | Only with `write_sysinfo` |

- Give shutdown permission to one dedicated user. **Don't use it for people or monitoring.**
- Chart 1.45.0's shutdown option adds `read` and `write` for its shutdown user to the worker rules. The default user name is `admin`. **Change it** to a name that no person or other service can use. Its hook sends this name without a password over HTTP on `localhost`.
- A network policy must stop other pods from reaching the workers' HTTP port, except those that need it. The hook's user name is **not** a password. [[12 - Authentication and TLS]] covers secure access, and [[05 - Scaling, Upgrades and Fault Tolerance]] covers the whole shutdown process.
- Give monitoring only `read`, on both the coordinator and workers. A fixed `management.user` still needs a matching `system_information` rule. **Documented:** by default, this fixed user applies only over HTTP. Use it only where the network is restricted. See [[14 - Monitoring and Troubleshooting]].

`management.user` gives its identity to management requests over HTTP without checking a password. Don't give that user `write`.

## Loading and refreshing the rules

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `security.config-file` | Required | Set it to a local file or an HTTP address. Prefer a local file, or an HTTPS endpoint you protect. | Whoever can change the source controls access. If the HTTP endpoint is down, the rules can't be loaded. |
| `security.refresh-period` | Not set. **Documented:** Trino needs a restart to read changes. | Set it if you need updates without a restart. `60s` is a reasonable starting point. | There's a delay before access is removed. A bad file can make access checks fail. |
| `security.json-pointer` | Empty, which means the whole file | Use it if the rules are inside a larger JSON file | The wrong pointer can load the wrong object or fail |

```properties
access-control.name=file
security.config-file=/etc/trino/access-control/rules.json
security.refresh-period=60s
```

The documentation doesn't say what happens if a refresh fails. In the code:

- Trino reloads the rules when they're next needed after the period ends. There's no background timer.
- A failed reload **doesn't fall back to the old rules**. The check fails, and the next check tries again.
- Running work isn't stopped just because the rules change. To remove access now, refresh the rules, then look for that user's running queries and kill them if needed.

**Rule of thumb:** check the JSON in CI (continuous integration, automatic checks on each change), test a list of allowed and denied actions on a non-production cluster, then make the change. Keep the last working version ready for rollback.

With `type: configmap`, the chart creates the access control files. If `refreshPeriod` isn't set, a rule change updates a checksum and replaces the affected pods. If it is set, the checksum is left out: Kubernetes must update the mounted file before Trino can read it. Allow for **both** delays, and test how long it takes to remove a user's access. Kubernetes doesn't update a file mounted with `subPath`.

## Catalog-level access control

Some connectors have their own authorization setting. It's checked as well as the system access control, so both must allow an action.

| Connector | Property | Documented values |
|---|---|---|
| Iceberg | `iceberg.security` | `ALLOW_ALL`, `SYSTEM`, `READ_ONLY`, `FILE` |
| Delta Lake | `delta.security` | `ALLOW_ALL` (default), `SYSTEM`, `READ_ONLY`, `FILE` |
| Hive | `hive.security` | `allow-all` (default), `read-only`, `file`, `sql-standard` |

The names are the same in all three, but the pages write them in different cases. `SYSTEM` relies on system access control. `READ_ONLY` is a useful extra limit for a read-only catalog. `sql-standard` uses the privileges stored in the Hive metastore.

A catalog-level file uses `iceberg.security=FILE` (or the matching property) and `security.config-file`. Its rules leave out `catalog`, and its session section is called **`session_properties`**. Functions are **denied** if the section is missing, unlike in the system file.

**Rule of thumb:** keep all user rules in one system access control, and use catalog-level `READ_ONLY` as a second limit. If some rules are in catalog files and others are in the system file, it's easier to miss one. Change this only if a catalog team must manage its own rules, and test the combined result.

## OPA

**OPA** (Open Policy Agent) is a separate policy service. Its policies use a language called **Rego**. Trino sends OPA the user, groups, query ID and action. OPA replies with a decision.

### Requests and responses

**Documented:** a request from Trino has `context` and `action` as its top-level fields. Rego policies read them as `input.context` and `input.action`.

| Part | Contents |
|---|---|
| `context.identity` | `user`, `groups`, and any selected extra credentials |
| `context.queryId` and `context.softwareStack.trinoVersion` | The query and the Trino version |
| `action.operation` | For example, `SelectFromColumns`, `FilterTables` or `WriteSystemInformation` |
| `action.resource` | The catalog, schema, table, columns or other object. Batched requests use `filterResources`. |
| `action.targetResource` and `action.grantee` | A new name or the receiver of a grant. Fields that don't apply are left out. |

**Documented:** OPA's answer must contain a boolean (`true` or `false`) `allow` field. The examples use an OPA address that ends in `/allow`.

> [!warning] The 484 code uses `input` and `result`
> The code puts `context` and `action` inside a top-level `input` object. This is what OPA's data API needs for the documented Rego policies to work. A custom service must read that object. The code also reads a boolean called `result` at the top level of the HTTP response. If `result` is missing, access is denied. OPA's data API puts the value of the requested rule in `result`, so a URL that points directly to your `allow` rule works with this code. A custom service that returns only `{"allow": true}` doesn't. See [the differences table](#where-documentation-and-code-differ-in-484).

Trino doesn't send certain permission changes, such as grants and role changes, to OPA. `opa.allow-permission-management-operations` allows or denies **all** of them. The default, `false`, denies them. `SHOW ROLES`, `SHOW CURRENT ROLES` and `SHOW ROLE GRANTS` are always allowed.

### Batched filtering

Listing objects can require thousands of decisions. Without `opa.policy.batched-uri`, Trino sends one request for each item. With it, Trino sends the items in `filterResources`, and OPA returns the **index numbers** of the allowed items, starting at 0. An empty list, or a null value, denies every item.

`FilterColumns` is different. The documentation's policy example handles one table resource whose list contains many columns. Copy that special case, and test a table with both allowed and denied columns. A policy that works for tables may not work for `FilterColumns`.

### Row filters and column masks in OPA

| Property | Response | Default |
|---|---|---|
| `opa.policy.row-filters-uri` | A list of objects with `expression` and an optional `identity`. All filters apply. | Not set: no filters |
| `opa.policy.column-masking-uri` | At most one mask for each column | Not set: no masks |
| `opa.policy.batch-column-masking-uri` | A list with `index` and `viewExpression`, for many columns in one request. It **replaces** the single-column URI. | Not set |

Allowing a query doesn't apply its filters. Trino asks for filters and masks **separately**. `identity` runs the expression as another user, so use a user with few permissions.

> [!warning] A missing filter or mask isn't an error
> If the filter or mask URI isn't set, the documentation says none is applied. In the code, a **successful** response also applies none if it has no row filters, no single-column mask or an empty list of batched masks. If a batched mask response has no `result` at all, the code rejects it. For the most sensitive data, also limit access in the main `allow` policy, such as by allowing access to a safe view only. Then a missing filter doesn't expose the original table. Test the real responses with Trino, not only the Rego rules.

### When OPA fails or is slow

The documentation doesn't describe failures. In the 484 code:

| OPA response | Result |
|---|---|
| Valid reply that allows the action | Allowed |
| Valid reply that denies the action, or has no decision the code can read | Denied. For a listing, the item is hidden. |
| 404 | `PolicyNotFound` error |
| Any other response outside 200-299 | Server error exception |
| Invalid response, connection failure or timeout | Error. **The request isn't allowed.** |
| An error while getting a filter or mask | Error. Trino doesn't continue without it. |

There's no option to allow access when OPA fails. OPA is therefore part of Trino's **availability**. Slow replies delay analysis and metadata requests, and many single-item requests can overload OPA.

- **Rule of thumb:** run OPA close to the coordinator. Chart 1.45.0 can run it as a sidecar (a helper container in the same pod), listening on `127.0.0.1` by default. Keep that address, because OPA's API can change policies and the chart doesn't add authentication to it.
- If `opa.enabled` is true and `accessControl` is empty, the chart connects Trino to the sidecar. If you set `accessControl`, you must add the OPA properties yourself. The sidecar runs only with the coordinator, so configure worker shutdown access **separately**.
- Set a timeout with `opa.http-client.request-timeout`. **Documented:** `opa.http-client.*` uses Trino's HTTP client settings, and the general request timeout default is `5m`. Test what OPA uses on your cluster. Choose a timeout after measuring normal response times. If it's too short, good queries fail. If it's too long, users wait too long when OPA is down.
- Measure OPA response times, errors and request rates. Turn on batching before your catalogs grow. Test a restart and an outage.
- `opa.log-requests` and `opa.log-responses` default to `false`. **Keep them off in normal use.** They log whole messages and produce a lot of data. If you forward extra credentials, request logs contain them.

## Ranger

**Apache Ranger** manages policies in a central service. The Trino plugin supports table and column policies, row filters, column masks and audit logs. **Documented:** Ranger 2.5.0 and later include the required Trino service definition.

Trino needs `access-control.name=ranger`, `ranger.service.name` and the Ranger plugin files. Don't forget these policies:

| Need | Ranger policy |
|---|---|
| Run any query | `execute` on Query ID `*` |
| Run queries as yourself | `impersonate` on your own Trino user |
| Use `system.runtime.kill_query` | `execute` on that procedure. In the code, killing another user's query also needs `impersonate` on its owner. |
| Shut down a worker | `write_sysinfo` |
| Read `/metrics` | `read_sysinfo` |

In the code, `impersonate` on another user also lets someone view and kill that user's queries. Don't give out the permission without thinking about this.

Superusers and supergroups bypass normal policy checks, so keep these lists short. Protect connections to Ranger and its audit store, test policy changes and measure the delay before they apply. Ranger's XML files can contain passwords, so treat them as secrets.

> [!question] Verify against current documentation
> The Trino 484 documentation doesn't say how long the plugin uses old policies if the Ranger service is down. This file makes no claim about that. Check the Ranger version you run, and test an outage and a removed permission.

### Choosing an access control

| Need | Good starting choice | Cost |
|---|---|---|
| Clear rules for a small number of groups, changed in Git | `file` | No policy for table procedures. A long file is hard to check. |
| Policies shared by several services, or decisions based on more information | `opa` | Another service that must be fast and available, plus Rego tests |
| An existing Ranger team, policy screens and Ranger audit | `ranger` | Several services and plugin files to run |
| A cluster that must never write | `read-only`, plus a read-only AWS role | No separation between users |

**Rule of thumb:** start with `file` if you have no policy service, but use read-only AWS roles for read-only catalogs. The best choice depends on your existing systems. Test it with real allowed and denied requests, not just a feature list.

## Trino Gateway

**Documented:** Gateway 22's authentication and authorization protect its own UI and APIs. **They don't protect Trino queries.** It passes Trino requests through without checking them, unless you set up the optional feature that turns a client certificate into a JWT (JSON Web Token, a signed identity message).

- Put authentication and access control on **every** Trino cluster. If blue and green clusters have different rules, users' access changes when traffic moves.
- Block direct access to clusters if clients should go through the Gateway. **A network block doesn't replace Trino authentication.**
- Gateway has `admin`, `user` and `api` privileges. `admin` can use the editor to change clusters, and `api` can use the APIs that change clusters. Give people only what they need.
- The certificate feature doesn't change the user name the client sends, unless `overrideTrinoUser: true` is set. Otherwise, the Trino cluster's impersonation rules decide whether the client can use that name. Setting it to `true` stops impersonation behind the Gateway.
- Use TLS for Gateway's own logins. Its preset passwords, OAuth client secret, LDAP password, signing keys and database password are all secrets.

The Gateway page says a cluster with no access control file allows impersonation. Trino's own page says its default denies it. This file uses the Trino page, which is the more specific one. **Set impersonation rules anyway, so you don't depend on a default.**

## Secrets

### Reading secrets in Trino

**Environment variables:** `${ENV:NAME}` works in any Trino properties file, including `config.properties` and catalog files. Here is an example for a JDBC catalog:

```properties
connection-password=${ENV:DB_PASSWORD}
```

**Secrets providers:** a provider reads secrets from somewhere else. Trino 484 includes a **keystore** provider, which reads a password-protected file. You can also install a custom provider as a plugin. Set them up in `secrets.toml`, then use `${section-name:key}` in the properties:

```toml
[env]
secrets-provider.name = "env"

[example-keystore]
secrets-provider.name = "keystore"
keystore-file-path = "/etc/trino/secrets.p12"
keystore-type = "pkcs12"
keystore-password = "${ENV:TRINO_KEYSTORE_PASSWORD}"
```

> [!warning] `secrets.toml` replaces the built-in environment lookup
> **Documented:** if you add `secrets.toml` without `[env]`, existing `${ENV:...}` references in Trino's configuration stop working. Add the section shown above. Put the same providers, keystore and variables on every server that reads the references.

The documentation only promises this for **properties files**. Don't assume `${ENV:...}` works inside `rules.json`, the S3 mapping JSON, `password.db` or Ranger's XML. Treat the whole file as a secret if it holds one.

A keystore keeps passwords out of the properties, but someone with both the keystore and its password can read them. For a custom provider, check where it caches secrets, how it handles changes and outages, and what it logs.

### Kubernetes Secrets and where they leak

A **Kubernetes Secret** stores sensitive data separately from normal configuration. It's **base64-encoded**, which is a way to write data as text, not encryption. **Documented:** by default, Kubernetes stores Secrets unencrypted in etcd, its database. Someone who can create a pod in a namespace can use that pod to read any Secret there. This includes creating a Deployment.

| Place | What can leak | What to do |
|---|---|---|
| Helm values and release records | **Every value you pass**, even if the chart puts it in a Secret | Refer to a Secret that already exists. Limit access to Helm's records. |
| Git, CI logs and rendered templates | Values files, `--set` arguments, and YAML with base64 Secrets | Never commit or print secret values. Check old Git commits and CI files too. |
| ConfigMaps | `catalogs`, properties, access rules and other chart configuration | Put only references such as `${ENV:NAME}` in them. |
| Pod environment | Secrets set with `secretKeyRef` or `envFrom` | Limit `exec`, debug access and pod creation. Don't print the environment. |
| Mounted files | Secret volumes, keystores and S3 mappings with keys | Mount only the needed files as read-only. Limit pod and node access. |
| Heap dumps, core dumps and crash files | Secrets and table data that were in memory | Store them in a restricted, encrypted place, or turn them off after weighing the cost to debugging. |
| SQL text, the Web UI and event listeners | Passwords typed into SQL, and personal data in queries | Don't put secrets in SQL. Limit query viewing and event data. |
| Debug logs | OPA messages with extra credentials, and other sensitive requests | Turn on debug logs only for a short time. Limit who can read them. |
| Local disk and backups | Spill, cache and other data that pods write | Encrypt it, limit host access and plan how it's removed. |

**Documented:** Helm stores release information in Secrets in the release's namespace by default. The information includes the chart and values files, so it may contain sensitive data. With the ConfigMap storage option, people who can read ConfigMaps may see those values too.

> [!danger] Don't put passwords in chart values
> `auth.passwordAuth` and `auth.groups` create Kubernetes Secrets, but their values are **still** in the Helm release record. A hashed password there can be attacked offline. Use `auth.passwordAuthSecret` and `auth.groupsAuthSecret` to refer to existing Secrets. Removing a value in a new release doesn't clear older release records. If a secret leaks, **change it first**, then clean up the copies.

`CREATE CATALOG` with dynamic catalog management has the same kind of risk. **Documented:** the complete statement is logged and shown in the Web UI, including any passwords. Use secret references instead, and check who can use `CREATE CATALOG` and view queries.

### Changing a secret

| How Trino gets the secret | What happens when the Secret changes |
|---|---|
| Environment variable | **Rule of thumb:** replace the pods, because a running process keeps its old environment. |
| Whole Secret mounted as a volume | Kubernetes updates the file after a delay. Trino or the plugin must also read it again. |
| File mounted with `subPath` | **Documented:** Kubernetes doesn't update it. Replace the pod. |
| Custom provider | It depends on the provider. Check its documentation and test it. |

1. Create a new password or key while the old one still works, if the other system supports this.
2. Update the Kubernetes Secret or provider.
3. Replace the pods in a controlled way. Remember that replacing the coordinator ends its running queries in the default mode. See [[05 - Scaling, Upgrades and Fault Tolerance]].
4. Check that **new** connections use the new secret. Then remove the old one and check that it fails.

Internal shared secrets and login keys have extra steps. See [[12 - Authentication and TLS]]. Use Pod Identity or IRSA for AWS instead of long-term access keys, as explained below.

## AWS permissions

### Which identity is used

EKS **Pod Identity** and **IRSA** (IAM Roles for Service Accounts) give pods temporary AWS credentials. [[04 - Deploying Trino on EKS]] explains how to set up either one. The main points are:

- For Pod Identity, leave `s3.auth-type=DEFAULT`. `WEB_IDENTITY` uses the IRSA token and doesn't work with Pod Identity alone.
- An old IRSA annotation or static key can be found **before** Pod Identity. Confirm the role with AWS CloudTrail, AWS's record of API activity.
- The chart gives the coordinator and workers the same service account. Both can therefore get the same pod role. **Don't assume only the coordinator can use Glue, or only the workers can use S3.**
- Stop pods from using the EC2 node's role through the instance metadata service, and keep that role small. Test this on the network setup you use.
- S3, Glue and the exchange have separate credential settings. Check all three.

### S3 actions for tables

These actions come from the native S3 file system in the 484 source. The AWS authorization reference shows which IAM action each call needs.

| Trino's S3 call | IAM action | Used for |
|---|---|---|
| `ListObjectsV2` | `s3:ListBucket` on the **bucket** | Listing files and directories |
| `GetObject` and `HeadObject` | `s3:GetObject` on objects | Reading data, metadata and file sizes |
| `PutObject`, and creating, uploading and completing a multipart upload | `s3:PutObject` on objects | Writing files. A **multipart upload** sends a large file in parts. |
| `AbortMultipartUpload` | `s3:AbortMultipartUpload` on objects | Cleaning up a failed upload |
| `DeleteObject` and `DeleteObjects` | `s3:DeleteObject` on objects | Failed writes, table deletion and maintenance |

- The 484 S3 file system doesn't rename or copy objects. It doesn't need `s3:ListMultipartUploadParts`, and this table doesn't include actions for object versions.
- **Documented:** by default, AWS lets the bucket owner and whoever started a multipart upload stop it. **A VPC endpoint policy doesn't do this automatically**, so allow the action there too.
- Trino sends the configured `s3.canned-acl`. If you set a special ACL (access control list, S3's older permission system), you may also need `s3:PutObjectAcl`. Leave it at `NONE` if you can.
- Read-only maintenance doesn't exist: procedures that expire snapshots, remove orphan files or rewrite files need write access, and often delete access too.
- With AWS-managed S3 Tables, another catalog or an S3-compatible store, the required permissions can be different. This table doesn't cover them.

The `s3:prefix` condition limits which paths `s3:ListBucket` can list. **Rule of thumb:** allow the exact warehouse prefix and everything below it. Test table creation, partition discovery and maintenance, because operations can list different parent paths.

### KMS actions

**KMS** (AWS Key Management Service) manages encryption keys. These permissions are for **SSE-KMS**, where S3 encrypts objects with a KMS key. The actions come from the AWS S3 guide.

| Action | KMS permission |
|---|---|
| Read an object | `kms:Decrypt` |
| Write an object in one request | `kms:GenerateDataKey` |
| Multipart upload | `kms:GenerateDataKey` **and** `kms:Decrypt` |

A role that only reads data needs `kms:Decrypt`. A role that writes data needs **both**, because Trino can use multipart uploads. The role's policy and the key policy must allow access. For access across accounts, both accounts need to allow it. Use the **full key ARN** (Amazon Resource Name, an AWS resource identifier). An S3 **Bucket Key** reduces KMS requests, but it changes the KMS encryption context from the object ARN to the bucket ARN. Check any key policy that uses that context.

This doesn't cover encryption of Glue metadata, which has its own KMS setup. Check the Glue settings and AWS's documentation before limiting that key.

### Glue actions

These actions come from the calls in Trino 484's Hive and Iceberg Glue code, checked against the AWS authorization reference. **Glue** here means the AWS Glue Data Catalog, which stores table metadata.

| Task | Glue actions |
|---|---|
| List and read schemas and tables | `glue:GetDatabase`, `glue:GetDatabases`, `glue:GetTable`, `glue:GetTables` |
| Read Hive partitions | `glue:GetPartition`, `glue:GetPartitions`, `glue:BatchGetPartition` |
| Read Hive column statistics | The AWS operation map lists `glue:GetTable` and `glue:GetPartition` |
| Create or delete schemas | `glue:CreateDatabase`, `glue:DeleteDatabase` |
| Create, change or delete tables | `glue:CreateTable`, `glue:UpdateTable`, `glue:DeleteTable` |
| Change Hive partitions | `glue:BatchCreatePartition`, `glue:BatchUpdatePartition`, `glue:UpdatePartition`, `glue:DeletePartition` |
| Change Hive column statistics | The AWS operation map lists `glue:UpdateTable` and `glue:UpdatePartition` |
| Read Hive user-defined functions | `glue:GetUserDefinedFunction`, `glue:GetUserDefinedFunctions` |
| Change Hive user-defined functions | `glue:CreateUserDefinedFunction`, `glue:UpdateUserDefinedFunction`, `glue:DeleteUserDefinedFunction` |

- The **Iceberg** Glue catalog needs the database and table actions, not the Hive partition or column statistics actions. Every Iceberg commit needs `glue:UpdateTable`, including a commit from table maintenance.
- In the Hive Glue code, a table **rename** reads the old table, creates a new one and deletes the old one. It needs all three permissions.
- AWS also defines separate IAM actions with names such as `glue:GetColumnStatisticsForTable`. The operation map used for this file instead lists the table and partition actions above. If a request is denied, use the action name in the error or CloudTrail, then test that one addition.
- **Documented:** a table action needs access to the **table, database and catalog** ARNs. Deleting a database also needs access to everything inside it. Restrict what users can list in Trino too.
- A Glue resource policy, another account, a nested catalog or Lake Formation can add more requirements.

### Separate read and write roles

| Design | How it works | Good for | Limits |
|---|---|---|---|
| Separate Trino releases | Each release has a service account and pod role | Strong separation between workloads | More clusters to run |
| **Separate catalogs in one cluster** | For example, `lake_ro` and `lake_rw` use different S3 and Glue roles. Trino rules decide who can use each one. | Most teams with a few access levels | The pod role can assume both roles. Someone who takes over a pod may use both. |
| S3 security mapping | Trino picks an S3 role by user, group or path | Different S3 access inside one catalog | It only changes **S3** access, not Glue access. It also needs careful tests. |
| One role for everything | Trino rules are the only separation between SQL users | A small, trusted environment | A mistake in Trino's rules can allow writes. |

For separate catalogs, set the following in each catalog. Use a different role for `lake_rw`:

```properties
connector.name=iceberg
iceberg.catalog.type=glue
iceberg.security=READ_ONLY
fs.s3.enabled=true
s3.region=eu-west-1
s3.auth-type=IAM_ROLE
s3.iam-role=arn:aws:iam::111122223333:role/trino-lake-read
hive.metastore.glue.region=eu-west-1
hive.metastore.glue.iam-role=arn:aws:iam::111122223333:role/trino-lake-read
```

The pod role needs `sts:AssumeRole` for exactly these roles, and each role's trust policy must trust the pod role. STS (AWS Security Token Service) issues temporary credentials. Don't let the pod role read or write the buckets directly. Otherwise, a catalog that forgets `s3.iam-role` still works with too much access. Static Glue keys take priority over the Glue role, so remove them.

### The exchange bucket

Fault-tolerant execution can store temporary task output in S3. [[05 - Scaling, Upgrades and Fault Tolerance]] explains the exchange. Use a **dedicated bucket**, or at least a dedicated prefix. This data can contain rows that users aren't allowed to see.

The exchange lists a prefix, reads and writes objects, uses multipart uploads, stops failed uploads and deletes files. It needs:

- `s3:ListBucket` on the bucket, limited to the exchange prefix.
- `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on objects under that prefix.
- With SSE-KMS, `kms:GenerateDataKey` and `kms:Decrypt` on the exchange key.

Use `exchange.s3.iam-role` to choose a role for the exchange on both coordinator and workers. It can't be used with static keys. Don't give people or data tools access to this bucket. Keep Trino's own exchange encryption on, use S3 bucket encryption too, and add lifecycle rules for leftover files and incomplete uploads. Make the lifetime longer than the longest query.

> [!warning] The documentation says exchange access keys are required
> The fault-tolerant execution page says the exchange needs an S3 access key and secret key for AWS S3. The code also works without them, using an IAM role or the AWS SDK's default credentials. Long-lived keys are riskier, so test a pod role first. [[05 - Scaling, Upgrades and Fault Tolerance]] lists this difference.

#### The `committed` object has no encryption headers

**This is true for 484.** When a task's output is complete, the exchange uploads an empty `committed` object. The normal uploads add headers for `exchange.s3.sse.type`. The code that creates this object doesn't:

| Request | Encryption headers when SSE is configured |
|---|---|
| Upload one data object | Yes |
| Start a multipart data upload | Yes |
| Upload the empty `committed` object | **No** |

S3 still encrypts the object, using the **bucket's** default encryption. This isn't an unencrypted object. But a bucket policy checks the **request**:

- A policy that denies every `s3:PutObject` **without** `x-amz-server-side-encryption` or a KMS key header also denies `committed`. Data files can upload correctly, and the task still fails at the end.
- Setting `exchange.s3.sse.type` or `exchange.s3.sse.kms-key-id` **doesn't fix this**, because those settings don't apply to this request.
- If default encryption uses SSE-KMS, the role still needs access to **that default key**. If this key is different from `exchange.s3.sse.kms-key-id`, allow both keys. Using the same key for both is simpler.

**Rule of thumb:** for this dedicated bucket, set the required encryption as the bucket default. Don't require the header on every upload. You can deny a **wrong** encryption value or KMS key when the header **is present**, while still allowing requests without it. Don't use a `StringNotEquals` denial alone: **AWS documents** that negated conditions such as this also match when the key is missing. Add a check that the key is present, such as `"Null": {"s3:x-amz-server-side-encryption-aws-kms-key-id": "false"}`. If your security rules require a header on every upload, discuss an exception for exchange objects with their owners. Then run a complete query with `retry-policy=TASK`, because a manual upload test doesn't make this request.

### S3 security mapping

**S3 security mapping** chooses S3 credentials from the Trino user, group and S3 path. Turn it on with `s3.security-mapping.enabled=true`. Set either `s3.security-mapping.config-file` or `s3.security-mapping.config-uri`.

- The **first matching entry** decides. All of its `user`, `group` and `prefix` conditions must match.
- If there's no match and no default, access is **denied**.
- `iamRole` is the default role for the entry. `allowedIamRoles` is the list a client can choose from with an **extra credential**, which is an extra value sent with the connection.
- To accept a role that way, set `s3.security-mapping.iam-role-credential-name`. Clients can only choose a role listed in the matching entry. Leave this off unless users need it.
- **Documented:** an entry must have at least one setting. `useClusterDefault` is the exception: use it in a default entry, without any other settings, to use the normal S3 configuration. Think carefully before using it, because it can give everyone the cluster's broad role.
- **Documented:** `kmsKeyId` is a KMS key for **client-side** encryption, which encrypts data before it's sent. `allowedKmsKeyIds` lists the keys a client can choose.
- **Documented:** to allow clients to choose SSE-C keys, the entry uses `allowedSseCustomerKey`. **SSE-C** is S3 encryption with a key you supply.
- `roleSessionName` can include `${USER}`, which helps you find users in CloudTrail. It can only be used with `iamRole`. The documented default is `trino-session`.
- `s3.security-mapping.refresh-period` isn't set by default, so changes aren't reloaded. If it's set, allow for that delay when removing access.

> [!warning] Three mapping details differ in the 484 code
> **`kmsKeyId` alone:** the documentation allows entries with any one setting, and its example has `kmsKeyId` only. The code needs a role, allowed roles or access keys in every entry, unless the entry uses `useClusterDefault`. It rejects that example. **`allowedSseCustomerKey`:** the code expects the plural `allowedSseCustomerKeys` and rejects unknown names. In both cases, the mapping can't be loaded, so S3 access fails. **Client-side encryption:** the code uses `kmsKeyId` for **server-side** encryption, so don't rely on it to encrypt data before it leaves Trino. Check these fields on a test cluster. See [the differences table](#where-documentation-and-code-differ-in-484).

**Protect the mapping as carefully as IAM policy.** Anyone who can change it can change S3 access. Use roles, not access keys in JSON. Keep `prefix` values ending in `/`, such as `s3://example-lake/sales/`. Without the final `/`, a prefix such as `sales` can also match `sales-private`.

Security mapping doesn't hide metadata or replace Trino's table rules. Views may run with another user's identity, and background or metadata requests may use unexpected users. Test the **actual** SQL, views and maintenance. Decide whether different users can safely share each local disk cache, and test that restriction. See [[08 - Object Storage, File Formats and Caching]].

### Lake Formation

**AWS Lake Formation** adds permissions for data lakes and the Glue Data Catalog. The Trino 484 documentation and connector source have no Lake Formation settings. **Don't assume open-source Trino applies Lake Formation row, column or cell rules** because it uses Glue.

AWS's page for **hybrid access mode** says:

- Principals who have **opted in** need both Lake Formation and IAM permissions for that data. Others still use IAM permissions only.
- For a location in hybrid mode, Lake Formation only enforces creating tables, creating partitions and updating tables by default.
- For a resource that isn't registered, users need only IAM permissions when the `IAMAllowedPrincipals` group has access to it.

Trino uses its AWS role, not each SQL user's AWS identity. If Lake Formation is already used in the account, ask its administrators whether the locations are registered, whether hybrid mode is on, and which permissions Trino's roles have. Test both Glue and S3 access. Use Trino's access control for SQL users, rows and columns.

> [!question] Verify against current documentation
> This file doesn't claim that Trino 484 supports Lake Formation temporary credentials or fine-grained rules. Don't depend on them unless your distribution's documentation says it supports them, and you have tested both allowed and denied access.

## Audit

**Audit** records should help you answer who did what, as which user, to which data, and through which AWS role. No single record has everything.

| Source | What it helps answer | Limits |
|---|---|---|
| Trino event listener | Who ran which query, and what happened | Query text can contain secrets. Plan for failed delivery and a coordinator crash. |
| `system.runtime.queries` and the Web UI | What's running now, or ran recently | Temporary history. Viewing it needs its own rules. |
| OPA decision logs or Ranger audit | Why access was allowed or denied | Depends on your policy service and where it stores records. OPA logs can include sensitive input. |
| CloudTrail | Which AWS role used Glue, KMS or STS. S3 object reads and writes need **data events**, which are off by default. | Shows the AWS role, not the SQL user. Data events cost extra. |
| Kubernetes audit logs | Who used the Kubernetes API to read Secrets, use `exec` or change pods | You must turn them on and choose what to record. |
| Git and CI history | Who changed access rules, IAM roles and Helm values | Must never contain secret values. |

Trino 484 documents HTTP, Kafka, MySQL and OpenLineage event listeners. Choose and monitor one as described in [[14 - Monitoring and Troubleshooting]]. The query ID, user and time help match its records to the others. `${USER}` in an S3 mapping's `roleSessionName` can help link S3 access to the Trino user.

**Rule of thumb:** store audit records somewhere Trino administrators can't delete them. Limit access, set how long to keep them, and test that a sample **allowed** query, a **denied** query and a **failed** query can be found. Check whether each source records the query text, personal data or client credentials.

## Worked examples

### Example 1: a shared cluster's access rules

> [!info] Illustrative rules
> These were built from the 484 file-based access control documentation and source. The JSON was parsed, and its expected decisions were checked with a small model of the source's matching rules. It wasn't run in Trino. All names are placeholders.

The goal:

- `platform` manages the cluster and all data.
- `etl` reads and adds to `lake.sales`, and owns everything in `lake.staging`.
- `analysts` can read `lake.sales`. In `customers`, they see only EU rows, a masked email and no tax ID.
- `bi-service` can run queries as users whose names start with `analyst_`.
- Monitoring can read management information, but can't shut down workers.

```json
{
  "catalogs": [
    {"group": "platform", "catalog": ".*", "allow": "all"},
    {"group": "etl", "catalog": "lake", "allow": "all"},
    {"group": "analysts", "catalog": "lake", "allow": "read-only"},
    {"catalog": "system", "allow": "read-only"},
    {"catalog": ".*", "allow": "none"}
  ],
  "schemas": [
    {"group": "platform", "owner": true},
    {"group": "etl", "catalog": "lake", "schema": "staging", "owner": true},
    {"owner": false}
  ],
  "tables": [
    {
      "group": "platform",
      "privileges": ["SELECT", "INSERT", "DELETE", "UPDATE", "OWNERSHIP", "GRANT_SELECT"]
    },
    {
      "group": "etl",
      "catalog": "lake",
      "schema": "staging",
      "privileges": ["SELECT", "INSERT", "DELETE", "UPDATE", "OWNERSHIP"]
    },
    {
      "group": "etl",
      "catalog": "lake",
      "schema": "sales",
      "privileges": ["SELECT", "INSERT"]
    },
    {
      "group": "analysts",
      "catalog": "lake",
      "schema": "sales",
      "table": "customers",
      "privileges": ["SELECT"],
      "filter": "region = 'EU'",
      "columns": [
        {"name": "tax_id", "allow": false},
        {"name": "email", "mask": "'hidden'"}
      ]
    },
    {
      "group": "analysts",
      "catalog": "lake",
      "schema": "sales",
      "privileges": ["SELECT"]
    },
    {
      "catalog": "system",
      "schema": "jdbc|metadata",
      "privileges": ["SELECT"]
    },
    {"privileges": []}
  ],
  "procedures": [
    {
      "group": "platform",
      "catalog": "system",
      "schema": "runtime",
      "procedure": "kill_query",
      "privileges": ["EXECUTE"]
    }
  ],
  "queries": [
    {"group": "platform", "allow": ["execute", "view", "kill"]},
    {"allow": ["execute"]}
  ],
  "impersonation": [
    {"original_user": "bi-service", "new_user": "analyst_[a-z0-9_]+", "allow": true}
  ],
  "system_session_properties": [
    {"group": "platform", "allow": true},
    {"property": "join_distribution_type", "allow": true},
    {"allow": false}
  ],
  "catalog_session_properties": [
    {"group": "platform", "allow": true},
    {"allow": false}
  ],
  "system_information": [
    {"user": "trino-metrics", "allow": ["read"]}
  ]
}
```

| Request | Result | Why |
|---|---|---|
| `analysts` selects `email` from `customers` | Allowed, with the EU filter and mask | The `customers` rule comes before the broader `sales` rule. |
| `analysts` selects `tax_id` | Denied | The column has `allow: false`. |
| `analysts` selects from `lake.sales.orders` | Allowed | The broader `sales` rule matches. |
| `analysts` inserts into `orders` | Denied | The catalog is `read-only`, and the table rule has only `SELECT`. |
| `etl` inserts into `orders` | Allowed | The catalog is `all`, and the table rule has `INSERT`. |
| `etl` drops `orders` | Denied | There is no `OWNERSHIP`. |
| A user in **both** `etl` and `analysts` selects `tax_id` | **Allowed, without the filter** | The `etl` table rule matches first. Don't put one person in both groups, or add an earlier rule for that combination. |
| An analyst views another user's query | Denied | The last query rule has only `execute`. |
| `bi-service` runs as `analyst_ana` | Allowed | The whole name matches. |
| `bi-service` runs as `platform_ana` | Denied | Nothing matches. |
| An analyst sets `query_priority` | Denied | The final rule blocks it. |
| `trino-metrics` requests a worker shutdown | Denied | It has only `read`. |

> [!warning] File rules don't control table procedures
> The JSON above doesn't stop `ALTER TABLE ... EXECUTE`. If analysts must not change data, put them on a separate catalog with a read-only AWS role, as shown above.

The JSON isn't ready to use as it is. Test your BI tool's startup queries, because it may need more `system` tables or session properties. Make sure `trino-metrics` is a real authenticated service user, and the groups come from a provider you trust.

### Example 2: access rules in the Helm chart

> [!info] Illustrative Helm values
> These were built from chart 1.45.0's access control templates. They weren't rendered or deployed. They use a short sample policy: replace `rules.json` with your tested policy, such as Example 1, before use. Names are placeholders.

```yaml
# helm-values
accessControl:
  type: configmap
  refreshPeriod: 60s
  configFile: rules.json
  coordinator:
    rules:
      rules.json: |-
        {
          "catalogs": [{"group": "platform", "allow": "all"}],
          "queries": [{"group": "platform", "allow": ["execute", "view", "kill"]}],
          "system_information": [{"user": "trino-metrics", "allow": ["read"]}]
        }
  worker:
    rules:
      rules.json: |-
        {
          "system_information": [{"user": "trino-metrics", "allow": ["read"]}]
        }
worker:
  gracefulShutdown:
    enabled: true
    gracePeriodSeconds: 120
    user: trino-shutdown
  terminationGracePeriodSeconds: 600
```

The chart adds `read` and `write` for `trino-shutdown` to the worker's `system_information`. The coordinator doesn't need this rule for a worker shutdown. The smallest grace period the chart accepts is `2 × 120 = 240` seconds, but that leaves no time for tasks to finish. This example leaves `600 - 240 = 360` seconds for tasks and other work. **This isn't enough for every workload.** Choose a value using [[05 - Scaling, Upgrades and Fault Tolerance]].

The rules are in ConfigMaps, so never put a secret in an expression. This short policy lets `platform` do everything the chart's policy allows, and blocks other users from all catalogs except `system`. Missing sections still have the defaults described above. Use a complete policy.

### Example 3: an OPA decision

> [!info] Illustrative request and reply
> These were built from the 484 OPA documentation and source. The JSON was parsed, but not sent to OPA. The request and replies use the **documented** form. The 484 code wraps them in `input` and `result`, so read the warning below before you build a custom service or a test. Names are placeholders.

The documented request has `context` and `action` at the top level:

```json
{
  "context": {
    "identity": {"user": "analyst_ana", "groups": ["analysts"]},
    "queryId": "20261201_120000_00001_example",
    "softwareStack": {"trinoVersion": "484"}
  },
  "action": {
    "operation": "SelectFromColumns",
    "resource": {
      "table": {
        "catalogName": "lake",
        "schemaName": "sales",
        "tableName": "orders",
        "columns": ["order_id", "total"]
      }
    }
  }
}
```

The documented answer has a boolean `allow` field:

```json
{"allow": true}
```

For a batched listing with three items, this documented answer allows items 0 and 2 only:

```json
[0, 2]
```

> [!warning] The real HTTP messages in 484 are different
> The code sends `{"input": {"context": ..., "action": ...}}`. It expects `{"result": true}` for one decision and `{"result": [0, 2]}` for a batch. With OPA's data API and a URL for each rule, as below, OPA handles both wrappers. See [the differences table](#where-documentation-and-code-differ-in-484).

These settings use an OPA sidecar on the coordinator:

```properties
access-control.name=opa
opa.policy.uri=http://127.0.0.1:8181/v1/data/trino/allow
opa.policy.batched-uri=http://127.0.0.1:8181/v1/data/trino/batch
opa.policy.row-filters-uri=http://127.0.0.1:8181/v1/data/trino/rowFilters
opa.policy.batch-column-masking-uri=http://127.0.0.1:8181/v1/data/trino/batchColumnMasks
```

Your Rego policy must have rules for all four paths. Use a default of **`false`** for `allow`, unlike the documentation's short filter and mask examples, which use `true`. Never use HTTP to an OPA service on another pod or host without protecting the connection.

### Example 4: a role that only reads data

> [!info] Illustrative IAM policy
> This was built from the S3 and Glue calls in the 484 source, AWS's authorization reference and its guides to Glue ARNs and SSE-KMS. It was parsed, but not tested in AWS. The Region, account, names and key are placeholders. It's for one Iceberg Glue database called `sales`, stored under one S3 prefix.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListSalesPrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::example-lake",
      "Condition": {
        "StringLike": {"s3:prefix": ["sales", "sales/*"]}
      }
    },
    {
      "Sid": "ReadSalesObjects",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-lake/sales/*"
    },
    {
      "Sid": "ReadSalesMetadata",
      "Effect": "Allow",
      "Action": [
        "glue:GetDatabase",
        "glue:GetDatabases",
        "glue:GetTable",
        "glue:GetTables"
      ],
      "Resource": [
        "arn:aws:glue:eu-west-1:111122223333:catalog",
        "arn:aws:glue:eu-west-1:111122223333:database/sales",
        "arn:aws:glue:eu-west-1:111122223333:table/sales/*"
      ]
    },
    {
      "Sid": "DecryptLakeObjects",
      "Effect": "Allow",
      "Action": "kms:Decrypt",
      "Resource": "arn:aws:kms:eu-west-1:111122223333:key/11111111-2222-3333-4444-555555555555"
    }
  ]
}
```

For **Hive** tables, also add `glue:GetPartition`, `glue:GetPartitions` and `glue:BatchGetPartition`, plus the user-defined function actions if you use them. Remove the KMS statement if SSE-KMS isn't used. Test `SHOW SCHEMAS`, because the rules for `GetDatabases` can affect which databases you see. **This role can't write or run maintenance.**

For the **write role** on this Iceberg database, add:

| Resource | Actions |
|---|---|
| `arn:aws:s3:::example-lake/sales/*` | `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` |
| The same Glue catalog, database and table ARNs | `glue:CreateTable`, `glue:UpdateTable`, `glue:DeleteTable` |
| The KMS key | `kms:GenerateDataKey`, in addition to `kms:Decrypt` |

Allow `glue:CreateDatabase` and `glue:DeleteDatabase` only for roles that manage schemas. Deleting a database needs access to everything in it. If writers only add data to existing tables, test whether they need `glue:CreateTable` and `glue:DeleteTable`. Don't remove S3 delete access without testing failed writes and maintenance.

### Example 5: a role for the exchange bucket

> [!info] Illustrative IAM policy
> This was built from the 484 S3 exchange source, AWS's authorization reference, and its multipart upload and SSE-KMS guides. It was parsed, but not tested in AWS. All names are placeholders. It's an identity policy, not a bucket policy.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListExchangePrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::example-trino-exchange",
      "Condition": {
        "StringLike": {"s3:prefix": ["prod/*"]}
      }
    },
    {
      "Sid": "UseExchangeObjects",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload"
      ],
      "Resource": "arn:aws:s3:::example-trino-exchange/prod/*"
    },
    {
      "Sid": "UseExchangeKey",
      "Effect": "Allow",
      "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "arn:aws:kms:eu-west-1:111122223333:key/66666666-7777-8888-9999-000000000000"
    }
  ]
}
```

This works with a base directory of `s3://example-trino-exchange/prod`. The pod role must be allowed to use this role. Use this KMS key as the bucket's default too. Don't add a bucket policy that requires an encryption header on every upload, because the `committed` upload doesn't send one. **Test a complete `TASK` query and its cleanup.**

### Example 6: an S3 security mapping

> [!info] Illustrative mapping
> This was built from the 484 S3 mapping documentation and source. The JSON was parsed, and its matches were checked with a small model of the source's first-match rule. It wasn't run in Trino. Names and roles are placeholders.

```json
{
  "mappings": [
    {
      "group": "etl",
      "prefix": "s3://example-lake/sales/",
      "iamRole": "arn:aws:iam::111122223333:role/trino-sales-write",
      "roleSessionName": "trino-${USER}"
    },
    {
      "group": "analysts",
      "prefix": "s3://example-lake/sales/",
      "iamRole": "arn:aws:iam::111122223333:role/trino-sales-read",
      "roleSessionName": "trino-${USER}"
    }
  ]
}
```

| User's group | Path | Result |
|---|---|---|
| `etl` | `s3://example-lake/sales/orders/a.parquet` | Write role |
| `analysts` | The same path | Read role |
| `analysts` | `s3://example-lake/hr/a.parquet` | Denied: nothing matches |
| `etl` and `analysts` | `s3://example-lake/sales/orders/a.parquet` | Write role, because it comes first |
| Another group | Any path | Denied: nothing matches |

There is deliberately no default entry. Check that all your user names are valid in STS role session names before using `${USER}`. Both roles must trust the role used by the Trino pods, which needs `sts:AssumeRole` only for them.

## Recommended starting points

| Setting or choice | Start with | Type and reason |
|---|---|---|
| **System access control** | `file`, `opa` or `ranger`. Never `default` or `allow-all` on a shared cluster. | **Rule of thumb:** `default` doesn't separate users. Test allowed and denied actions for every group. |
| **File rules** | All the main sections, narrow rules first and a final denial | **Documented:** rules use the first match. Some missing sections allow access. |
| **Read-only users** | A separate catalog with `READ_ONLY` **and** a read-only AWS role | **Rule of thumb:** this still protects the data if a Trino rule is wrong. File rules don't restrict table procedures. Test writes and maintenance. |
| **Query viewing and killing** | Users: their own queries. On-call group: `view` and `kill`. | **Documented:** without query rules, everyone can view and kill any query. Query text may be sensitive. |
| **Impersonation** | Denied, with a narrow rule for each tool that needs it | **Rule of thumb:** this limits the damage if a service password leaks. Test names that should be refused. |
| **Worker shutdown** | A dedicated user, and restricted worker ports | **Rule of thumb:** this keeps a shutdown permission separate from people. Test it from an allowed pod and a blocked one. |
| **Rule refresh** | `60s` if you need changes without a restart. Otherwise, leave it unset. | **Rule of thumb:** this balances delay and reload checks. Measure how long it takes to remove access. |
| **OPA** | A nearby service with batching, a measured timeout and request logs off | **Rule of thumb:** Trino depends on OPA, and large lists create many requests. Test outages and slow replies. |
| **Secrets** | References to existing Secrets or a tested provider | **Documented:** Helm release records include values. Check the rendered files and release access. |
| **AWS identity** | A pod role that can only assume exact catalog and exchange roles | **Rule of thumb:** this separates catalogs and avoids broad direct access. Check that other roles fail. |
| **Exchange encryption** | Bucket default encryption, no policy that requires a header on every upload, and the same KMS key for both settings | **Rule of thumb, based on the code:** `committed` doesn't send encryption headers. Test a full `TASK` query. |
| **Lake Formation** | Don't use it as the security control for Trino users' rows or columns | **Rule of thumb:** Trino 484 documents no such integration. Check your distribution and test denied access. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Users can do anything after you add `catalogs` | `schemas`, `tables` or `queries` is missing, so its default applies | Add each section on purpose and test a user with few permissions. |
| A masked column shows real data | An earlier rule matches, the column name is wrong, or the user uses another table or view | Check the first matching rule, exact names and every way to reach the data. Restrict access while you investigate. |
| A user in two groups has too much access | The rule for the wider group comes first | Put a rule for the combination first, or stop using overlapping groups. |
| A user can list a table but can't select from it | Another privilege makes the table visible, or a column or catalog rule denies the read | Check catalog, table and column rules separately. |
| `CREATE SCHEMA` fails with a `read-only` catalog rule | The code needs `all` on the catalog | Use `all` with narrow schema and table rules. See the differences table. |
| `kill_query` is denied for an administrator | A procedure rule or query rule is missing | Allow both the procedure and `kill`. For Ranger, check the procedure and impersonation policies. |
| Access fails for everyone after a rule change | Invalid JSON, an unknown field, or a file or URL that can't be read | Restore the last working rules. Check the logs and file. Restart if needed. |
| A changed rule has no effect | No refresh period, a delay in updating the mount, or `subPath` | Check the file inside the pod and the refresh setting. Replace the pod if needed. |
| Metadata is slow with OPA | One request per item, a slow policy or an overloaded service | Turn on batching, then measure OPA and network time. |
| Every query fails when OPA is down | Trino can't get a decision | Restore OPA. Don't switch to `allow-all`. Test OPA's availability and restart behaviour. |
| OPA says yes, but Trino denies the request | The code can't read the decision, or another access control denies it | Check the URL and the real reply against the differences table, then check every access control. |
| An OPA filter or mask is missing | Its URI isn't set, or the policy gives a valid reply with no result | Check the direct responses, and deny access to the original table if needed. |
| Graceful shutdown gets 403 | The worker rules don't give the shutdown user `write` | Check the **worker's** rules, user and authentication. |
| `${ENV:...}` stopped working after adding `secrets.toml` | The file replaced the built-in environment provider | Add the `[env]` section and check all servers. |
| A password is still in Helm after it was removed from values | Older release records still contain it | Change the password **first**, then follow a safe clean-up process. |
| Glue works, but S3 gets 403 | They use different roles, or the bucket, key, endpoint or mapping policy denies access | Find the denied action and role in CloudTrail, then check each policy. |
| Iceberg reads work, but a commit gets 403 | Missing `glue:UpdateTable`, S3 write or KMS access | Check the exact failed call, then add only what's needed to the **write** role. |
| Data files upload to the exchange, then the task fails with 403 | A policy requires encryption headers on `committed`, or the role can't use the bucket's default key | Use default encryption and a compatible policy. Check access to the default key. |
| S3 security mapping can't be loaded | Invalid JSON, an unknown field or an entry the code doesn't accept | Check the two mapping differences above, and test each entry. |
| `No matching S3 security mapping` | No entry matches the user, groups and path | Check the real identity and path. Don't add a broad default role just to make the error go away. |

## Debugging

### Find the layer that denied access

1. **Record the basics.** Write down the query ID, time, login user, query user, groups, enabled roles and full object name. Don't copy credentials or private query text.
2. **Find the source of the error.** A Trino `Access Denied` message usually comes from Trino or a policy service. An AWS error usually names an AWS action, resource or request ID.
3. **Check the user first.** If user mapping, group lookup or impersonation is wrong, the rest of the policy will also be wrong. See [[12 - Authentication and TLS]].
4. **Check every Trino access control.** For file rules, find the first match in each section, then check any catalog-level rules. For OPA, use its protected decision logs. For Ranger, use its audit records.
5. **Test a similar request that should be allowed, and one that should be denied.** Don't use an administrator for this test.
6. **For AWS, find the actual role in CloudTrail.** Check for an explicit denial in every policy that applies: the role, permissions boundary, service control policy, bucket, KMS key, VPC endpoint and Glue resource policy. Also check whether Lake Formation applies.
7. **Check both the coordinator and workers.** They may have different configuration, network access or pod age. The exchange needs S3 access on both.
8. **Change one permission, then test again.** Don't switch to `allow-all`, `AdministratorAccess`, `s3:*` or `kms:*` to find the problem. If you must test a wider permission, use a separate environment with no real data.

### Check for a leaked secret safely

Check whether an environment variable **exists** by looking at its name in the pod specification. Don't run `env`, print a Secret or paste Helm values into a ticket. If a value may have leaked, limit access to the copies and change the secret. Then use audit records to find out who may have read it.

### Where documentation and code differ in 484

The main text follows the documentation. This table lists the differences found in the parts of the 484 code checked for this file.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `CREATE SCHEMA` with file rules | `security/file-system-access-control.md`: `read-only` catalog access and schema ownership | `FileBasedSystemAccessControl.checkCanCreateSchema` calls `isSchemaOwner`, which needs `all` catalog access (`lib/trino-plugin-toolkit/src/main/java/io/trino/plugin/base/security/FileBasedSystemAccessControl.java`) | It fails with `read-only`. If users need this action, use `all` with narrow schema and table rules. |
| Catalog `allow` values | `security/file-system-access-control.md`: `all`, `read-only` or `none` | `CatalogAccessControlRule.java` in the same folder also accepts `owner`. `CREATE CATALOG` and `DROP CATALOG` need it. | With the documented values, file rules deny these two statements. Don't add `owner` unless you understand the risks of dynamic catalogs and test it. |
| OPA request | `security/opa-access-control.md`: `context` and `action` are the top-level fields | `OpaQuery.java` in `plugin/trino-opa/src/main/java/io/trino/plugin/opa/schema/` puts them inside `input` | OPA's data API and the documented Rego policies work with this. Custom services and tests must read `input`. |
| OPA decision | `security/opa-access-control.md`: the response contains a boolean `allow` field | `plugin/trino-opa/src/main/java/io/trino/plugin/opa/schema/OpaQueryResult.java` reads a boolean `result`. Batched decisions, filters and masks also use `result`, although the page shows unwrapped lists for batches. | OPA's data API works if the URL points to your `allow` rule. A custom service that returns only `allow` gets denied. |
| S3 mapping entry settings | `object-storage/file-system-s3.md`: one or more settings. Its example has an entry with only `prefix` and `kmsKeyId`. | `lib/trino-filesystem-s3/src/main/java/io/trino/filesystem/s3/S3SecurityMapping.java` needs a role, allowed roles or access keys, unless `useClusterDefault` is true | The documented example can't be loaded. Test an entry with a role as well as the key. |
| S3 mapping SSE-C list | `object-storage/file-system-s3.md`: `allowedSseCustomerKey` | `S3SecurityMapping.java` expects `allowedSseCustomerKeys`. `JsonUtils.java` in `lib/trino-plugin-toolkit` rejects unknown fields. | The documented name stops the mapping from loading. Check the plural name on a test cluster. |
| S3 mapping `kmsKeyId` | `object-storage/file-system-s3.md`: for client-side encryption | `S3FileSystemLoader.java` and `S3Context.java` in the S3 folder use it for **server-side** SSE-KMS | Plan S3 and KMS permissions for SSE-KMS. Don't rely on this setting to encrypt data before it leaves Trino. |
| S3 mapping default session name | `object-storage/file-system-s3.md`: `trino-session` | `S3FileSystemLoader.java` uses `s3.role-session-name`, which defaults to `trino-filesystem` in `S3FileSystemConfig.java` | Don't use the default name in trust policies or searches. Set `roleSessionName` and check CloudTrail. |
| Hive authorization values | `connector/hive.md` lists four values, without `system` | `plugin/trino-hive/src/main/java/io/trino/plugin/hive/security/HiveSecurityModule.java` also accepts `SYSTEM` | This file lists the documented values. Ask for support confirmation and test before using `system`. |
| Default impersonation (two documentation pages) | Trino's `security/built-in-system-access-control.md` says `default` denies it. Gateway 22's `docs/security.md` says the Trino default allows it. | `DefaultSystemAccessControl.java` denies it | The Trino page is more specific, and the code agrees with it. Set your own impersonation rules. |

The documentation says nothing about some other behaviour in this file, such as failed refreshes, OPA failures and the missing encryption headers on `committed`. Those points come from the code and **aren't differences**. The Iceberg page also doesn't give a default for `iceberg.security`. The code uses `ALLOW_ALL`.

## Checklist

- [ ] Authentication is on, and users can't reach Trino without it. File 12's checks are complete.
- [ ] The shared cluster doesn't use `default` or `allow-all`.
- [ ] Every important file-rule section exists, with narrow rules first.
- [ ] Every group has tests for allowed **and** denied reads, writes and metadata access.
- [ ] Users in more than one group have been tested.
- [ ] Every row filter, mask and blocked column was tested through tables, views and BI tools.
- [ ] Raw query functions, `CALL` and `ALTER TABLE ... EXECUTE` have been tested separately.
- [ ] Read-only users use a catalog with a read-only AWS role.
- [ ] Users can't view or kill other users' queries unless their job needs it.
- [ ] Each impersonation rule is narrow, and refused names have been tested.
- [ ] Users can't change session properties that break your limits.
- [ ] Monitoring has `read` only. A dedicated user can shut down workers, and worker ports are restricted.
- [ ] The rules are parsed in CI, tested before use and easy to roll back. The delay in removing access is known.
- [ ] If several access controls are used, the combined result has been tested.
- [ ] If OPA or Ranger is used, the team has tested an outage, slow replies and missing rules or filters.
- [ ] Gateway and every backend cluster are protected separately, and clients can't bypass the planned path.
- [ ] No secrets are in Helm values, ConfigMaps, Git, SQL or normal logs. Access to Helm release records is restricted.
- [ ] Kubernetes Secrets are encrypted in etcd, and access to Secrets, pods and `exec` is limited.
- [ ] Changing a secret has been tested, including rejecting the old value.
- [ ] CloudTrail shows the expected pod, S3, Glue and exchange roles. No static AWS keys are used.
- [ ] Read, write and exchange roles have only the actions and resources they need, with no `s3:*`, `glue:*` or `kms:*`.
- [ ] Bucket, endpoint, KMS, Glue and other policies allow only what is needed. Denied access has been tested.
- [ ] A complete `TASK` query works with the exchange bucket's encryption policy, including the `committed` object.
- [ ] S3 mapping has no accidental default, its prefixes end in `/`, and the disk cache's data sharing has been tested.
- [ ] Lake Formation settings are known, and Trino's SQL permissions don't depend on an unverified integration.
- [ ] Audit records can be matched by time, user and query, are protected, and are kept for the required time.
- [ ] Access rules, roles and session property lists are reviewed at each Trino or chart upgrade.

## Sources

**Trino 484** (tag `484`; documentation paths are under `docs/src/main/sphinx/`):

- Access control: `security/built-in-system-access-control.md`, `security/file-system-access-control.md` and its included JSON files, `security/opa-access-control.md`, `security/ranger-access-control.md` and `sql/set-session-authorization.md`.
- Other features: `security/secrets.md`, `admin/graceful-shutdown.md`, `admin/web-interface.md`, `admin/properties-catalog.md`, `admin/properties-http-client.md`, `admin/fault-tolerant-execution.md`, `admin/event-listeners-*.md`, `connector/system.md`, `connector/iceberg.md`, `connector/hive.md`, `connector/delta-lake.md`, `object-storage/file-system-s3.md`, `object-storage/metastores.md`, and `release/release-484.md`.
- Access control source: the file-based, default and read-only access control classes, rule classes and `JsonUtils.java` in `lib/trino-plugin-toolkit/src/main/java/io/trino/plugin/base/`. Also `AccessControlManager.java` and `AccessControlUtil.java` in `core/trino-main/src/main/java/io/trino/security/`, `FunctionResolver.java`, `KillQueryProcedure.java`, `QueryResource.java`, `ServerInfoResource.java` and `ResourceSecurityDynamicFeature.java`.
- Policy plugins: `plugin/trino-opa/src/main/java/io/trino/plugin/opa/`, and `RangerSystemAccessControl.java` in `plugin/trino-ranger/`.
- AWS source: `lib/trino-filesystem-s3/src/main/java/io/trino/filesystem/s3/`, `GlueHiveMetastore.java` in `plugin/trino-hive/`, and the Glue catalog classes in `plugin/trino-iceberg/`. The exchange source is `S3FileSystemExchangeStorage.java`, `FileSystemExchangeSink.java` and `ExchangeS3Config.java` in `plugin/trino-exchange-filesystem/`. The `committed` upload is in `createEmptyFile`.

**Trino Helm chart 1.45.0:** `charts/trino/values.yaml`, and the access control, coordinator, worker, OPA, Secret and `_helpers.tpl` templates.

**Trino Gateway 22:** the official documentation in `docs/security.md`.

**Official pages, read 2026-12-01:**

- AWS Service Authorization Reference: [Amazon S3](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html) and [AWS Glue](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsglue.html), using AWS's machine-readable [S3](https://servicereference.us-east-1.amazonaws.com/v1/s3/s3.json) and [Glue](https://servicereference.us-east-1.amazonaws.com/v1/glue/glue.json) files.
- AWS S3: [SSE-KMS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingKMSEncryption.html) and [multipart uploads and permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html).
- AWS IAM: [condition operators](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html).
- AWS CloudTrail: [logging for Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cloudtrail-logging-s3-info.html).
- AWS Glue: [resource ARNs and parent permissions](https://docs.aws.amazon.com/glue/latest/dg/glue-specifying-resource-arns.html).
- AWS Lake Formation: [hybrid access mode](https://docs.aws.amazon.com/lake-formation/latest/dg/hybrid-access-mode.html).
- Kubernetes: [Secrets](https://kubernetes.io/docs/concepts/configuration/secret/).
- Helm: [storage backends](https://github.com/helm/helm-www/blob/main/docs/topics/advanced.mdx), from the official documentation's source.

## Self-check questions

1. Your rules file has only a `catalogs` section, which gives analysts `read-only` on `lake`. What can analysts still do that you might not expect?
2. A table rule gives `analysts` access to `sales.*`. A later rule adds a mask to `sales.customers`. Is the mask used?
3. Can a second access control give back access that the first denied? What if OPA doesn't reply?
4. An administrator can't kill another user's query with `system.runtime.kill_query`. Which two kinds of file rule do you check?
5. A password is only in `auth.passwordAuth`, and the chart puts it in a Kubernetes Secret. Where else is it?
6. An analyst has only `SELECT` in the file rules. Why do you still need a read-only AWS role?
7. Data uploads to the exchange work, but the task gets a 403 at the end. The bucket policy requires a KMS header. Why doesn't setting `exchange.s3.sse.type=KMS` fix it?
8. Two Trino users use the same catalog, and there's no S3 security mapping. Can IAM give them different S3 permissions?

> [!success]- Answers
> 1. They can read every table in `lake` and view or kill other users' queries. They can also set session properties, and **table procedures aren't restricted by file rules**. The catalog rule blocks ordinary writes. Add the missing sections and a read-only AWS role.
> 2. **No.** The first table rule matches, so Trino never uses the later mask. Put the `customers` rule first.
> 3. **No.** Every access control must allow the request. If OPA doesn't reply, its check fails, and Trino doesn't allow the request.
> 4. The `procedures` rule must give `EXECUTE` on `system.runtime.kill_query`. The `queries` rule must give `kill`.
> 5. It's in **Helm's release record**, and maybe in values files, CI records and older releases. Change the password, then use `auth.passwordAuthSecret` to refer to an existing Secret.
> 6. File-based access control doesn't restrict `ALTER TABLE ... EXECUTE`. A read-only role also limits the damage if a Trino rule is wrong.
> 7. That setting applies to data uploads, but **not the empty `committed` upload**. Use bucket default encryption and a policy that allows this request without a header. Make sure that Trino can use the default key.
> 8. **No.** Both use the catalog's AWS role. Use separate catalogs with separate roles, or S3 security mapping. You still need Trino rules.

**Next:** [[14 - Monitoring and Troubleshooting]]
