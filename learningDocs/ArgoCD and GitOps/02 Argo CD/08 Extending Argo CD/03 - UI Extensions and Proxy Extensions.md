#argocd #api-server #rbac #observability

# UI extensions and proxy extensions

> [!abstract] What you will learn
> - What UI extensions are, how `argocd-server` collects them from `/tmp/extensions` and serves them as one `/extensions.js`, and the six extension points the UI exposes at v3.6.3.
> - Why a UI extension is code running with the logged-in user's session, and what that means for who may install one.
> - What proxy extensions (**Beta**) add: an authenticated, RBAC-checked reverse proxy at `/extensions/<name>` that lets UI code reach backend services.
> - Every proxy extension setting, its default and validation rule, and how backends are picked per destination cluster.
> - The exact request path through `server/extension/extension.go`: required headers, the RBAC checks and their order, header removal and decoration, metrics and logs.
> - How to design, secure and debug an extension backend, and when a deep link or a separate tool is the better choice.

## The problem

Ravi's teams want two things in the Argo CD UI: a "Metrics" tab on every Deployment showing request rate and error rate from Prometheus, and a page listing open change requests from the company's ticketing system. Argo CD has neither. Forking the UI would mean rebuilding and maintaining a custom image for every release. Opening Prometheus to browsers is not an option either: it has no notion of Argo CD users, projects or permissions.

Argo CD offers two extension mechanisms for this. **UI extensions** are JavaScript bundles that the UI loads at startup and that register React components in fixed places. **Proxy extensions** (Beta) let those components call backend services through the API server, which authenticates the user, checks RBAC against the Application the call is about, strips the user's credentials and forwards the request. Together they turn the Argo CD UI into a small platform. This chapter covers both from configuration down to the source. Smaller UI customisations that need no code (deep links, external URLs, badges, banners) are in [[04 - Deep Links, External URLs, Badges and UI Customization]].

## Two mechanisms, one flow

```mermaid
sequenceDiagram
    participant B as Browser (Argo CD UI)
    participant S as argocd-server
    participant FS as /tmp/extensions in the server pod
    participant BE as Extension backend
    B->>S: GET /extensions.js (no authentication)
    S->>FS: walk directory, files matching extension*.js
    S-->>B: concatenated scripts, each wrapped in try/catch
    Note over B: scripts call window.extensionsAPI.register...
    B->>S: GET /extensions/metrics/api/v1/query, Cookie argocd.token, Argocd-Application-Name, Argocd-Project-Name
    S->>S: authenticate cookie, RBAC applications get and extensions invoke, project and destination checks
    S->>BE: same path minus /extensions/metrics, Cookie and Authorization removed, Argocd-* identity headers added
    BE-->>S: response
    S-->>B: response, unchanged
```

| | UI extension | Proxy extension |
|---|---|---|
| What it is | JavaScript loaded into the UI | A reverse-proxy route on the API server |
| Where it is configured | Files in `/tmp/extensions` of the `argocd-server` pods | `extension.config` keys in `argocd-cm`, enabled by `server.enable.proxy.extension` |
| Maturity at v3.6.3 | Not listed in `docs/operator-manual/feature-maturity.md` | **Beta** since v2.7.0 (`feature-maturity.md`) |
| Authentication | None for loading the script; it then runs with the user's session | The `argocd.token` cookie, verified by the API server |
| Authorization | Whatever the user can do in the API | RBAC `applications, get` on the Application plus `extensions, invoke` on the extension |
| Typical use | Tabs, views, panels, buttons | Fetching data from Prometheus, ticketing, cost or security tools for one Application |

They are independent: a UI extension can work with only the Argo CD API, and a proxy extension can be called by anything that holds a valid session cookie. In practice they come in pairs.

## UI extensions

### How the UI loads them

The UI's `index.html` (`ui/src/app/index.html`) contains `<script defer src="extensions.js"></script>`. The API server answers `/extensions.js` with `serveExtensions` in `server/server.go`:

- It walks `/tmp/extensions/` recursively with `filepath.Walk` on every request; nothing is cached in memory.
- It includes every regular file whose name matches `^extension(.*)\.js$` (`extensionsPattern`). Directories are only containers, so `/tmp/extensions/metrics/extension-metrics.js` works. Symbolic links are skipped (`files.IsSymlink`).
- Each file is written as `// source: <path>`, then `try {`, the file's content, and `} catch(e) { console.error('Extension <name> failed to load:', e); }`. A script that throws while it is evaluated is logged in the browser console and does not stop the others.
- The response has `Content-Type: application/javascript` and is gzip-compressed when the server's gzip option is on. A missing directory is not an error (an empty script is served); any other walk error returns HTTP 500 and logs `Failed to walk extensions directory`.
- The route has no authentication, like the rest of the UI's static files ([[03 - The API Server]]). Anyone who can reach the server can read your extension code, so never put secrets in it.

The UI exposes React and its registration API as globals before loading the script: `window.React`, `window.ReactDOM` and `window.ReactJSXRuntime` (`ui/src/app/index.tsx`), and `window.extensionsAPI` (`ui/src/app/shared/services/extensions-service.ts`). Extensions must not bundle their own React; with webpack, declare `react` as an external, as `docs/developer-guide/extensions/ui-extensions.md` shows.

### The six extension points

From `extensions-service.ts` at v3.6.3 (signatures as the code defines them):

| Function | Where it appears | Signature | Props the component receives |
|---|---|---|---|
| `registerResourceExtension` | A tab in the resource panel of the Application details page; use group `argoproj.io` and kind `Application` for an Application-level tab | `(component, group, kind, tabTitle, opts?: {icon})`; `group` and `kind` are glob patterns matched with `minimatch` (use `**` to match the empty core group) | `application`, `resource`, `tree` |
| `registerSystemLevelExtension` | A new sidebar item and page | `(component, title, path, icon)` | none |
| `registerAppViewExtension` | A new view next to Tree, Pods and Network on the Application page | `(component, title, icon, shouldDisplay?)` | `application`, `tree` |
| `registerStatusPanelExtension` | An item in the status panel at the top of the Application page, with an optional flyout | `(component, title, id, flyout?)` | `application`, `openFlyout`; the flyout gets `application`, `tree` |
| `registerTopBarActionMenuExt` | A button in the Application's action bar, opening a flyout | `(component, title, id, flyout, shouldDisplay?, iconClassName?, isMiddle?)` | `application`, `tree`, `openFlyout`; the flyout gets `application`, `tree` |
| `window.extensions.resources` (legacy) | A resource tab titled "More" | Object keyed by `group/kind` | as for resource tabs |

Two details from the code that the documentation gets slightly differently:

- The documentation's TypeScript signature for `registerSystemLevelExtension` shows `(component, title, options: {icon?})`, but its own example and the code take `(component, title, path, icon)`. `app.tsx` (`onAddSystemLevelExtension`) adds a navigation item with `path` and registers a route at that path, so pass a path such as `/tickets`.
- Resource tabs are sorted by title (`getResourceTabs`), so their order in the panel is alphabetical, not registration order.

### Installing them

The base `argocd-server` Deployment mounts an `emptyDir` volume named `tmp` at `/tmp` (`manifests/base/server/argocd-server-deployment.yaml`). That gives two ways to deliver files:

- **An init container** that writes the bundle into the shared `tmp` volume under `/tmp/extensions/<name>/`, for example by downloading a released archive and checking its digest, or by copying from an image you build. Each `argocd-server` replica runs it, so every replica serves the same files.
- **A custom `argocd` image** with the files baked in. This couples the extension's release to Argo CD's, which the init container avoids.

Either way, the files are part of the API server's deployment. Manage them declaratively with the rest of Argo CD ([[01 - Declarative Setup and Self-Management]]).

> [!danger] A UI extension is code with the user's session
> The script runs in Argo CD's own origin. Every request it makes to `/api/v1/...` carries the user's `argocd.token` cookie, so it can do anything the logged-in user can: read every Application and its manifests, sync, delete, run resource actions, open a terminal if enabled. A malicious or compromised extension used by an admin is an admin. Install only extensions you have reviewed, from sources you control, pinned by digest, and treat write access to the server's extension files (the Deployment, the init container image, the download location) as admin access to Argo CD.

## Proxy extensions (Beta)

> [!warning] Beta
> `docs/operator-manual/feature-maturity.md` lists Proxy Extensions as Beta since v2.7.0, together with `server.enable.proxy.extension`, `ARGOCD_SERVER_ENABLE_PROXY_EXTENSION` and `extension.config`. Beta features carry no backward-compatibility guarantee. (A comment in `server/server.go` and a sentence in `proxy-extensions.md` still call the feature Alpha; the maturity page is the authority.)

### Enabling

The route is registered only when the API server runs with `--enable-proxy-extension`, environment variable `ARGOCD_SERVER_ENABLE_PROXY_EXTENSION`, which the base Deployment reads from `server.enable.proxy.extension` in `argocd-cmd-params-cm` (default `false`, `cmd/argocd-server/commands/argocd_server.go`). Changing it needs an API server restart. When enabled, `registerExtensions` in `server/server.go` mounts `/extensions/` behind the HTTP authentication middleware and builds the registry from `argocd-cm`. If the configuration is invalid at startup, the route still exists but no extension is registered, and the server logs `Error registering extensions: ...`.

### Configuration

Extensions live in `argocd-cm`, either all together under `extension.config` or one per key as `extension.config.<name>` (`getExtensionConfigs` in `util/settings/settings.go`). Both forms can be combined; `parseAndValidateConfig` in `server/extension/extension.go` merges them.

```yaml
# not-validated: fragment of argocd-cm data
extension.config.metrics: |
  connectionTimeout: 2s
  keepAlive: 15s
  idleConnectionTimeout: 60s
  maxIdleConnections: 30
  services:
  - url: http://prometheus-proxy.monitoring.svc:8080
    headers:
    - name: Authorization
      value: '$extension.metrics.authorization'
```

| Field | Meaning | Default and rules (from `extension.go`) |
|---|---|---|
| `name` (only inside `extension.config`) or the key suffix | The route: `/extensions/<name>` | Required; must match `^[A-Za-z0-9-_]+$`; unique across both forms |
| `connectionTimeout` | Dial timeout to the backend | 2 s (`DefaultConnectionTimeout`) |
| `keepAlive` | TCP keep-alive interval | 15 s |
| `idleConnectionTimeout` | How long idle connections stay open | 60 s |
| `maxIdleConnections` | Idle connection pool size | 30 |
| `services[].url` | Backend address | Required. Only the scheme and host are used: `NewProxy` sets `Out.URL.Scheme` and `Out.URL.Host`, so a path in `url` is ignored and the backend receives the request path |
| `services[].headers[]` | Headers added to every request to this backend | `name` and `value` both required if present |
| `services[].cluster.name`, `.server` | Which Applications use this backend | Required on every service when there is more than one; at least one of the two |

Validation is all-or-nothing: one invalid entry (empty name, bad characters, duplicate name, no services, missing URL, missing `cluster` with several services) rejects the whole configuration. The durations use YAML duration strings such as `2s` (the config is decoded with `go.yaml.in/yaml/v3`).

**Secret references.** Before validation, `settings.ReplaceMapSecrets` walks every string in the extension's YAML. A value that *starts* with `$` is replaced as a whole: `$key` reads `key` from `argocd-secret`, and `$<secret>:<key>` reads `key` from another Secret in the Argo CD namespace labelled `app.kubernetes.io/part-of: argocd` (the secret-value map built by `GetSettings`, see [[09 - Configuration Surfaces]]). A missing key logs `secret key does not exist in secret` and leaves the literal text. Unlike notifications, a `$` in the middle of a string is not replaced.

**Reload.** The API server's `watchSettings` (`server/server.go`) compares the raw `extension.config*` strings on every settings change and, when they differ, rebuilds the registry with `UpdateExtensionRegistry` (log `extensions configs modified. Updating proxy registry...`). A failed rebuild keeps the previous registry. Because only the configuration text is compared, **changing the value of a referenced Secret does not rebuild the proxies**: the old header value stays in use until `extension.config*` changes or the API server restarts. Plan secret rotation accordingly.

### Picking a backend per cluster

With one service, every request goes to it, whatever the Application's destination (`appendProxy` registers it under the extension name alone). With several services, each needs `cluster.name`, `cluster.server` or both, and `findProxy` looks up the proxy by the Application's `spec.destination.name` and `spec.destination.server` exactly as written in the Application:

- A service with only `cluster.name` matches Applications whose destination has that `name` and no `server`.
- A service with only `cluster.server` matches Applications whose destination has that `server` and no `name`.
- An Application that matches no service gets HTTP 400 `invalid extension` and the log `findProxy error: no proxy found for extension "<name>"`.

The Application's destination is not resolved to the other form first, so an Application written with `destination.name: prod` does not match a service registered only by server URL. Configure services the way your Applications write their destinations, or give both fields.

## The request path

The browser code must send three things:

| Item | Value | Checked by |
|---|---|---|
| Cookie `argocd.token` | The session token, sent automatically by the browser from the UI's origin | `WithAuthMiddleware` (`util/session/sessionmanager.go`): only the cookie is read, not an `Authorization` header; missing gives 400 `Auth cookie not found`, invalid gives 401 `Invalid token` |
| `Argocd-Application-Name` | `<namespace>:<app-name>` | `ValidateHeaders`: exactly one colon, valid namespace and app name |
| `Argocd-Project-Name` | The Application's project | `ValidateHeaders`: valid project name; later compared with the Application |

Because only the cookie authenticates, a CLI or script can call a proxy extension only by sending its token as `Cookie: argocd.token=<token>`.

`CallExtension` then runs these checks in order, and any failure returns HTTP 401 `Unauthorized extension request` with the reason only in the server log (`unauthorized extension request: <reason>`):

1. **RBAC on the Application.** `applications, get` on the RBAC object built by `security.RBACName(<Argo CD namespace>, project, appNamespace, appName)`: `project/app` for Applications in the Argo CD namespace and `project/namespace/app` for [[05 - Applications in Any Namespace]].
2. **RBAC on the extension.** `extensions, invoke, <extension name>`.
3. **The Application exists** in the informer cache.
4. **The project matches.** `app.Spec.GetProject()` must equal `Argocd-Project-Name`.
5. **The project exists**, and **the destination is permitted** by it (`proj.IsDestinationPermitted` with the project's clusters).

Only then is the extension looked up: an unknown name gives 404 `Extension not found` (log `proxy extension warning: attempt to call unregistered extension`). Because RBAC comes first, a user without `invoke` on a name sees 401 whether or not the extension exists.

> [!info] A fixed advisory on this path
> GHSA-g3ff-q88g-chrj (published 2026-10-07, medium) reported that the `applications, get` check used `project/name` instead of `project/namespace/name` when Applications in any namespace were enabled, so namespace-specific deny rules were not applied to proxy extension calls. The fix, released in v3.6.0-rc2, v3.5.4, v3.4.10 and v3.3.15, passes the Argo CD namespace as the default namespace to `RBACName`; v3.6.3 has it, and the comment above that call in `authorize` explains why. Advisory read 2026-11-30 from the GitHub security advisories API.

### What the backend receives

`prepareRequest` and the proxy's `Rewrite` function shape the outgoing request:

- **Path.** `/extensions/<name>` is cut from the front; the rest of the path and the query string are passed through. `GET /extensions/metrics/api/v1/query?q=up` reaches the backend as `GET /api/v1/query?q=up`.
- **Removed.** `Cookie` and `Authorization` are deleted, so the user's Argo CD token never reaches the backend.
- **Added by Argo CD.** `Argocd-Namespace` (the Argo CD namespace); `Argocd-Target-Cluster-Name` and `Argocd-Target-Cluster-URL` from the Application's destination when those fields are set; `Argocd-User-Id` (usually the `sub` claim), `Argocd-Username` and `Argocd-User-Groups` (the claims named by `scopes` in `argocd-rbac-cm`, joined with commas) when they are non-empty. `Argocd-Application-Name` and `Argocd-Project-Name` arrive as the browser sent them, after validation. `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` are set (`SetXForwarded`), and `Host` becomes the backend's host.
- **Configured headers** are set last and override anything with the same name. `proxy-extensions.md` says reserved header names in `headers` are ignored; in the code at v3.6.3 nothing filters them, so a configured `Argocd-Username` would replace the real one. Do not configure headers with `Argocd-` names.

The response comes back unchanged: status, headers and body. It is served from Argo CD's own origin.

### Metrics and logs

- `argocd_proxy_extension_request_total{extension,status}` and `argocd_proxy_extension_request_duration_seconds{extension}` (buckets 0.1 to 10 s) on the API server's metrics port 8083 (`server/metrics/metrics.go`). A backend that is down shows as status `502`, which Go's reverse proxy returns when it cannot reach the target.
- Each forwarded call logs `sending proxy extension request` with fields `Argocd-User-Id`, `Argocd-Username`, `Argocd-User-Groups`, `Argocd-Namespace`, `Argocd-Application-Name`, `extension` and `path`, which doubles as an audit trail.
- The transport sets dial, TLS handshake (10 s) and idle timeouts, but no response timeout, so a slow backend holds the request for as long as the client and the server's own limits allow.

## Designing the backend

The API server does the user-facing authentication and the coarse authorization. Everything else is the backend's job:

- **Reachable only through Argo CD.** Put the backend behind a NetworkPolicy that admits only `argocd-server` pods, or require a shared secret header configured in `headers` (from `argocd-secret`). Otherwise anyone who can reach the backend can send `Argocd-*` headers of their choosing.
- **Scope every answer to the Application.** The API server checked that the user may see *this* Application; it did not check that the request is *about* this Application. A Prometheus proxy must build its queries from `Argocd-Application-Name` and the destination headers, not pass arbitrary PromQL through, or one allowed Application becomes a window onto every metric in the cluster. `proxy-extensions.md` says the same: "The backend service must also validate if the validated headers are compatible with the rest of the incoming request."
- **Trust it like Argo CD itself.** The response is served from Argo CD's origin, so HTML, scripts or `Set-Cookie` headers it returns act inside the Argo CD site. Return JSON with a correct `Content-Type`, and never reflect request data into HTML.
- **Use its own credentials to upstreams.** The user's token is removed. If the backend needs to call Prometheus or a ticketing API, give it its own narrowly scoped credentials.

## Example

Ravi adds a "Metrics" resource tab for Deployments, backed by a small service per cluster that turns an Application and a Deployment name into fixed PromQL queries. Asha, who can view `guestbook`, sees the tab; she cannot use it on Applications she cannot view.

```yaml
# not-validated: Kubernetes ConfigMaps, not Argo CD custom resources
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  server.enable.proxy.extension: "true"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  extension.config.metrics: |
    connectionTimeout: 2s
    services:
    - url: http://app-metrics.monitoring.svc.cluster.local:8080
      cluster:
        name: in-cluster
      headers:
      - name: X-Extension-Secret
        value: '$extension.metrics.shared-secret'
    - url: https://app-metrics.staging.example.com
      cluster:
        name: staging
      headers:
      - name: X-Extension-Secret
        value: '$extension.metrics.shared-secret'
    - url: https://app-metrics.prod.example.com
      cluster:
        name: prod
      headers:
      - name: X-Extension-Secret
        value: '$extension.metrics.shared-secret'
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.csv: |
    p, role:developer, applications, get, */*, allow
    p, role:developer, extensions, invoke, metrics, allow
    g, example:developers, role:developer
```

The extension script, delivered by an init container into `/tmp/extensions/metrics/extension-metrics.js`:

```javascript
((window) => {
  const React = window.React;
  const MetricsTab = ({ application, resource }) => {
    const [data, setData] = React.useState(null);
    const [error, setError] = React.useState(null);
    React.useEffect(() => {
      const url = `/extensions/metrics/v1/deployments/${encodeURIComponent(resource.namespace)}/${encodeURIComponent(resource.name)}`;
      fetch(url, {
        headers: {
          "Argocd-Application-Name": `${application.metadata.namespace}:${application.metadata.name}`,
          "Argocd-Project-Name": application.spec.project,
        },
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then(setData)
        .catch((e) => setError(e.message));
    }, [application.metadata.name, resource.name]);
    if (error) return React.createElement("div", null, `Metrics unavailable: ${error}`);
    if (!data) return React.createElement("div", null, "Loading...");
    return React.createElement("pre", null, JSON.stringify(data, null, 2));
  };
  window.extensionsAPI.registerResourceExtension(MetricsTab, "apps", "Deployment", "Metrics", { icon: "fa-chart-line" });
})(window);
```

```yaml
# not-validated: strategic merge patch for the argocd-server Deployment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-server
spec:
  template:
    spec:
      initContainers:
      - name: install-metrics-extension
        image: registry.example.com/argocd-extensions/metrics@sha256:0000000000000000000000000000000000000000000000000000000000000000
        command: ["sh", "-c", "mkdir -p /tmp/extensions/metrics && cp /dist/extension-metrics.js /tmp/extensions/metrics/"]
        volumeMounts:
        - name: tmp
          mountPath: /tmp
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          runAsNonRoot: true
          capabilities:
            drop: ["ALL"]
```

What happens when Asha opens the Metrics tab on the `guestbook` Deployment (destination `prod`): the browser sends `GET /extensions/metrics/v1/deployments/guestbook/guestbook` with her cookie and the two headers. The API server verifies the cookie, checks `applications, get` on `guestbook/guestbook` and `extensions, invoke, metrics`, confirms the project and that `guestbook` may deploy to `prod`, picks the `prod` service by `destination.name`, removes her cookie, adds her identity headers, `Argocd-Target-Cluster-Name: prod` and `X-Extension-Secret`, and forwards `GET /v1/deployments/guestbook/guestbook`. The backend checks the shared secret, builds fixed queries for that Deployment, and returns JSON. `$extension.metrics.shared-secret` is a key in `argocd-secret`; rotating it requires a change to `extension.config.metrics` or an API server restart.

> [!info] Built from
> `docs/developer-guide/extensions/proxy-extensions.md`, `docs/developer-guide/extensions/ui-extensions.md`, `docs/operator-manual/rbac.md` ("The `extensions` resource") and `docs/operator-manual/feature-maturity.md` at v3.6.3, checked against `server/extension/extension.go`, `server/server.go` and `ui/src/app/shared/services/extensions-service.ts`. The backend service, image and secret key are illustrative; not captured from a running cluster.

## Under the hood

In the order the code runs, all at v3.6.3:

1. **Startup.** `NewServer` (`server/server.go`) builds the extension manager with `extension.NewManager(logger, namespace, settingsGetter, applicationGetter, projectGetter, db, enforcer, userGetter)`. The application getter reads the API server's Application informer; the project getter its AppProject lister and `db.GetProjectClusters`; the user getter reads the session claims through the RBAC policy enforcer's scopes.
2. **Routes.** `newHTTPServer` registers `/extensions.js` (always) and, if `EnableProxyExtension`, calls `registerExtensions`: `mux.Handle("/extensions/", otelhttp.NewHandler(authMiddleware(CallExtension()), ...))`, then `AddMetricsRegistry` and `RegisterExtensions`.
3. **Registry.** `RegisterExtensions` gets settings and, if any `extension.config*` key exists, calls `UpdateExtensionRegistry`: `parseAndValidateConfig` (YAML to map, `ReplaceMapSecrets`, back to YAML, unmarshal into `ExtensionConfigs` or `BackendConfig`, `validateConfigs`), then for each service `NewProxy(url, headers, proxyConfig)` and `appendProxy` keyed by extension name or by cluster name and server. The new map replaces `m.registry` only if everything succeeded.
4. **Reload.** `watchSettings` compares `ExtensionConfig` on each settings notification and calls `UpdateExtensionRegistry` when it changed.
5. **Serving a UI script.** `serveExtensions` walks `/tmp/extensions/`, matches `extensionsPattern`, skips symlinks and wraps each file in `try`/`catch`.
6. **A proxy call.** `WithAuthMiddleware` joins the `argocd.token` cookie chunks (`httputil.JoinCookies`), verifies the token, adds groups from the SSO provider's userinfo endpoint when configured (`SetGroupsClaimFromEndpoint`) and stores the claims in the context. `CallExtension` splits the path, strips CR and LF from the name, `ValidateHeaders`, `authorize` (the five checks above), `ProxyRegistry(name)`, `findProxy(registry, name, app.Spec.Destination)`, reads user ID, username and groups, `prepareRequest`, logs `sending proxy extension request`, then `httpsnoop.CaptureMetrics(proxy, w, r)` and `registerMetrics` in a goroutine.
7. **Forwarding.** The `httputil.ReverseProxy` built by `NewProxy` runs `Rewrite`: `SetXForwarded`, backend host and scheme, delete `Authorization` and `Cookie`, set configured headers, and sends through a transport built by `newTransport` with the configured dial, keep-alive, idle and pool settings.
8. **In the browser.** `index.tsx` sets the React globals; `extensions-service.ts` defines `window.extensionsAPI`; `extensions.js` runs and registers components; `app.tsx`, the Application details page and the resource panel read them through `services.extensions` and render them with the props listed earlier.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Extension tab never appears, no console error | File name does not match `^extension(.*)\.js$`, file is a symlink, or it is not in every server replica's `/tmp/extensions` | Rename, copy instead of linking, run the installer in every replica |
| Console shows `Extension extension-x.js failed to load` | The script threw during evaluation, often because it bundled its own React or expected a global that does not exist | Use `window.React`, declare React as an external |
| Sidebar extension page is blank or routes wrong | `registerSystemLevelExtension` called with the documented `options` object instead of `(title, path, icon)` | Pass a path string as the third argument |
| All proxy calls return 404 `Extension not found` | Feature flag on but configuration invalid at startup or after a change (look for `Error registering extensions` or `error updating extensions configs`), or name typo | Fix `extension.config*`; validation is all-or-nothing |
| `/extensions/...` returns HTTP 200 with the UI's `index.html` instead of JSON | Feature flag off, so the route is not registered and the static handler serves `index.html` for unknown paths (`newStaticAssetsHandler`) | Set `server.enable.proxy.extension: "true"` and restart the API server |
| 400 `Invalid headers: ...` | Missing or malformed `Argocd-Application-Name` (needs `namespace:name`) or `Argocd-Project-Name` | Send both headers from the extension code |
| 400 `Auth cookie not found` from a script | Script sent `Authorization: Bearer` | Send `Cookie: argocd.token=<token>` |
| 401 `Unauthorized extension request` | Missing `applications, get` or `extensions, invoke`, wrong project header, project does not permit the destination | Read the server log line `unauthorized extension request: ...`; grant `extensions, invoke` in `argocd-rbac-cm` (built-in roles do not include it) |
| 400 `invalid extension` for some Applications only | Several services, and no service matches the Application's `destination.name`/`server` as written | Add a service for that cluster, or give both `name` and `server` |
| 502 responses, `status="502"` in metrics | Backend unreachable or refusing connections | Check backend health and NetworkPolicies from `argocd-server` |
| Backend ignores the configured path prefix | Only scheme and host of `url` are used | Serve the API at the root, or add the prefix in the extension's request path |
| Backend auth fails after rotating its secret | Proxies keep the value from when they were built | Touch `extension.config*` or restart the API server after rotating |

## Debugging

- **Is the script served?** Open `https://argocd.example.com/extensions.js` in a browser: each extension starts with a `// source: <path>` comment. An empty response means no matching files in that replica.
- **Did it register?** In the browser console, `window.extensionsAPI` must exist; errors from evaluation appear as `Extension <file> failed to load`.
- **Is the proxy registered?** API server logs at startup: `Registering extensions...` then either `No extensions configured.` or `Error registering extensions: ...`; after a change, `extensions configs modified. Updating proxy registry...` followed by `extensions configs updated successfully` or `error updating extensions configs: ...`.
- **Reproduce a call** with the user's session cookie (copy it from the browser for a test user):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H 'Cookie: argocd.token=<token>' \
  -H 'Argocd-Application-Name: argocd:guestbook' \
  -H 'Argocd-Project-Name: guestbook' \
  https://argocd.example.com/extensions/metrics/v1/health
```

- **Why 401?** The API server logs `unauthorized extension request: <reason>` with the precise check that failed (`application authorization error`, `unauthorized to invoke extension "metrics"`, `project mismatch provided in the "Argocd-Project-Name" header`, `the provided project is not allowed to access the cluster configured in the Application destination`). Check RBAC offline with `argocd admin settings rbac can <role> invoke extensions metrics --policy-file policy.csv` ([[02 - The RBAC Model and Policy Language]]).
- **Is the backend slow or failing?** `histogram_quantile(0.95, sum by (le, extension) (rate(argocd_proxy_extension_request_duration_seconds_bucket[5m])))` and `sum by (extension, status) (rate(argocd_proxy_extension_request_total[5m]))`. See [[03 - Argo CD Metrics and Alerting]].

## When to use extensions

| Need | Use | Why |
|---|---|---|
| A link from an Application or resource to another tool | Deep links or external URLs ([[04 - Deep Links, External URLs, Badges and UI Customization]]) | No code, no backend, nothing to secure |
| Show data that is already in the Application or its resource tree in a better way | UI extension alone | No backend needed; it reads the props and the Argo CD API |
| Show data from another system scoped to one Application, with Argo CD's permissions | UI extension plus proxy extension (Beta) | The API server authenticates and authorizes per Application; the backend never sees user tokens |
| Let users act in another system (create a ticket, trigger a job) from the Application page | UI plus proxy extension, with the backend enforcing its own rules for writes | Argo CD checks only `get` on the Application and `invoke` on the extension |
| A full product with its own users and permissions | A separate tool, linked from Argo CD | Extensions run inside Argo CD's origin and permission model; large tools outgrow both |
| Data that must not be visible to people who can view the Application | Neither | The proxy grants access to anyone with `get` on the Application and `invoke` on the extension |

## Sources

- `argo-cd` `server/extension/extension.go` at v3.6.3: header constants, `ValidateHeaders`, `getAppName`, `ExtensionConfigs`, `BackendConfig`, `ServiceConfig`, `ProxyConfig` defaults, `NewManager`, `parseAndValidateConfig`, `validateConfigs`, `NewProxy`, `newTransport`, `applyProxyConfigDefaults`, `RegisterExtensions`, `UpdateExtensionRegistry`, `appendProxy`, `authorize`, `findProxy`, `CallExtension`, `registerMetrics`, `prepareRequest`: https://github.com/argoproj/argo-cd/blob/v3.6.3/server/extension/extension.go
- `argo-cd` `server/server.go` at v3.6.3: `NewServer` (extension manager), `watchSettings`, `newHTTPServer`, `registerExtensions`, `extensionsPattern`, `serveExtensions`
- `argo-cd` `server/metrics/metrics.go` at v3.6.3: `argocd_proxy_extension_request_total`, `argocd_proxy_extension_request_duration_seconds`
- `argo-cd` `util/session/sessionmanager.go` at v3.6.3: `AuthMiddlewareFunc`, `WithAuthMiddleware`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `extensionConfig`, `getExtensionConfigs`, `ReplaceMapSecrets`, `ReplaceStringSecret`, secret-value map in `GetSettings`, `partOfArgoCDSelector`
- `argo-cd` `util/rbac/rbac.go` (`ResourceExtensions`, `ActionInvoke`, `ProjectScoped`), `pkg/apis/application/v1alpha1/types.go` (`validatePolicy`) and `assets/builtin-policy.csv` at v3.6.3
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go` (`--enable-proxy-extension`) and `manifests/base/server/argocd-server-deployment.yaml` (env from `server.enable.proxy.extension`, `tmp` emptyDir) at v3.6.3
- `argo-cd` `ui/src/app/index.html`, `ui/src/app/index.tsx`, `ui/src/app/shared/services/extensions-service.ts`, `ui/src/app/app.tsx` (`onAddSystemLevelExtension`) at v3.6.3
- `argo-cd` `docs/developer-guide/extensions/proxy-extensions.md`, `docs/developer-guide/extensions/ui-extensions.md`, `docs/operator-manual/rbac.md` and `docs/operator-manual/feature-maturity.md` at v3.6.3
- GitHub security advisory GHSA-g3ff-q88g-chrj, "Extension proxy RBAC ignores application namespace when applications-in-any-namespace is enabled", from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30)

## Key takeaways

- UI extensions are `extension*.js` files under `/tmp/extensions` in every `argocd-server` pod, concatenated into an unauthenticated `/extensions.js`, each wrapped in `try`/`catch`, registering React components through `window.extensionsAPI` at six extension points.
- A UI extension runs with the user's Argo CD session in Argo CD's origin; installing one is an admin-level decision.
- Proxy extensions (Beta) need `server.enable.proxy.extension: "true"` and `extension.config` or `extension.config.<name>` in `argocd-cm`; validation is all-or-nothing and reload is automatic for config text, not for referenced Secret values.
- A call needs the `argocd.token` cookie, `Argocd-Application-Name: <ns>:<app>` and `Argocd-Project-Name`, and passes `applications, get`, `extensions, invoke`, project match and destination checks, in that order.
- The backend gets the path after `/extensions/<name>`, no `Cookie` or `Authorization`, plus `Argocd-*` identity and destination headers and your configured headers; only the scheme and host of `url` are used.
- `extensions, invoke` is in no built-in role and cannot be granted in AppProject roles; add it in `argocd-rbac-cm`.
- The backend must be reachable only through Argo CD and must scope every answer to the Application in the headers.

## Common misconceptions

- **"UI extensions are sandboxed plugins."** They run as ordinary scripts in Argo CD's page with the user's session.
- **"`/extensions.js` is protected by login."** It is served to anyone who can reach the server.
- **"The proxy checks that the user may do what the request asks."** It checks that the user may view the Application and invoke the extension. What the request does is the backend's problem.
- **"`role:admin` can use every extension."** The built-in policy has no `extensions` rule; grant `invoke` explicitly.
- **"Rotating the Secret behind a header takes effect immediately."** The proxies keep the old value until the config text changes or the server restarts.
- **"The backend URL's path is a prefix."** Only scheme and host are used.

## Self-check questions

1. Which files under `/tmp/extensions` end up in `/extensions.js`, and what happens if one of them throws?
2. Name the five checks `CallExtension` makes before looking up the extension, in order.
3. Why can't a CI job call a proxy extension with `Authorization: Bearer <token>`?
4. An extension has two services, one with `cluster.server: https://prod.example.com:6443`. An Application has `destination.name: prod`. What happens when its tab calls the extension?
5. Which headers does the backend receive that the browser did not send, and which does it not receive that the browser did send?
6. Ravi grants `p, proj:guestbook:dev, extensions, invoke, metrics, allow` in the `guestbook` AppProject. What happens?
7. Why must the backend still validate the request after the API server has authorized it?

> [!success]- Answers
> 1. Regular files, at any depth, whose names match `^extension(.*)\.js$`; symbolic links are skipped. Each is wrapped in `try { ... } catch(e) { console.error('Extension <name> failed to load:', e); }`, so a throwing script is logged in the console and the others still load.
> 2. RBAC `applications, get` on the Application's RBAC object; RBAC `extensions, invoke` on the extension name; the Application exists; its project equals `Argocd-Project-Name`; the project exists and permits the Application's destination.
> 3. `WithAuthMiddleware` reads the token only from the `argocd.token` cookie. Without it the response is 400 `Auth cookie not found`. The job must send `Cookie: argocd.token=<token>`.
> 4. `findProxy` looks up the key (extension, `prod`, empty server) and finds nothing, because that service was registered under (extension, empty name, server URL). The call returns 400 `invalid extension`.
> 5. Added: `Argocd-Namespace`, `Argocd-Target-Cluster-Name` and/or `Argocd-Target-Cluster-URL` (when set on the destination), `Argocd-User-Id`, `Argocd-Username`, `Argocd-User-Groups` (when non-empty), `X-Forwarded-*`, and configured headers. Removed: `Cookie` and `Authorization`. The path loses its `/extensions/<name>` prefix.
> 6. The AppProject is rejected: `validatePolicy` allows only `applications`, `applicationsets`, `repositories`, `exec`, `logs` and `clusters` in project roles, so the policy fails with `project resource must be: ...`. `extensions` rules belong in `argocd-rbac-cm`.
> 7. The API server only proved that the user may view this Application and invoke this extension. It did not check what the path or query asks for. The backend must make sure the request is about the Application named in the headers (and the cluster in the destination headers) and limit what it returns accordingly.

## Exercises

1. Read `findProxy` and `appendProxy` and write a table of which service an Application uses for each combination of `destination.name`/`destination.server` and `cluster.name`/`cluster.server` in a two-service configuration.
2. Design a proxy extension backend for cost data per Application. List every header it reads, every check it makes, and what it returns for an Application whose destination it does not know.
3. Write the RBAC policy that lets members of `example:sre` use the `metrics` extension on all Applications, and members of `example:developers` only on Applications in project `guestbook`. Explain why the second part is expressed through `applications, get`.
4. Read `serveExtensions` and decide how you would detect, from outside the pod, that one `argocd-server` replica is missing an extension file.
5. Plan the rotation of `$extension.metrics.shared-secret` with zero failed requests, given that the backend can accept two secrets at once and the proxies only rebuild on config text changes.

## What changed in your mental model?

Before: "extensions" are plugins that add features to Argo CD. After: there are two very different things. UI extensions are trusted scripts inside the Argo CD page, with all the user's power and none of their own security boundary. Proxy extensions are a narrow, authenticated gateway: Argo CD vouches for who the user is and that they may see one Application, strips their credentials, and leaves everything else to a backend that must be built as carefully as any public API.

## Can you explain this to a teammate?

A teammate wants to install a third-party UI extension from a blog post by adding a `curl` init container that downloads the latest release. Explain in two minutes what that script can do with an admin's session, and what you would require before installing it.

## Red-team this design

> To show logs from a central logging system, the platform team adds a proxy extension `logs` whose single backend forwards any query string straight to the logging API with an admin token from `argocd-secret`. The backend is a ClusterIP Service without a NetworkPolicy. The policy grants `p, role:authenticated, extensions, invoke, *, allow`. The UI extension is downloaded at pod start from a public URL without a digest check. Applications use `destination.name`, and a second backend for `prod` is added later with only `cluster.server`.

What can go wrong?

> [!success]- Discussion
> - **Pass-through queries with an admin token:** anyone who can view one Application can query every log in the company through the backend. The backend must build queries from `Argocd-Application-Name` and the destination, not from user input.
> - **No NetworkPolicy:** any pod in the cluster can call the backend directly with forged `Argocd-*` headers and get the admin token's power. Restrict ingress to `argocd-server` and add a shared secret header.
> - **`invoke` on `*` for everyone:** every current and future extension is open to every authenticated user, including tools meant for admins. Grant per extension and per role.
> - **Unpinned download:** whoever controls that URL, or intercepts the download, gets script execution with every user's session, including admins. Pin by digest from a source you control.
> - **Mixed name and server:** once there are two backends, the original one needs a `cluster` too, and the `prod` service registered by server URL will not match Applications that use `destination.name: prod`; those calls fail with `invalid extension`.
> - **Beta feature in a critical path:** behaviour can change between minor versions; read the upgrade notes before each upgrade.

## Common interview and system-design question

*"How would you add a per-application view of data from another system to the Argo CD UI, safely?"* A strong answer uses a UI extension for the view and a proxy extension (noting its Beta status) for data access. It explains that the API server authenticates the cookie and enforces `applications, get` plus `extensions, invoke` per Application, removes the user's token and adds identity and destination headers. It puts the real authorization in the backend: reachable only from `argocd-server`, verifying a shared secret, scoping every query to the Application and cluster in the headers, using its own least-privilege credentials upstream, and returning JSON only. Strong candidates mention that UI extensions run with the user's session (so their supply chain matters), that `invoke` must be granted globally in `argocd-rbac-cm`, how multi-cluster backends are matched, and that secret rotation needs a config change or restart.

## What to build next

Build the metrics backend from the example with fixed queries and a shared secret, then read [[04 - Deep Links, External URLs, Badges and UI Customization]] for the no-code ways to connect Argo CD to other tools, which are often enough.

**Next:** [[04 - Deep Links, External URLs, Badges and UI Customization]]
