#argocd #api-server #observability #multi-tenancy

# Deep links, external URLs, badges and UI customization

> [!abstract] What you will learn
> - How deep links work: templates in `argocd-cm` that the API server renders per project, application or resource, with Go `text/template` for the URL and `expr` for the condition.
> - Exactly which data each deep-link location can see at v3.6.3, including two places where the official examples use data that is not there.
> - How external URLs are built: from `link.argocd.argoproj.io/*` annotations, from Ingress and Gateway objects, and how the controller and the UI each filter them.
> - Why link features have produced four published cross-site scripting advisories, and what that teaches about tenant-controlled data in the UI.
> - How the status badge endpoint works, what it reveals without authentication, and the query parameters it accepts.
> - The UI customization keys: custom CSS, banners, the login button text, help links, default views and node labels.
> - How to debug a missing link, a broken badge and a stylesheet that does not load.

## The problem

Argo CD is where many engineers look first when something is wrong. From there they want to jump to the logs in Loki, the dashboard in Grafana, the trace in Tempo or the service's own web page, without copying names between browser tabs. Platform teams also want to brand each instance so nobody confuses staging with production, to announce maintenance, and to show a "synced and healthy" badge in a repository README.

Argo CD offers four features for this: deep links, external URLs, the status badge and a set of UI customization keys. They look cosmetic, but all four put data into a browser. Deep links and external URLs build clickable URLs out of fields that tenants control (annotations, labels, names), and the badge answers questions about Applications without asking who is asking. That combination has produced several published advisories, so this chapter treats each feature both as a convenience and as an input path.

The API server that serves all of this is described in [[03 - The API Server]]; UI and proxy extensions, which add whole new pages and backends, are in [[03 - UI Extensions and Proxy Extensions]].

## The four features at a glance

| Feature | Configured by | Data comes from | Rendered where | Authentication |
|---|---|---|---|---|
| Deep links | Administrator, `project.links`, `application.links`, `resource.links` in `argocd-cm` | Project, Application, destination cluster, live resource | API server renders the URL; UI shows it in the project, application summary or resource panel | Normal session plus RBAC `get` |
| External URLs | Anyone who can set annotations on a managed resource or the Application; Ingress and Gateway specs | `link.argocd.argoproj.io/*` annotations, Ingress rules, Gateway listeners | Controller computes them into the resource tree and `status.summary.externalURLs`; UI shows link icons and the "URLs" row | Normal session |
| Status badge | Administrator, `statusbadge.enabled` and `statusbadge.url` | Application `status` | `/api/badge`, an SVG image | None |
| UI customization | Administrator, `ui.*`, `help.*`, `ga.*` keys in `argocd-cm`; two Application annotations | Configuration | The browser | Banner only for logged-in users |

## Deep links

A deep link is a URL template plus an optional condition. The administrator writes a YAML list under one of three keys in `argocd-cm`, and the location decides where the link appears:

| Key | Shown in | Data available to the template and condition at v3.6.3 |
|---|---|---|
| `project.links` | The project details page | `project` |
| `application.links` | The application summary panel | `app` and `application` (the same object), `cluster`, `managedByURL` |
| `resource.links` | The resource details panel, for every resource kind | `resource`, `app` and `application`, `cluster`, `project`, and `managedByURL` if the Application carries the annotation |

Each entry has five fields (`util/settings/settings.go`, type `DeepLink`):

| Field | Required | Meaning |
|---|---|---|
| `url` | Yes | A Go `text/template` (Go's standard templating package, `{{ .field }}` syntax) rendered into the final URL |
| `title` | Yes | Text shown in the UI |
| `description` | No | Shown in brackets after the link |
| `icon.class` | No | A Font Awesome class such as `fa-book`; the default icon is `fa-external-link-alt` |
| `if` | No | A boolean expression in the expr language (a small, safe expression language for Go, `github.com/expr-lang/expr` v1.17.8 at this tag). If it is absent, the link is always shown |

### What each object contains

The objects are the full Kubernetes objects converted to maps, so a template reads them with the same paths you would use in `kubectl get -o yaml`: `{{ .app.spec.destination.namespace }}`, `{{ .resource.metadata.labels.app }}`, `{{ index .resource.metadata.labels "app.kubernetes.io/name" }}` for keys with dots or slashes. The API server removes what should not leak before templating:

- **`project`** is the AppProject with its `status` cleared, because `status.jwtTokensByRole` lists project token IDs (`getObjectsForDeepLinks` in `server/application/application.go` and `ListLinks` in `server/project/project.go` both set `proj.Status` to empty).
- **`cluster`** is not the cluster Secret. `deeplinks.SanitizeCluster` copies only `server`, `name`, `namespaces`, `shard`, `project`, `labels` and `annotations` into a new object, so no credentials reach a template.
- **`resource`**, when it is a core `Secret`, passes through `replaceSecretValues`, which masks `data` with the same `diff.HideSecretData` routine the UI uses. Other fields, such as labels and annotations, stay readable.
- **`managedByURL`** is the value of the Application annotation `argocd.argoproj.io/managed-by-url` if it parses as an `http` or `https` URL (`managedByURLFromAnnotations`). For application links only, `ListLinks` falls back to the instance's own `url` from `argocd-cm`.

> [!warning] Two official examples use data that is not there
> `docs/operator-manual/deep_links.md` at v3.6.3 shows an `application.links` entry with `{{.project.metadata.labels.env}}`, but `ListLinks` calls `CreateDeepLinksObject(nil, obj, clstObj, nil)`: application links get no `project` key. And the sample in `docs/operator-manual/argocd-cm.yaml` still uses top-level paths such as `{{.metadata.name}}` and `if: kind == "Pod"`, while the code only provides the keys `resource`, `application`, `app`, `cluster`, `project` and `managedByURL`. In Go's `text/template`, a path through a missing map key renders as `<no value>` rather than failing, so such links appear with `<no value>` inside the URL. The code wins: use the keys from the table above.

### How a link is evaluated

For every request, `deeplinks.EvaluateDeepLinksResponse` walks the configured list in order:

1. If `if` is set, it runs `expr.Eval(condition, obj)`. An evaluation error, or a result that is not a boolean, adds an error message and skips the link. `false` skips it silently. A condition that reads a missing field simply does not match; the unit test "condition on missing key" in `server/deeplinks/deeplinks_test.go` shows such a link hidden with no error.
2. It parses `url` as a `text/template` with the Sprig function library (a popular collection of template helpers such as `replace`, `default` and `lower`) minus three functions that are deleted in `init`: `env`, `expandenv` and `getHostByName`. The source comment says why: "Avoid allowing the user to learn things about the environment."
3. It executes the template against the object map. A parse or execution error skips the link with an error message.
4. It returns the surviving links with title, URL, description and icon.

Errors never fail the request. They are joined and logged once per request at error level, as `errorList while evaluating application deep links, ...`, `errors while evaluating resource deep links, ...` or `errorList while evaluating project deep links, ...`. Only an `argocd-cm` value that is not valid YAML fails the whole request (`failed to read application deep links from configmap`), because `GetDeepLinks` unmarshals the list on every call.

`text/template` does no URL escaping. A value with `&`, `#`, `?` or a space goes into the URL as is. Pipe tenant-controlled values through the built-in `urlquery` function, for example `{{ .resource.metadata.name | urlquery }}`, when they land in a query string.

```mermaid
sequenceDiagram
    participant B as "Browser (UI)"
    participant S as "API server"
    participant CM as "argocd-cm (informer)"
    participant DB as "Cluster Secrets"
    B->>S: "GET /api/v1/applications/{name}/resource/links?..."
    S->>S: "RBAC: applications, get, project/app"
    S->>S: "Load live resource, mask Secret data"
    S->>CM: "GetDeepLinks(resource.links)"
    S->>DB: "GetDestinationCluster, check project allows it"
    S->>S: "SanitizeCluster, clear project status"
    S->>S: "For each link: expr condition, then text/template"
    S-->>B: "LinksResponse (title, url, description, iconClass)"
    B->>B: "Keep only isValidURL links, render http links as new-tab anchors"
```

### Who can see and shape a link

- Calling the endpoints needs the same permission as viewing the object: `applications, get` for application and resource links (`getApplicationEnforceRBACClient` and `getUnstructuredLiveResourceOrApp`), `projects, get` for project links. The REST routes are `GET /api/v1/applications/{name}/links`, `GET /api/v1/applications/{name}/resource/links` and `GET /api/v1/projects/{name}/links`.
- Only someone who can edit `argocd-cm` writes the templates. Anyone who can change the templated fields, such as a developer who sets an annotation in Git, controls part of the output. `deep_links.md` warns: "Make sure to validate the url templates and inputs to prevent data leaks or possible generation of any malicious links." A template like `https://{{ .app.metadata.annotations.splunkhost }}/...` lets the Application author pick the host, which turns a trusted-looking "Splunk" link into a link to anywhere.
- If the destination cluster cannot be found, the links are still rendered without `cluster` (and with a `cannot validate cluster` warning). If the project does not permit the destination, the request fails with `error getting destination cluster`.

### How the UI renders deep links

`ui/src/app/shared/components/deep-links.tsx` renders a URL that starts with `http` as an `<a target='_blank' rel='noopener'>`. Anything else becomes a React Router `<Link>`, an in-app route, not an external navigation. For resource links, `applications-service.ts`, `getResourceLinks`, also drops every URL that fails `isValidURL` (`ui/src/app/shared/utils.ts`), which rejects the `javascript:`, `data:` and `vbscript:` schemes.

## External URLs

External URLs are the little link icons on resource nodes and the "URLs" row of the application summary. Nobody configures them centrally. The application controller derives them while it builds the resource tree, in `controller/cache/info.go`.

### Where they come from

| Source | Rule | Code |
|---|---|---|
| Annotation `link.argocd.argoproj.io/<anything>` on any managed resource | The value is a bare URL or `Title|URL`. The URL part (after the first `|`) must parse with an `http` or `https` scheme (`settings.ValidateExternalURL`); otherwise the annotation is silently dropped | `populateNodeInfo` |
| Ingress (`extensions` or `networking.k8s.io`) | One URL per rule host and path. The host comes from `spec.rules[].host`, or from `status.loadBalancer.ingress` when the rule has no host. The scheme is `https` if a `spec.tls` entry names the host or has a `secretName`, else `http`. A trailing `*` in the path is trimmed | `populateIngressInfo` |
| Gateway API `Gateway` | One URL per listener: the listener `hostname` (unless empty or `*`), otherwise each `status.addresses` value. `https` for `HTTPS` and `TLS` listeners. Non-default ports are appended | `populateGatewayInfo`, `generateGatewayURLs` |
| Annotation `link.argocd.argoproj.io/<anything>` on the Application itself | Added to the summary only, with no server-side scheme check | `ApplicationTree.GetSummary` in `pkg/apis/application/v1alpha1/types.go` |

Routes (HTTPRoute, GRPCRoute and the others), Services and Istio objects contribute traffic edges to the network view but no URLs.

The annotation `argocd.argoproj.io/ignore-default-links: "true"` (any value `strconv.ParseBool` accepts) on an Ingress or Gateway suppresses the URLs derived from its spec. Links from `link.argocd.argoproj.io/*` annotations on the same object are kept.

### From the controller to the browser

```mermaid
flowchart LR
    R["Live resource in cluster cache"] -->|"populateNodeInfo: annotation URLs, http/https only"| N["ResourceNode.networkingInfo.externalURLs"]
    I["Ingress or Gateway spec"] -->|"unless ignore-default-links"| N
    N --> T["Resource tree (Redis)"]
    T -->|"GetSummary, during app refresh"| S["app.status.summary.externalURLs"]
    A["Application link annotations"] -->|"no server-side check"| S
    S -->|"UI: split on pipe, isValidURL filter"| U["URLs row in application summary"]
    T -->|"UI: application-urls.tsx, isValidURL"| U2["Link icons on tree nodes"]
```

`processAppRefreshQueueItem` sets `app.Status.Summary = tree.GetSummary(app)` after it caches the managed resources, so a new annotation shows up after the next refresh, not instantly. The summary is a deduplicated, sorted list. The UI's application summary splits each entry on `|`: the first part is the label and the second part, if any, is the `href`.

### Why link features keep producing advisories

Anything that ends up in an `href` is a script injection path if the scheme is not checked: a `javascript:` URL runs in the Argo CD origin when clicked, with the victim's session, and can call the API as that user. Argo CD's default Content Security Policy is only `frame-ancestors 'self';` (see [[03 - The API Server]]), which does not restrict scripts. Four published advisories fit this pattern:

| Advisory | Published | What was wrong | Fixed in |
|---|---|---|---|
| GHSA-h4w9-6x78-8vrj (CVE-2022-31035), critical | 2022-06-21 | "External URLs for Deployments can include javascript": `link.argocd.argoproj.io` annotation values reached the UI unchecked | 2.4.1, 2.3.5, 2.2.10, 2.1.16 |
| GHSA-jwv5-8mqv-g387 (CVE-2024-28175), critical | 2024-03-13 | "Cross-site scripting on application summary component": improper URL protocol filtering of `link.argocd.argoproj.io` links in the summary | 2.10.3, 2.9.8, 2.8.12 |
| GHSA-h98r-wv3h-fr38 (CVE-2026-45738), high | 2026-05-13 | "Stored XSS in application link annotations enables developer-to-admin privilege escalation": the `Display Text|javascript:...` form put a hidden `javascript:` URL behind an innocent label in the summary's URLs row | Advisory lists 3.2.12, 3.3.10, 3.4.2 |
| GHSA-rxm8-qc6h-3c8h (no CVE), high | 2026-11-24 | "Helm chart home link allows stored XSS in the application details view": the chart's `home` URL from `Chart.yaml` was opened without a scheme check | 3.6.3, 3.5.9, 3.4.15 |

The defences at v3.6.3 are layered: the controller keeps only `http` and `https` annotation URLs on resources, and the UI filters again with `isValidURL` in the summary, in the node icons (`application-urls.tsx`), in resource deep links and in `ValidatedLink`. The lesson for your own extensions is in [[03 - UI Extensions and Proxy Extensions]] and [[09 - Past Argo Advisories and What They Teach]]: treat every field a tenant can write as hostile when it becomes markup, and check the scheme with an allow list.

> [!danger] Who can create a link is wider than who can log in
> GHSA-rxm8-qc6h-3c8h notes that the attacker needs to control a chart's `Chart.yaml`, and that "No Argo CD account is required" if they can publish to a chart repository the project allows. In general, anyone who can write manifests in a source repository can set link annotations. Run a patched release, keep projects' `sourceRepos` narrow (see [[01 - AppProjects]]), and do not treat a link's label as evidence of where it goes.

## The status badge

The badge is an SVG image that shows health and sync status, served at `/api/badge` without authentication. Because it needs no login, it is off by default; `docs/user-guide/status-badge.md` says the feature "is disabled by default because badge image is available to any user without authentication."

Enable it with `statusbadge.enabled: "true"` in `argocd-cm` (the value must be exactly `"true"`, `util/settings/settings.go`). When it is off, `/api/badge` still answers `200` with an `Unknown | Unknown` badge, because the handler ignores the query parameters instead of rejecting the request.

### Query parameters

All are read by `server/badge/badge.go`, `ServeHTTP`:

| Parameter | Effect |
|---|---|
| `name=<app>` | One Application. Invalid names return `400`. A missing app shows "Not Found" |
| `project=<p>` (repeatable) | Aggregate over every Application in those projects: `OutOfSync` if any app is not `Synced`, `Degraded` if any is not `Healthy`, `Unknown` if no app matches. Invalid names return `400` |
| `namespace=<ns>` | Look in this namespace instead of the control-plane namespace. It must be one of the namespaces allowed by apps-in-any-namespace (see [[05 - Applications in Any Namespace]]), otherwise the badge says "Not Found" |
| `revision=true` | Adds the revision, taken from `status.operationState.syncResult` (the first entry of `revisions` for multi-source apps), truncated to 7 characters; widens the badge to 192 px |
| `keepFullRevision=true` | Shows the whole revision; widens to 400 px |
| `width=<n>` | Replaces the computed width |
| `showAppName=true` | Adds a title row with the application name |

The revision shown is the one from the last sync operation, not `spec.source.targetRevision`. `status-badge.md` describes it as the "revision targeted by the application"; the code reads `OperationState.SyncResult`, so a branch name never appears, only what was last synced. When docs and code disagree, the code wins.

Responses carry `Content-Type: image/svg+xml`, `Cache-Control: private, no-store` (so README caches do not show stale status) and `Access-Control-Allow-Origin: *` (so other web apps can fetch the image with JavaScript). The API server routes `/api/badge` in `handlerSwitcher` before the main mux, as described in [[03 - The API Server]].

### The badge URL in the UI

The application details page has a "Status Badge" panel that builds the URL from `statusbadge.url` if set, otherwise from the browser's current origin (`ui/src/app/shared/components/badge-panel/badge-panel.tsx`). It appends `api/badge?...` directly, so `statusbadge.url` must end with `/`; the reference `argocd-cm.yaml` says "You must include the trailing forward slash". For an app, the panel uses `name=<app>&revision=true&showAppName=true` (plus `namespace` when apps in any namespace is on); for a project, `project=<p>&revision=true`. It offers the link as URL, Markdown, Textile, Rdoc or AsciiDoc.

### What the badge reveals

With the badge enabled, anyone who can reach `/api/badge` can learn, without credentials:

- Whether an Application with a guessed name exists ("Not Found" versus a status).
- Its health and sync status, and the commit SHA of its last sync with `revision=true`.
- The aggregate status of a guessed project.

For most teams that is acceptable. For an internet-facing instance with sensitive app names, expose `/api/badge` through a separate host or path that only serves badges for chosen apps, or leave the feature off.

## UI customization

All of these are keys in `argocd-cm` unless noted. The API server sends them to the UI through `SettingsService/Get` (`server/settings/settings.go`); the UI applies them in the browser.

| Key | Effect | Notes from the code |
|---|---|---|
| `ui.cssurl` | Adds a stylesheet to every page | `app.tsx` appends `<link rel="stylesheet" href="...">` to the document head. A relative path is resolved against the static assets directory (`/shared/app` by default, `--staticassets` or `server.staticassets`); a full URL loads a remote file |
| `ui.bannercontent` | Banner text at the top of every page | Sent only to logged-in users. "Don't show again" stores the dismissed text in the user's view preferences, so changing the text shows it again |
| `ui.bannerurl` | Makes the banner a link | Checked with `ValidateExternalURL`, but a failure only logs `Failed to validate UI banner URL in configmap`; the value is still used |
| `ui.bannerpermanent` | `"true"` removes the dismiss buttons | One line of text only |
| `ui.bannerposition` | `top` (default), `bottom` or `both` | |
| `ui.loginButtonText` | Overrides the SSO button label | |
| `ui.view.resources.disabled` | `"true"` hides the managed Resources view | |
| `help.chatUrl`, `help.chatText` | A chat button (for example, your support channel) | `chatText` defaults to "Chat now!" |
| `help.download.<os>-<arch>` | Extra CLI download buttons on the Help page | Recognized keys: `linux-amd64`, `linux-arm64`, `linux-ppc64le`, `linux-s390x`, `darwin-amd64`, `darwin-arm64`, `windows-amd64`. The embedded Linux binary is always offered too |
| `application.allowedNodeLabels` | Comma-separated node labels shown in the Pods view | |
| `ga.trackingid`, `ga.anonymizeusers` | Google Analytics tracking | User IDs are hashed unless `ga.anonymizeusers` is `"false"` |
| Application annotation `pref.argocd.argoproj.io/default-view` | Default details view: `tree`, `pods`, `network` or `list` | Per Application |
| Application annotation `pref.argocd.argoproj.io/default-pod-sort` | Default Pods-view grouping: `node`, `parentResource` or `topLevelResource` | Per Application |

### Custom styles

`docs/operator-manual/custom-styles.md` gives two ways to provide CSS: a remote URL, or a file mounted into `argocd-server` under a subdirectory of `/shared/app`, such as `/shared/app/custom`, with `ui.cssurl: "./custom/my-styles.css"`. The docs warn that a file outside a subdirectory "will likely fail to be imported by the browser with an 'incorrect MIME type' error". The Application details page carries a class `user-app-<name>` (prefixed since v3.5 to avoid clashes with built-in classes such as `login`), so you can style one application's page, for example a red border on production apps.

The usual use is a different sidebar colour per environment, so nobody runs a sync on production thinking it is staging.

> [!warning] A remote stylesheet is part of your UI
> CSS cannot run JavaScript, but it can hide buttons, change labels with `content:`, overlay elements and make the browser fetch URLs (for example, background images) whenever a selector matches. Whoever controls the server behind a remote `ui.cssurl` controls how every Argo CD user sees the UI. Prefer a mounted file from a ConfigMap you manage in Git, or a URL you own.

### Framing and the security headers

Embedding Argo CD in another portal is governed by `X-Frame-Options` (default `sameorigin`) and `Content-Security-Policy` (default `frame-ancestors 'self';`), set with `server.x.frame.options` and `server.content.security.policy`. They are covered in [[03 - The API Server]]. Loosening `frame-ancestors` to allow your portal also allows that portal's pages to frame Argo CD, so clickjacking (tricking a user into clicking inside an invisible frame) becomes possible from there.

## Example

Ravi wants each resource panel to link to Grafana and Loki, each application to link to its service catalogue entry and its owning instance, a badge for READMEs, a production-red sidebar and a maintenance banner.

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
  url: https://argocd.example.com
  project.links: |
    - url: https://catalog.example.com/teams?project={{ .project.metadata.name | urlquery }}
      title: Team catalogue
      icon.class: "fa-users"
  application.links: |
    - url: https://catalog.example.com/services/{{ .app.metadata.name | urlquery }}
      title: Service catalogue
      description: owner, on-call, runbooks
      icon.class: "fa-book"
    - url: https://grafana.example.com/d/k8s-ns?var-cluster={{ .cluster.name | urlquery }}&var-namespace={{ .app.spec.destination.namespace | urlquery }}
      title: Namespace dashboard
      if: cluster != nil
    - url: "{{ .managedByURL }}/applications/{{ .app.metadata.name }}"
      title: Open in managing Argo CD
      if: managedByURL != nil
  resource.links: |
    - url: https://grafana.example.com/explore?left={"queries":[{"expr":"{namespace=\"{{ .resource.metadata.namespace }}\",pod=\"{{ .resource.metadata.name }}\"}"}]}
      title: Pod logs in Loki
      icon.class: "fa-file-alt"
      if: resource.kind == "Pod"
    - url: https://grafana.example.com/d/workload?var-namespace={{ .resource.metadata.namespace | urlquery }}&var-workload={{ .resource.metadata.name | urlquery }}&var-env={{ index .project.metadata.labels "env" | urlquery }}
      title: Workload dashboard
      if: resource.kind in ["Deployment", "StatefulSet", "Rollout"]
  statusbadge.enabled: "true"
  statusbadge.url: https://argocd.example.com/
  ui.cssurl: ./custom/prod.css
  ui.bannercontent: "Maintenance Saturday 10:00 to 12:00 UTC: syncs to prod are paused"
  ui.bannerurl: https://status.example.com/
  ui.bannerposition: top
```

The `Pod logs in Loki` URL puts raw quotes and braces in the URL; browsers encode them on navigation, but if your Loki needs a stricter form, build the query with `urlquery` piece by piece. The `env` label comes from `project` and therefore only works in `resource.links`. The "Open in managing Argo CD" link uses `managedByURL`, which is the Application's `argocd.argoproj.io/managed-by-url` annotation when present and otherwise this instance's own `url`.

Asha adds links to her Application and suppresses the URL of a placeholder Ingress:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
  annotations:
    link.argocd.argoproj.io/runbook: "Runbook|https://wiki.example.com/runbooks/checkout"
    pref.argocd.argoproj.io/default-view: network
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: apps/checkout/prod
  destination:
    name: prod
    namespace: checkout
```

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: checkout-maintenance
  namespace: checkout
  annotations:
    argocd.argoproj.io/ignore-default-links: "true"
    link.argocd.argoproj.io/public: "Public site|https://shop.example.com/checkout"
spec:
  ingressClassName: nginx
  rules:
    - host: checkout-maint.internal.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: maintenance-page
                port:
                  number: 80
```

The README gets `[![App Status](https://argocd.example.com/api/badge?name=checkout&revision=true&showAppName=true)](https://argocd.example.com/applications/checkout)`.

> [!info] Built from `docs/operator-manual/deep_links.md`, `docs/user-guide/external-url.md`, `docs/user-guide/status-badge.md`, `docs/operator-manual/custom-styles.md`, `docs/operator-manual/ui-customization.md` and `docs/operator-manual/argocd-cm.yaml` at v3.6.3, with the template keys taken from `server/deeplinks/deeplinks.go` and `server/application/application.go`. The `if` expressions use expr syntax (`in`, `nil`); they were written for this example and not executed. Hostnames are illustrative.

## Under the hood

### Deep links

1. **`server/application/application.go`, `ListLinks`.** Loads the Application with `getApplicationEnforceRBACClient` (RBAC `applications, get`), converts it with `kube.ToUnstructured`, reads `application.links` with `settingsMgr.GetDeepLinks`, gets the cluster with `getObjectsForDeepLinks`, builds the map with `CreateDeepLinksObject(nil, obj, clstObj, nil)`, adds `managedByURL` from `settings.URL` if the annotation did not provide one, evaluates, logs errors and returns.
2. **`ListResourceLinks`.** `getUnstructuredLiveResourceOrApp` fetches the live object from the destination cluster (RBAC `applications, get`); `replaceSecretValues` masks Secret data; `getAppProject` and `getObjectsForDeepLinks` supply project and cluster; `CreateDeepLinksObject(obj, appObj, clstObj, projObj)` builds the full map.
3. **`getObjectsForDeepLinks`.** Clears `proj.Status`, resolves the destination with `argo.GetDestinationCluster` (on error: warning and `nil, nil, nil`), checks `proj.IsDestinationPermitted`, and returns `deeplinks.SanitizeCluster(destCluster)`.
4. **`server/project/project.go`, `ListLinks`.** Enforces `projects, get`, fetches the AppProject, clears its status and evaluates `project.links` with only the `project` key.
5. **`util/settings/settings.go`, `GetDeepLinks`.** Reads the key from the cached `argocd-cm` and `yaml.Unmarshal`s it into `[]DeepLink` on every call.
6. **`server/deeplinks/deeplinks.go`, `EvaluateDeepLinksResponse`.** `expr.Eval` for the condition, `template.New("deep-link").Funcs(sprigFuncMap).Parse` and `Execute` for the URL, collecting errors as strings.
7. **`ui/src/app/shared/components/deep-links.tsx`.** `http`-prefixed URLs become external anchors with `rel='noopener'`; others become in-app routes.

### External URLs

1. **`controller/cache/info.go`, `populateNodeInfo`.** Runs for every object the cluster cache stores (see [[06 - The Cluster Cache]]). It scans annotations with the prefix `common.AnnotationKeyLinkPrefix` (`link.argocd.argoproj.io/`), cuts at the first `|`, validates with `settings.ValidateExternalURL` and appends the original value to `NetworkingInfo.ExternalURLs`. Then it dispatches by group and kind.
2. **`populateIngressInfo` and `populateGatewayInfo`.** Build URLs from the spec and status, unless `common.AnnotationKeyIgnoreDefaultLinks` parses as true, and keep annotation URLs already collected.
3. **`controller/appcontroller.go`, `processAppRefreshQueueItem`.** After `setAppManagedResources` stores the tree, sets `app.Status.Summary = tree.GetSummary(app)`.
4. **`pkg/apis/application/v1alpha1/types.go`, `ApplicationTree.GetSummary`.** Collects node URLs and the Application's own link annotations into a set, sorts them, and returns them with the image list.
5. **UI.** `application-summary.tsx` splits on `|` and filters with `isValidURL`; `application-urls.tsx` does the same for node icons.

### Badge

1. **`server/server.go`, `handlerSwitcher`.** Sends `/api/badge` to `badge.NewHandler(...)`, registered with the app clientset, settings manager, control-plane namespace and enabled namespaces.
2. **`server/badge/badge.go`, `ServeHTTP`.** Reads `StatusBadgeEnabled`; validates `namespace` with `argo.IsValidNamespaceName` and `security.IsNamespaceEnabled`; for `name`, validates with `argo.IsValidAppName` and `Get`s the Application directly from the Kubernetes API (not from the informer); for `project`, `List`s all Applications in the namespace and filters with `argo.FilterByProjects`; picks colours from `HealthStatusColors` and `SyncStatusColors` (`color.go`); edits the embedded SVG template `assets.BadgeSVG` with regular expressions; writes headers and the body.

### UI settings

1. **`util/settings/settings.go`, `updateSettingsFromConfigMap`.** Copies `statusbadge.*`, `ui.*` and `help.download.*` into `ArgoCDSettings`, logging but not rejecting an invalid `ui.bannerurl`.
2. **`server/settings/settings.go`, `Get`.** Returns `UiCssURL`, `StatusBadgeEnabled`, `StatusBadgeRootUrl`, help and analytics settings to everyone, and the banner fields only when `sessionmgr.LoggedIn(ctx)` (or auth is disabled).
3. **`ui/src/app/app.tsx`.** Appends the stylesheet link. **`ui/src/app/ui-banner/ui-banner.tsx`** renders the banner.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Deep link URL contains `<no value>` | Template uses a key that the location does not provide (for example `.project` in `application.links`, or top-level `.metadata` from old samples) | Use the keys from the location table; move the link to `resource.links` if it needs `project` |
| A deep link never appears | Condition false, evaluation error, or non-boolean result | Check API server logs for `errorList while evaluating ... deep links`; make sure the condition returns a boolean |
| All deep links in a section disappear and the panel shows an error | The `*.links` value in `argocd-cm` is not valid YAML | Fix the YAML; the error is `failed to read application deep links from configmap` |
| Application links show no `cluster` data | Destination cluster could not be resolved | Look for `cannot validate cluster` in logs; fix the destination |
| Link breaks for names with special characters | `text/template` does not URL-encode | Pipe values through `urlquery` |
| An external link annotation has no icon | URL part is not `http` or `https`, or the value has a `|` in an unexpected place | Use `Title|https://...` or a bare `https://...` URL |
| Ingress shows a URL you do not want | Auto-detection from the spec | Add `argocd.argoproj.io/ignore-default-links: "true"` |
| New link annotation not shown | Summary updates during app refresh | Refresh the Application |
| Badge always shows `Unknown` | `statusbadge.enabled` is not exactly `"true"`, or the Application has no health or sync status yet | Set the key; refresh the Application |
| Badge says "Not Found" for an existing app | App in a namespace not listed in apps-in-any-namespace, or missing `namespace=` | Add `namespace=` and check `application.namespaces` |
| Badge URL in the UI panel looks like `https://argocd.example.comapi/badge?...` | `statusbadge.url` without trailing `/` | Add the trailing slash |
| Custom CSS has no effect | Wrong path (must be relative to `/shared/app`), file not in a subdirectory, or remote URL blocked | Mount under `/shared/app/<dir>`, use `./<dir>/file.css`; check the browser console for MIME type errors |
| Banner never shows for some users | They clicked "Don't show again" for the same text, or they are not logged in | Change the text; banners are only sent to logged-in users |

## Debugging

- Fetch links as the user sees them: `curl -H "Authorization: Bearer $TOKEN" "https://argocd.example.com/api/v1/applications/checkout/links"` and `.../resource/links?name=<pod>&namespace=checkout&kind=Pod&version=v1&group=` (the UI always sends `group`, even empty). Compare with what the UI shows; the UI drops links that fail `isValidURL`.
- Search API server logs for `deep links` to see every template and condition error with the link text and resource name.
- Check what the controller computed: `kubectl -n argocd get application checkout -o jsonpath='{.status.summary.externalURLs}'`.
- Check the badge without a browser: `curl -s "https://argocd.example.com/api/badge?name=checkout&revision=true" | head -c 400` and look for `leftText` and `rightText`; `curl -sI` shows the `Content-Type`, `Cache-Control` and CORS headers.
- See the effective UI settings: `curl -s https://argocd.example.com/api/v1/settings` returns `uiCssURL`, `statusBadgeEnabled` and `statusBadgeRootUrl` without login; with a token it also returns the banner fields. The UI shows the same values on the "Advanced" settings page (`advanced-settings.tsx`).
- For CSS problems, open the browser developer tools: the network tab shows whether the stylesheet loaded and with which MIME type.

## When to use each feature

| Need | Use | Not |
|---|---|---|
| Link every pod or workload to logs, metrics or traces | `resource.links` with conditions on `resource.kind` | Per-resource annotations copied into every manifest |
| Link an application to its catalogue entry or dashboard | `application.links` | Application annotations, unless only a few apps need it |
| A one-off link maintained by the app team | `link.argocd.argoproj.io/*` annotation | A global deep link with an `if` per app |
| Show the public URL of a service | Nothing: Ingress and Gateway URLs are automatic | Annotations that duplicate the host |
| Status in a README or wall display | Status badge, if names and status may be public | A read-only Argo CD account embedded in a dashboard |
| Status for private consumers | The API or [[01 - Notifications]] | The badge on an internet-facing host |
| Tell environments apart | `ui.cssurl` with a mounted file, plus a permanent banner | A remote stylesheet you do not control |
| Add a whole new UI page or backend | [[03 - UI Extensions and Proxy Extensions]] | Deep links with complex templates |

## Sources

- `argo-cd` `docs/operator-manual/deep_links.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/deep_links.md
- `argo-cd` `docs/user-guide/external-url.md` at v3.6.3
- `argo-cd` `docs/user-guide/status-badge.md` at v3.6.3
- `argo-cd` `docs/operator-manual/custom-styles.md` at v3.6.3
- `argo-cd` `docs/operator-manual/ui-customization.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` at v3.6.3 (badge, UI, help and deep link samples)
- `argo-cd` `server/deeplinks/deeplinks.go` at v3.6.3: `init`, `SanitizeCluster`, `managedByURLFromAnnotations`, `CreateDeepLinksObject`, `EvaluateDeepLinksResponse`; and `server/deeplinks/deeplinks_test.go`
- `argo-cd` `server/application/application.go` at v3.6.3: `ListLinks`, `getObjectsForDeepLinks`, `ListResourceLinks`, `replaceSecretValues`
- `argo-cd` `server/project/project.go` at v3.6.3: `ListLinks`
- `argo-cd` `server/application/application.proto` and `server/project/project.proto` at v3.6.3: links routes
- `argo-cd` `util/settings/settings.go` at v3.6.3: `DeepLink`, `GetDeepLinks`, `ValidateExternalURL`, `updateSettingsFromConfigMap`, key constants
- `argo-cd` `server/settings/settings.go` at v3.6.3: `Get`
- `argo-cd` `controller/cache/info.go` at v3.6.3: `populateNodeInfo`, `populateIngressInfo`, `generateGatewayURLs`, `populateGatewayInfo`, `populateGatewayAPIRouteInfo`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `processAppRefreshQueueItem`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationTree.GetSummary`; `application_annotations.go`: `AnnotationKeyManagedByURL`
- `argo-cd` `common/common.go` at v3.6.3: `AnnotationKeyLinkPrefix`, `AnnotationKeyIgnoreDefaultLinks`
- `argo-cd` `server/badge/badge.go` and `server/badge/color.go` at v3.6.3: `NewHandler`, `ServeHTTP`
- `argo-cd` `server/server.go` at v3.6.3: `newStaticAssetsHandler`; `cmd/argocd-server/commands/argocd_server.go`: `--staticassets`
- `argo-cd` UI at v3.6.3: `ui/src/app/shared/utils.ts` (`isValidURL`), `shared/components/deep-links.tsx`, `shared/components/validated-link.tsx`, `shared/services/applications-service.ts` (`getLinks`, `getResourceLinks`), `applications/components/application-summary/application-summary.tsx`, `applications/components/application-urls.tsx`, `shared/components/badge-panel/badge-panel.tsx`, `ui-banner/ui-banner.tsx`, `app.tsx`
- `argo-cd` `go.mod` at v3.6.3: `github.com/expr-lang/expr v1.17.8`, `github.com/Masterminds/sprig/v3 v3.3.0`
- Go `text/template` documentation, `missingkey=default` prints `<no value>`, and the built-in `urlquery` function: https://pkg.go.dev/text/template (read 2026-11-30)
- GitHub security advisories for argoproj/argo-cd, fetched 2026-11-30 from https://api.github.com/repos/argoproj/argo-cd/security-advisories: GHSA-h4w9-6x78-8vrj, GHSA-jwv5-8mqv-g387, GHSA-h98r-wv3h-fr38, GHSA-rxm8-qc6h-3c8h

## Key takeaways

- Deep links are administrator templates in `argocd-cm`; the API server renders them per request with `text/template` plus Sprig (without `env`, `expandenv`, `getHostByName`) and filters them with `expr` conditions.
- Each location sees different data: projects see `project`; applications see `app`, `cluster`, `managedByURL`; resources see everything including `project`. Missing keys render `<no value>`, and two official samples use keys that are not there.
- Cluster credentials, project token status and Secret data are removed before templating, but labels, annotations and names are tenant-controlled input. Encode them with `urlquery` and never let them pick the host.
- External URLs come from `link.argocd.argoproj.io/*` annotations and from Ingress and Gateway specs. The controller keeps only `http` and `https` annotation URLs on resources; the UI filters again.
- Four published XSS advisories came from links: GHSA-h4w9-6x78-8vrj, GHSA-jwv5-8mqv-g387, GHSA-h98r-wv3h-fr38 and GHSA-rxm8-qc6h-3c8h. Anyone who can write manifests, or a chart's `Chart.yaml`, can create a link.
- The badge is unauthenticated, off by default, and reveals app existence, health, sync and last synced revision. When disabled it still returns an `Unknown` badge.
- `ui.cssurl`, banners and help links are configuration only; a remote stylesheet hands control of the UI's appearance to whoever runs that server.

## Common misconceptions

- **"Deep links can use any field in any location."** Application links have no `project`, project links have only `project`.
- **"If a template field is missing, the link is hidden."** The URL renders with `<no value>`. Only the `if` condition hides links.
- **"The badge is behind login like the rest of the API."** It is deliberately unauthenticated; that is why it is off by default.
- **"The badge's revision is the target branch."** It is the revision of the last sync operation.
- **"External links are admin-configured, so they are safe."** They are written by whoever writes manifests, which is why they produced several XSS advisories.
- **"A link that looks like GitHub goes to GitHub."** With `Title|URL`, the label and the destination are independent.
- **"Custom CSS is harmless."** It cannot run scripts, but it can hide, relabel and overlay controls.

## Self-check questions

1. Which keys can a `resource.links` template use, and which of them are missing in `application.links`?
2. What does `{{ .project.metadata.labels.env }}` render in an `application.links` URL at v3.6.3, and why?
3. Which three Sprig functions does Argo CD remove, and what would each have let a template author do?
4. Name three ways the API server sanitizes data before rendering deep links.
5. Where is the scheme of a `link.argocd.argoproj.io/*` annotation on a Deployment checked, and where is the same annotation on the Application checked?
6. With `statusbadge.enabled` unset, what does `GET /api/badge?name=checkout` return?
7. Why must `statusbadge.url` end with `/`?
8. What does the badge reveal to an unauthenticated visitor, and how would you limit it?
9. Which UI setting is only sent to logged-in users, and what happens if `ui.bannerurl` is not a valid URL?

> [!success]- Answers
> 1. `resource`, `app`, `application`, `cluster`, `project`, and `managedByURL` if the Application has the `managed-by-url` annotation. Application links lack `resource` and `project`.
> 2. `<no value>`. `ListLinks` builds the map with `CreateDeepLinksObject(nil, obj, clstObj, nil)`, so there is no `project` key, and Go's `text/template` with the default `missingkey` option prints `<no value>` for a path through a missing map key.
> 3. `env` and `expandenv` (read the API server's environment variables, which can contain secrets or internal hostnames) and `getHostByName` (resolve DNS names from inside the cluster). The source comment: "Avoid allowing the user to learn things about the environment."
> 4. Clearing the AppProject `status` (project token IDs); replacing the cluster with `SanitizeCluster` (no credentials); masking Secret `data` with `HideSecretData`. Also: `managedByURL` is accepted only if it is `http` or `https`.
> 5. On a managed resource, the controller checks it in `populateNodeInfo` with `ValidateExternalURL` (only `http`/`https`), and the UI checks again with `isValidURL`. On the Application, `GetSummary` adds it without a check; only the UI's `isValidURL` filter in the summary protects users.
> 6. HTTP 200 with an SVG showing `Unknown` health and `Unknown` sync; the handler ignores `name` when the feature is off.
> 7. The UI panel concatenates `${root}api/badge?...`, so without the slash the host and path run together. The reference `argocd-cm.yaml` says to include the trailing slash.
> 8. Whether a guessed app or project name exists, its health and sync status, and with `revision=true` the last synced commit SHA. Leave the feature off, or expose `/api/badge` only through a separate route that serves selected apps.
> 9. The banner fields (`ui.bannercontent`, `ui.bannerurl`, `ui.bannerpermanent`, `ui.bannerposition`). An invalid `ui.bannerurl` only logs `Failed to validate UI banner URL in configmap`; it is still sent and used as the link.

## Exercises

1. Read `server/deeplinks/deeplinks_test.go`, test case "condition on missing key". Predict what happens if the URL template, rather than the condition, references `.application.metadata.test`, then confirm against Go's `text/template` documentation for `missingkey`.
2. Rewrite the `application.links` example in `docs/operator-manual/deep_links.md` so it works at v3.6.3 without using `project`. Then design a `resource.links` entry that does need the project's `env` label.
3. Write the `Title|URL` parsing rule of `populateNodeInfo` in pseudocode and list three annotation values that are kept and three that are dropped. Which of the dropped ones would the UI also have dropped?
4. Design an exposure plan for badges on an internet-facing Argo CD: which paths the ingress forwards, which query parameters you allow, and what you log.
5. Pick a deep link your team would want and write a short threat note: which fields are tenant-controlled, could a tenant change the host, and how `urlquery` changes the result.

## What changed in your mental model?

Before: deep links, external URLs, badges and custom styles are cosmetic settings. After: they are four ways data reaches a browser. Deep links are server-rendered templates that mix administrator text with tenant fields; external URLs are entirely tenant-authored and are filtered twice because past releases trusted them; the badge is a deliberate hole in authentication; and a stylesheet is code-adjacent content that can mislead users. Each feature is safe when you know which side writes each part of the output.

## Can you explain this to a teammate?

A teammate asks "why can't I use `{{ .project.metadata.labels.env }}` in our application deep link? The docs do it." Explain in two minutes which objects each link location receives, what `<no value>` means, and where to move the link.

## Red-team this design

> The platform team enables `statusbadge.enabled` on the internet-facing Argo CD so every repository can show a badge. They add `application.links: - url: "https://{{ .app.metadata.annotations.dashboard }}"` so teams can point to their own dashboards. They load `ui.cssurl` from a CDN-hosted stylesheet maintained by the design team's agency. To help developers, they let every developer role update Applications in their project, including annotations. The UI is embedded in the internal developer portal with `server.content.security.policy: "frame-ancestors *"`.

What can go wrong?

> [!success]- Discussion
> - **Public badge:** anyone can enumerate application and project names and learn health, sync and last synced SHA. Production outages become visible to outsiders. Restrict `/api/badge` at the ingress or keep it internal.
> - **Host chosen by an annotation:** any developer can make the "Dashboard" link point to a phishing page shown inside the trusted Argo CD UI. Put the host in the template and only put encoded path or query values from annotations.
> - **Developers can write link annotations:** they control external URLs on the Application, which is exactly the population behind GHSA-h98r-wv3h-fr38. Run a patched release and consider an admission policy on `link.argocd.argoproj.io/*` values.
> - **Third-party stylesheet:** whoever controls the CDN file can hide the "Delete" confirmation text, relabel environments or load tracking images for every user. Mount a file from a ConfigMap instead.
> - **`frame-ancestors *`:** any site can frame Argo CD and attempt clickjacking. List the portal's origin only.

## Common interview and system-design question

*"Your internal platform shows tenant-provided links in an admin console. How do you stop that from becoming a privilege-escalation path?"* A strong answer separates who writes the template from who writes the values, allow-lists URL schemes (`http`, `https`) on the server and again at render time, never lets tenant data choose the host, encodes values for their context (`urlquery`), opens links with `rel="noopener"`, and adds a Content Security Policy that restricts scripts as defence in depth. Strong candidates cite the Argo CD history: four advisories (GHSA-h4w9-6x78-8vrj, GHSA-jwv5-8mqv-g387, GHSA-h98r-wv3h-fr38, GHSA-rxm8-qc6h-3c8h) from the same class of bug in different UI components, and the fix pattern of validating in the controller and in a shared UI component.

## What to build next

Write a `resource.links` set for your observability stack (logs, metrics, traces per pod and per workload), with conditions on `resource.kind` and `urlquery` on every tenant value, and review it with the threat note from exercise 5. Then read [[05 - The Web-Based Terminal]], the UI feature with the highest security cost.

**Next:** [[05 - The Web-Based Terminal]]
