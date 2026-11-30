#argocd #api-server #rbac #multi-tenancy

# The RBAC model and policy language

> [!abstract] What you will learn
> - The Casbin model Argo CD ships (`assets/model.conf`): request, policy, role and effect definitions, and the matcher, line by line.
> - The policy language: `p` and `g` lines, CSV quoting, every resource, action and object format at v3.6.3, including fine-grained sub-resource actions.
> - The built-in roles, `policy.default`, `scopes`, `policy.matchMode`, policy composition with `policy.<name>.csv`, and anonymous access.
> - The exact evaluation algorithm in `util/rbac` and `server/rbacpolicy`: default role, project policies, subject, groups, and why "deny wins" holds only inside one evaluation.
> - How project roles and project tokens are evaluated, and what a project token can do beyond its role.
> - How policies are loaded, cached and reloaded, and what an invalid policy does to the API server.
> - How to test and debug a policy before and after it goes live.

## The problem

[[01 - AppProjects]] limits what an Application may deploy. It says nothing about who may create that Application, sync it, read its logs, open a terminal in its pods, or add a cluster. That is the job of Argo CD's role-based access control (RBAC, granting permissions to roles and assigning people to roles), evaluated by the API server on every request ([[03 - The API Server]]). Ravi has to express rules such as "platform engineers are admins", "Asha's team may sync its own apps", "the CI bot may sync one app", "on-call may delete pods in production but not the Application", and "nobody may delete production apps". He has to know which of these the language can express, how overlapping rules combine, and how to test them before a typo locks everyone out. The rules live in two places: the `argocd-rbac-cm` ConfigMap and AppProject roles.

## The Casbin model

Argo CD evaluates policy with Casbin (an open-source authorization library in which a small model file defines the shape of requests and rules, and a policy file holds the rules). The model is embedded in the binary from `assets/model.conf`:

```ini
[request_definition]
r = sub, res, act, obj

[policy_definition]
p = sub, res, act, obj, eft

[role_definition]
g = _, _

[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))

[matchers]
m = g(r.sub, p.sub) && globOrRegexMatch(r.res, p.res) && globOrRegexMatch(r.act, p.act) && globOrRegexMatch(r.obj, p.obj)
```

- **Request.** Every check asks: may subject `sub` perform action `act` on resource type `res`, object `obj`? For example `(admin, applications, sync, team-asha/guestbook-staging)`.
- **Policy.** A `p` line has the same four fields plus an effect, `allow` or `deny`.
- **Roles.** A `g` line links a subject to a role (`g, alice, role:dev`) or a role to another role (`g, role:admin, role:readonly`). Casbin's default role manager follows links up to 10 levels deep (`NewRoleManagerImpl(10)` in Casbin v2.135.0, the version pinned in Argo CD's `go.mod`). `g(a, b)` is also true when `a == b`, so a `p` line can name a user, a group or a role directly.
- **Matcher.** A policy line matches the request when the subject reaches the line's subject through `g` and the resource, action and object each match `globOrRegexMatch`, a function Argo CD registers (`util/rbac/rbac.go`, `tryGetCasbinEnforcer`).
- **Effect.** The request is allowed if at least one matching line says `allow` and no matching line says `deny`. The comparison is case-sensitive: Casbin treats any effect other than exactly `allow` or `deny` as indeterminate (`enforcer.go`), so `Allow` silently does nothing.

The effect rule applies to one Casbin evaluation. Argo CD runs several evaluations per request and allows if any of them allows. That difference is the most important thing in this chapter and is explained under "How a request is evaluated".

## Policy lines

Argo CD parses policy text itself (`util/rbac/rbac.go`, `loadPolicyLine`) instead of using Casbin's default loader, so that quoting works:

- Each line is read with Go's CSV reader with leading spaces trimmed. Empty lines and lines starting with `#` are skipped.
- A `p` line must have exactly 6 fields; a `g` line exactly 3. Anything else, or any other first field, is an error: "invalid RBAC policy: <line>".
- Fields containing commas must be quoted, for example a group name `"cn=devs,ou=groups,dc=example,dc=com"`.

```text
p, <subject>, <resource>, <action>, <object>, <allow|deny>
g, <subject or group>, <role>
```

Subjects are free-form strings. By convention roles are prefixed `role:`; project roles are always `proj:<project>:<role>`. Users and groups are whatever the token says (below).

### Resources, actions and objects

The resource and action names are constants in `util/rbac/rbac.go`. The object is whatever the service method passes; these are the formats at v3.6.3, from the call sites:

| Resource | Actions the API checks | Object passed | Built from |
|---|---|---|---|
| `applications` | `get`, `create`, `update`, `delete`, `sync`, `override`, `rollback`, `action/<group>/<kind>/<action>`, `update/<group>/<kind>/<ns>/<name>`, `delete/<group>/<kind>/<ns>/<name>` | `<project>/<app>`, or `<project>/<app-namespace>/<app>` for apps outside the Argo CD namespace | `util/security/rbac.go`, `RBACName` |
| `applicationsets` | `get`, `create`, `update`, `delete` | `<project of the template>/<appset>`, or with namespace as above | `ApplicationSet.RBACName` |
| `logs` | `get` | Same as `applications` | `RBACName` |
| `exec` | `create` (the terminal also requires `applications, get`) | Same as `applications` | `RBACName` |
| `projects` | `get`, `create`, `update`, `delete` | `<project>` | `server/project/project.go` |
| `clusters` | `get`, `create`, `update`, `delete` | `<server-url>`, or `<project>/<server-url>` for a project-scoped cluster | `server/cluster/cluster.go`, `CreateClusterRBACObject` |
| `repositories` | `get`, `create`, `update`, `delete` | `<repo-url>`, or `<project>/<repo-url>` for a project-scoped repository; credential templates use the template URL | `server/repository/repository.go`, `createRBACObject`; `server/repocreds/repocreds.go` |
| `write-repositories` | `get`, `create`, `update`, `delete` | As `repositories` (used by the Source Hydrator to push) | Same |
| `accounts` | `get`, `update` | `<account-name>` | `server/account/account.go` |
| `certificates` | `get`, `create`, `delete` | empty string | `server/certificate/certificate.go` |
| `gpgkeys` | `get`, `create`, `delete` | empty string | `server/gpgkey/gpgkey.go` |
| `extensions` | `invoke` (the proxy also requires `applications, get`) | `<extension-name>` | `server/extension/extension.go` |

The resources `applications`, `applicationsets`, `logs`, `exec`, `clusters` and `repositories` are project-scoped (`rbac.ProjectScoped`): they are the only resources a project role may name, and they are the requests for which project policies are loaded. `write-repositories` is not in that set.

### Fine-grained actions on an application's resources

The `update` and `delete` actions on `applications` cover the Application object itself. Acting on a resource inside the Application (editing or deleting a Deployment through the UI or `argocd app delete-resource`) is checked with a longer action, built in `server/application/application.go`, `getAppLiveResource`:

```text
update/<group>/<kind>/<namespace>/<name>
delete/<group>/<kind>/<namespace>/<name>
```

The group is empty for core kinds, so deleting a Pod is `delete//Pod/team-asha-prod/guestbook-7d9c-x2`. Since v3.0 the plain `update` and `delete` no longer imply these (`server.rbac.disableApplicationFineGrainedRBACInheritance`, which defaults to `true` when unset, `util/settings/settings.go`, `ApplicationFineGrainedRBACInheritanceDisabled`). With the setting `false`, the server first checks plain `delete` and only falls back to the fine-grained action if that is denied, so a fine-grained deny cannot override a plain allow. Resource actions use `action/<group>/<kind>/<action-name>`, for example `action/apps/Deployment/restart`.

Two other actions are opt-in or conditional:

- `rollback` is checked only when `server.rbac.rollback.enforce.enable: "true"` in `argocd-cm`; otherwise rollback checks `sync` (`Rollback`). `AccountService.CanI` mirrors this.
- `override` is checked for syncs with local manifests and, when `application.sync.requireOverridePrivilegeForRevisionSync: "true"`, for syncs to a revision other than `targetRevision` ([[03 - The API Server]]).

### Patterns

In the default `glob` mode, `globOrRegexMatch` is `globMatchFunc`, which calls `util/glob.Match(pattern, value)` with no separators. `*` therefore matches any characters including `/`:

- `team-asha/*` matches `team-asha/guestbook-staging` and also `team-asha/tenant-ns/guestbook` (an app in another namespace).
- `delete/*/Pod/*` matches `delete//Pod/team-asha-prod/x` but also `delete/x/y/Pod/z`. The docs therefore recommend always writing all four slashes, `delete/*/Pod/*/*`.
- `team-a*` matches `team-asha/...`. End project prefixes with `/`.

With `policy.matchMode: regex`, the function is Casbin's `RegexMatchFunc`, which calls Go's `regexp.MatchString(pattern, value)`. Go regular expressions match anywhere in the string unless anchored, so `team-asha` matches `xteam-ashax/...`; write `^team-asha/.*$`. Any other value of `policy.matchMode` means glob (`SetMatchMode`).

> [!warning] Regex mode and the built-in policy
> The built-in policy below uses `*` and `*/*` as patterns. In regex mode those are not valid regular expressions: Casbin's `RegexMatch` panics on an invalid pattern, Casbin's `enforce` recovers the panic into an error, and Argo CD treats an error as "not allowed" (`ok && err == nil` in `enforce`). From reading the code, any request whose evaluation reaches such a line is therefore denied, including requests that the built-in roles should allow. Test the whole policy with `argocd admin settings rbac can --policy-file` (which honours `policy.matchMode` and includes the built-in policy) before switching modes.

## Built-in roles and the RBAC ConfigMap

`assets/builtin-policy.csv` is always loaded first. It defines `role:readonly` (`get` on applications, applicationsets, certificates, clusters, repositories, write-repositories, projects, accounts, gpgkeys and logs), `role:admin` (create, update, delete and the application actions on everything, `exec, create`, plus `g, role:admin, role:readonly`), and `g, admin, role:admin`. Note what is absent: neither role grants `extensions, invoke`, so even admins need an explicit line to use proxy extensions.

`argocd-rbac-cm` holds the user-defined part. It is read only by the API server, through its own informer, and reloaded on every change ([[09 - Configuration Surfaces]]):

| Key | Meaning | Default |
|---|---|---|
| `policy.csv` | User policy | empty |
| `policy.<anything>.csv` | Extra policy appended after `policy.csv`, in key order (`PolicyCSV`). Useful for Kustomize or Helm overlays | none |
| `policy.default` | A role every request is also checked against, authenticated or anonymous | empty (no default role) |
| `scopes` | YAML list of token claims whose values are treated as groups | `[groups]` (`rbac.DefaultScopes`) |
| `policy.matchMode` | `glob` or `regex` | `glob` |

The docs describe `scopes` as "a string, or a list of strings". The server parses it with `gopkg.in/yaml.v2` into `[]string` (`server/server.go`, `rbacPolicyLoader`), so write a YAML list such as `'[groups, email]'`. A scalar fails to parse, and the whole ConfigMap update is then rejected and logged as "error running policy update callback: error unmarshalling scopes".

Settings elsewhere that change RBAC behaviour: `users.anonymous.enabled` in `argocd-cm` (requests without a valid token proceed with empty claims, so only `policy.default` applies), `server.disable.auth` in `argocd-cmd-params-cm` (disables the enforcer entirely), and the three `argocd-cm` keys above for fine-grained inheritance, rollback and override.

## Who the subject is

The subject and groups come from the verified token's claims ([[03 - The API Server]] covers verification; [[04 - SSO in Argo CD]] covers where SSO claims and groups come from):

| Token | Subject (`jwtutil.GetUserIdentifier`) | Groups |
|---|---|---|
| Local account session or API token | The account name (`SessionManager.Parse` rewrites `alice:login` to `alice`) | None |
| Project role token | `proj:<project>:<role>` | None |
| SSO through Dex | `federated_claims.user_id` if present, else `sub` | Values of the claims named in `scopes` |
| SSO through another OIDC provider | `sub` | Values of the claims named in `scopes` (string or list of strings, `GetScopeValues`) |
| Anonymous (if enabled) | none | none |

Local account names, SSO subjects and SSO group names share one namespace in the policy. The docs warn that an SSO user whose group is called `sally` gets the roles of local user `sally` if `sally` is bound with a `g` line, and recommend giving local users direct `p` lines instead of `g` bindings when SSO is enabled. The same mechanism applies to subjects: a `p` or `g` line names a string, not an identity source. Use group names that your identity provider controls (such as `example-org:platform`) and never reuse them as local account names.

## How a request is evaluated

A service method calls `enf.EnforceErr(ctx.Value("claims"), resource, action, object)`. What follows is in `util/rbac/rbac.go` (`Enforce`, `enforce`) and `server/rbacpolicy/rbacpolicy.go` (`EnforceClaims`, `getProjectFromRequest`, `enforceProjectToken`):

```mermaid
flowchart TB
    R["EnforceErr(claims, res, act, obj)"] --> D1{"policy.default allows? (global policy)"}
    D1 -->|"yes"| A["Allow"]
    D1 -->|"no"| C{"claims are a JWT?"}
    C -->|"no (anonymous)"| X["Deny"]
    C -->|"yes"| P{"res is project-scoped and obj names an existing project? (or res is projects)"}
    P -->|"yes, subject is proj:..."| T{"project-token evaluation: default role, then subject, against global plus that project's policy"}
    T -->|"allowed"| A
    T -->|"not allowed"| X
    P -->|"yes, other subject"| E["Enforcer = built-in + argocd-rbac-cm + project roles"]
    P -->|"no"| G["Enforcer = built-in + argocd-rbac-cm"]
    E --> S{"default role or subject allowed?"}
    G --> S
    S -->|"yes"| A
    S -->|"no"| GR{"for each group from scopes that appears as the first field of a g line: allowed?"}
    GR -->|"one allows"| A
    GR -->|"none"| X
```

Step by step:

1. **Default role, globally.** If `policy.default` is set, Casbin evaluates `(defaultRole, res, act, obj)` against built-in plus user policy. Allow ends the check. Deny does not end it; it falls through.
2. **Claims.** Anonymous requests carry the empty string as claims; they stop here (one more evaluation with an empty subject matches nothing). Token claims go to `EnforceClaims`.
3. **Project.** `getProjectFromRequest` looks at the resource. For the six project-scoped resources, if the object contains a `/`, the part before the first `/` is looked up as an AppProject in the informer cache; for `projects`, the object itself is. Unknown projects are ignored.
4. **Project tokens.** If the subject is `proj:<p>:<r>` and a project was found, the token must belong to that project, and evaluation runs once against built-in, user and that project's policy: first the default role, then the subject. Groups are not consulted.
5. **Everyone else.** If a project was found, its roles become a runtime policy (`ProjectPoliciesString`: each role's lines, `p, proj:<p>:<r>, projects, get, <p>, allow`, and `g, <group>, proj:<p>:<r>` per bound group). Argo CD gets or builds a Casbin enforcer for built-in, user and runtime policy, cached per project.
6. **Subject.** The default role is checked again on this enforcer, then the subject.
7. **Groups.** Group values are read from the claims named in `scopes`. A group is evaluated only if it appears as the first field of some `g` line in this enforcer (built-in, user or project). The first group that is allowed ends the check with allow.
8. **Denied.** `EnforceErr` returns `PermissionDenied` "permission denied: <res>, <act>, <obj>, sub: <subject>, iat: <issued-at>".

### What "deny wins" really means

Inside one Casbin evaluation, any matching `deny` beats any number of matching `allow`s, and the order of lines does not matter. Argo CD makes up to three kinds of evaluations (default role, subject, each group) and allows if any one allows. So:

- **A deny reaches only the subject it is evaluated for.** `p, example-org:contractors, applications, delete, */*, deny` stops a member of `example-org:contractors` from deleting through that group's roles, but if the same person is also in `example-org:platform`, which is bound to `role:admin`, the platform-group evaluation allows the delete. To deny something to everyone who holds a role, attach the deny to that role.
- **A deny on a role works against everything reachable through that role in the same evaluation.** `p, role:platform-admin, applications, delete, prod-*/*, deny` with `g, role:platform-admin, role:admin` blocks deletes for every group bound to `role:platform-admin`, even though `role:admin` allows them, because both lines match in the same evaluation.
- **The default role cannot be restricted.** It is evaluated first and alone; an allow there ends the check. The docs say it directly: "All authenticated users get at least the permissions granted by the default policies. This access cannot be blocked by a deny rule." The docs also say that a *deny* from the default policies "will be effective without further evaluation"; the code does not do that (step 1 falls through), so a deny attached to the default role does not block anything that the subject or a group allows.
- **Denies in `argocd-rbac-cm` do apply to project roles.** Project policy is loaded into the same enforcer as the user policy, so `p, proj:team-asha:developer, applications, sync, team-asha/guestbook-prod, deny` in `policy.csv` overrides the role's own allow. This is how a platform team caps what project owners can grant.

### Groups need a `g` line

Step 7 filters groups through the grouping policy. A group that appears only as the subject of `p` lines and never as the first field of a `g` line is never evaluated, so its `p` lines have no effect. The docs note it ("Groups must have a role assigned for policies to work"), and `argocd admin settings rbac can` logs a warning when it detects a group subject with a direct grant but no binding. Project roles bind their groups automatically with `g` lines, so groups listed in `spec.roles[].groups` always pass the filter.

### Project tokens are more than their role

A project token's evaluation (step 4) uses the global policy as well as the project's: `policy.default` applies to it, and any `p` or `g` line in `argocd-rbac-cm` that names `proj:<project>:<role>` applies too. For a request that names an object in a *different* project, `enforceProjectToken` refuses at once ("this should never happen"), so only the global default-role check in step 1 can allow it. For a request that names no project at all (for example `clusters, get, https://kubernetes.default.svc`), the token goes through steps 5 to 7 without project policy and gets what `policy.default` and global lines naming its subject allow. With `policy.default: role:readonly`, a CI token for one project can read every Application, project, cluster entry and repository entry in the installation. Keep `policy.default` minimal if you hand out project tokens.

## Policy loading, caching and reload

- **Startup.** `NewServer` creates the enforcer, loads the built-in policy (`SetBuiltinPolicy(assets.BuiltinPolicyCSV)`), registers `EnforceClaims` as the claims function, and turns enforcement off only if `server.disable.auth` is set. `rbacPolicyLoader` reads `argocd-rbac-cm` once (`RunPolicyLoader`) and then watches it with an informer selected by name, resynced every 10 minutes (`defaultRBACSyncPeriod`).
- **Each change.** `syncUpdate` sets the default role and match mode, parses `scopes`, concatenates `policy.csv` and `policy.*.csv` (`PolicyCSV`), and calls `SetUserPolicy`, which flushes all cached enforcers and builds the global one.
- **Caching.** Built enforcers are cached per project name for an hour (`gocache.New(time.Hour, time.Hour)`) and reused only while the project's policy string is unchanged. Each one is a Casbin `CachedEnforcer`, which also caches decisions.
- **Invalid project role policy.** If the runtime policy for a project does not load, the enforcer logs "Failed to load project '<name>' policy" and falls back to the global policy. Project roles are validated when written through the API ([[01 - AppProjects]]), not when applied with `kubectl`.

> [!danger] An invalid `argocd-rbac-cm` breaks authorization
> If the user policy cannot be loaded (a `p` line without six fields, a `g` line without three, an unknown line type, broken quoting), `SetUserPolicy` stores it anyway and fails to build an enforcer. Every later check then fails to build one too and `getCasbinEnforcer` panics; the gRPC recovery interceptor turns that into an `Internal` error and logs "Recovered from panic". At startup the same error makes `RunPolicyLoader` fail and the API server exits. In both cases nobody, including `admin`, can do anything through the API until the ConfigMap is fixed with `kubectl`. Validate every change with `argocd admin settings rbac validate` in CI.

## Example

Ravi's `argocd-rbac-cm`, written for the AppProject `team-asha` from [[01 - AppProjects]]:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-rbac-cm
    app.kubernetes.io/part-of: argocd
data:
  policy.default: role:authenticated
  scopes: "[groups]"
  policy.matchMode: glob
  policy.csv: |
    # Everyone who is logged in may list projects, nothing more
    p, role:authenticated, projects, get, *, allow

    # Platform engineers are admins, but nobody deletes production apps through the API
    g, role:platform-admin, role:admin
    p, role:platform-admin, extensions, invoke, *, allow
    p, role:platform-admin, applications, delete, team-asha/guestbook-prod, deny
    g, example-org:platform, role:platform-admin

    # On-call may delete pods of the production app and open a terminal, not edit the app
    p, role:team-asha-oncall, applications, get, team-asha/guestbook-prod, allow
    p, role:team-asha-oncall, applications, delete/*/Pod/*/*, team-asha/guestbook-prod, allow
    p, role:team-asha-oncall, exec, create, team-asha/guestbook-prod, allow
    g, example-org:team-asha-oncall, role:team-asha-oncall

    # Cap the project role: developers may not sync production
    p, proj:team-asha:developer, applications, sync, team-asha/guestbook-prod, deny

    # Local account for CI, direct policies only (no g binding, see the SSO name-collision warning)
    p, ci-bot, applications, get, team-asha/*, allow
    p, ci-bot, applications, sync, team-asha/guestbook-staging, allow
  policy.audit.csv: |
    p, role:auditor, logs, get, */*, allow
    g, example-org:audit, role:auditor
```

Predicted decisions (project roles from the `team-asha` AppProject in [[01 - AppProjects]]):

| Who (groups) | Request | Result | Why |
|---|---|---|---|
| Asha (`example-org:team-asha`) | `applications, sync, team-asha/guestbook-staging` | allow | Group bound to `proj:team-asha:developer` by the project; role allows `sync` on `team-asha/*` |
| Asha | `applications, sync, team-asha/guestbook-prod` | deny | Same evaluation also matches the `policy.csv` deny on the project role |
| Asha | `applications, get, other-team/app` | deny | Different project; only `role:authenticated` applies, which grants `projects, get` |
| Ravi (`example-org:platform`) | `applications, delete, team-asha/guestbook-prod` | deny | `role:admin` allows, but the deny on `role:platform-admin` matches in the same evaluation |
| Ravi (`example-org:platform`, `example-org:team-asha-oncall`) | `applications, delete//Pod/team-asha-prod/guestbook-7d9c-x2, team-asha/guestbook-prod` (action `delete//Pod/team-asha-prod/guestbook-7d9c-x2`) | allow | The deny on `role:platform-admin` is on plain `delete`, not on the fine-grained action; `role:admin`'s `delete/*` and the on-call role's `delete/*/Pod/*/*` both allow it |
| `ci-bot` | `applications, sync, team-asha/guestbook-staging` | allow | Direct `p` line on the subject |
| A project token for `proj:team-asha:ci` | `applications, sync, team-asha/guestbook-staging` | allow | Project-token evaluation with the project's policy |
| The same token | `projects, get, other-team` | allow | Step 1: `policy.default` (`role:authenticated`) allows `projects, get` for every caller; the project-token evaluation itself refuses another project |
| Anonymous (if enabled) | anything but `projects, get` | deny | Only `policy.default` is evaluated |

> [!info] Built from
> Model and built-in roles from `assets/model.conf` and `assets/builtin-policy.csv`; evaluation from `util/rbac/rbac.go` and `server/rbacpolicy/rbacpolicy.go`; resource, action and object formats from the call sites listed in the table above; ConfigMap keys from `docs/operator-manual/argocd-rbac-cm.yaml` and `rbac.md`, all at v3.6.3. Group names are illustrative and assume an SSO provider that returns them in the `groups` claim.

## Under the hood

`POST /api/v1/applications/guestbook-staging/sync` by Asha, after authentication ([[03 - The API Server]]), in the order the code runs at v3.6.3:

1. `server/application/application.go`, `Sync`, calls `getApplicationEnforceRBACClient` with `applications, get`, then `s.enf.EnforceErr(ctx.Value("claims"), rbac.ResourceApplications, rbac.ActionSync, a.RBACName(s.ns))` with object `team-asha/guestbook-staging`.
2. `util/rbac/rbac.go`, `Enforcer.Enforce`: `getCasbinEnforcer("", "")` returns the cached global enforcer (built-in plus user policy); `snapshotEnforceState` reads the default role and claims function under the lock.
3. `enforce`: evaluates `(role:authenticated, applications, sync, team-asha/guestbook-staging)`: no match. The subject is `jwt.Claims`, so it calls the claims function.
4. `server/rbacpolicy/rbacpolicy.go`, `EnforceClaims`: `jwtutil.MapClaims`, `GetUserIdentifier` (Asha's `sub`), `getProjectFromRequest` finds AppProject `team-asha` in the lister. The subject is not `proj:...`, so `runtimePolicy = proj.ProjectPoliciesString()`.
5. `CreateEnforcerWithRuntimePolicy("team-asha", runtimePolicy)` → `tryGetCasbinEnforcer`: cache hit if the policy string is unchanged; otherwise `newEnforcerSafe` with `casbin.NewCachedEnforcer(model, newAdapter(builtin, user, runtime))`, registers `globOrRegexMatch`, applies `EnableLog` and `EnableEnforce`, caches it.
6. `EnforceWithCustomEnforcer`: default role again, then Asha's `sub`: no match.
7. `jwtutil.GetScopeValues(mapClaims, scopes)` returns `[example-org:team-asha]`; `enforcer.GetGroupingPolicy()` contains `g, example-org:team-asha, proj:team-asha:developer`; the evaluation for that group matches `p, proj:team-asha:developer, applications, sync, team-asha/*, allow` and no deny. Allowed.
8. Back in `Sync`: sync windows, override checks, then the operation is written to the Application.

Policy loading runs separately: `server/server.go`, `rbacPolicyLoader` → `Enforcer.RunPolicyLoader` → `syncUpdate` → `PolicyCSV` → `SetUserPolicy` → `invalidateCache` and `LoadPolicy` → `argocdAdapter.LoadPolicy` → `loadPolicyLine` for every line of the built-in, user and runtime policy.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Everyone, including `admin`, gets `Internal` errors; API server logs "Recovered from panic" with "error creating casbin enforcer" | A malformed line in `argocd-rbac-cm` | Fix the ConfigMap with `kubectl`; add `argocd admin settings rbac validate` to CI |
| API server crash-loops right after an RBAC change | Same, at startup (`RunPolicyLoader` fails, the process exits) | Same |
| A group's `p` lines have no effect | The group never appears as the first field of a `g` line | Bind the group to a role with `g` and put the `p` lines on the role |
| A deny on a user does not stop them | Another group of theirs, or the default role, allows the request in a separate evaluation | Put the deny on the role that grants the access |
| Everyone can do X, and no deny removes it | `policy.default` grants X | Make the default role minimal (`role:authenticated` with almost nothing) |
| A CI project token can read other projects' apps | `policy.default` applies to project tokens | Minimal default role |
| A policy line seems ignored | Effect typed as `Allow` or `DENY` (indeterminate), or object missing the project prefix | Lowercase `allow`/`deny`; use `<project>/<app>` |
| Policy for apps outside the Argo CD namespace does not match | Object is `<project>/<namespace>/<app>` for those apps | Write `team-asha/*` (glob crosses `/`) or the explicit three-part form |
| `team-a*` grants access to `team-asha` apps | Glob without separators | End prefixes with `/`: `team-a/*` |
| Regex policy matches far too much | Go regexp is unanchored | Anchor with `^...$` |
| Every request denied after switching to `regex` | Built-in `*` patterns are invalid regular expressions | Test with `argocd admin settings rbac can`; stay with glob unless needed |
| SSO groups ignored after editing `scopes` | `scopes` written as a scalar; the update was rejected ("error unmarshalling scopes") | Use a YAML list: `'[groups]'` |
| Admins cannot use a proxy extension | Built-in roles do not grant `extensions, invoke` | Add `p, role:admin, extensions, invoke, <name>, allow` |
| On-call can delete the whole Application although only pod deletes were intended | Plain `delete` granted, or `server.rbac.disableApplicationFineGrainedRBACInheritance: "false"` | Grant only `delete/*/Pod/*/*`; keep the default (`true`) |

## Debugging

- **Ask the server, as the caller.** `argocd account can-i sync applications team-asha/guestbook-staging` runs the real enforcer (`AccountService.CanI`) with the caller's token, including project policies, groups and the default role. It answers `yes` or `no`. It maps `rollback` to `sync` when rollback enforcement is off.
- **Who does the server think I am?** `argocd account get-user-info` shows the username, issuer and the groups extracted with the configured `scopes`.
- **Test a policy offline.** `argocd admin settings rbac can example-org:platform delete applications team-asha/guestbook-prod --policy-file argocd-rbac-cm.yaml` evaluates a subject against a local file or the live ConfigMap (`--namespace`), with the built-in policy (`--use-builtin-policy`, default true), the file's `policy.default` and `policy.matchMode`. It does not load AppProject roles, and it evaluates the given subject only, so test each group separately. `--strict` (default) rejects unknown resource and action names.
- **Validate syntax.** `argocd admin settings rbac validate --policy-file argocd-rbac-cm.yaml` (or `--namespace argocd`) runs `rbac.ValidatePolicy`; it also logs roles that have no policies ("user defined roles not found in policies").
- **Read the denial.** "permission denied: applications, sync, team-asha/guestbook-prod, sub: <subject>, iat: <time>" tells you the exact resource, action and object the server checked; compare it with your patterns.
- **Enforcer logs.** `ARGOCD_RBAC_DEBUG=1` on the API server enables Casbin's request logging. At debug log level, `EnforceClaims` logs "enforce failed" with the claims, request values, subject, groups, project and scopes.
- **Reload confirmation.** The API server logs "RBAC ConfigMap 'argocd-rbac-cm' updated" after a successful reload; an error is logged instead if the update failed.

## When to use which mechanism

| Need | Use | Why |
|---|---|---|
| Installation-wide roles (admins, auditors) | `argocd-rbac-cm` roles bound to SSO groups | One place, reviewed by the platform team |
| Team permissions on its own apps | AppProject roles with `groups` | Lives with the project; project owners can manage it through the API with `projects, update` |
| A cap that project owners must not lift | `deny` lines in `argocd-rbac-cm` on `proj:<p>:<r>` or on the granting role | Evaluated in the same Casbin call as the project policy |
| CI acting on one project | Project role token ([[03 - Local Users, Accounts and API Tokens]]) | Scoped by the role, revocable per token; keep `policy.default` minimal |
| CI acting across projects | Local account with `apiKey` and direct `p` lines | No `g` binding, so no collision with SSO group names |
| Manifest-level permissions inside an app | Fine-grained `update/...` and `delete/...` actions | Grants on resources without granting the Application itself |
| Read access for everyone | A narrow `policy.default` role, not `role:readonly` | The default cannot be restricted by denies, and applies to tokens too |
| Patterns that globs cannot express | `policy.matchMode: regex` | Only after testing the built-in roles in regex mode |

## Sources

- `argo-cd` `assets/model.conf`, `assets/builtin-policy.csv`, at v3.6.3
- `argo-cd` `util/rbac/rbac.go`, resource and action constants, `ProjectScoped`, `tryGetCasbinEnforcer`, `getCasbinEnforcer`, `newEnforcerSafe`, `globMatchFunc`, `SetMatchMode`, `Enforce`, `EnforceErr`, `EnforceRuntimePolicy`, `CreateEnforcerWithRuntimePolicy`, `EnforceWithCustomEnforcer`, `enforce`, `RunPolicyLoader`, `rbacConfigMapEventHandler`, `PolicyCSV`, `syncUpdate`, `ValidatePolicy`, `argocdAdapter.LoadPolicy`, `loadPolicyLine`, at v3.6.3
- `argo-cd` `server/rbacpolicy/rbacpolicy.go`, `EnforceClaims`, `getProjectFromRequest`, `enforceProjectToken`, `GetScopes`, at v3.6.3
- `argo-cd` `server/server.go`, `NewServer` (enforcer setup), `rbacPolicyLoader`, `Authenticate`, at v3.6.3
- `argo-cd` `util/jwt/jwt.go`, `GetUserIdentifier`, `GetScopeValues`; `util/session/sessionmanager.go`, `Parse`, at v3.6.3
- `argo-cd` `util/security/rbac.go`, `RBACName`; `pkg/apis/application/v1alpha1/applicationset_types.go`, `RBACName`; `pkg/apis/application/v1alpha1/app_project_types.go`, `ProjectPoliciesString`, at v3.6.3
- `argo-cd` `server/application/application.go`, `Sync`, `Rollback`, `getAppLiveResource`; `server/cluster/cluster.go`, `CreateClusterRBACObject`; `server/repository/repository.go`, `createRBACObject`; `server/repocreds/repocreds.go`; `server/account/account.go`, `CanI`; `server/certificate/certificate.go`; `server/gpgkey/gpgkey.go`; `server/extension/extension.go`; `server/application/terminal.go`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `ApplicationFineGrainedRBACInheritanceDisabled`, `GetServerRBACRollbackEnforceEnable`, at v3.6.3
- `argo-cd` `util/grpc/grpc.go`, `LoggerRecoveryHandler`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/settings_rbac.go`, `NewRBACCanCommand`, `NewRBACValidateCommand`, `checkPolicy`, `warnIfUnenforcedGroupGrant`; `cmd/argocd/commands/account.go`, `can-i`, at v3.6.3
- `argo-cd` `docs/operator-manual/rbac.md`, `argocd-rbac-cm.yaml`, at v3.6.3
- Casbin v2.135.0 (version pinned in Argo CD's `go.mod`): `enforcer.go`, `enforce` (panic recovery, effect strings), `NewRoleManagerImpl(10)`; `rbac/default-role-manager/role_manager.go`, `HasLink`; `util/builtin_operators.go`, `RegexMatch`, `RegexMatchFunc`; `effector/default_effector.go`; `constant/constants.go`, `AllowAndDenyEffect`
- Casbin documentation, model syntax: https://casbin.org/docs/syntax-for-models (read 2026-11-30)

## Key takeaways

- Casbin's model is fixed: `(sub, res, act, obj)` requests, `p` lines with an effect, `g` links up to 10 levels, glob (default, no separators) or unanchored regex matching.
- Objects for application-like resources are `<project>/<app>` or `<project>/<namespace>/<app>`; clusters and repositories get a project prefix only when project-scoped; resource-level actions are `update/...`, `delete/...` and `action/...`.
- Evaluation is a sequence: default role, then project-token or subject (with project policy loaded when the object names a project), then each group that has a `g` line. Any allowed evaluation wins.
- "Deny wins" holds inside one evaluation. Attach denies to roles, not to users or secondary groups; nothing can deny what `policy.default` allows.
- Project tokens also get `policy.default` and global lines naming their subject.
- An invalid `argocd-rbac-cm` makes every check fail and the API server crash on start; validate in CI.

## Common misconceptions

- **"A deny always wins."** Only within one Casbin evaluation; a different group or the default role can still allow.
- **"I can grant a group permissions with `p` lines alone."** The group must also appear in a `g` line.
- **"`role:admin` can do everything."** It cannot invoke proxy extensions unless granted.
- **"A project token can only do what its role says."** It also gets `policy.default` and any global line naming `proj:<p>:<r>`.
- **"`team-asha*` is a safe prefix."** It matches `team-ashabad/...`; globs do not treat `/` specially.
- **"`argocd admin settings rbac can` tells me what the server will do."** It ignores project roles and evaluates one subject; `argocd account can-i` asks the real server.
- **"A bad RBAC edit just gets ignored."** A malformed line breaks authorization for everyone.

## Self-check questions

1. Write the Casbin request for "Asha syncs `guestbook-staging` in `team-asha`", and the `p` line in a project role that allows it.
2. Ravi is in `example-org:platform` (bound to `role:admin`) and `example-org:contractors`, with `p, example-org:contractors, applications, delete, */*, deny` and `g, example-org:contractors, role:readonly`. Can he delete apps? Why?
3. Why does `p, example-org:audit, logs, get, */*, allow` alone grant nothing?
4. What object does the server check when Asha deletes Pod `web-1` in namespace `team-asha-prod` of app `guestbook-prod`, and which action string?
5. With `policy.default: role:readonly`, what can a project token for `proj:team-asha:ci` read?
6. What happens to the API server when someone adds the line `p, role:x, applications, get, */*` (five fields) to `policy.csv`?
7. In regex mode, why is `p, alice, applications, get, team-asha/.*, allow` too broad, and how do you fix it?

> [!success]- Answers
> 1. Request `(<asha-sub>, applications, sync, team-asha/guestbook-staging)`. Line `p, proj:team-asha:developer, applications, sync, team-asha/guestbook-staging, allow` (or `team-asha/*`), with Asha's group bound through the role's `groups`.
> 2. Yes. The `example-org:platform` evaluation reaches `role:admin` and allows; the contractors deny is only part of the `example-org:contractors` evaluation. Each group is evaluated separately and any allow wins.
> 3. Groups are evaluated only if they appear as the first field of a `g` line (`EnforceClaims` prefilters with `GetGroupingPolicy`). Add `g, example-org:audit, role:auditor` and put the `p` line on `role:auditor`.
> 4. Object `team-asha/guestbook-prod`; action `delete//Pod/team-asha-prod/web-1` (empty group for core kinds), because fine-grained inheritance is disabled by default.
> 5. Everything `role:readonly` allows: all Applications and ApplicationSets, projects, cluster and repository entries, certificates, GnuPG keys, accounts and logs, across every project, because the default role is evaluated first for every caller.
> 6. `loadPolicyLine` rejects it ("invalid RBAC policy"), so no enforcer can be built: running servers return `Internal` errors on every check (panic recovered by the gRPC interceptor), and a restarting server exits during `RunPolicyLoader`.
> 7. Go regexps match anywhere in the string, so `team-asha/.*` also matches `other-team-asha/x` or `xteam-asha/y`. Anchor it: `^team-asha/.*$`.

## Exercises

1. Read `EnforceClaims` and `enforce` and write down the exact number of Casbin evaluations for one request by an SSO user with five groups, two of which have `g` lines, against an app in a project with roles.
2. Take your current `argocd-rbac-cm` and run every group through `argocd admin settings rbac can` for five critical requests. Then run the same with `argocd account can-i` as a user in those groups and explain any difference.
3. Design the RBAC for: platform admins, read-only auditors, per-team developers who may sync but not change specs, on-call who may restart Deployments and delete Pods in production, and a release bot that may sync production. Mark every line that lives in `argocd-rbac-cm` and every line that lives in an AppProject.
4. Write a CI job that rejects an `argocd-rbac-cm` change that fails `argocd admin settings rbac validate`, or that changes the answer to a fixed list of `rbac can` checks.
5. Read `ProjectPoliciesString` and `validatePolicy` in [[01 - AppProjects]]'s sources and explain why a project role cannot grant access to another project's apps, even with a wildcard object.

## What changed in your mental model?

Before: Argo CD RBAC is a list of rules where deny overrides allow. After: it is a fixed Casbin model evaluated several times per request: once for the default role, once for the subject with the project's roles mixed in, and once per bound group, with "any allow wins" across those evaluations and "deny wins" only inside each. Where you attach a rule, to a user, a group or a role, decides what it can override.

## Can you explain this to a teammate?

A teammate added `p, bob, applications, delete, */*, deny` and Bob can still delete apps. Explain in two minutes why, which evaluations the server performs for Bob, and where the deny has to go.

## Red-team this design

> To keep things simple, Ravi sets `policy.default: role:readonly`, binds the SSO group `developers` to `role:admin` "temporarily", adds `p, contractors, *, *, */*, deny` to stop contractors from changing anything, enables anonymous access for a wall dashboard, gives every team's CI a project token, and lets project owners add their own roles. He edits `argocd-rbac-cm` by hand in production.

What can go wrong?

> [!success]- Discussion
> - **`role:readonly` as default:** every authenticated user, every project token and every anonymous viewer can read every Application spec, resource manifest the UI shows, project, cluster entry and log. A dashboard does not need that; use a narrow default role and authenticated read roles.
> - **`developers` bound to `role:admin`:** any contractor who is also in `developers` is evaluated separately for that group, and the `contractors` deny does not apply there. Denies must sit on the role that grants access.
> - **The `contractors` deny may not even be evaluated:** `contractors` has no `g` line, so the group is filtered out before evaluation. The deny line is dead text.
> - **Project tokens with a broad default:** a leaked CI token reads the whole installation.
> - **Project owners adding roles:** they can grant anything within their project to any group, including `exec, create` and `override`. Cap with denies on `proj:<p>:*` patterns in `argocd-rbac-cm`, for example `p, proj:*:*, exec, create, */*, deny` if terminals are off-limits for project roles.
> - **Hand edits in production:** one malformed line locks everyone out and makes the API server crash on restart. Keep the ConfigMap in Git and validate it in CI.

## Common interview and system-design question

*"How would you design authorization for a multi-tenant deployment platform where a central team and tenant teams both define permissions?"* A strong answer uses Argo CD's split as a reference: a central policy (installation-wide roles bound to identity-provider groups) and delegated, namespaced policy (project roles whose subjects and objects are forced to stay within the project by validation), evaluated together so central denies cap delegated grants. It explains the evaluation semantics precisely (deny-overrides within one evaluation, any-allow across subject and groups, an unrestrictable default), the identity mapping (claims to subject and groups, collisions between local names and federated names), resource naming that encodes the tenant (`<project>/<app>`), safe testing and validation in CI, and the failure mode of a broken policy (fail closed for everyone). Strong candidates mention keeping the default role minimal because machine tokens inherit it.

## What to build next

Write your `argocd-rbac-cm` in Git with a CI job running `argocd admin settings rbac validate` and a table of `rbac can` assertions. Then read [[03 - Local Users, Accounts and API Tokens]] to see where the subjects for local accounts and project tokens come from, and how to issue and revoke those tokens.

**Next:** [[03 - Local Users, Accounts and API Tokens]]
