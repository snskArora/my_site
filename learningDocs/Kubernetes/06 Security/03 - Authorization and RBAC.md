#kubernetes #security

# Authorization and RBAC

> [!abstract] What you will learn
> - Which facts about a request an authorizer sees, how each is derived from the HTTP request, and which facts it never sees.
> - How the authorizer chain turns allow, deny and no opinion into one answer, and when the client gets a 403 and when a 500.
> - How RBAC matches a request against a rule, field by field, including subresources, `resourceNames`, wildcards and non-resource URLs.
> - What the default roles `view`, `edit` and `admin` contain, and what they leave out.
> - How the API server stops people from granting more than they have, and which three verbs step around that check.
> - Which permissions are dangerous, by which mechanism, and what to do instead.
> - How the Node authorizer, `NodeRestriction`, webhooks, selectors and the new conditional authorization fit in.
> - How to design small roles, test them and audit a cluster.

## Summary

Authentication answers "who are you?" ([[02 - Authentication]]). Authorization answers the next question: "may you do this?". It runs in the API server, once per request, before the request body is decoded and before admission.

The API server reduces the request to a short list of **attributes**: the user and its groups, a verb, an API group, a resource, a subresource, a namespace and a name. It passes them through an ordered **chain of authorizers**. Each one answers *allow*, *deny* or *no opinion*. The first allow or deny ends the chain. If nobody has an opinion, the request is refused. Access is denied by default.

**RBAC** (role-based access control) is the authorizer that most clusters use. Its policy is stored as API objects: a role lists permissions, and a binding gives a role to subjects. Five facts explain most of its behaviour:

1. RBAC can only allow. There is no deny rule, so permissions add up, and removing access means finding every binding that grants it.
2. A request is allowed when *one single rule* matches all of its attributes.
3. The binding decides the scope, not the role. The same ClusterRole gives access to one namespace through a RoleBinding, and to all namespaces through a ClusterRoleBinding.
4. RBAC never looks at the content of an object. "May create Pods, but not privileged ones" is a question for admission ([[05 - Admission Control, Webhooks and CEL Policies]]).
5. You cannot grant what you do not have, unless you hold `escalate` or `bind`.

The hard part of RBAC is not the syntax. It is knowing what a permission really implies. The right to create a Pod includes the right to use every Secret and every service account in the namespace. This file explains the mechanism first, then the implications, then how to design and audit.

This file describes Kubernetes v1.38.0. Statements marked "derived from" come from reading that source.

## What an authorizer sees

### From an HTTP request to attributes

Every request is parsed into a `RequestInfo` (derived from `staging/src/k8s.io/apiserver/pkg/endpoints/request/requestinfo.go`), and the authorization filter copies it into the attributes.

| Attribute | Where it comes from |
|---|---|
| User, groups, UID, extra | The authentication result, or the impersonated identity if the request impersonates |
| Resource request or not | A path under `/api/<version>/...` or `/apis/<group>/<version>/...` that names a resource is a resource request. Everything else, such as `/healthz`, `/metrics`, `/api` and `/apis/apps/v1`, is not |
| Verb | See the next table |
| API group and version | The path. The core group is the empty string `""` |
| Namespace | The path segment after `namespaces/`. Empty for cluster-scoped resources and for requests across all namespaces |
| Resource, name, subresource | The next path segments: `pods/web-0/log` gives resource `pods`, name `web-0`, subresource `log` |
| Field and label selectors | The query, only for `list`, `watch` and `deletecollection` |
| Path | The full URL path. It matters for non-resource requests only |

The verb is not always the HTTP method:

| HTTP request | Verb |
|---|---|
| `POST` | `create` |
| `GET` or `HEAD` with a name in the path | `get` |
| `GET` without a name | `list`, or `watch` with `?watch=true` |
| `PUT` | `update` |
| `PATCH` | `patch` (server-side apply is a `PATCH` too) |
| `DELETE` with a name | `delete` |
| `DELETE` without a name | `deletecollection` |
| Any method on a non-resource path | The method in lower case: `get`, `head`, `post` |

Three details have consequences later:

- **The name comes from the URL, not from the body.** A `POST` that creates an object has no name in its path, so an authorizer cannot know the name.
- **There is one exception for `list` and `watch`.** If the field selector contains `metadata.name=<x>`, the name is set to `<x>`. This does not happen for `deletecollection` (derived from `requestinfo.go`).
- **A request for a namespace is inside that namespace.** `GET /api/v1/namespaces/shop` has resource `namespaces`, name `shop` *and* namespace `shop`. A RoleBinding in `shop` can therefore allow reading, changing or deleting the namespace `shop` itself. Listing namespaces has no namespace, so only a ClusterRoleBinding can allow it.

### What an authorizer does not see

It does not see the request body, the stored object, the client's address, or the time. It sees a label of the requested object only if the client itself put it into a selector.

This is a decision, not an omission. KEP-5681 lists the reasons. Decoding a body costs CPU and memory, and it would be wasteful, and a denial-of-service risk, to spend them on a request that can never be allowed. Mutating admission may still change the object. The stored object is only known much later, just before the write. And a decision that depends only on metadata and policy is repeatable and can be cached. Rules about content therefore belong to admission.

Authorization is checked **once, when the request starts**. A watch, a log stream or an `exec` session that is already open is not checked again when you remove a permission. A watch ends at its timeout. If the client sets none, the server picks a random value between one and two times `--min-request-timeout`, which defaults to 1800 seconds (derived from `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/get.go`). For an urgent revocation, end the open connections too.

### Extra checks inside a request

Some requests need more than one decision. The API server then asks the same chain again with other attributes, some of them synthetic: resources and verbs that exist only for authorization.

| Situation | Additional check |
|---|---|
| Server-side apply, or another patch or update, that would create the object | `create` on the resource, *with* the name |
| `exec`, `attach` or `portforward` over WebSocket (an HTTP `GET`) | `create` on the subresource, in addition to `get` (stable and locked on since v1.38, gate `AuthorizePodWebsocketUpgradeCreatePermission`) |
| Creating or changing a role or a binding | The escalation check, or `escalate` and `bind` |
| Impersonation headers | `impersonate` on `users`, `groups`, `serviceaccounts` in the core group, and `uids` and `userextras/<key>` in `authentication.k8s.io` |
| Approving or signing a CertificateSigningRequest | `approve` or `sign` on `signers` in `certificates.k8s.io`, with the signer as the name |
| Deleting an object that cannot be decoded, with the unsafe option | `unsafe-delete-ignore-read-errors` on the resource |
| A binding of an admission policy that names a parameter object | Read access to that object |

The checks are derived from `staging/src/k8s.io/apiserver/pkg/endpoints/handlers`, `pkg/registry/core/pod/rest`, `pkg/registry/rbac`, `pkg/certauthorization` and `pkg/registry/admissionregistration`. Most are also listed on the Authorization page.

Other servers ask as well. The kubelet with webhook authorization and aggregated API servers send the question back to the API server as a SubjectAccessReview, described below.

## The authorizer chain

### Allow, deny, no opinion

```mermaid
flowchart TD
  R["Request attributes"] --> M{"Member of system:masters?"}
  M -- "yes" --> OK["Allowed"]
  M -- "no" --> A1{"Authorizer 1"}
  A1 -- "allow" --> OK
  A1 -- "deny" --> NO["Refused"]
  A1 -- "no opinion" --> A2{"Authorizer 2"}
  A2 -- "allow" --> OK
  A2 -- "deny" --> NO
  A2 -- "no opinion" --> E{"Did any authorizer report an error?"}
  E -- "no" --> F["403 Forbidden"]
  E -- "yes" --> I["500 Internal Server Error"]
```

The available authorizers:

| Type | Allows | Denies | Use |
|---|---|---|---|
| `Node` | Requests of kubelets, according to the pods on the node | Never | Every cluster |
| `RBAC` | What a rule grants | Never | Almost every cluster |
| `Webhook` | What an external service allows | Possible | Central or cloud policy, deny rules |
| `ABAC` | What a policy file on disk grants | Never | Old clusters. ABAC is attribute-based access control |
| `AlwaysAllow` | Everything | Never | Tests only |
| `AlwaysDeny` | Nothing | Never. It returns "no opinion", so it only refuses if nobody else allows | Tests only |

The code answers with "no opinion" wherever RBAC or the Node authorizer finds no match (derived from `plugin/pkg/auth/authorizer/rbac/rbac.go` and `node/node_authorizer.go`). Four consequences:

- **The order of `Node` and `RBAC` does not change the result.** Both can only allow. The order matters as soon as an authorizer can deny.
- **A deny only works if it comes first.** With `Node,RBAC,Webhook`, the webhook is asked only about requests that the other two did not allow. It can add access but never remove any.
- **`AlwaysAllow` anywhere in the list switches authorization off** for every request that no earlier authorizer denies.
- **A granted request can hide an error.** If one authorizer fails and another allows, the request proceeds.

> [!warning] The default is AlwaysAllow
> If `kube-apiserver` gets neither `--authorization-mode` nor `--authorization-config`, the mode is `AlwaysAllow`. Installers normally set the mode. kubeadm uses `Node,RBAC`.

### The superuser group comes before the chain

The API server always puts one more authorizer in front of the configured ones. It allows every request from a member of the group `system:masters` (derived from `pkg/kubeapiserver/authorizer/reload.go`). You cannot remove it, reorder it or put a webhook before it. KEP-3221 lists that as an explicit non-goal.

RBAC Good Practices spells out the effect: members bypass all RBAC checks and authorization webhooks, and removing bindings does not revoke the access. If the membership is written into a client certificate, it lasts until the certificate expires. The group also does not appear in the metric `apiserver_authorization_decisions_total`, because only the configured authorizers are counted (derived from the same file).

kubeadm shows how to handle this. The everyday file `admin.conf` uses the group `kubeadm:cluster-admins`, which gets its power from an ordinary, removable ClusterRoleBinding. The file `super-admin.conf` uses `system:masters` and is meant to be locked away for the day when RBAC itself is broken.

### Configuring the chain: flags or a file

With flags you list the modes, for example `--authorization-mode=Node,RBAC`. You can have one webhook, and it always fails with "no opinion".

A configuration file (`--authorization-config`) is stable since v1.32. It allows several webhooks, a failure policy for each, and conditions that decide which requests are sent. The two ways exclude each other: if you combine `--authorization-config` with `--authorization-mode` or an `--authorization-webhook-*` flag, the API server reports an error and exits.

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: apiserver.config.k8s.io/v1
kind: AuthorizationConfiguration
authorizers:
  - type: Webhook
    name: guard.example.com
    webhook:
      timeout: 3s
      authorizedTTL: 30s
      unauthorizedTTL: 30s
      subjectAccessReviewVersion: v1
      matchConditionSubjectAccessReviewVersion: v1
      failurePolicy: Deny
      connectionInfo:
        type: KubeConfigFile
        kubeConfigFile: /etc/kubernetes/authz/guard.kubeconfig
      matchConditions:
        - expression: has(request.resourceAttributes)
        - expression: request.resourceAttributes.namespace == 'kube-system'
        - expression: "!(request.resourceAttributes.verb in ['get', 'list', 'watch'])"
        - expression: "!('system:serviceaccounts:kube-system' in request.groups)"
        - expression: "!('system:nodes' in request.groups)"
        - expression: "!(request.user in ['system:kube-scheduler', 'system:kube-controller-manager'])"
  - type: Node
    name: node
  - type: RBAC
    name: rbac
```

The match conditions are CEL expressions. CEL is the Common Expression Language, a small language for checks that always terminate. This example sends the webhook only writes to `kube-system`, and leaves out the service accounts of `kube-system`, the nodes and two control plane components.

> [!warning] A deny webhook sees the control plane too
> The scheduler and the controller manager write to `kube-system` as the users `system:kube-scheduler` and `system:kube-controller-manager`, for example to renew their leases. They are not service accounts. Without the last condition, an unreachable webhook with the policy `Deny` would cost them their leases. Exempt every identity that your control plane needs (a cloud controller manager may be another one), or make the webhook at least as available as the API server.

Rules that the API server checks (derived from `staging/src/k8s.io/apiserver/pkg/apis/apiserver/validation/validation.go` and `pkg/kubeapiserver/authorizer/config.go`):

| Rule | Value |
|---|---|
| Repeated types | Only `Webhook` may appear more than once |
| `name` | Required and unique, a DNS subdomain. For other types it must be the type in lower case, for example `node` |
| `timeout` | Required, above 0 and at most 30s |
| `authorizedTTL`, `unauthorizedTTL` | Default 5m and 30s. To switch caching off, set `cacheAuthorizedRequests` or `cacheUnauthorizedRequests` to `false`. A TTL (time to live) of `0` means the default |
| `failurePolicy` | Required: `NoOpinion` or `Deny` |
| `matchConditions` | At most 64. No duplicates |

**Reload.** The API server watches the file, and also checks it every 60 seconds. A new valid file replaces the chain without a restart. An invalid file is logged and counted, and the old chain stays active. The set of non-webhook types is fixed at start: you may reorder `Node` and `RBAC`, but not add or remove them. Only a change of this file triggers a reload. A change of the webhook's kubeconfig alone does not (derived from `reload.go`).

Each API server reads its own file. In a control plane with several API servers, the files can differ, and then the same request gets different answers depending on the server it reaches. Keep them identical.

### How a webhook decides

For each request, the webhook authorizer (derived from `staging/src/k8s.io/apiserver/plugin/pkg/authorizer/webhook/webhook.go`) does the following:

1. It builds a SubjectAccessReview from the attributes, including parsed selectors.
2. It evaluates the match conditions. If one is false, the webhook is skipped with "no opinion". If none is false but one fails with an error, the failure policy applies.
3. It looks for a cached answer. The key is the complete request description, and the cache holds up to 8192 entries per webhook and API server.
4. It sends the review as an HTTPS `POST` and waits for the answer.

| Answer or event | Decision |
|---|---|
| `allowed: true` | Allow |
| `allowed: false` | No opinion |
| `allowed: false`, `denied: true` | Deny |
| Both `true` | Deny, with an error |
| Timeout, connection failure, unusable answer | The failure policy, with an error |

Most policy services should answer "no opinion" rather than "deny". The Webhook Mode page reserves an explicit deny for webhooks that know the full authorizer configuration of the cluster.

Retries are limited. HTTP 429, 500 and 504 answers, a connection reset and an explicit `Retry-After` are retried, up to 5 attempts in total. The pauses are 0.5, 0.75, 1.125 and 1.69 seconds plus up to 20 percent, about 4 to 5 seconds together. A client-side timeout or a refused connection is not retried (derived from `staging/src/k8s.io/apiserver/pkg/util/webhook/webhook.go`).

The cache has a price: with the default of 5 minutes, a permission that you remove in the external system can still work for 5 minutes. RBAC has no such cache. It reads roles and bindings from informers, local copies that are updated by a watch. A change is effective on each API server as soon as its watch delivers it, normally within a moment, but not in the same instant on all of them.

## RBAC: objects and evaluation

### Four kinds

| Kind | Scope | Holds |
|---|---|---|
| Role | One namespace | Rules for resources in that namespace |
| ClusterRole | Cluster | Rules for any resource, and for non-resource URLs |
| RoleBinding | One namespace | Subjects, and a reference to a Role in the same namespace or to a ClusterRole |
| ClusterRoleBinding | Cluster | Subjects, and a reference to a ClusterRole |

| Combination | Effect |
|---|---|
| Role + RoleBinding | Access in one namespace |
| ClusterRole + RoleBinding | The same access, defined once and reused, in the namespace of the binding |
| ClusterRole + ClusterRoleBinding | Access in all namespaces, to cluster-scoped resources, and to non-resource URLs |
| Role + ClusterRoleBinding | Not possible, validation rejects it |

A ClusterRole is not "a role for the whole cluster". It is a role *stored* at cluster level. A RoleBinding to a ClusterRole with rules for `nodes` or for `/metrics` is legal, but those rules have no effect, because such requests have no namespace and RBAC then looks at ClusterRoleBindings only.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: web-operator
  namespace: shop
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    resourceNames: ["web"]
    verbs: ["get", "update", "patch"]
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["web-config"]
    verbs: ["get", "list", "watch", "create", "patch", "delete", "deletecollection"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    resourceNames: ["web-debug"]
    verbs: ["create"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: sam-web-operator
  namespace: shop
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: web-operator
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: User
    name: sam
```

This Role is an example for the evaluation below, not a recommendation.

### Subjects

| Kind | Matches when | Note |
|---|---|---|
| `User` | The username is equal | A plain string, case-sensitive. No User object exists |
| `Group` | The user has this group | A string from the authenticator |
| `ServiceAccount` | The username is `system:serviceaccount:<namespace>:<name>` | In a RoleBinding, a missing `namespace` means the binding's namespace. A ClusterRoleBinding must state it |

Useful groups: `system:authenticated` (everybody with a valid credential), `system:unauthenticated` (anonymous requests), `system:serviceaccounts` (all service accounts) and `system:serviceaccounts:<namespace>` (those of one namespace).

Matching uses names only, never UIDs. RBAC Good Practices warns about the result: if a user is deleted and somebody later gets the same name, that person inherits the old bindings. The same is true for a service account that is deleted and created again. Remove bindings together with the identity.

A subject does not have to exist. A binding for a misspelled name is stored without a complaint and grants nothing, until somebody with that name appears.

### Why roleRef cannot be changed

The `roleRef` of a binding is immutable. The documentation gives two reasons. You can give somebody the right to update the subject list without the right to change what is granted. And a different role is a different grant, so all subjects should be reviewed again. To change it, delete the binding and create a new one. `kubectl auth reconcile` does this for you.

### The evaluation, step by step

For one request RBAC does this (derived from `pkg/registry/rbac/validation/rule.go` and `rbac.go`):

1. Go through all ClusterRoleBindings. For each one with a matching subject, load its ClusterRole and test the rules one by one.
2. If the request has a namespace, go through the RoleBindings *of that namespace* in the same way.
3. Stop at the first rule that matches, and allow. Record the binding as the reason.
4. If a role does not exist, remember the error and continue with the next binding.
5. If nothing matched, answer "no opinion".

Step 4 explains a well-known surprise: a binding to a missing role is legal and does nothing. The error text appears as the reason in the refused request.

### How one rule is matched

A rule for resources matches if **all four** tests are true. A rule for non-resource URLs matches if both of its tests are true. The logic is in `pkg/apis/rbac/v1/evaluation_helpers.go`.

| Field | Test | Wildcard |
|---|---|---|
| `verbs` | Contains the verb | `*` matches every verb, including `escalate`, `bind`, `impersonate` and verbs invented later |
| `apiGroups` | Contains the group. The version is ignored | `*` matches all groups |
| `resources` | Contains `resource`, or `resource/subresource` if there is a subresource | `*` matches every resource *and* every subresource. `*/scale` matches the subresource `scale` of every resource |
| `resourceNames` | Is empty, or contains the name | None. A `*` here is a literal name |
| `nonResourceURLs` | Contains the path | `*` alone, or at the end as a prefix match |

What follows from this:

- **A resource does not include its subresources.** `pods` does not match `pods/log`, `pods/exec` or `pods/status`. You must list each one. This is a safety feature: new subresources do not widen old roles.
- **`pods/*` is not a wildcard.** Only `*` and `*/<subresource>` have a meaning. An entry `pods/*` is accepted and matches nothing useful.
- **The lists multiply.** One rule with two resources and three verbs grants all six combinations. If you want `get` on Secrets and `create` on Jobs, write two rules.
- **Rules are not combined to satisfy one request.** One rule must match verb, group, resource and name together.
- **`/healthz/*` does not match `/healthz`.** The part before the star must be a prefix of the path, and the slash belongs to it. List both.
- **`apiGroups: [""]` is the core group,** not "all groups". This is the most common mistake for Deployments (`apps`), Ingresses (`networking.k8s.io`) and Jobs (`batch`).

### The limits of resourceNames

| Verb | Restrictable by name? | Why |
|---|---|---|
| `get`, `update`, `patch`, `delete` | Yes | The name is in the URL |
| Verbs on subresources, such as `create` on `pods/exec` or `serviceaccounts/token` | Yes | The parent's name is in the URL |
| `list`, `watch` | Only if the client sends `fieldSelector=metadata.name=<name>` | The name is taken from the selector |
| `create` with `POST` | No | The name is in the body |
| `deletecollection` | No | No name is ever set |

A rule with `resourceNames` and `create` is valid, but a normal `POST` never matches it. There is one exception, derived from `handlers/patch.go`: a server-side apply names the object in the URL. If the object does not exist, the extra `create` check carries the name. A subject with `patch` and `create` on ConfigMaps, restricted to `web-config`, can therefore create exactly this ConfigMap with `kubectl apply --server-side`, but not with `kubectl create`.

The names are exact strings. `web-*` does not work, so `resourceNames` cannot describe the Pods of a Deployment, whose names are generated.

### Validation catches little

The API server checks that a rule has verbs and either resources with API groups or non-resource URLs, not both. A Role may not contain non-resource URLs. It does **not** check that a resource, a verb or a name exists. A typo such as `deployment` instead of `deployments` is stored and grants nothing. Test every role with `kubectl auth can-i`.

## Default roles and bindings

At every start the API server creates the default roles and bindings, labelled `kubernetes.io/bootstrapping: rbac-defaults`.

### Auto-reconciliation

At each start, missing permissions are added to the default roles, and missing subjects to the default bindings. This repairs accidents and brings new permissions with an upgrade. Two rules matter:

- **Nothing extra is removed.** If somebody added a rule to `system:discovery`, it survives every restart (derived from `staging/src/k8s.io/component-helpers/auth/rbac/reconciliation/reconcile_role.go`).
- **The annotation `rbac.authorization.kubernetes.io/autoupdate: "false"` switches it off** for one object. A default binding that you simply delete comes back at the next start. To remove a default grant for good, keep the object, set the annotation, and empty its subjects.

> [!warning] A restart does not reset the default roles
> One paragraph of the RBAC page says that your edits of a default role are overwritten at restart. That holds for permissions you removed, not for permissions you added. Include the default roles in every audit.

### Bindings that exist in every cluster

| ClusterRole | Bound to | Grants |
|---|---|---|
| `cluster-admin` | Group `system:masters` | Everything |
| `system:basic-user` | Group `system:authenticated` | Asking about oneself: SelfSubjectAccessReview, SelfSubjectRulesReview, SelfSubjectReview |
| `system:discovery` | Group `system:authenticated` | `get` on `/api`, `/apis`, `/openapi`, `/version` and health URLs |
| `system:public-info-viewer` | Groups `system:authenticated` and `system:unauthenticated` | `get` on `/healthz`, `/livez`, `/readyz`, `/version` |
| `system:service-account-issuer-discovery` | Group `system:serviceaccounts` | The public keys and issuer data for service account tokens |
| `system:cluster-trust-bundle-discovery` | Group `system:serviceaccounts` | Reading ClusterTrustBundles |
| `system:monitoring` | Group `system:monitoring` | Metrics and detailed health of control plane components, and `get` on `nodes/metrics` |
| `system:kube-scheduler`, `system:kube-controller-manager`, `system:node-proxier` | One user each | The rights of these components |
| `system:node` | Nobody | The binding exists with an empty subject list. The Node authorizer replaced it |
| `system:controller:<name>` | One service account in `kube-system` each | The rights of one built-in controller |

A service account in an ordinary namespace starts with almost nothing: discovery, questions about itself, and the two public-key roles. If a new pod can do more, somebody granted it.

Useful roles that are bound to nobody: `view`, `edit`, `admin`, `system:auth-delegator` (for aggregated API servers), `system:kubelet-api-admin` (full kubelet API) and `system:node-bootstrapper`.

### view, edit and admin

These three are meant to be bound with a RoleBinding. Each includes the one before it. The table is derived from the bootstrap policy (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy`, with default feature gates). "Read" is `get`, `list`, `watch`. "Write" is `create`, `update`, `patch`, `delete`, `deletecollection`.

| Resource | `view` | `edit` | `admin` |
|---|---|---|---|
| Pods, Services, ConfigMaps, PersistentVolumeClaims, ServiceAccounts | Read | Read, write | Read, write |
| Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs, HorizontalPodAutoscalers | Read | Read, write | Read, write |
| Ingresses, NetworkPolicies, PodDisruptionBudgets | Read | Read, write | Read, write |
| ResourceClaims, ResourceClaimTemplates | Read | Read, write | Read, write |
| `pods/log`, and `status` of the kinds above that have one | Read | Read | Read |
| **Secrets** | None | Read, write | Read, write |
| `pods/exec`, `pods/attach`, `pods/portforward`, `pods/proxy`, `services/proxy` | None | Read, write | Read, write |
| `pods/eviction` | None | `create` | `create` |
| **`serviceaccounts/token`** | None | `create` | `create` |
| **`impersonate` on ServiceAccounts** | None | Yes | Yes |
| Leases | None | Read, write | Read, write |
| Events | Read | Read, write | Read, write |
| Endpoints, EndpointSlices | Read | Read | Read |
| ResourceQuotas, LimitRanges | Read | Read | Read |
| The Namespace object itself | Read | Read | Read |
| **Roles, RoleBindings** | None | None | Read, write |
| LocalSubjectAccessReviews | None | None | `create` |

Notable omissions, which surprise people in both directions:

| Not included in any of the three | Consequence |
|---|---|
| `pods/ephemeralcontainers` | `kubectl debug` on a running pod fails with 403. The documentation says this is intentional |
| `pods/resize` | An in-place resize of CPU or memory needs its own grant |
| `pods/dynamic` (alpha, off in v1.38) | Same |
| `podtemplates`, `leasecandidates`, `podcertificaterequests`, `csistoragecapacities` | Needs its own grant |
| `metrics.k8s.io` | `kubectl top` works only if the metrics add-on brings an aggregated role |
| All custom resources: Gateway API, VolumeSnapshots, cert-manager and so on | Each needs an aggregated role, often shipped by the project |
| All cluster-scoped objects: Nodes, PersistentVolumes, StorageClasses, DeviceClasses | A namespace owner cannot see why a claim or a device request does not fit |

How to read this:

- **`view` is not harmless.** It reads ConfigMaps, environment variables in pod specs, and logs. Passwords in those places are visible. It leaves out Secrets because a Secret can contain a service account token, and reading one would be an escalation.
- **`edit` is not "admin without RBAC".** Its holder can read every Secret and act as every service account of the namespace. The most powerful service account in the namespace defines what `edit` is worth.
- **`edit` can write NetworkPolicies,** so a default-deny policy does not bind the owners of the namespace ([[10 - Network Policies]]).
- **`admin` adds only** Roles, RoleBindings and LocalSubjectAccessReviews. It cannot change quotas or the namespace's labels, and therefore not its Pod Security level.
- **Write access to EndpointSlices is missing on purpose.** It is the mitigation for CVE-2021-25740, which allowed traffic to be directed to addresses of other namespaces. Clusters first created before v1.22 can still have write access to Endpoints in `edit` and `admin`, because reconciliation removes nothing. Check them.

A RoleBinding to `cluster-admin` is different from `admin`. The documentation says that it gives full control over every resource in the namespace, *including the namespace itself*, so the holder can also change its Pod Security labels.

### Aggregated ClusterRoles

`view`, `edit` and `admin` contain no rules of their own. They have an `aggregationRule`, a label selector for other ClusterRoles. A controller in `kube-controller-manager` collects the rules of all matching ClusterRoles and writes them into `rules`.

```mermaid
flowchart LR
  V1["system:aggregate-to-view"] -- "aggregate-to-view" --> V["view"]
  C1["your role for a custom resource"] -- "aggregate-to-view" --> V
  V -- "aggregate-to-edit" --> E["edit"]
  E1["system:aggregate-to-edit"] -- "aggregate-to-edit" --> E
  E -- "aggregate-to-admin" --> A["admin"]
  A1["system:aggregate-to-admin"] -- "aggregate-to-admin" --> A
```

The labels are `rbac.authorization.k8s.io/aggregate-to-view`, `-edit` and `-admin`, with the value `"true"`. Because `view` carries the label for `edit`, and `edit` the one for `admin`, a rule added to `view` reaches all three.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: crontabs-edit
  labels:
    rbac.authorization.k8s.io/aggregate-to-edit: "true"
rules:
  - apiGroups: ["stable.example.com"]
    resources: ["crontabs"]
    verbs: ["create", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: crontabs-view
  labels:
    rbac.authorization.k8s.io/aggregate-to-view: "true"
rules:
  - apiGroups: ["stable.example.com"]
    resources: ["crontabs"]
    verbs: ["get", "list", "watch"]
```

Details (derived from `pkg/controller/clusterroleaggregation`): every change of any ClusterRole queues all aggregated roles. The controller writes with server-side apply, forced, as the manager `clusterrole-aggregation-controller`. If `kube-controller-manager` is down, evaluation continues with the last written rules, but new labels have no effect. Do not put `rules` in the manifest of an aggregated role. The documentation warns that a GitOps tool that owns the field clears the rules again and again.

Aggregation also means that installing an add-on can silently widen `view` for everybody. Read the labels of the ClusterRoles in every chart that you install.

## Preventing privilege escalation

### The rule

Without protection, permission to create Roles would equal full power: create a Role with everything, bind it to yourself. The API server prevents this when a role or binding is written. The check is in the storage layer of the RBAC API (`pkg/registry/rbac`), so it applies even if the RBAC authorizer is not enabled.

| Write | Allowed if one is true |
|---|---|
| Create or update a Role or ClusterRole | You already have every permission in it, in the same scope. Or you have the verb `escalate` on it |
| Create or update a RoleBinding or ClusterRoleBinding | You already have every permission in the referenced role, in the scope of the binding. Or you have the verb `bind` on that role |
| Create or change a ClusterRole with an `aggregationRule` | You have `*` on everything, including non-resource URLs. Or `escalate` |

Members of `system:masters` skip the check. These checks come *after* normal authorization, so you also need `create` or `update` on the object.

### How "already have" is calculated

The server splits the new rules into atoms of one group, one resource, one verb and at most one name. Each atom must be covered by one rule that you hold (derived from `staging/src/k8s.io/component-helpers/auth/rbac/validation/policy_comparator.go`). This has exact consequences:

- **A wildcard is covered only by a wildcard.** If you hold all eight standard verbs on Pods, you still cannot grant `verbs: ["*"]`, because `*` includes verbs that you do not hold.
- **A grant without names is covered only by a rule without names.** If you hold `get` on the Secret `a`, you can pass on `get` for `a`, not for all Secrets.
- **The whole new version is checked, not the difference.** If a Role already contains one permission that you lack, you cannot edit it at all, not even to remove another rule. You may delete it, because deleting is not checked.
- **Only RBAC rules count as yours.** If your power comes from a webhook, the calculation does not see it. You then need `escalate` or `bind`, which are checked through the whole chain.
- **Adding a subject is a grant.** Changing only the `subjects` of a RoleBinding is checked against the whole role.
- **Edits that touch only finalizers and owner references are exempt,** so that garbage collection works.

### escalate, bind and impersonate

- **`escalate`** on `roles` or `clusterroles` lifts the check on role content. A person who can edit a role that is bound to them needs nothing else. If you restrict it with `resourceNames`, it works for updates but not for a role that is created by `POST`, because that request has no name.
- **`bind`** on `roles` or `clusterroles` lifts the check on bindings. The check includes the role's name, so `resourceNames` works. This makes `bind` the right tool for delegation.
- **`impersonate`** on users, groups or service accounts lets the holder act as them. An impersonated user can be anybody whom the rule does not exclude.

The aggregation controller holds `escalate` on ClusterRoles, because it must write rules that it does not have. This shows what the verb is for: trusted controllers.

Safe delegation: this lets a team lead hand out three known roles in one namespace. Beyond these, only roles whose permissions the lead already holds can be bound.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: access-manager
  namespace: shop
rules:
  - apiGroups: ["rbac.authorization.k8s.io"]
    resources: ["rolebindings"]
    verbs: ["get", "list", "watch", "create", "delete"]
  - apiGroups: ["rbac.authorization.k8s.io"]
    resources: ["clusterroles"]
    resourceNames: ["view", "edit", "admin"]
    verbs: ["bind"]
```

The `bind` check for a RoleBinding uses the namespace of the binding, so this right works in `shop` only. It is still a strong role. Its holder can bind `admin` to themselves. It limits the ceiling, not the choice of people.

For impersonation, *constrained impersonation* (gate `ConstrainedImpersonation`, beta, on by default since v1.36) splits the right into two: whom you may impersonate, and what you may do while doing so. A classic `impersonate` grant still works and is still unlimited. See [[02 - Authentication]].

## Permissions that are more than they seem

Based on RBAC Good Practices, with the mechanism and the defence for each. [[01 - The Kubernetes Threat Model and Attack Paths]] shows how they combine.

| Permission | What it really gives | Why | Defence |
|---|---|---|---|
| `list` or `watch` on Secrets | The content of all of them | A list response contains full objects, not only names | Do not treat `list` as weaker than `get`. Grant `get` with `resourceNames` |
| `create` on Pods, or on any kind that creates Pods | The Secrets, ConfigMaps and claims of the namespace, and the API rights of all its service accounts | The Pod author chooses `serviceAccountName` and volumes. Neither is checked against the author's own rights | One namespace per level of trust. No strong service accounts where ordinary users deploy |
| The same, without a pod security policy | The node | Privileged pods and host paths | Enforce `baseline` or `restricted` ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) |
| `patch` or `update` on workloads | The same as `create` | The template can be changed to anything | Treat it as `create` |
| `get` on `nodes/proxy` | Commands in every pod on the node | It opens the kubelet API. WebSocket connections start as an HTTP `GET`, so `get` is enough. It bypasses audit logging and admission control | Grant `nodes/metrics`, `nodes/stats`, `nodes/log` or `nodes/pods` instead |
| `create` on PersistentVolumes | The filesystem of nodes | A volume can be of type `hostPath`, and the Pod that uses it names only a claim | Administrators and provisioners only |
| `create` on `serviceaccounts/token` | The identity of those service accounts | Issues valid tokens | Restrict with `resourceNames` |
| `create` on CertificateSigningRequests, with `update` on `certificatesigningrequests/approval`, for the signer `kubernetes.io/kube-apiserver-client` | Any user name | The holder approves their own request | Separate the two rights. Limit `approve` to a named signer |
| `escalate`, `bind`, `impersonate` | Rights that the holder does not have | See above | Named roles and users only |
| Write on `mutatingwebhookconfigurations` or `validatingwebhookconfigurations` | Reading every admitted object, and for mutating webhooks changing it | The webhook receives the objects | Administrators only |
| `patch` on a Namespace | A weaker Pod Security level, or access through policies that select namespaces by label. The label `resource.kubernetes.io/admin-access: "true"` opens admin access to devices | Security settings are stored as namespace labels | Do not include `namespaces` in tenant roles. Protect the labels by policy |
| Any wildcard | Resource types and verbs that do not exist yet | `*` is evaluated at request time | Write lists |
| `create` on any object, without quota | An overloaded etcd | Many or large objects | Object count quotas |

Three additions of mine, with their basis:

- **`get` on `pods/proxy` and `services/proxy` is not read-only by design.** The verb follows the HTTP method. The additional `create` check exists for `exec`, `attach` and `portforward` only (KEP-5681 mentions this). What a `GET` can do depends on the application behind it.
- **Write access to a custom resource can imply other rights.** If its controller creates Pods or reads Secrets with its own strong account, the user acts through it. The Authorization page warns about such CustomResourceDefinitions. Ask of every operator: what can the author of this resource make the controller do?
- **Write access to admission policies can stop a cluster.** KEP-5681 notes that ValidatingAdmissionPolicy has no escalation check, so its author can block all writes.

## The Node authorizer and NodeRestriction

A kubelet needs Secrets, but only those of its own pods. RBAC cannot express this, because the set changes with every scheduling decision. The Node authorizer can.

It recognises a kubelet by the username `system:node:<nodeName>` together with the group `system:nodes`. For everybody else it has no opinion. For a node, it decides in one of four ways (derived from `plugin/pkg/auth/authorizer/node`):

| Kind of request | Decision |
|---|---|
| Objects that belong to pods: Secrets, ConfigMaps, claims, volumes, ServiceAccounts, tokens | Allowed if a path from the object to the node exists in an in-memory graph |
| Its own Node, Lease and CSINode | Allowed by comparing the name with the node name. For a create the name is unknown, so the plugin below checks it |
| Lists and watches of Pods, ResourceSlices and PodCertificateRequests | Allowed if a field selector limits them to this node |
| Everything else | Compared with a fixed list of rules, the same as in the ClusterRole `system:node` |

```mermaid
flowchart LR
  S["Secret db-password"] --> P["Pod web-0"]
  SA["ServiceAccount web"] --> P
  PV["PersistentVolume"] --> C["PersistentVolumeClaim"] --> P
  P --> N["Node node-1"]
  X["Secret of a pod elsewhere"] --> Q["Pod api-0"] --> M["Node node-2"]
```

`node-1` may read `db-password`, because a path leads to it. The other Secret has no path. The graph is built from informers. If the API server has not yet seen that a pod is bound to a node, a read can be refused for a short time.

Since v1.34 (stable) a kubelet can read only its own Node object and only the pods bound to it, enforced through selectors and names.

The authorizer does not see content. It allows a node to create Pods and update Nodes in general. The admission plugin **`NodeRestriction`** then checks the object: only mirror pods, only its own Node, no change to its own taints, no restricted labels, tokens only for pods that run there. The complete table, the label rules and what remains possible are in [[01 - The Kubernetes Threat Model and Attack Paths]].

> [!warning] Both parts must be enabled
> `NodeRestriction` is not on by default in `kube-apiserver`. kubeadm enables it. Also remember that the chain continues after "no opinion": a ClusterRoleBinding for the group `system:nodes` gives every node more than the Node authorizer would. Binding `system:node` to it gives every node all Secrets.

One legitimate use of such a binding exists. With `ServiceAccountNodeAudienceRestriction` (beta, on by default since v1.33), a node may request tokens only for audiences that its pods use. The verb `request-serviceaccounts-token-audience` adds more, with the audience as the resource ([[04 - Service Accounts and Workload Identity]]).

## Authorizing by selectors

Suppose an agent on each node should watch only the pods of its node. It sends `fieldSelector=spec.nodeName=node-1`. In the past the authorizer did not know this, so the agent needed permission to list all pods.

KEP-4601 passes field and label selectors to authorizers for `list`, `watch` and `deletecollection` (stable since v1.34, and the gates no longer exist in v1.38). Who uses them:

| Consumer | Use |
|---|---|
| Node authorizer | Requires `spec.nodeName` for pods |
| Authorization webhooks | Receive `fieldSelector` and `labelSelector` as parsed requirements, also in match conditions |
| CEL in admission policies | The `authorizer` library has `fieldSelector` and `labelSelector` functions |
| **RBAC** | **Ignores them**, except for the name taken from `metadata.name` |

An in-tree authorizer with general selector rules was a non-goal of the KEP. So "team A may list only Pods with the label `team=a`" cannot be written in RBAC. Use a namespace, or a webhook.

A selector can only narrow a request. This gives the safe rule for errors: if an authorizer does not understand a selector, it may ignore it and decide as if the request asked for everything.

## Conditional authorization (alpha)

> [!info] Stage
> New in v1.38 as alpha, off by default (gate `ConditionalAuthorization`, KEP-5681). The API can change. Do not use it in production.

RBAC plus admission splits one rule into two halves. To say "Alice may create claims, but only with the storage class `dev`", you must allow all claims in RBAC and forbid the others in an admission policy. If somebody forgets the second half, Alice has too much.

With the new feature a webhook authorizer can answer "allowed, *if*":

1. The webhook evaluates its policy with the attributes it has, and returns conditions, for example `object.spec.storageClassName == 'dev'`.
2. The API server lets the request continue to admission.
3. The admission plugin `AuthorizationConditionsEnforcer` evaluates the conditions against the final object. CEL conditions can be evaluated in the API server. Others are sent back to the webhook as an AuthorizationConditionsReview.
4. The result counts as the decision of that authorizer, at its place in the chain.

Conditions are fail-closed. A failing deny condition counts as true, and a failing allow condition never allows. The webhook must be configured with `conditionsReview`. The feature covers `create`, `update`, `patch`, `delete` and `deletecollection`. Reads always need an unconditional answer. RBAC and the Node authorizer do not return conditions.

## Asking the API server: access reviews

The API server answers authorization questions through objects that are never stored. You `create` one, and the answer is in the response's `status`.

| Kind | Question | Who may ask by default |
|---|---|---|
| SelfSubjectAccessReview | May *I* do this? | Everybody authenticated |
| SelfSubjectRulesReview | What may I do in this namespace? | Everybody authenticated |
| LocalSubjectAccessReview | May *this user* do this in this namespace? | `admin` in its namespace |
| SubjectAccessReview | May *this user* do this anywhere? | Components with `system:auth-delegator` or similar |

`status.allowed`, `status.denied`, `status.reason` and `status.evaluationError` carry the answer. Both `false` means "no opinion", which is a refusal.

Two traps for programs:

- A SubjectAccessReview takes the user *and the groups* from its `spec`. The API server does not look up groups. If you leave out `system:authenticated` or the service account groups, permissions given to them are missing from the answer.
- SelfSubjectRulesReview is for display. The API reference says it should not drive authorization decisions. It can be incomplete: a webhook and the Node authorizer cannot list rules, and then `status.incomplete` is `true`.

### kubectl auth can-i

`kubectl auth can-i` sends a SelfSubjectAccessReview. It asks the whole chain, so it works with every authorizer. With `--as` and `--as-group` it asks for somebody else, which requires the `impersonate` permission. Impersonation adds `system:authenticated`, and for a service account also its groups.

```bash
kubectl auth can-i list secrets -n shop --as=system:serviceaccount:shop:web
kubectl auth can-i create pods --subresource=exec -n shop --as=sam
kubectl auth can-i get nodes --subresource=proxy --as=prometheus
kubectl auth can-i get /metrics --as=sam
kubectl auth can-i --list -n shop --as=sam
```

How to avoid wrong conclusions (derived from `staging/src/k8s.io/kubectl/pkg/cmd/auth/cani.go` and the evaluation above):

| You run | Be careful because |
|---|---|
| `can-i get pods/exec` | The part after the slash is a *name*. Use `--subresource=exec` |
| `can-i '*' '*'` | RBAC matches the star literally. "No" only means that no rule has wildcards, not that the subject is harmless |
| `can-i get secrets` | "No" is also the answer if the subject may read some Secrets by name |
| `can-i create configmaps/web-config` | "Yes" is possible although a real `POST` is refused, because the review contains a name and the request does not |
| `can-i list pods` | Without `-A` it asks about the current namespace only |
| `can-i --list` | It lists rules, so rights from webhooks are missing |

"Yes" means authorized, not accepted. Admission, quota and validation come later. `--dry-run=server` tests those too.

## Worked examples

### Example 1: one Role, fifteen requests

> [!info] Illustrative
> The requests are evaluated by hand against the Role `web-operator` above, bound to the user `sam` in `shop`, with the matching functions of v1.38.0. `sam` also has the default rights of `system:authenticated`. Nothing was run on a cluster.

| # | Request | Attributes that matter | Result |
|---|---|---|---|
| 1 | `GET .../namespaces/shop/deployments/web` | `get deployments`, name `web` | Allowed by rule 1 |
| 2 | `GET .../namespaces/shop/deployments` | `list deployments` | Allowed by rule 1 |
| 3 | `GET /apis/apps/v1/deployments` | `list deployments`, no namespace | Refused. RoleBindings are not consulted |
| 4 | `PATCH .../deployments/web` | `patch deployments` | Refused. Rule 1 has no `patch`, rule 2 is for `deployments/scale` |
| 5 | `PATCH .../deployments/web/scale` | `patch deployments/scale`, name `web` | Allowed by rule 2 |
| 6 | `PATCH .../deployments/api/scale` | The same, name `api` | Refused by the name |
| 7 | `GET .../configmaps/web-config` | `get configmaps`, name `web-config` | Allowed by rule 3 |
| 8 | `GET .../configmaps` | `list configmaps`, no name | Refused |
| 9 | `GET .../configmaps?fieldSelector=metadata.name%3Dweb-config` | `list configmaps`, name `web-config` | Allowed by rule 3 |
| 10 | `POST .../configmaps`, name `web-config` in the body | `create configmaps`, no name | Refused |
| 11 | Server-side apply to `.../configmaps/web-config`, which does not exist | `patch`, then `create`, both with the name | Allowed by rule 3, twice |
| 12 | `DELETE .../configmaps?fieldSelector=metadata.name%3Dweb-config` | `deletecollection configmaps`, no name | Refused, although rule 3 lists the verb |
| 13 | `POST .../pods/web-debug/exec` | `create pods/exec`, name `web-debug` | Allowed by rule 4 |
| 14 | `GET .../pods/web-debug/exec` as a WebSocket | `get pods/exec` first | Refused at the first check. Grant `get` and `create` for WebSocket clients |
| 15 | `GET /apis` | Non-resource, `get`, path `/apis` | Allowed by `system:discovery` |

For request 14, `kubectl exec` treats a failed WebSocket handshake as a reason to fall back to the older protocol, which uses `POST` (derived from `pkg/cmd/exec/exec.go` in kubectl). Request 13 then succeeds. Other clients may not do this.

The refusal of request 3 reads as follows (built from `responsewriters/errors.go`):

```text
deployments.apps is forbidden: User "sam" cannot list resource "deployments" in API group "apps" at the cluster scope
```

The text lists all attributes. "At the cluster scope" for a namespaced resource means "you asked for all namespaces".

### Example 2: the chain, with failures

> [!info] Illustrative
> The chain is the example configuration above (`guard`, `node`, `rbac`) with a second webhook `extra` at the end, `failurePolicy: NoOpinion`. Derived from `union.go`, `webhook.go` and the authorization filter.

| Request | guard | node | rbac | extra | Answer |
|---|---|---|---|---|---|
| A member of `system:masters` deletes a Secret in `kube-system` | not asked | not asked | not asked | not asked | Allowed |
| `alice` reads Pods in `shop`, RBAC grants it | skipped, a condition is false | no opinion | allow | not asked | Allowed |
| `alice`, a cluster admin through RBAC, deletes a ConfigMap in `kube-system`. The guard forbids it | deny | not asked | not asked | not asked | 403 |
| The same, and the guard is unreachable | deny with an error | not asked | not asked | not asked | 500 |
| `bob` has no rights. `extra` says `allowed: false` | skipped | no opinion | no opinion | no opinion | 403 |
| `bob` has no rights, and `extra` is unreachable | skipped | no opinion | no opinion | no opinion with an error | 500 |

The last row explains a confusing symptom. During a webhook outage, users who have rights in RBAC notice nothing. Users without rights suddenly see "Internal Server Error" instead of "Forbidden". Nothing was opened, but the monitoring of server errors reacts.

### Example 3: what a namespace admin can hand out

> [!info] Illustrative
> `lena` has the ClusterRole `admin` through a RoleBinding in `shop`. Default roles of v1.38.0. The results follow from the coverage rules above.

| Lena tries to | Result | Reason |
|---|---|---|
| Create a Role with `get` on Pods in `shop` | Allowed | She holds it |
| Create a Role with `verbs: ["*"]` on Pods | Refused | She holds eight verbs, not `*` |
| Create a Role with `patch` on `pods/resize` | Refused | `admin` does not include it |
| Bind `view` or `admin` to `sam` in `shop` | Allowed | Everything in them is covered by `admin` |
| Bind `cluster-admin` to `sam` in `shop` | Refused | It contains `*` |
| Add `sam` to an existing RoleBinding whose Role includes `pods/resize` | Refused | Adding a subject is a grant of the whole role |
| Remove one rule from that Role, and keep `pods/resize` | Refused | The complete new version is checked |
| Delete that Role | Allowed | Deleting is not checked |
| Create a ClusterRole, or a RoleBinding in another namespace | Refused earlier | Normal authorization already fails |

The message for the third row, built from `rule.go` and `CompactString`. The group `staff` is an example:

```text
roles.rbac.authorization.k8s.io "resizer" is forbidden: user "lena" (groups=["staff" "system:authenticated"]) is attempting to grant RBAC permissions not currently held:
{APIGroups:[""], Resources:["pods/resize"], Verbs:["patch"]}
```

The last line shows exactly what is missing. An administrator now has three choices: create the Role for her, give her the permission, or give her `bind` on one prepared role.

### Example 4: making a deployment pipeline smaller

> [!info] Illustrative
> A design exercise with my own reasoning.

A pipeline updates the image of the Deployment `web` in `shop`. Today its service account is bound to `cluster-admin`.

| Step | Permission | What a stolen token can do |
|---|---|---|
| Today | `cluster-admin`, cluster-wide | Everything |
| 1 | `edit` through a RoleBinding in `shop` | All of `shop`: read Secrets, act as every service account there |
| 2 | A Role with `get`, `patch` on `deployments`, `resourceNames: ["web"]` | Change the pod template of `web`: run any image, mount any Secret, use any service account of `shop` |
| 3 | Step 2, plus an admission policy that fixes the registry, the service account and the volumes | Replace the image of `web` with another one from the registry |

Step 2 looks tiny, but its power is still close to that of the namespace, because a pod template is a very general object. RBAC cannot go further, because it does not see content. The last step needs admission. The lesson: **count what a permission implies, not the lines in the Role.**

## Good practice

- **Bind in namespaces, not in the cluster.** Documented (RBAC Good Practices). Use a ClusterRole for the definition and a RoleBinding for the scope.
- **Avoid wildcards.** Documented. They grant future resources, subresources and verbs.
- **Do not use `system:masters` for people.** Documented. Bind `cluster-admin` to a group from your identity provider, so that access can be removed.
- **Give administrators a weak daily account.** Documented: a low-privilege account with impersonation rights prevents accidents. It does not protect against theft, because the thief can impersonate as well.
- **One service account per application, and no rights for `default`.** Documented (RBAC page, "ServiceAccount permissions"). Every pod that names no account uses `default`.
- **Set `automountServiceAccountToken: false` where the API is not used.** Documented. See [[04 - Service Accounts and Workload Identity]].
- **Bind groups, not single users.** Rule of thumb: joiners and leavers are then handled in one place. Test: remove a person from the group and run `kubectl auth can-i` with their groups.
- **Build roles from denials, not from guesses.** Rule of thumb: start with nothing, run the application in a test cluster, collect the 403 answers from the audit log, and add exactly those verbs. Then ask of each addition what it implies. Test the failure paths too, because rarely used code needs rights as well.
- **Separate reading Secrets from everything else.** Rule of thumb: put it in a role of its own with `resourceNames`, so that a review finds it at once.
- **Give monitoring `nodes/metrics`, never `nodes/proxy`.** The kubelet authorization page maps `/metrics` to this subresource. The rest is the documented warning on `nodes/proxy`.
- **Delegate with `bind` and names, not with `escalate`.** Derived from the check, which sees the role's name.
- **Keep roles in version control and apply them with one tool.** Rule of thumb: a binding that is not in the repository is then a finding. `kubectl auth reconcile --remove-extra-permissions --remove-extra-subjects` removes drift, while its default keeps extras.
- **Use deny webhooks sparingly.** Rule of thumb: an authorizer that denies on failure is part of the availability of your control plane. First ask whether an admission policy is enough. Test by stopping the webhook in a test cluster.
- **Review regularly.** Documented. Look for unused bindings, deleted people, and the permissions in the table above.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| 403 for Deployments, although a rule lists `deployments` | `apiGroups: [""]` instead of `["apps"]` | Take the group from the error message |
| `get` works, `kubectl logs` or `exec` is refused | The subresource is missing in the rule | Add `pods/log`, or `pods/exec` with `get` and `create` |
| The Role looks right, but nothing is allowed | A RoleBinding in the wrong namespace, a misspelled subject, a service account without the right namespace, or a User where a Group was meant | Compare the username and groups from `kubectl auth whoami` with the binding |
| Refused with `clusterrole.rbac.authorization.k8s.io "..." not found` in the text | A binding refers to a role that does not exist | Create the role, or delete the binding |
| A controller logs errors for `list` or `watch`, `get` works | `resourceNames` with an informer that lists everything | Restrict the informer to the name by field selector, or remove `resourceNames` |
| `create` with `resourceNames` never works | The name is not known for a `POST` | Grant `create` without names, or use server-side apply |
| A tenant cannot create a Role: "attempting to grant RBAC permissions not currently held" | The escalation check | Grant the permission, or `bind` on a prepared role |
| An installer fails with "must have cluster-admin privileges to use the aggregationRule" | It creates an aggregated ClusterRole | Install with an administrator |
| Rules of an aggregated role vanish and return | A GitOps tool owns `rules` | Remove `rules` from the manifest |
| Access remains after a binding was deleted | A second binding, a group, `system:masters`, a webhook cache, or a connection that is still open | See the next section |
| 500 instead of 403 for some users | An authorization webhook fails | Check its availability and the webhook metrics |
| The same request sometimes works and sometimes not | API servers with different authorization files, or a failing reload on one of them | Compare the files and the reload metrics |
| A deny webhook does not stop some users | It comes after `RBAC`, the match conditions exclude the request, or the user is in `system:masters` | Move it to the front, check the conditions and the groups |
| `kubectl debug` is refused for namespace admins | `pods/ephemeralcontainers` is not in the default roles | Grant it to a debugging group |

## Debugging

### Why was this request refused?

```mermaid
flowchart TD
  A["403 Forbidden"] --> B{"Message starts with User ... cannot ...?"}
  B -- "yes" --> C["Authorization refused. Read verb, resource, group, scope"]
  B -- "attempting to grant" --> D["Escalation check"]
  B -- "other text" --> E["Admission: quota, Pod Security, policy or webhook"]
  C --> F["kubectl auth whoami: is it the identity you expect?"]
  F --> G["kubectl auth can-i with exactly these attributes"]
  G --> H["Find the bindings of the user and each group"]
```

A 401 is not an authorization problem. The credential was not accepted ([[02 - Authentication]]).

Raise kubectl's verbosity (`-v=6` or more) to see the exact URL. The URL tells you all attributes. Compare it with the rule field by field.

### Why was this request allowed?

This is the more important question in an audit. The audit log answers it with two annotations on every request that was authorized, when the event is recorded:

```text
authorization.k8s.io/decision: allow
authorization.k8s.io/reason: RBAC: allowed by RoleBinding "sam-web-operator/shop" of Role "web-operator" to User "sam"
```

The names have the form `name/namespace`. RBAC records only the *first* match, so other bindings may grant the same. An empty reason with `allow` means that another authorizer decided, for example the superuser group or the Node authorizer. See [[03 - Events, Audit Logs and Tracing]].

Denials of RBAC are logged by the API server at verbosity 5, with the prefix `RBAC` (RBAC page: `--vmodule=rbac*=5`).

### Auditing RBAC

There is no built-in command that answers "who can read Secrets?". RBAC is stored by role, and the question goes the other way. Work through these steps:

```bash
# Who is bound to cluster-admin?
kubectl get clusterrolebindings -o json | jq -r '.items[] | select(.roleRef.name=="cluster-admin") | .metadata.name as $b | .subjects[]? | "\($b)\t\(.kind)\t\(.namespace // "-")\t\(.name)"'

# Which ClusterRoles can read Secrets?
kubectl get clusterroles -o json | jq -r '.items[] | select(any(.rules[]?; any(.resources[]?; . == "secrets" or . == "*") and any(.verbs[]; . == "get" or . == "list" or . == "watch" or . == "*"))) | .metadata.name'

# What is granted to everybody, or to anonymous users?
kubectl get clusterrolebindings,rolebindings -A -o json | jq -r '.items[] | select(any(.subjects[]?; .name == "system:unauthenticated" or .name == "system:authenticated" or .name == "system:serviceaccounts")) | "\(.kind) \(.metadata.name) -> \(.roleRef.name)"'

# Which roles widen view, edit and admin?
kubectl get clusterroles -l rbac.authorization.k8s.io/aggregate-to-view=true
```

The second query ignores API groups and names, so it finds too much rather than too little. Then ask for each role who is bound to it.

Questions for the review:

1. Who can do one of the things in the table of dangerous permissions, in the cluster or in a sensitive namespace?
2. Which service accounts of pods on ordinary nodes are among them?
3. Which bindings refer to people, groups or roles that no longer exist?
4. Which rules contain `*`?
5. Which default roles have more rules than a new cluster of the same version?

RBAC data is only a part of the truth. Authorization webhooks, cloud identity mappings and members of `system:masters` do not appear in it. For certificates, look at who can issue them ([[03 - Cluster PKI and Certificates]]).

### Metrics

All of these are alpha and may change, except the reload counter, which is beta.

| Metric | Use |
|---|---|
| `apiserver_authorization_decisions_total` (`type`, `name`, `decision`) | Which authorizer allows or denies. "No opinion" and the superuser group are not counted |
| `authorization_attempts_total` (`result`) | The final result of all requests |
| `authorization_duration_seconds` | Latency added to every request |
| `apiserver_authorization_webhook_evaluations_total` (`name`, `result`) | Success, timeout, error, canceled |
| `apiserver_authorization_webhook_evaluations_fail_open_total` | Failures that became "no opinion" |
| `apiserver_authorization_match_condition_evaluation_errors_total` | Broken CEL conditions |
| `apiserver_authorization_config_controller_automatic_reloads_total` (`status`) | Whether each API server accepted the new file |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Edited default roles | "Using RBAC Authorization", API discovery roles: "your changes will be overwritten on API server restart" | Only missing permissions and subjects are added. Additions stay (`component-helpers/auth/rbac/reconciliation/reconcile_role.go`). The section "Auto-reconciliation" on the same page says it correctly | A restart does not undo an added right |
| Rights of new service accounts | The same page: none outside `kube-system` beyond the API discovery roles | The group `system:serviceaccounts` is also bound to the roles for issuer discovery and ClusterTrustBundles (`bootstrappolicy/policy.go`) | Public data only |
| Write access to EndpointSlices in old clusters | The page says that clusters created before v1.22 include it. The example manifest on the same page says EndpointSlices were never included, only Endpoints | v1.38.0 grants read access only, and removes nothing from old roles | Check old clusters for `endpoints` in `edit` |
| Names and `create` | The page: top-level `create` cannot be restricted by name | True for `POST`. The `create` check of a server-side apply carries the name (`handlers/patch.go`) | A narrow role for one named object is possible |
| Answer when nobody allows | "Authorization": HTTP 403 | 500 if any authorizer also reported an error (`endpoints/filters/authorization.go`) | Do not read a 500 as an API server bug before you check webhooks |
| `InClusterConfig` for webhooks | "Authorization": the example uses it for the second webhook, but a comment in it says it is not allowed for kube-apiserver | Validation accepts it, but the code that builds the webhook always reads `kubeConfigFile` (`kubeapiserver/authorizer/reload.go`) | Use `KubeConfigFile` only |
| Conditions for connect requests | "Authorization": supported for connect requests such as `pods/exec` | Only for the five write verbs. A WebSocket `exec` is a `get`, which is decided without conditions (`pkg/controlplane/apiserver/config.go`) | Alpha. Do not rely on it for `exec` |
| Type of `NodeRestriction` | "Admission Controllers": validating | It is implemented as a mutating-phase plugin that changes nothing (`noderestriction/admission.go`, method `Admit`) | No effect on what is refused |

> [!warning] Do not copy the documentation's example file as a whole
> The example cannot work as it is. Besides the `InClusterConfig` entry, it sets `conditionsReview`, which v1.38.0 rejects unless the alpha gate `ConditionalAuthorization` is on. Try a new authorization file on one API server of a test cluster first.

## Checklist

- [ ] The API server runs with `Node` and `RBAC`, `NodeRestriction` is enabled, and `AlwaysAllow` appears nowhere.
- [ ] All API servers have the same authorization file, and failed reloads raise an alert.
- [ ] Nobody uses `system:masters` in daily work. The credential is locked away, and its use raises an alert.
- [ ] I can name every subject bound to `cluster-admin`, and the reason.
- [ ] No role for people or applications contains `*`, `escalate`, or an `impersonate` or `bind` without names.
- [ ] Everybody who can create or change workloads in a namespace is trusted with all its Secrets and service accounts.
- [ ] Nobody has `nodes/proxy` for monitoring.
- [ ] `system:unauthenticated` has no more than `system:public-info-viewer`.
- [ ] `system:node` is bound to nobody.
- [ ] Every application has its own service account. `default` has no bindings.
- [ ] I checked which add-ons extend `view`, `edit` and `admin`.
- [ ] Writes to roles and bindings are in the audit log, and somebody reads them.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **Predict, then test.** Create the Role and the RoleBinding of `web-operator`. For each request in example 1, write down your prediction, then ask with `kubectl auth can-i` and `--as`. Find the row where the command and the real request give different answers, and explain why.
2. **Meet the escalation check.** Act as a namespace admin through impersonation. Try to create a Role with one permission that `admin` lacks. Read the message. Then make the smallest change, as an administrator, that lets the namespace admin hand out exactly this permission and nothing more.
3. **Watch aggregation.** Create a ClusterRole for a resource that `view` does not cover, with the label for `view`. Observe the rules of `view`, `edit` and `admin`. Remove the label and observe again.
4. **Find the binding.** Ask a partner to give a test user access to Secrets in some hidden way: through a group, an aggregated role or a wildcard. Find it with the audit log first, then with queries only.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Authorization: `/docs/reference/access-authn-authz/authorization/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Using Node Authorization: `/docs/reference/access-authn-authz/node/`
- Webhook Mode: `/docs/reference/access-authn-authz/webhook/`
- Using ABAC Authorization: `/docs/reference/access-authn-authz/abac/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- User Impersonation: `/docs/reference/access-authn-authz/user-impersonation/`
- Certificates and Certificate Signing Requests: `/docs/reference/access-authn-authz/certificate-signing-requests/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- kube-apiserver: `/docs/reference/command-line-tools-reference/kube-apiserver/`
- Ephemeral Containers and Debug Running Pods: `/docs/concepts/workloads/pods/ephemeral-containers/`, `/docs/tasks/debug/debug-application/debug-running-pod/`
- Creating a cluster with kubeadm: `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-3221 Structured Authorization Configuration
- KEP-4601 Authorize with Selectors
- KEP-5681 Conditional Authorization
- KEP-5284 Constrained Impersonation

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `pkg/kubeapiserver/authorizer/config.go`, `reload.go` and `pkg/kubeapiserver/options/authorization.go`
- `staging/src/k8s.io/apiserver/pkg/authorization/union/union.go`, `authorizer/interfaces.go`, `metrics/metrics.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/request/requestinfo.go`, `endpoints/filters/authorization.go`, `endpoints/handlers/patch.go`
- `staging/src/k8s.io/apiserver/pkg/apis/apiserver/v1/types.go`, `apis/apiserver/validation/validation.go`
- `staging/src/k8s.io/apiserver/plugin/pkg/authorizer/webhook/webhook.go`
- `plugin/pkg/auth/authorizer/rbac/rbac.go`, `bootstrappolicy/policy.go`, `bootstrappolicy/testdata/cluster-roles.yaml`
- `pkg/apis/rbac/v1/evaluation_helpers.go`, `pkg/apis/rbac/validation/validation.go`
- `pkg/registry/rbac/escalation_check.go`, `pkg/registry/rbac/validation/rule.go`, `pkg/registry/rbac/clusterrole/policybased/storage.go`
- `staging/src/k8s.io/component-helpers/auth/rbac/validation/policy_comparator.go`, `reconciliation/reconcile_role.go`
- `pkg/controller/clusterroleaggregation/clusterroleaggregation_controller.go`
- `plugin/pkg/auth/authorizer/node/node_authorizer.go`, `graph.go`, `plugin/pkg/admission/noderestriction/admission.go`
- `pkg/registry/authorization`, `pkg/registry/core/pod/rest/authorize.go`, `pkg/certauthorization/certauthorization.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/auth/cani.go`

## Self-check questions

1. A cluster runs with `Node,RBAC,Webhook`. The webhook answers `denied: true` for a request that RBAC allows. What happens, and how do you change it?
2. A Role grants `list` on Secrets with `resourceNames: ["db"]`. Why does `kubectl get secrets` fail, and what request would succeed?
3. A RoleBinding in `shop` refers to a ClusterRole with rules for `nodes` and for Pods. What can the subject do?
4. A user has all eight standard verbs on Pods in a namespace. Why can they not create a Role with `verbs: ["*"]` for Pods?
5. Why is `get` on `nodes/proxy` not a read-only permission?
6. You remove the only RoleBinding of a user. Name four reasons why the user may still have access for a while or permanently.
7. Your colleague proposes `edit` instead of `admin` for a contractor "because it cannot touch RBAC". What do you answer?
8. Users without permissions report "Internal Server Error" since this morning. Everybody else works normally. What do you check first?

> [!success]- Answers
> 1. The request is allowed. RBAC decides first, and the webhook is never asked. Use an authorization configuration file and put the webhook before `RBAC`. Members of `system:masters` bypass it in any case.
> 2. A plain list has no name, so the rule does not match. A list with the field selector `metadata.name=db` gets the name `db` and is allowed. So is a watch with the same selector.
> 3. Only the Pod rules have an effect, and only in `shop`. Requests for nodes have no namespace, so RoleBindings are not consulted.
> 4. The check compares atoms. `*` is covered only by a rule with `*`, because it also includes verbs outside the standard eight, today's special ones and those that are invented later.
> 5. It gives access to the kubelet API. Some kubelet endpoints, including the one that executes commands, accept WebSocket connections, which begin with an HTTP `GET`. The kubelet authorizes them with the verb `get`.
> 6. Another binding or a group grants the same. The user is in `system:masters`. A webhook answer is cached. A watch or `exec` session is still open. Also possible: the user can impersonate somebody or holds a token of a service account.
> 7. `edit` can read all Secrets, create Pods with any service account, request tokens for them and impersonate them. If one service account in the namespace is strong, so is the contractor. Use a separate namespace or a custom role.
> 8. The authorization webhooks. With `failurePolicy: NoOpinion`, a failing webhook leaves permitted users alone, but turns a refusal into a 500. Look at `apiserver_authorization_webhook_evaluations_total` and the API server log.

**Next:** [[04 - Service Accounts and Workload Identity]]
