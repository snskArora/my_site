#argocd #api-server #rbac #multi-tenancy

# The web-based terminal

> [!abstract] What you will learn
> - What the web-based terminal does: a `kubectl exec`-style shell in a pod, opened from the Argo CD UI and carried over a WebSocket through the API server.
> - The complete request path at v3.6.3, from the browser's WebSocket to the `pods/exec` call on the destination cluster, check by check.
> - Which identity actually runs the exec on Kubernetes, and why that is Argo CD's own cluster credential rather than the person at the keyboard.
> - What Kubernetes RBAC the API server's identity needs, and how Kubernetes 1.35 changed it.
> - The settings and permissions: `exec.enabled`, `exec.shells`, the Argo CD RBAC resource `exec` with action `create`.
> - How sessions are re-checked while open, and the two published advisories that led to those checks.
> - How to decide whether to enable it, and how to limit the damage if you do.

## The problem

Debugging often ends with "let me look inside the container": check a config file, run `curl` against a dependency, read `/proc`. Developers who deploy through Argo CD often have no `kubectl` access to production, on purpose. The web-based terminal closes that gap: it opens a shell in a pod that belongs to an Application, from the same UI, with the same SSO login and the same project RBAC.

That convenience has a price. A shell in a pod is arbitrary code execution with everything the pod can reach: its mounted secrets, its environment variables, its network position and its ServiceAccount token. The Kubernetes call that creates the shell is made by Argo CD, with Argo CD's credentials, so Kubernetes RBAC and Kubernetes audit logs see Argo CD, not the developer. The docs put it plainly: "This is a powerful privilege. It allows the user to run arbitrary code on any Pod managed by an Application for which they have the `exec/create` privilege." This chapter shows exactly how the feature works so you can decide whether that price is worth paying.

The API server that hosts the terminal endpoint is described in [[03 - The API Server]]. The RBAC language is in [[02 - The RBAC Model and Policy Language]].

## The pieces

| Piece | What it is | Where |
|---|---|---|
| Terminal tab | An xterm.js terminal in the pod's resource panel, shown only if `exec.enabled` is on and `argocd account can-i create exec <project>/<app>` is true for the user | `ui/src/app/applications/components/pod-terminal-viewer/pod-terminal-viewer.tsx`, `resource-details.tsx` |
| `/terminal` | A WebSocket endpoint (a protocol that upgrades one HTTP request into a long-lived, two-way message channel) on the API server's main port | `server/server.go`, `newHTTPServer` |
| Terminal handler | Checks parameters, RBAC and pod ownership, then starts the exec | `server/application/terminal.go` |
| Terminal session | Bridges WebSocket messages to the exec stream and re-checks the session on every message from the browser | `server/application/websocket.go` |
| Exec call | `POST /api/v1/namespaces/<ns>/pods/<pod>/exec` on the destination cluster, over WebSocket with SPDY fallback | `startProcess` in `terminal.go`, using client-go `remotecommand` |

There is no `argocd` CLI command for it; the browser is the only client the project ships.

## End to end

```mermaid
sequenceDiagram
    participant B as "Browser (xterm.js)"
    participant S as "API server /terminal"
    participant R as "Redis (resource tree)"
    participant K as "Destination cluster API"
    participant P as "Container"
    B->>S: "GET wss://argocd.example.com/terminal?pod=...&container=...&appName=...&projectName=...&namespace=... (cookie argocd.token)"
    S->>S: "WithAuthMiddleware: cookie required, VerifyToken, SSO groups"
    S->>S: "WithFeatureFlagMiddleware: exec.enabled, else 404"
    S->>S: "Validate names, namespace enabled, RBAC applications get and exec create"
    S->>S: "App from informer, project must match"
    S->>R: "Resource tree: is this pod in the app?"
    S->>K: "GET pod with Argo CD's cluster credential: container running?"
    S->>B: "101 Switching Protocols (WebSocket)"
    S->>K: "pods/exec with command [shell], TTY on"
    K->>P: "Start shell"
    loop "Every message from the browser"
        B->>S: "{operation: stdin or resize}"
        S->>S: "VerifyToken, re-check RBAC"
        S->>K: "stdin bytes or terminal size"
    end
    P-->>K: "Output"
    K-->>S: "stdout and stderr"
    S-->>B: "{operation: stdout, data}"
    S-->>B: "WebSocket ping every 5 seconds"
```

### Step by step

1. **The browser connects.** `setupConnection` in `pod-terminal-viewer.tsx` opens `ws://` or `wss://` (matching the page's protocol) to `/terminal` under the base path, with query parameters `pod`, `container`, `appName`, `appNamespace`, `projectName` and `namespace`. The browser sends the `argocd.token` cookie with the upgrade request. The UI never sends a `shell` parameter.
2. **Authentication.** `/terminal` is registered on the plain HTTP mux, not behind the gRPC interceptor, and wrapped in `util_session.WithAuthMiddleware`. That middleware reads the token only from the `argocd.token` cookie (joined from chunks), answers `400 Auth cookie not found` without it and `401 Invalid token` if verification fails. With SSO configured, it also resolves groups from the provider's user-info endpoint when needed (`SetGroupsClaimFromEndpoint`). The claims go into the request context.
3. **Feature flag.** `WithFeatureFlagMiddleware` reads settings on every request and answers `404` if `exec.enabled` is not exactly `"true"`. Turning the feature on or off therefore takes effect immediately for new sessions.
4. **Parameter checks.** `ServeHTTP` requires all five of `pod`, `container`, `appName`, `projectName` and `namespace` (`400 Missing required parameters`), validates each name's format, and rejects an `appNamespace` that is not the control-plane namespace or one allowed by apps-in-any-namespace (`403`, see [[05 - Applications in Any Namespace]]).
5. **Argo CD RBAC.** Two checks on the object `<project>/<app>`, or `<project>/<appNamespace>/<app>` for apps outside the control-plane namespace (`security.RBACName`): `applications, get` and then `exec, create`. Either failure is `401` with the RBAC error text.
6. **The Application.** It is read from the informer cache. `404 App not found` if missing. If its `spec.project` differs from the `projectName` the client sent, the request fails with `400 The wrong project was specified for the app`. This closes the trick of claiming a project where you have `exec` rights for an app in another project.
7. **The cluster credential.** `getApplicationClusterRawConfig` resolves `spec.destination` to a cluster with `argo.GetDestinationCluster` and calls `RawRestConfig()` on it. A Kubernetes clientset is built from that config.
8. **Pod ownership.** The handler loads the Application's resource tree (from the cache the controller keeps in Redis, see [[07 - Redis and the Caching Layers]]) and requires a node with kind `Pod`, empty group, a non-empty UID, and the requested name and namespace (`podExists`). Otherwise: `400 Pod doesn't belong to specified app`. Any pod in the tree qualifies, including pods created by a Deployment, Job or hook that the Application manages.
9. **Container state.** It fetches the pod live and requires the named container to be `Running` in `status.containerStatuses` or `status.initContainerStatuses` (`containerRunning`). Ephemeral debug containers are not considered.
10. **Upgrade.** It logs `terminal session starting` with application, user name, container, pod, namespace, project and app namespace, then `newTerminalSession` takes the token again (an `Authorization: Bearer` header if it is a valid JWT, else the cookie) and upgrades the connection with gorilla/websocket (handshake timeout 2 seconds).
11. **Keepalive.** `StartKeepalives(5 * time.Second)` sends a WebSocket ping every 5 seconds so load balancers do not close an idle session.
12. **Shell selection and exec.** If the client's `shell` parameter is in the allowed list, only that shell is tried. Otherwise every shell in `exec.shells` is tried in order until one starts. Each attempt calls `startProcess` with the command `[shell]`, `TTY: true` and stdin, stdout and stderr attached.
13. **Streaming.** client-go's `StreamWithContext` copies stdin from the session's `Read`, writes output through `Write`, and asks `Next` for terminal size changes. When the shell exits or the socket closes, the handler closes the session.

### The message protocol

Every WebSocket frame is a JSON `TerminalMessage` (`websocket.go`):

| Direction | Message | Meaning |
|---|---|---|
| Browser to server | `{"operation":"stdin","data":"ls\r","rows":40,"cols":120}` | Keystrokes |
| Browser to server | `{"operation":"resize","rows":40,"cols":120}` | Terminal size change, passed to the TTY |
| Server to browser | `{"operation":"stdout","data":"..."}` | Output (stdout and stderr are merged because a TTY is used) |
| Server to browser | `{"operation":"stdout","data":"Permission denied"}` | RBAC re-check failed; the session ends |
| Server to browser | `{"operation":"stdout","data":"\nReconnect because the token was refreshed...\n"}` followed by `{"Code":1}` | The token was refreshed or is no longer valid; the UI discards the socket and opens a new one, which re-runs every check |

Any other `operation` ends the stream with an "unknown message type" error.

### How an open session is re-checked

Before the server reads each message from the browser, `performValidationsAndReconnect` runs:

1. `sessionManager.VerifyToken` on the token captured at connect time. If the token is expired or revoked, or if verification returned a refreshed token, the server sends the reconnect message and code instead of processing the input. The UI's reconnect then goes through steps 2 to 12 again, so an expired session ends at the authentication middleware.
2. `validatePermissions` repeats `applications, get` and `exec, create` against the current RBAC policy, using the claims captured when the session started. If either fails, the user sees "Permission denied", the stream receives end-of-transmission (`\u0004`) and the session ends.

With `server.disable.auth` set, both checks are skipped (`performValidationsAndReconnect` returns early) and the authentication middleware passes every request through.

These checks exist because of two published advisories:

| Advisory | Published | Problem | Fixed in |
|---|---|---|---|
| GHSA-c8xw-vjgf-94hr (CVE-2023-40025), medium | 2023-08-23 | "Web terminal session doesn't expire": open sessions kept working after the token expired | 2.6.14, 2.7.12, 2.8.1 |
| GHSA-v8wx-v5jq-qhhw (CVE-2024-41666), medium | 2024-07-24 | "The Argo CD web terminal session does not handle the revocation of user permissions properly": removing `exec, create` from a user did not stop an open session | 2.11.7, 2.10.16, 2.9.21 |

## The security cost

### Who can open a terminal

The Argo CD RBAC resource is `exec`, the action is `create`, and the object is an application name pattern, just like `applications` (`docs/operator-manual/rbac.md`, "The `exec` resource"). It is project-scoped, so AppProject roles can grant it too (`validatePolicy` accepts `exec` in project role policies).

```text
p, role:debuggers, exec, create, shop/*, allow
p, proj:shop:oncall, exec, create, shop/checkout, allow
```

The built-in `role:admin` has `exec, create, */*` (`assets/builtin-policy.csv`); `role:readonly` does not. So every admin can open shells in every managed pod as soon as `exec.enabled` is turned on. The user also needs `applications, get` on the same object.

### Which identity runs the exec

The handler builds its Kubernetes client from the destination cluster's credentials, exactly as the API server uses them for live manifests and logs (`Cluster.rawRestConfig` in `pkg/apis/application/v1alpha1/types.go`):

| Destination | Credential used | Kubernetes identity |
|---|---|---|
| `https://kubernetes.default.svc` with no credentials in its cluster Secret (the default `in-cluster`) | `rest.InClusterConfig()`, the token mounted into the `argocd-server` pod | The `argocd-server` ServiceAccount |
| `https://kubernetes.default.svc` with a bearer token or basic auth in its cluster Secret | In-cluster config with those credentials substituted | Whatever that token belongs to |
| Any other cluster | The cluster Secret's TLS client certificate, bearer token, or exec provider (AWS, Azure, GCP and so on) | Usually the `argocd-manager` ServiceAccount created by `argocd cluster add`, which gets a ClusterRole with all verbs on all resources in all API groups (`util/clusterauth/clusterauth.go`, `ArgoCDManagerClusterPolicyRules`) |

Cluster credentials are covered in [[01 - Cluster Management and Credentials]]. The consequence for auditing: the Kubernetes audit log records the exec as made by `system:serviceaccount:argocd:argocd-server` or by `argocd-manager`, not by Asha. The only record of who opened the shell is the API server's `terminal session starting` log line with its `userName` field. Keep those logs (see [[04 - Logs, Tracing and Observability]]).

### What Kubernetes RBAC that identity needs

`startProcess` first tries the WebSocket protocol, which by RFC 6455 starts with an HTTP `GET`, and falls back to SPDY (an older multiplexing protocol), which uses `POST`, when the WebSocket upgrade fails. The WebSocket attempt is skipped only if the environment variable `KUBECTL_REMOTE_COMMAND_WEBSOCKETS` is set to `false` in the API server container (the switch is shared with `kubectl`, `k8s.io/kubectl` `pkg/cmd/util/helpers.go`). Kubernetes maps `GET` to the RBAC verb `get` and `POST` to `create`, which is why the required permission depends on the cluster:

| Cluster | What the exec needs | Default `argocd-server` ClusterRole |
|---|---|---|
| SPDY only (WebSocket switched off, or a cluster that does not accept WebSocket exec) | `create` on `pods/exec` | Not granted; add it |
| Kubernetes versions that accept WebSocket exec with only `get` | `get` on `pods/exec` | Granted, because the ClusterRole allows `get` on resource `*` in API group `*`, and a `*` resource rule also matches subresources such as `pods/exec` (Kubernetes `ResourceMatches`) |
| Kubernetes 1.35 and later with the default feature gate `AuthorizePodWebsocketUpgradeCreatePermission` (beta, on by default since 1.35) | `create` on `pods/exec`, even for WebSocket | Not granted; add it |

`docs/operator-manual/web_based_terminal.md` at v3.6.3 says "Starting in Kubernetes 1.31, the `get` privilege is enough to exec into a container, so no additional permissions are required" and only describes the `pods/exec` `create` patch for older clusters. The Kubernetes feature gate page explains that 1.35 closed exactly that gap: "while SPDY requests utilize HTTP `POST` (naturally aligning with the **create** RBAC permission), the WebSocket protocol requires an HTTP `GET` request for the handshake. To correct this defect, a synthetic RBAC check is now applied". On 1.35 and later, grant `create` on `pods/exec` to the identity in the table above, or the terminal fails to start.

> [!danger] The default ClusterRole already allows exec on older clusters
> On clusters that accept WebSocket exec with `get` and do not enforce the 1.35 check, the default `argocd-server` ClusterRole already lets the API server exec into any pod in the cluster. Argo CD's own `exec.enabled` flag and `exec, create` RBAC are then the only gates. Upgrading Kubernetes to 1.35 restores the second gate. If you never want the terminal, leave `exec.enabled` off and do not grant `create` on `pods/exec`.

### What a shell gives the user

- Everything in the container: files, environment variables (often secrets), mounted Secrets and ConfigMaps.
- The pod's ServiceAccount token, if mounted, and therefore that ServiceAccount's Kubernetes permissions. The docs: "If the Pod mounts a ServiceAccount token (which is the default behavior of Kubernetes), then the user effectively has the same privileges as that ServiceAccount."
- The pod's network position: other services, databases, cloud metadata endpoints, unless NetworkPolicies and metadata protection stop it.
- Any pod in the Application's tree, including the most privileged one. An Application that deploys a privileged DaemonSet or a pod with host mounts gives `exec` users a path to the node.

### `exec.shells` is not a command allow list

`exec.shells` (default `bash,sh,powershell,cmd`, from `util/settings/settings.go`) only decides which binary is started as the first process; `powershell` and `cmd` are there for Windows containers. Once a shell runs, the user can run anything the container image contains. The `shell` query parameter is used only if it matches an entry; anything else falls back to trying the list. The list is captured when the API server builds its HTTP server (`server.settings.ExecShells` is passed to `application.NewHandler` in `newHTTPServer`), so a change to `exec.shells` needs an API server restart, while `exec.enabled` is re-read on every request.

### Session lifetime

There is no maximum session duration. Pings every 5 seconds keep an idle session open through load balancers. A session ends when the shell exits, the socket closes, the token check fails on the next message (followed by a reconnect that re-authenticates), or the RBAC re-check fails on the next message. Session length is therefore bounded mainly by the token lifetime, `users.session.duration` (24 hours by default) for local users or the provider's token lifetime for SSO.

## Hardening

| Control | Why |
|---|---|
| Leave `exec.enabled` off unless there is a clear need | No endpoint, no risk; `/terminal` answers `404` |
| Grant `exec, create` to named roles on named projects, never `*/*` to developers | Limits which pods are reachable |
| Remember that `role:admin` includes `exec` | Review who is admin before enabling |
| Give the Kubernetes identity `create` on `pods/exec` only in the namespaces where the terminal is allowed | Kubernetes then refuses exec elsewhere, even if Argo CD RBAC is too broad. For the in-cluster destination this means a namespaced Role for `argocd-server`; for remote clusters, a narrower credential than `argocd-manager` |
| Keep `terminal session starting` logs centrally, with `userName` | The Kubernetes audit log only shows Argo CD's identity |
| Set `automountServiceAccountToken: false` on workloads that do not need the API | Removes the most valuable thing in the shell |
| Keep secrets out of environment variables, apply NetworkPolicies and block cloud metadata endpoints | Limits what a shell can reach |
| Keep `users.session.duration` short and revoke tokens when people leave | Revoked or expired tokens end sessions on the next message |
| Serve Argo CD on its own hostname with HTTPS and the cookie's `Secure` flag (no `--insecure` without TLS at the edge) | The session cookie is what opens the WebSocket; see the cookie section in [[03 - The API Server]] |
| Run a release that includes the fixes for GHSA-c8xw-vjgf-94hr and GHSA-v8wx-v5jq-qhhw | Every v3 release does |

For multi-tenant instances, combine this with the project design in [[06 - Sync Impersonation and Multi-Tenant Designs]] and the threat model in [[05 - Threat Model - Multi-Tenant Argo CD]].

## Example

Ravi enables the terminal only for the on-call role of the `shop` project in `staging`, and only for pods in the `checkout` namespace.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  exec.enabled: "true"
  exec.shells: "sh,bash"
  users.session.duration: "8h"
```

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
  policy.default: role:readonly
  policy.csv: |
    p, role:shop-oncall, applications, get, shop/*, allow
    p, role:shop-oncall, exec, create, shop/checkout-staging, allow
    g, example.com:shop-oncall, role:shop-oncall
```

The `staging` cluster was added with a scoped credential, so Ravi gives that identity `create` on `pods/exec` in `checkout` only. Here the credential is a ServiceAccount named `argocd-staging` in the `argocd-access` namespace of the staging cluster (an assumption of this example):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-terminal
  namespace: checkout
rules:
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create", "get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: argocd-terminal
  namespace: checkout
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: argocd-terminal
subjects:
  - kind: ServiceAccount
    name: argocd-staging
    namespace: argocd-access
```

The Application whose pods may be opened:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout-staging
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: apps/checkout/staging
  destination:
    name: staging
    namespace: checkout
```

What happens when Asha, in the `example.com:shop-oncall` group, opens a shell:

- The UI asks `can-i create exec shop/checkout-staging`, gets yes, and shows the Terminal tab on the pod.
- The API server checks `applications, get` and `exec, create` on `shop/checkout-staging`, finds the pod in the tree, and execs `sh` as `argocd-staging` on the staging cluster. The `sh` attempt succeeds, so `bash` is never tried.
- The API server logs `terminal session starting` with `userName` set to Asha's subject; the staging cluster's audit log shows `system:serviceaccount:argocd-access:argocd-staging` creating `pods/exec`.
- If Ravi removes the `exec` line while Asha is connected, her next keystroke gets "Permission denied" and the session ends.

> [!info] Built from `docs/operator-manual/web_based_terminal.md`, `docs/operator-manual/rbac.md` ("The `exec` resource") and `docs/operator-manual/argocd-cm.yaml` at v3.6.3, `server/application/terminal.go` and `server/application/websocket.go` at v3.6.3, and the Kubernetes feature gate page for `AuthorizePodWebsocketUpgradeCreatePermission`. The ServiceAccount name, group name and cluster layout are illustrative. The Role grants both `create` (SPDY and Kubernetes 1.35 and later) and `get` (WebSocket on older clusters).

## Under the hood

1. **`server/server.go`, `newHTTPServer`.** Builds `application.TerminalOptions{DisableAuth, Enf}`, creates the handler with the app lister, control-plane namespace, enabled namespaces, database, resource tree function, `server.settings.ExecShells` and the session manager, wraps it in `WithFeatureFlagMiddleware(server.settingsMgr.GetSettings)` and then in `util_session.WithAuthMiddleware(...)`, and registers it at `/terminal` on the mux.
2. **`util/session/sessionmanager.go`, `WithAuthMiddleware`.** `httputil.JoinCookies(common.AuthCookieName, cookies)`, `VerifyToken`, optional `SetGroupsClaimFromEndpoint`, then `context.WithValue(ctx, "claims", finalClaims)`. With auth disabled it passes the request through.
3. **`server/application/terminal.go`, `WithFeatureFlagMiddleware`.** `getSettings()` per request; `404` unless `ExecEnabled`.
4. **`terminalHandler.ServeHTTP`.** Reads and validates parameters (`argo.IsValidPodName`, `IsValidContainerName`, `IsValidAppName`, `IsValidProjectName`, `IsValidNamespaceName`), checks `security.IsNamespaceEnabled`, enforces `rbac.ResourceApplications`/`ActionGet` and `rbac.ResourceExec`/`ActionCreate` on `security.RBACName(...)`, gets the app from `appLister`, compares `a.Spec.Project`, calls `getApplicationClusterRawConfig`, `kubernetes.NewForConfig`, `appResourceTreeFn`, `podExists`, `Pods(namespace).Get`, `containerRunning`, logs, `newTerminalSession`, `go session.StartKeepalives(time.Second * 5)`, shell selection with `slices.Contains(s.allowedShells, shell)`, `startProcess`, `session.Close()`.
5. **`getApplicationClusterRawConfig`.** `argo.GetDestinationCluster(ctx, a.Spec.Destination, s.db)` then `destCluster.RawRestConfig()`, which is `rawRestConfig()` plus an optional server-side timeout wrapper. The non-raw `RESTConfig()` that other code uses additionally applies client-side rate-limit defaults (`SetK8SConfigDefaults`).
6. **`startProcess`.** Builds `POST pods/<pod>/exec` with `corev1.PodExecOptions{Container, Command: cmd, Stdin, Stdout, Stderr, TTY: true}`, creates `remotecommand.NewSPDYExecutor(cfg, "POST", url)`, and unless `cmdutil.RemoteCommandWebsockets.IsDisabled()` wraps a `NewWebSocketExecutor(cfg, "GET", url)` in `NewFallbackExecutor(websocketExec, exec, httpstream.IsUpgradeFailure)`. Then `StreamWithContext` with the session as stdin, stdout, stderr and size queue.
7. **`server/application/websocket.go`, `newTerminalSession`.** `getToken(r)` (bearer header if `jwtutil.IsValid`, else cookie), `upgrader.Upgrade` with `HandshakeTimeout = 2s`, and a session holding the token, the RBAC name and the options.
8. **`terminalSession.Read`.** `performValidationsAndReconnect` (token, then `validatePermissions`), then `wsConn.ReadMessage`, JSON decode, and `stdin` (copy data), `resize` (send to `sizeChan`) or error.
9. **`Write`, `Next`, `Ping`, `reconnect`.** `Write` wraps output as `stdout` messages under a write lock; `Next` delivers sizes until `Done`; `Ping` sends a ping frame; `reconnect` sends the reconnect text and `TerminalCommand{Code: 1}`.
10. **UI, `pod-terminal-viewer.tsx`.** `onTerminalSendString` sends `stdin` frames, a window resize handler sends `resize` frames, `onConnectionMessage` writes `stdout` data to xterm.js or, when `Code` is set, discards the socket and calls `setupConnection` again.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| No Terminal tab on pods | `exec.enabled` not `"true"`, or the user lacks `exec, create` on the app | Set the key; check with `argocd account can-i create exec <project>/<app>` |
| Tab visible, connection fails immediately, API server returns `404` | Feature flag read as off (typo in the value) | Set exactly `exec.enabled: "true"` |
| `400 Auth cookie not found` | Client without the `argocd.token` cookie, for example a script using only a bearer header | Use the browser, or send the token as the `argocd.token` cookie |
| `401` with "permission denied" text | Missing `applications, get` or `exec, create`, or the wrong RBAC name for apps outside the control-plane namespace (`project/namespace/app`) | Fix the policy; mind the three-part name |
| `400 The wrong project was specified for the app` | Stale UI or crafted request | Reload the UI |
| `400 Pod doesn't belong to specified app` | Pod not in the app's resource tree (stale tree, or pod owned by something the app does not manage) | Refresh the app; open the pod from its own Application |
| `400` "container find running" (sic) | Container not in `Running` state, or an ephemeral container | Wait for the container; use `kubectl debug` for ephemeral containers |
| Session opens and closes at once; API server logs `Failed to exec container` or Kubernetes `forbidden` | The Kubernetes identity lacks `pods/exec` permission (typical after upgrading to Kubernetes 1.35), or no shell in `exec.shells` exists in the image | Grant `create` on `pods/exec`; add a shell that exists (distroless images have none) |
| "Reconnect because the token was refreshed..." loop ending in a closed terminal | Token expired or revoked | Log in again |
| "Permission denied" mid-session | RBAC changed while connected | Expected; restore the policy if it was a mistake |
| Terminal disconnects after a fixed idle time | A proxy that does not treat WebSocket pings as activity, or does not support WebSocket upgrades | Allow WebSocket upgrades on `/terminal` and raise the idle timeout |
| New `exec.shells` value ignored | The shell list is captured when the HTTP server is built | Restart `argocd-server` |

## Debugging

- Is it on? `curl -s https://argocd.example.com/api/v1/settings | jq .execEnabled` (no login needed).
- Does the user have it? `argocd account can-i create exec 'shop/checkout-staging'` while logged in as that user, or offline against a policy file with `argocd admin settings rbac can role:shop-oncall create exec 'shop/checkout-staging' --policy-file policy.csv` (see [[02 - The RBAC Model and Policy Language]]).
- Does Argo CD's identity have it? On the destination cluster, `kubectl auth can-i create pods/exec -n checkout --as=system:serviceaccount:argocd:argocd-server` for in-cluster, or with the remote identity's name.
- API server logs: `terminal session starting` (with `userName`, `podName`, `container`), `terminal container not running`, `The wrong project ("...") was specified for the app "..." when launching a terminal`, `error retrieving pod`, `Error when getting app`, `ping error`, `read message error`, `unexpected closer error`.
- Browser developer tools, network tab, filter "WS": the `/terminal` request's status (101 is success) and the frames, which show the JSON messages above.
- Proxies and ingresses must pass `Upgrade: websocket` for `/terminal`; an ingress that only speaks HTTP/1.1 without upgrade support breaks the terminal while the rest of the UI works.

## When to use the web-based terminal

| Situation | Recommendation |
|---|---|
| Single team, admins only, no `kubectl` for anyone | Enable for admins, keep logs, grant `pods/exec` only where needed |
| Developers need occasional debugging in non-production | Enable with a project role per team on staging Applications, and namespaced `pods/exec` on the staging clusters only |
| Production with strict change control | Leave it off; use a break-glass `kubectl` path with personal credentials, so Kubernetes audit shows the person |
| Multi-tenant instance with untrusted tenants | Leave it off, or scope `exec` per project and give each cluster credential `pods/exec` only in that tenant's namespaces |
| Images without shells (distroless) | The terminal cannot help; use `kubectl debug` with ephemeral containers |
| Need for read-only inspection | Use logs (`logs, get`), live manifests and events instead |

## Sources

- `argo-cd` `docs/operator-manual/web_based_terminal.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/web_based_terminal.md
- `argo-cd` `docs/operator-manual/rbac.md` at v3.6.3, section "The `exec` resource"
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` at v3.6.3: `exec.enabled`, `exec.shells`
- `argo-cd` `server/application/terminal.go` at v3.6.3: `NewHandler`, `getApplicationClusterRawConfig`, `WithFeatureFlagMiddleware`, `ServeHTTP`, `podExists`, `containerRunning`, `TerminalMessage`, `TerminalCommand`, `startProcess`
- `argo-cd` `server/application/websocket.go` at v3.6.3: `upgrader`, `getToken`, `newTerminalSession`, `StartKeepalives`, `Next`, `reconnect`, `validatePermissions`, `performValidationsAndReconnect`, `Read`, `Ping`, `Write`, `Close`
- `argo-cd` `server/server.go` at v3.6.3: `newHTTPServer`, `watchSettings`
- `argo-cd` `util/session/sessionmanager.go` at v3.6.3: `WithAuthMiddleware`, `VerifyToken`
- `argo-cd` `util/http/http.go` at v3.6.3: `JoinCookies`
- `argo-cd` `util/security/rbac.go` at v3.6.3: `RBACName`
- `argo-cd` `util/rbac/rbac.go` at v3.6.3: `ResourceExec`, `ProjectScoped`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `Cluster.RawRestConfig`, `rawRestConfig`, `RESTConfig`, `validatePolicy`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `execEnabledKey`, `execShellsKey`, default shells
- `argo-cd` `util/clusterauth/clusterauth.go` at v3.6.3: `ArgoCDManagerClusterPolicyRules`
- `argo-cd` `manifests/cluster-rbac/server/argocd-server-clusterrole.yaml` at v3.6.3
- `argo-cd` `assets/builtin-policy.csv` at v3.6.3
- `argo-cd` UI at v3.6.3: `ui/src/app/applications/components/pod-terminal-viewer/pod-terminal-viewer.tsx`, `resource-details/resource-details.tsx`, `utils.tsx`
- `k8s.io/kubectl` `pkg/cmd/util/helpers.go` at v0.37.0 (the version in Argo CD's `go.mod`): `RemoteCommandWebsockets`, `IsDisabled`: https://github.com/kubernetes/kubectl/blob/v0.37.0/pkg/cmd/util/helpers.go (read 2026-11-30)
- Kubernetes feature gate `AuthorizePodWebsocketUpgradeCreatePermission`, kubernetes/website `content/en/docs/reference/command-line-tools-reference/feature-gates/AuthorizePodWebsocketUpgradeCreatePermission.md` (read 2026-11-30)
- Kubernetes `pkg/apis/rbac/v1/evaluation_helpers.go`, `ResourceMatches`, master branch (read 2026-11-30)
- RFC 6455, The WebSocket Protocol: https://www.rfc-editor.org/rfc/rfc6455
- GitHub security advisories for argoproj/argo-cd, fetched 2026-11-30 from https://api.github.com/repos/argoproj/argo-cd/security-advisories: GHSA-c8xw-vjgf-94hr, GHSA-v8wx-v5jq-qhhw

## Key takeaways

- The terminal is a WebSocket at `/terminal` on the API server that bridges xterm.js to a `pods/exec` call on the destination cluster.
- It is off by default (`exec.enabled`); the flag is read per request. Users need `applications, get` and `exec, create` on `<project>/<app>`; `role:admin` has `exec` built in.
- Only pods in the Application's resource tree, with the named container running, can be opened, and the project in the request must match the app.
- The exec runs with Argo CD's cluster credential: the `argocd-server` ServiceAccount for the default in-cluster destination, the cluster Secret's identity (often `argocd-manager`) elsewhere. Kubernetes audit sees Argo CD; only the API server log names the user.
- WebSocket exec uses `GET`; on clusters before the Kubernetes 1.35 check, the default `argocd-server` ClusterRole's `get` on everything already allows it. From 1.35, `create` on `pods/exec` is required, contrary to the Argo CD doc's "get is enough" note.
- Each browser message triggers a token check and an RBAC re-check, the fixes for GHSA-c8xw-vjgf-94hr and GHSA-v8wx-v5jq-qhhw. There is no maximum session length beyond the token's.
- `exec.shells` chooses the first process, not what the user may run, and changes to it need an API server restart.

## Common misconceptions

- **"The terminal runs as the user, so Kubernetes RBAC protects us."** It runs as Argo CD's cluster identity. Only Argo CD RBAC knows the user.
- **"`exec.shells: sh` restricts users to safe commands."** It picks the shell binary. The shell can run anything in the image.
- **"Revoking a user's access ends their open terminal immediately."** It ends on their next message, which re-checks token and RBAC.
- **"Enabling exec needs no Kubernetes changes."** True only on clusters that accept WebSocket exec with `get`; from Kubernetes 1.35 the identity needs `create` on `pods/exec`.
- **"The terminal can open any pod in the namespace."** Only pods in the Application's resource tree.
- **"Read-only users cannot reach it."** Anyone granted `exec, create` can, independent of other write rights, and admins have it by default.

## Self-check questions

1. List, in order, the checks between the WebSocket request reaching the API server and the `pods/exec` call.
2. Which Kubernetes identity performs the exec for the default `in-cluster` destination, and which for a cluster added with `argocd cluster add`?
3. Why does the default `argocd-server` ClusterRole allow WebSocket exec on some clusters, and what changed in Kubernetes 1.35?
4. A user's `exec` permission is removed while they have a terminal open. What happens, and when?
5. What does `exec.shells` control, and why does changing it not take effect until a restart?
6. Why does the handler compare `a.Spec.Project` with the `projectName` parameter?
7. Where would you look to find out who opened a shell in a production pod last night?
8. What does a client need to present to pass the authentication middleware on `/terminal`?

> [!success]- Answers
> 1. Cookie present and token valid (`WithAuthMiddleware`), `exec.enabled` true (`WithFeatureFlagMiddleware`), required parameters present and well formed, app namespace enabled, RBAC `applications, get` and `exec, create` on `<project>/<app>`, app exists in the informer, its project matches the parameter, destination cluster resolvable, pod present in the resource tree, pod fetched live with the container running, then the WebSocket upgrade, then the shell attempts.
> 2. For `https://kubernetes.default.svc` without credentials in its Secret, the `argocd-server` pod's own ServiceAccount via `rest.InClusterConfig()`. For an added cluster, the credential stored in the cluster Secret, normally the `argocd-manager` ServiceAccount's token with a ClusterRole allowing all verbs on all resources.
> 3. WebSocket exec begins with an HTTP `GET`, which Kubernetes authorizes as `get` on `pods/exec`, and the ClusterRole grants `get` on resource `*`, which matches subresources. Kubernetes 1.35 added a synthetic `create` check for WebSocket upgrades (feature gate `AuthorizePodWebsocketUpgradeCreatePermission`, beta, on by default), so `create` on `pods/exec` is required again.
> 4. On their next keystroke or resize, `validatePermissions` fails, the browser shows "Permission denied" and the session ends. Until they send a message, nothing re-checks.
> 5. The order and set of shell binaries tried as the container's new process. The handler receives `server.settings.ExecShells` when `newHTTPServer` builds the mux, so later settings changes are not seen until the HTTP server is rebuilt.
> 6. RBAC is evaluated on the project and app names from the request. Without the comparison, a user with `exec` in project A could claim project A for an app that actually belongs to project B.
> 7. The API server logs, line `terminal session starting`, field `userName`, together with pod, container and application. The Kubernetes audit log only shows Argo CD's identity.
> 8. The `argocd.token` cookie with a valid token. A bearer header alone gets `400 Auth cookie not found`, even though `getToken` in `websocket.go` would prefer a bearer header later.

## Exercises

1. Read `server/application/websocket.go` and write down what the server does when `VerifyToken` returns a refreshed token, and what the UI does with `{"Code":1}`. Draw the resulting sequence.
2. For your own clusters, fill in the identity table: for each destination, which credential Argo CD uses and what `kubectl auth can-i create pods/exec` and `kubectl auth can-i get pods/exec` return for it in each namespace.
3. Design the RBAC (Argo CD and Kubernetes) that lets one team open shells only in staging pods of its own project, and prove that a mistake in the Argo CD policy alone cannot open production pods.
4. Write a log-based alert that fires when `terminal session starting` appears for a production Application, including the user name in the alert text.
5. List three things an attacker can do from a shell in a pod with an automounted ServiceAccount token bound to a broad Role, and which hardening control in this chapter removes each.

## What changed in your mental model?

Before: the terminal is a UI convenience, a nicer `kubectl exec`. After: it is a remote code execution endpoint that the API server performs on the user's behalf with Argo CD's own cluster credential. Argo CD RBAC (`exec, create`) is the decisive control, Kubernetes RBAC on Argo CD's identity is a second gate that depends on the Kubernetes version, the pod's own ServiceAccount defines what the shell can do next, and only the API server log ties the action to a person.

## Can you explain this to a teammate?

A teammate says "let's turn on the terminal; developers already have sync rights, so it adds nothing". In two minutes, explain which identity runs the exec, what a shell can reach that sync cannot, why the audit trail changes, and what you would configure before saying yes.

## Red-team this design

> A platform team turns on `exec.enabled` for its multi-tenant Argo CD so tenants can debug. Policy: `p, role:tenant, exec, create, */*, allow` for all tenant groups, "because the terminal only shows pods of apps you can see anyway". All remote clusters were added with `argocd cluster add`. Clusters run Kubernetes 1.33. Workloads mount ServiceAccount tokens by default, and several tenants run operators with cluster-wide Roles. Kubernetes audit logs are kept; API server logs are kept for 3 days. Sessions last 24 hours.

What can go wrong?

> [!success]- Discussion
> - **`*/*` in `exec`:** RBAC is evaluated on the app name pattern, not on "apps you can see". Every tenant group can open shells in every tenant's pods if they also have `applications, get`, and admins of any project become cross-tenant. Scope `exec` per project.
> - **`argocd-manager` credentials:** the exec runs with a ClusterRole allowing everything, so Kubernetes will never refuse. Use per-cluster credentials with `pods/exec` only in tenant namespaces.
> - **Kubernetes 1.33:** WebSocket exec needs only `get`, which broad credentials have anyway, so there is no Kubernetes-side gate at all.
> - **Automounted tokens and operator Roles:** a shell in an operator pod hands the user that operator's cluster-wide permissions. Disable automount where possible and keep operators out of tenant-exec scope.
> - **Audit:** Kubernetes audit shows `argocd-manager`; the 3-day API server log retention erases the only attribution. Keep `terminal session starting` logs as long as audit logs.
> - **24-hour sessions:** a departed user's open terminal survives until their next message after revocation or token expiry. Shorten sessions and revoke tokens on offboarding.

## Common interview and system-design question

*"Design an 'exec into pod' feature for an internal deployment portal."* A strong answer authenticates the user with SSO, authorizes per application and environment with an explicit permission separate from deploy rights, confirms the pod belongs to the application, and performs the exec with a narrowly scoped credential, ideally impersonating a per-team identity so the Kubernetes audit log names who acted. It re-checks authorization during long sessions, caps session length, records sessions (who, which pod, when, and ideally keystrokes), and offers read-only alternatives first. Strong candidates point to Argo CD's terminal: per-message token and RBAC checks added after GHSA-c8xw-vjgf-94hr and GHSA-v8wx-v5jq-qhhw, execs performed with Argo CD's cluster credential, and the WebSocket `get` versus `create` gap that Kubernetes 1.35 closed.

## What to build next

Write the exec policy and the Kubernetes Roles for one team on one staging cluster from exercise 3, and the alert from exercise 4. Then move on to progressive delivery with [[03 Argo Rollouts/_landing]], where Argo Rollouts replaces Deployments for canary and blue-green releases.

**Next:** [[03 Argo Rollouts/_landing]]
