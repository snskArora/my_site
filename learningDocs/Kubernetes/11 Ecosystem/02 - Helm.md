#kubernetes #ecosystem

# Helm

> [!abstract] What you will learn
> - What a chart, a release and a revision are, and which of them lives in the cluster.
> - How a chart is built: `Chart.yaml`, values, a schema, templates, helpers, dependencies and `crds/`.
> - How the template engine turns values into manifests, and why most rendering mistakes are whitespace or type mistakes.
> - The exact order in which values override each other, including the part that surprises people on the command line.
> - What `helm install`, `helm upgrade` and `helm rollback` do step by step, and how Helm 4 changed it with server-side apply and a new waiting mechanism.
> - What Helm does not manage: hook resources, CRD upgrades, and objects left behind by failed revisions.
> - How charts are distributed, pinned by digest, signed and verified.
> - How to read and repair the common failures, from "another operation is in progress" to field conflicts and immutable fields.

## Summary

Kubernetes accepts manifests, but it has no idea that a Deployment, a Service and a ConfigMap belong to one application. **Helm** adds that idea on the client side. It is a package manager: it takes a package of templates, fills in your settings, sends the result to the API server, and remembers what it sent.

Three words carry the whole tool:

- A **chart** is the package: a directory or archive with templates, default settings and metadata.
- A **release** is one installation of a chart in a cluster, with a name and a namespace. The same chart can be installed many times.
- A **revision** is one numbered version of a release. Every install, upgrade and rollback creates one.

Helm is a program that runs, does its work and exits. **It has no controller in the cluster.** Nothing reconciles a release between two commands. If somebody changes an object by hand, Helm finds out at the next upgrade, or never. This one fact explains most of what follows, and it is the reason why GitOps controllers are often put on top ([[03 - GitOps and Progressive Delivery]]).

An upgrade in one paragraph: Helm loads the chart, merges the values, checks them against a schema, renders the templates into plain manifests, stores a new revision as a Secret with status `pending-upgrade`, runs the hooks, applies every object, deletes the objects that are no longer in the chart, optionally waits until everything is ready, and marks the revision `deployed`. If anything fails, the revision becomes `failed`, and by default **nothing is undone**.

This file describes **Helm v4.3.3**, released on 2026-12-06. State of the project on 2026-12-28:

| Fact | Source |
|---|---|
| Helm 4 is the current major version. v4.0.0 was released on 2025-11-12. | Helm blog, "Helm 4 Released" |
| Helm 3 gets security fixes only, until 2027-02-10. Its latest version is v3.22.2. | Helm blog, "Helm 3 End of Life" |
| Helm 4.3 supports Kubernetes 1.34 to 1.37. It is built with the client libraries of 1.37. | "Helm Version Support Policy" |
| v4.3.3 and v3.22.2 fix seven published security advisories, one of them rated High. | Helm blog, 2026-12-07 |

> [!warning] Kubernetes 1.38 is newer than Helm 4.3 supports
> The policy says that it is "not recommended to use Helm with a version of Kubernetes that is newer than the version it was compiled against". On the date of this file no Helm release lists 1.38. Check the table in the policy before you upgrade a cluster.

## What changed from Helm 3 to Helm 4

If you know Helm 3, or read older articles, these are the differences that matter. The rest of the file explains each one.

| Topic | Helm 3 | Helm 4 |
|---|---|---|
| How objects are written | Client-side patches | **Server-side apply** for new releases. A release made by Helm 3 stays client-side until you change it. |
| `--wait` | Polling with checks per kind | A choice of strategies. `--wait` alone means `watcher`, which uses watches and the kstatus library. |
| `--atomic` | Its name | `--rollback-on-failure`. The old flag works and prints a warning. |
| `--force` | Its name | `--force-replace`. The old flag works and prints a warning. |
| Post-renderer | A path to an executable | The name of a **plugin** |
| Hooks and the post-renderer | Hooks were not sent to it | Hooks are sent to it |
| Plugins | One untyped format | Typed plugins (`cli/v1`, `getter/v1`, `postrenderer/v1`), with an optional WebAssembly runtime. Old plugins still work. |
| `helm registry login` | Accepted a URL | Host name only |
| Values files | One YAML document | Several documents in one file are merged |
| Chart API | `v1` and `v2` | `v1` and `v2`. A new `v3` is experimental, behind `HELM_EXPERIMENTAL_CHART_V3`. |

The documentation states that charts do not need changes: chart API `v2` works as before.

## Anatomy of a chart

```text
web/
  Chart.yaml            metadata, required
  values.yaml           default settings
  values.schema.json    optional JSON Schema for the settings
  charts/               dependencies (subcharts)
  crds/                 CustomResourceDefinitions, plain YAML
  templates/            files that go through the template engine
  templates/_helpers.tpl   named templates, no output of their own
  templates/NOTES.txt   text printed after an install
  templates/tests/      test hooks, by convention
  .helmignore           files to leave out
```

Helm reserves these names. Every other file, for example a README or a `files/` directory, stays in the chart and can be read by templates through `.Files`.

### Chart.yaml

```yaml
apiVersion: v2
name: web
version: 0.4.0
appVersion: "1.4.2"
type: application
description: A small web application
kubeVersion: ">=1.34.0-0"
dependencies:
  - name: cache
    version: ~2.1.0
    repository: oci://registry.example.com/charts
    condition: cache.enabled
```

| Field | Meaning |
|---|---|
| `apiVersion` | The format of the chart, not a Kubernetes API version. `v2` for charts that need Helm 3 or later. `v1` is the older format, with dependencies in a separate `requirements.yaml`. Required. |
| `name`, `version` | Required. `version` is the version of the **package** and must be a semantic version (SemVer, `major.minor.patch`). |
| `appVersion` | The version of the **application** inside. Information only. Quote it, because YAML reads `1.10` as the number 1.1. |
| `type` | `application` (default) or `library` |
| `kubeVersion` | A range of Kubernetes versions. Rendering fails if the cluster is outside it. |
| `dependencies` | The subcharts, see below |
| `deprecated` | Marks the chart as deprecated. Helm prints a warning at install and upgrade. |
| `annotations` | The place for your own metadata. Unknown top-level fields are dropped and are not visible in templates. |

`description`, `keywords`, `home`, `sources`, `maintainers` and `icon` are for people and catalogues.

**Why two version numbers?** The package can change without the application, for example when you add a NetworkPolicy to the templates. Then `version` rises and `appVersion` does not.

> [!tip] A range for `kubeVersion` that also accepts vendor builds
> Cloud providers report versions such as `v1.37.1-gke.100`. In SemVer a suffix after a hyphen marks a pre-release, and an ordinary range such as `>=1.34.0` does not match pre-releases. Adding `-0` to the bound includes them. The dependency guide of Helm describes the same rule for chart versions.

If the range does not match, Helm stops while rendering (`pkg/action/action.go`):

```text
chart requires kubeVersion: >=1.34.0-0 which is incompatible with Kubernetes v1.33.2
```

### values.yaml and values.schema.json

`values.yaml` holds the defaults. It is also the public interface of the chart: every key in it is a promise to its users.

A schema makes that promise checkable. `values.schema.json` is a JSON Schema, a standard format that describes which keys and types a document may have.

```json
{
  "$schema": "https://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["image"],
  "properties": {
    "replicaCount": { "type": "integer", "minimum": 0 },
    "image": {
      "type": "object",
      "required": ["repository"],
      "properties": { "repository": { "type": "string" } }
    }
  }
}
```

- **When it runs:** in `helm install`, `helm upgrade`, `helm template` and `helm lint` (documented). It runs after all values are merged and before anything is rendered.
- **What it checks:** the final `.Values`, not only the file. A key that is missing in `values.yaml` may come from `--set`.
- **Subcharts:** each subchart is checked against its own schema with its own part of the values. A parent cannot escape the restrictions of a child.
- **Switch:** `--skip-schema-validation`.
- **A rollback does not validate**, because it renders nothing.

A failure starts with this text (`pkg/chart/common/util/values.go`), followed by the chart name and the violations:

```text
values don't meet the specifications of the schema(s) in the following chart(s):
```

> [!warning] Since v4.3.3 a schema cannot load other files or URLs
> A `$ref` to an `http`, `https` or `file` location now fails with `external schema $ref resolution is not supported: <url>`. It was removed because an untrusted chart could make Helm read local files or call internal addresses (advisory GHSA-93vf-7wpc-3qjq). Copy the definitions into the chart. References inside the same document (`#/...`) still work.

### templates, helpers and NOTES.txt

Every file in `templates/` goes through the template engine. A file whose name starts with an underscore produces no output of its own. By convention `_helpers.tpl` holds named templates that other files use.

`NOTES.txt` is rendered like a template, but it is not a manifest. Helm stores it in the release and prints it after an install and in `helm status`. Notes of subcharts are shown only with `--render-subchart-notes`.

### .helmignore

`.helmignore` in the root of the chart lists patterns of files that Helm leaves out when it loads the chart from a **directory**. This covers `helm package` and also `helm install ./web`. It is not evaluated when Helm reads a finished archive (`pkg/chart/v2/loader/load.go`).

It looks like `.gitignore` and differs from it: `**` is not supported, and trailing spaces are always ignored. Two reasons to care:

- **Secrets.** A file such as `prod-secrets.yaml` next to the chart ends up in the package, and in the release record of the cluster, unless it is ignored.
- **Size.** The release record contains the chart's files. It has a size limit, which the section on the release record explains.

## Dependencies and library charts

A chart can contain other charts, called **subcharts**. There are two ways to add one:

1. Declare it in `dependencies` and run `helm dependency update`. Helm resolves the version range, downloads the archive into `charts/` and writes the exact version into `Chart.lock`.
2. Copy an unpacked chart into `charts/` yourself.

`helm dependency build` rebuilds `charts/` from `Chart.lock`, so it is the right command in a pipeline: the same lock gives the same versions. If a declared dependency is missing, an install stops:

```text
an error occurred while checking for chart dependencies. You may need to run 'helm dependency build' to fetch missing dependencies: found in Chart.yaml, but missing in charts/ directory: cache
```

**One release, one set.** A parent and its subcharts become a **single** release. Helm collects all objects of all charts, sorts them together by kind, and applies them as one list. A subchart has no release, no history and no rollback of its own. If two parts of your system need separate lifecycles, install two releases.

### Turning dependencies on and off

| Field | Where the switch is | Rule |
|---|---|---|
| `condition` | One or more paths in the values of the top parent, separated by commas | The first path that exists and is a boolean wins. No such path: no effect. |
| `tags` | A top-level key `tags:` in the values of the top parent | If any tag of the chart is true, it is enabled. |
| Neither | | Enabled |

A condition that is set always beats tags (documented). A disabled subchart is removed before rendering: its templates, its schema and its `crds/` do not exist for this release.

### Alias

`alias` gives a dependency another name. With two entries for the same chart and two aliases you get two independent copies, each with its own block of values:

```yaml
dependencies:
  - name: cache
    alias: sessions
    version: ~2.1.0
    repository: oci://registry.example.com/charts
  - name: cache
    alias: pages
    version: ~2.1.0
    repository: oci://registry.example.com/charts
```

### import-values

Normally a parent sets values of a child. `import-values` is the opposite direction: it copies a part of the child's **defaults** into the values of the parent, so that the parent's templates can use them.

```yaml
dependencies:
  - name: cache
    version: ~2.1.0
    repository: oci://registry.example.com/charts
    import-values:
      - connection
      - child: service
        parent: cacheService
```

The short form imports the table `exports.connection` of the child into the root of the parent. The long form copies `service` of the child to `cacheService` of the parent.

> [!warning] Who wins if the parent has the same key?
> The "Charts" page shows an example in which the imported value replaces the value of the parent. Helm v4.3.3 does the opposite: the parent keeps its own value, and the import only fills in what is missing. See the table of differences under Debugging. Do not define a key in both places, and check the result with `helm template`.

### Values between parent and child

- A parent reaches a child through a key with the child's name: `cache.port: 6379` in the parent becomes `.Values.port` in the child.
- A child cannot see the values of its parent or of its siblings.
- `global` is the exception. `.Values.global` is visible in every chart, and the parent's globals win over the child's.

### Library charts

A chart with `type: library` contains only named templates for other charts. It cannot be installed (`library charts are not installable`), and Helm renders none of its files except those that start with an underscore (`pkg/engine/engine.go`). Use one when several charts need the same labels or the same Deployment skeleton. The price is coupling: a change in the library can change every chart that updates to it.

## The template engine

### What it is

Helm uses the `text/template` package of the Go language, plus functions. The engine knows nothing about YAML. It copies text and replaces everything between `{{` and `}}`. Only afterwards does Helm parse the result as YAML. **Every rendering problem is one of two kinds: the template failed, or it succeeded and produced the wrong text.**

The function library in v4.3.3 (`pkg/engine/funcs.go`) consists of:

| Group | Examples |
|---|---|
| Built into Go | `and`, `or`, `not`, `eq`, `lt`, `index`, `len`, `printf` |
| Sprig v3.3.0, without `env` and `expandenv` | `default`, `quote`, `trunc`, `b64enc`, `sha256sum`, `dict`, `list`, `ternary`, `semverCompare` |
| Added by Helm: data formats | `toYaml`, `toYamlPretty`, `fromYaml`, `fromYamlArray`, `toJson`, `fromJson`, `toToml`, `fromToml`, and `mustToYaml`, `mustToJson`, `mustToToml` |
| Added by Helm: templates | `include`, `tpl`, `required`, `lookup` |
| Added by Helm: durations, new in Helm 4 | `mustToDuration`, `durationSeconds`, `durationRoundTo` and others |

`env` and `expandenv` were removed for security reasons (documented): a chart must not read the environment of the person who installs it. `getHostByName` returns an empty string unless you pass `--enable-dns`. My reading of the reason is similar: a name lookup from a template could carry data out of your network.

`toYaml` returns an empty string if it cannot convert its input. `mustToYaml` fails instead, which is easier to debug.

### Built-in objects

| Object | Content |
|---|---|
| `.Values` | The merged values |
| `.Release` | `Name`, `Namespace`, `Revision`, `IsInstall`, `IsUpgrade`, `Service` (always `Helm`) |
| `.Chart` | `Chart.yaml`, with capital letters: `.Chart.AppVersion` |
| `.Capabilities` | `KubeVersion.Version`, `KubeVersion.Major`, `KubeVersion.Minor`, `APIVersions.Has "..."`, `HelmVersion` |
| `.Files` | Other files in the chart: `Get`, `GetBytes`, `Glob`, `Lines`, `AsConfig`, `AsSecrets` |
| `.Template` | `Name` and `BasePath` of the current template file |
| `.Subcharts` | The scopes of the subcharts, for the parent |

`.Capabilities.APIVersions.Has` accepts a group version (`batch/v1`) or a kind (`apps/v1/Deployment`). It lets a chart support clusters with and without an optional API:

```yaml
# not-validated: Helm template source
{{- if .Capabilities.APIVersions.Has "gateway.networking.k8s.io/v1" }}
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
{{- end }}
```

### The dot, and the dollar sign

`.` is the current scope. At the top of a file it is the object with `.Values`, `.Release` and the rest. `with` and `range` **change** it:

```yaml
# not-validated: Helm template source
{{- range .Values.hosts }}
- host: {{ . }}
  release: {{ $.Release.Name }}
{{- end }}
```

Inside the loop `.` is one host, so `.Release.Name` would fail. `$` always means the scope that the template was started with.

### Named templates: include or template

`define` stores a piece of template under a name. Two ways exist to use it:

| | `template` | `include` |
|---|---|---|
| Origin | Go | Helm |
| Is it a function? | No, an action. The output cannot be passed on. | Yes. The result is a string for the next function. |
| Name | Must be a fixed string | May be computed |

In practice you always want `include`, because YAML needs indentation and `nindent` can only work on a string:

```yaml
# not-validated: Helm template source
metadata:
  labels:
    {{- include "web.labels" . | nindent 4 }}
```

Two rules prevent most accidents:

1. **Pass the scope.** `include "web.labels" .` hands over the dot. Without it the named template sees nothing.
2. **Prefix the name with the chart.** Names are global over the parent and all subcharts. If two charts define `labels`, the definition that is parsed last wins for both. Helm parses files that lie deeper in the tree first, so the definition of the parent wins over the one of a subchart (`pkg/engine/engine.go`, `sortTemplates`).

### tpl, required, fail and lookup

**`tpl`** renders a string as a template. It lets users put templates into values, for example `host: "{{ .Release.Name }}.example.com"` with `{{ tpl .Values.host . }}` in the chart. A value that goes through `tpl` is code, with access to everything in the scope that you pass. Do not use it for values from people you do not trust.

**`required "message" value`** stops rendering if the value is missing. "Missing" means exactly two things in the source: no value (`nil`), or an empty string. The number `0`, `false` and an empty list pass. Helm prints:

```text
execution error at (web/templates/deployment.yaml:19:20): image.repository is required
```

(The position is an illustration, the format is from `pkg/engine/engine.go`.)

**`fail "message"`** always stops. Put it into an `if` to forbid combinations of values. A schema is better for simple rules, `fail` for rules that need logic.

**`lookup apiVersion kind namespace name`** reads an object from the cluster during rendering. With an empty name it returns a list.

| Situation | Result of `lookup` |
|---|---|
| `helm install`, `helm upgrade` | The object, or an empty map if it does not exist |
| The API server answers with another error, for example 403 | Rendering fails |
| `helm template`, or `--dry-run=client` | **Always an empty map** |
| `--dry-run=server` | The real object |

The usual use is a password that is generated once and then kept:

```yaml
# not-validated: Helm template source
{{- $old := lookup "v1" "Secret" .Release.Namespace "web-db" }}
apiVersion: v1
kind: Secret
metadata:
  name: web-db
data:
  {{- if $old }}
  password: {{ index $old.data "password" }}
  {{- else }}
  password: {{ randAlphaNum 24 | b64enc }}
  {{- end }}
```

> [!danger] This pattern changes the password with every render that has no cluster
> A tool that renders with `helm template` and applies the result, as Argo CD does, gets an empty map each time. The `else` branch runs, and the password changes at every synchronisation. Let another tool create such secrets ([[08 - Secrets Management and Encryption at Rest]]).

### Whitespace

`{{-` removes all whitespace **before** the action, including line breaks. `-}}` removes all whitespace **after** it. The space next to the hyphen is required: `{{- 3 }}` prints 3, and `{{-3 }}` prints -3.

A pattern that covers nearly every case:

- Control lines (`if`, `with`, `range`, `end`) start with `{{-` and end with a plain `}}`. The line then disappears completely.
- Blocks of YAML are inserted with `{{- ... | nindent N }}`. The `-` removes the line break and the spaces before it, `nindent` adds a new line break and N spaces. N is the column where the block must start.

If you use `-` on both sides, two lines are glued together. The Helm guide shows the result: `food: "PIZZA"mug: "true"`.

### Common rendering mistakes

| Mistake | What happens | Better |
|---|---|---|
| `value: {{ .Values.port }}` in `env` | The value is a number, but `env` needs a string. The API server rejects the object. | `{{ .Values.port \| quote }}` |
| `enabled: {{ .Values.flag }}` with the value `"yes"` or `"on"` | Older YAML rules read these words as booleans | Quote strings, do not quote real numbers and booleans |
| A large integer such as `12345678` | It may be printed in scientific notation, as `1.2345678e+07`. Values are stored as floating-point numbers. | `{{ int64 .Values.size }}`, or keep it as a string |
| `{{ .Values.a.b.c }}` and `a.b` does not exist | `nil pointer evaluating interface {}.c` | A default for `b` in `values.yaml`, or parentheses: `((.Values.a).b).c` |
| `{{ .Values.replicas \| default 2 }}` with `replicas: 0` | 2. `default` treats `0`, `false` and empty strings as missing. | `hasKey`, or a default in `values.yaml` |
| `toYaml` with `indent` in the middle of a line | The first line is indented twice | `nindent` at the start of the line |
| `randAlphaNum`, `now`, `genCA` in a template | A new value at every upgrade, so the object changes each time | Generate outside the chart |
| A key set to `null` that has no default in the chart | The `null` is kept and reaches the template | Remove the key from your file |

A missing single key does not fail. `{{ .Values.missing }}` renders as an empty string, because Helm replaces Go's `<no value>` with nothing. A spelling mistake in a key therefore produces a valid manifest with an empty field. `required` and a schema with `additionalProperties: false` are the two protections.

## How values are merged

### The order

From lowest to highest priority:

1. `values.yaml` of a subchart
2. `values.yaml` of the parent, in the block with the name of the subchart
3. Files given with `-f` or `--values`, from left to right
4. `--set-json`
5. `--set`
6. `--set-string`
7. `--set-file`
8. `--set-literal`

Points 1 to 3 are the documented model. Points 4 to 8 follow from the source (`pkg/cli/values/options.go`): Helm processes all flags **of one type** together, and then the next type. Within one type the last one wins. Across types your order on the command line does not matter: with `--set-string tag=a --set tag=b` the result is `a`.

### The rules

- **Maps are merged** key by key, at every depth.
- **Everything else is replaced.** That includes lists. You cannot add one entry to a default list with a values file. You must repeat the whole list.
- **`null` deletes** a default key. This is the only way to remove a map entry of the chart, for example an `httpGet` probe that you want to replace by `exec`.
- `--set` uses commas, dots, brackets and braces as syntax: `--set 'nodeSelector.kubernetes\.io/os=linux'`, `--set 'args={a,b}'`, `--set 'servers[0].port=80'`. `--set-literal` takes the value without interpreting it.

Because lists are replaced, good charts use maps where users may want to add entries: `env: { LOG_LEVEL: info }` can be extended, `env: [ { name: LOG_LEVEL, value: info } ]` cannot.

### Values at an upgrade

What happens to the settings of the last revision depends on the flags. This is a frequent source of accidents.

| Flags | Old user values | New chart defaults |
|---|---|---|
| None, and you pass **no** values | Reused | Used |
| None, and you pass **any** value with `-f` or `--set` | **Dropped.** Only the new ones count. | Used |
| `--reset-values` | Dropped | Used |
| `--reuse-values` | Kept, your new values are merged on top | **Not used.** The old chart's merged values serve as defaults. |
| `--reset-then-reuse-values` | Kept, your new values are merged on top | Used |

(Derived from `reuseValues` in `pkg/action/upgrade.go`.)

`--reuse-values` with a new chart version is the dangerous one. The new templates may need a key that the old chart did not have. It is absent, and the render fails with a nil pointer error or produces an empty field.

- **Rule of thumb:** keep all your settings in files under version control and pass the full set every time. Then none of these flags is needed. To test it, run the upgrade with `--dry-run=server` and compare `helm get values` with your files.

## The release record

### Where a release lives

Helm stores each revision as one object. The environment variable `HELM_DRIVER` chooses the storage:

| Driver | Where | Notes |
|---|---|---|
| `secret` (default) | A Secret in the namespace of the release | Can be protected by RBAC (role-based access control) and by encryption at rest |
| `configmap` | A ConfigMap in the same namespace | The documentation warns: the record can contain passwords, and ConfigMaps are readable for more people |
| `sql` | A PostgreSQL database | Beta. For records larger than about 1 MB. |
| `memory` | Only in the process | For tests |

The Secret for revision 3 of release `web` looks like this:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: sh.helm.release.v1.web.v3
  namespace: shop
  labels:
    name: web
    owner: helm
    status: deployed
    version: "3"
type: helm.sh/release.v1
data:
  release: SDRzSS4uLg==
```

(The payload is shortened. Helm also sets a label `createdAt` or `modifiedAt` with a Unix time.)

The key `release` holds the record as JSON, compressed with gzip and encoded in base64. The API adds its own base64 for Secret data, so a person has to decode twice. The record contains:

- name, namespace and revision number
- status, times and a description
- the chart: metadata, templates, default values, schema and other files
- the values that the **user** supplied
- the **rendered manifest**, as one long string
- the hooks, with their last result
- the rendered notes
- `apply_method`: `ssa` for server-side apply, `csa` for client-side. A missing value means client-side.

Two consequences:

- **Everybody who may read Secrets in the namespace can read all values of all releases there**, including passwords that somebody passed with `--set`. Do not pass secrets as values if you can avoid it.
- **The release is the namespace of the record, not of the objects.** Two releases may have the same name in different namespaces. Deleting the namespace deletes the record, but not the cluster-wide objects of the release.

### Size

A Secret may hold at most 1 MiB (1,048,576 bytes) of data. The inner base64 adds one third, so the compressed record can have about 768 KiB (own arithmetic: 1,048,576 × 3/4 = 786,432 bytes). A chart comes near this limit when it carries large CRDs, dashboards or binary files. Then the first write of the revision fails, before any object of the templates is changed (at an install, the CRDs from `crds/` have already been applied):

```text
create: failed to create: Secret "sh.helm.release.v1.web.v1" is invalid: data: Too long: may not be more than 1048576 bytes
```

(Assembled from `pkg/storage/driver/secrets.go` and the Kubernetes validation code.)

### History

Upgrade and rollback keep the last **10** revisions by default. `--history-max` or `HELM_MAX_HISTORY` changes this, and 0 means no limit. The record of the revision that is currently `deployed` is never removed by this cleanup, even if it is old. A program that uses the Go library instead of the command line gets no limit unless it sets one.

### The states

```mermaid
stateDiagram-v2
  [*] --> pending_install: helm install
  pending_install --> deployed: success
  pending_install --> failed: error
  deployed --> superseded: a newer revision succeeds
  [*] --> pending_upgrade: helm upgrade (new revision)
  pending_upgrade --> deployed: success
  pending_upgrade --> failed: error
  [*] --> pending_rollback: helm rollback (new revision)
  pending_rollback --> deployed: success
  pending_rollback --> failed: error
  deployed --> uninstalling: helm uninstall
  uninstalling --> uninstalled: if the history is kept
```

| State | Meaning |
|---|---|
| `deployed` | The last revision that succeeded |
| `superseded` | Was deployed, replaced by a newer one |
| `failed` | An error occurred. **The objects may be partly changed.** |
| `pending-install`, `pending-upgrade`, `pending-rollback` | A Helm process is working, or it died while working |
| `uninstalling`, `uninstalled` | Deletion runs, or is finished with the history kept |

The status describes **what Helm did**, not the health of the application. A release is `deployed` as soon as the API server has accepted all objects, unless you used `--wait`. Months later it still says `deployed`, even if every pod crashes.

A failed upgrade gives two current records: revision 5 is `failed`, and revision 4 is still `deployed`. This is correct. Revision 4 is the last known good one, and the next upgrade uses it as its starting point.

## Install, step by step

`helm install web ./web -n shop -f prod.yaml` does the following (derived from `pkg/cmd/install.go` and `pkg/action/install.go`):

```mermaid
sequenceDiagram
  participant U as User
  participant H as helm (client)
  participant A as API server
  U->>H: helm install web ./web
  H->>H: Load chart, merge values, check dependencies
  H->>A: Reachable? Is the name free?
  H->>A: Apply crds/ and wait until established
  H->>A: Discovery: versions and kinds
  H->>H: Schema check, then render, then sort by kind
  H->>A: Does any object exist already?
  H->>A: Create Secret, status pending-install
  H->>A: pre-install hooks, wait for each
  H->>A: Apply all objects, kind by kind
  H->>A: Wait, if requested
  H->>A: post-install hooks, wait for each
  H->>A: Update Secret, status deployed
```

Details that matter:

1. **The name.** At most 53 characters, because charts append suffixes and many Kubernetes names end at 63. A name in use gives `cannot reuse a name that is still in use`.
2. **CRDs first**, because the templates may contain objects of these new kinds. Helm waits up to 60 seconds until the CRDs are established.
3. **The order of kinds** is fixed in `pkg/release/v1/util/kind_sorter.go`: PriorityClass, Namespace, NetworkPolicy, quotas, ServiceAccount, Secret, ConfigMap, storage, CRDs from templates, RBAC, Service, then workloads, then Ingress, APIService and webhook configurations. **Kinds that are not in the list, and that includes every custom resource, come last.** Objects of one kind are created in parallel.
4. **The order is only an order of requests.** Helm does not wait until the Services work before it creates the Deployments. Your application must tolerate missing dependencies at start ([[11 - Designing Applications for Kubernetes]]).
5. **The ownership check** protects objects that somebody else created, see the next section.
6. **`--create-namespace`** creates the namespace before the record. It does not become part of the release, so `helm uninstall` does not delete it.

### Ownership and adoption

Helm marks every object of a release when it applies it:

```yaml
metadata:
  labels:
    app.kubernetes.io/managed-by: Helm
  annotations:
    meta.helm.sh/release-name: web
    meta.helm.sh/release-namespace: shop
```

These three entries are added just before the request. You do not see them in `helm template` or `helm get manifest`.

Before it creates an object, Helm asks whether it exists. If it does and the three entries do not match, Helm refuses. This is one line in reality:

```text
Error: INSTALLATION FAILED: unable to continue with install: ConfigMap "web" in namespace "shop" exists and cannot be imported into the current release: invalid ownership metadata; label validation error: missing key "app.kubernetes.io/managed-by": must be set to "Helm"; annotation validation error: missing key "meta.helm.sh/release-name": must be set to "web"; annotation validation error: missing key "meta.helm.sh/release-namespace": must be set to "shop"
```

**Why so strict?** Without the check, the object would become part of the release, and a later `helm uninstall` would delete something that Helm never created.

You can adopt existing objects in two ways:

- Add the label and the two annotations by hand to each object. Then the check passes.
- Use `--take-ownership`. It skips the check for **all** objects in the chart. Look at the rendered list first.

Adoption does not remove extra fields that are not in the chart (documented).

`helm uninstall` uses the same check in the other direction: it skips objects whose metadata does not match the release, and it lists them in its output.

## How Helm writes objects

This is the largest change in Helm 4. [[06 - Declarative Management and Server-Side Apply]] explains both mechanisms. Here is only what Helm does with them.

### Which method is used

| Command | Flag default | Result |
|---|---|---|
| `helm install` | `--server-side=true` | Server-side apply |
| `helm upgrade` | `--server-side=auto` | The method of the **last revision** |
| `helm rollback` | `--server-side=auto` | The method of the revision that you **go back to** |

The Helm documentation calls this latching. It means that all releases created by Helm 3 keep using client-side patches after you change to Helm 4, until you pass `--server-side=true` once. `helm get metadata` and the release record show the method.

**Why not switch everything?** Server-side apply can refuse a change that a client-side patch would have made silently. A new Helm binary should not make existing pipelines fail.

### Client-side: a three-way comparison

For each object Helm compares three versions:

| Version | Where it comes from |
|---|---|
| Old | The manifest stored in the last `deployed` revision |
| New | The manifest rendered now |
| Live | The object in the cluster |

It computes a patch that turns *live* into *new* for every field in the new manifest, and removes fields that were in *old* and are not in *new*. Fields that only exist in *live*, for example a sidecar that a webhook added, stay. Unlike `kubectl apply`, Helm does not use the annotation `last-applied-configuration`. Its memory is the release record.

> [!warning] Custom resources get only a two-way comparison
> For kinds that Helm does not know as Go types, it compares only *old* and *new* (`createPatch` in `pkg/kube/client.go`). The live object is ignored. If somebody changed a custom resource by hand and the chart did not change, a client-side upgrade sends nothing, and the manual change stays.

### Server-side: ownership of fields

Helm sends the complete object as an apply request with the field manager `helm`. The API server does the merge and records which fields Helm owns.

- Fields that Helm owned and that are gone from the manifest are removed, unless another manager owns them too.
- Custom resources get the same treatment as built-in kinds. The two-way gap above is closed.
- If a field has a **different value and another owner**, the server answers with a conflict, and the upgrade fails:

```text
conflict occurred while applying object shop/web apps/v1, Kind=Deployment: Apply failed with 1 conflict: conflict with "kubectl-edit" using apps/v1: .spec.replicas
```

You have three correct answers to a conflict:

1. The other owner is right, for example the HorizontalPodAutoscaler that sets `replicas`. **Remove the field from the chart.** The chart that `helm create` generates does this: it leaves out `replicas` when autoscaling is on.
2. The chart is right. Pass `--force-conflicts`. Helm overwrites the value and takes the field for itself.
3. Both agree. Set the same value in the chart. Equal values never conflict.

When a release moves from client-side to server-side, Helm first rewrites the old field ownership of the manager `helm`. Without this step Helm would conflict with itself.

### Unknown fields

A spelling mistake such as `replica: 3` is caught differently by the two methods (derived from `pkg/kube/client.go` and the kubectl library v0.37.2 that Helm uses):

- **Server-side:** Helm sends the request with strict field validation. The API server rejects unknown fields.
- **Client-side:** Helm sends no validation level, so the API server uses its default, which is a warning. The field is dropped and the upgrade succeeds.

The option `--disable-openapi-validation` does not change the strictness of the server-side request.

### Force

`--force-replace` sends the whole object as an update (`PUT`) instead of a patch. It does **not** delete and re-create the object. So it does not help with immutable fields, and it overwrites everything that others wrote. It cannot be combined with server-side apply:

```text
invalid operation: cannot use server-side apply and force replace together
```

## Upgrade, step by step

Derived from `pkg/action/upgrade.go`:

1. **Read the last revision.** If its status is one of the three `pending` states, stop with `another operation (install/upgrade/rollback) is in progress`. This works as a lock. A second lock is the name of the Secret: if two processes pass the first check at the same time, only one can create `...v5`, and the other gets `release: already exists`.
2. **Find the base.** This is the last revision with status `deployed`. If none exists, for example because the first install failed, Helm uses the last revision.
3. Merge the values, check the schema, render, validate.
4. **Ownership check** for objects that are new in this revision.
5. **Create the record** with status `pending-upgrade`.
6. Run the `pre-upgrade` hooks.
7. **Apply** each object of the new manifest, one after the other. An error in an update does not stop the loop: Helm tries the remaining objects and reports all errors together. An error in a creation stops it.
8. **Delete** the objects that are in the base and not in the new manifest. This happens only if step 7 had no error. An object with the annotation `helm.sh/resource-policy: keep` is skipped.
9. Wait, if requested.
10. Run the `post-upgrade` hooks.
11. Mark the base `superseded` and the new revision `deployed`.

If step 6 or later fails, the new revision is `failed` and the base stays `deployed`. **The cluster keeps whatever was applied before the error.** There is no transaction over several objects in the Kubernetes API, so Helm cannot offer one.

> [!warning] Objects of a failed revision can be orphaned
> Suppose revision 5 fails, but it had already created a ConfigMap `web-new`. Revision 6 no longer contains it. Helm compares revision 6 with the last *deployed* revision, 4. In neither of the two does `web-new` exist, so nobody deletes it. `--cleanup-on-fail` deletes newly created objects when an upgrade fails. A rollback also cleans up, because it compares with the last revision, whatever its status. (Derived from the source.)

### Rolling back on failure

`--rollback-on-failure` (formerly `--atomic`) turns on waiting. If the upgrade fails, Helm rolls back to the newest revision that is `deployed` or `superseded`. At an install it uninstalls the release instead.

It is convenient in a pipeline and has costs. The evidence is gone: the crashing pods are replaced before you can read their logs. Hooks that already ran, such as a database migration, are not undone. And if the rollback fails too, you have two problems.

## Rollback, step by step

`helm rollback web 3` creates a **new** revision, for example 6, with the chart, values, manifest and hooks of revision 3.

- **Nothing is rendered.** The stored manifest of revision 3 is applied as it is. `lookup`, `.Capabilities` and the schema play no role.
- The base for the comparison is the **last** revision, even if it failed.
- Without a number, Helm takes the last revision number minus one. After two failed upgrades this is a failed revision. Look at `helm history web` first.
- **It does not check for a pending state.** This is why a rollback is the usual way out of a stuck release.
- It restores Kubernetes objects. It does not restore data, CRDs or anything that a hook did.
- `--dry-run` shows no differences. It only checks that the revision exists.

A Deployment rolled back by Helm performs an ordinary rolling update ([[04 - ReplicaSets and Deployments]]). `kubectl rollout undo` is something else: it changes the live Deployment without telling Helm, and the next upgrade has to deal with the difference.

> [!warning] A failing rollback hook leaves the release pending
> In v4.3.3 an error in a `pre-rollback` or `post-rollback` hook ends the command without writing the status `failed`. The new revision stays `pending-rollback`, and the next upgrade refuses to start. Run another rollback, if needed with `--no-hooks`. (Derived from `pkg/action/rollback.go`.)

## Uninstall

`helm uninstall web` runs the `pre-delete` hooks, deletes the objects of the **last revision** in the reverse order of kinds, runs the `post-delete` hooks and removes all records of the release. Custom resources and other kinds that are not in the list come last here too, so the controller that serves their finalizers may already be gone (derived from `lessByKind` in `kind_sorter.go`). With `--keep-history` the records stay, and you can still roll back.

What remains afterwards:

- CRDs from `crds/`
- objects with `helm.sh/resource-policy: keep`
- resources that hooks created
- PersistentVolumeClaims that a StatefulSet created from its template ([[05 - StatefulSets]])
- the namespace

`--cascade` selects how Kubernetes treats dependents: `background` (default), `foreground` or `orphan`. By default the command does not wait until the objects are gone. Use `--wait` if you install again directly afterwards.

### The keep policy

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: web-data
  annotations:
    helm.sh/resource-policy: keep
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 10Gi
```

Helm then never deletes this object in an upgrade, rollback or uninstall. The object becomes an orphan. A new release with **another** name fails at the ownership check.

One detail for experts: an upgrade reads the annotation from the **live** object, an uninstall reads it from the **stored manifest**. An annotation that you add with `kubectl annotate` therefore protects against an upgrade, but not against `helm uninstall`. (Derived from `pkg/kube/client.go` and `pkg/action/uninstall.go`.)

## Waiting for readiness

Without a flag, Helm waits only for hooks. It does not wait for your Deployments. `--wait` turns this on, and Helm 4 lets you choose how:

| Strategy | How | Selected by |
|---|---|---|
| `hookOnly` | Waits for hook Jobs and Pods, nothing else | The default when the flag is missing |
| `watcher` | Watches the objects and computes a status with **kstatus**, a library that knows the conventions of Kubernetes status fields | `--wait` alone, or `--rollback-on-failure` |
| `legacy` | Polls every 2 seconds with the checks of Helm 3 | `--wait=legacy` |

`--wait-for-jobs` adds ordinary Jobs of the chart to the wait. It has an effect only together with `--wait`.

### What "ready" means for each kind

The documentation describes `--wait` in general terms: Pods ready, claims bound, Deployments with their minimum number of pods, Services with an address. The exact rules differ between the two strategies. This table is derived from the kstatus code in `fluxcd/cli-utils` v1.2.2, the version that Helm uses, and from `pkg/kube/ready.go`.

| Kind | `watcher` | `legacy` |
|---|---|---|
| Deployment | **All** replicas updated, available and ready, no old pods left, condition `Available` true | Ready pods of the new ReplicaSet ≥ `replicas` − `maxUnavailable` |
| StatefulSet | All replicas ready and on the new revision. With a partition, only the pods above it must be updated. `OnDelete`: ready at once. | Nearly the same |
| DaemonSet | All scheduled pods updated, available and ready, **also with `OnDelete`** | Tolerates `maxUnavailable`. `OnDelete`: ready at once. |
| Pod | Ready, or finished | Ready |
| Job without `--wait-for-jobs` | Started | Ignored |
| Job with `--wait-for-jobs` | Condition `Complete` | The required number of successes |
| PersistentVolumeClaim | `Bound` | `Bound` |
| Service of type `LoadBalancer` | Has a cluster IP. **The external address is not required.** | Has an external address |
| CustomResourceDefinition | `Established` | `Established` |
| Custom resources | `observedGeneration` is current, no `Reconciling` or `Stalled` condition, and `Ready` is not false if it exists | Ready at once |
| Others | Ready when they exist | Ready at once |

A paused Deployment counts as ready in both strategies.

**Early failure.** The `watcher` strategy knows a state `Failed`. A StatefulSet, ReplicaSet or single Pod gets it when a container is in `CrashLoopBackOff`, a Job when it has failed, and a Deployment only when it has exceeded its progress deadline. Such an object is not waited for any longer. When all other objects are ready, Helm stops with an error, without using the full timeout. A StatefulSet whose pods cannot be scheduled does not count as failed, because a node autoscaler may still help.

**Permissions.** `watcher` needs `list` and `watch` on every kind in the chart, in addition to the rights for writing. `legacy` does not watch the objects of the chart.

### The timeout

`--timeout` defaults to 5 minutes. It limits **each single operation**, not the whole command: every hook, and the wait, gets the full time.

Two traps:

- A Deployment reports a failed rollout only after `progressDeadlineSeconds`, which is 600 seconds by default. Helm's 300 seconds end first. You then see a timeout, not the reason.
- A PersistentVolumeClaim whose class has `volumeBindingMode: WaitForFirstConsumer` stays `Pending` until a pod uses it. If no pod of the chart uses it, `--wait` can never succeed.

The error lists the objects that are not ready, and the end of the time appears as `context deadline exceeded`:

```text
resource Deployment/shop/web not ready. status: InProgress, message: Available: 2/3
context deadline exceeded
```

## Hooks

A **hook** is an object of the chart that Helm runs at a certain moment instead of applying it with the rest. The usual case is a Job for a database migration. An annotation turns an ordinary template into a hook:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: web-migrate
  annotations:
    helm.sh/hook: pre-install,pre-upgrade
    helm.sh/hook-weight: "0"
    helm.sh/hook-delete-policy: before-hook-creation,hook-succeeded
spec:
  backoffLimit: 1
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: registry.example.com/web:1.4.2
          command: ["/app/migrate"]
```

| Hook | When |
|---|---|
| `pre-install`, `post-install` | Before and after the objects of an install |
| `pre-upgrade`, `post-upgrade` | The same for an upgrade |
| `pre-rollback`, `post-rollback` | The same for a rollback |
| `pre-delete`, `post-delete` | The same for an uninstall |
| `test` | Only when somebody runs `helm test` |

**Execution.** Hooks of one event run one after the other. The documentation gives the order as weight, then kind, then name, with the lowest weight first. Weights are strings and may be negative. Give each hook its own weight, then you do not depend on the finer rules.

**Waiting.** For a Job or a Pod, Helm waits until it has finished successfully. Any other kind counts as done when it exists. If a hook fails, the release fails.

**Deletion.** `helm.sh/hook-delete-policy` takes one or more values:

| Value | When the hook object is deleted |
|---|---|
| `before-hook-creation` | Before the same hook runs again. The default if you set nothing. |
| `hook-succeeded` | After success |
| `hook-failed` | After a failure. The logs are gone then. |

Helm never deletes a CustomResourceDefinition that is a hook. The annotation `helm.sh/hook-output-log-policy`, with the values `hook-succeeded` and `hook-failed`, makes Helm print the logs of a hook Job or Pod.

> [!warning] Hook resources are not part of the release
> The documentation is explicit: Helm does not track or manage them. They are missing in `helm get manifest` (use `helm get hooks`), they carry no ownership annotations, they are not compared or repaired in an upgrade, and `helm uninstall` leaves them in the cluster. Never make a Secret or a ServiceAccount that the application needs permanently into a hook, unless you accept to manage it by hand.

Three design points:

- **A `pre-install` hook runs before every other object of the chart.** A migration Job cannot use a ConfigMap, Secret or ServiceAccount from `templates/`. Make those hooks too, with a lower weight, or use `post-install`.
- **A `pre-upgrade` hook runs while the old version serves traffic.** The changed database must work with the old and the new code.
- **Hooks can run more than once.** A failed upgrade is usually repeated. Write migrations so that a second run does no harm.

Argo CD translates Helm hooks into its own mechanism, with differences. The series that starts at [[00 - How to Read This Book]] covers this.

### Tests

A hook with `helm.sh/hook: test` runs only with `helm test web`. It is a Pod or a Job that checks the installed release from inside the cluster, for example with a request to the Service. Success means exit code 0. `--logs` prints the output, and `--filter name=...` selects tests. A failing test does not change the status of the release.

## CRDs in charts

A CustomResourceDefinition (CRD) adds a new kind to the cluster ([[01 - Custom Resources and CRDs]]). Files in `crds/` get special treatment. The documented rules:

- They are plain YAML. **No templates.**
- They are installed before everything else.
- They are **never upgraded**: not by `helm upgrade`, not by `helm rollback`.
- They are **never deleted**, because deleting a CRD deletes all its objects in all namespaces.
- An existing CRD is skipped.
- `--skip-crds` skips the step. `helm template` leaves them out unless you pass `--include-crds`.

**Why install-only?** A CRD is shared by the whole cluster, and a release is not. Two releases of the same chart in two namespaces would fight over one CRD. An automatic upgrade could remove a version that is still in use, and an automatic deletion could destroy data. The Helm project has discussed this for years without a consensus, and chose to do nothing.

The price is silent drift. A chart upgrade brings a new controller that expects a new field, the CRD stays old, and the API server drops the unknown field or rejects the object. **`helm upgrade` reports success.** This is documented behaviour.

> [!warning] In v4.3.3 `helm install` can change an existing CRD
> The documentation says that existing CRDs are never touched. The code relies on the error "already exists" for this. With server-side apply, the default for `helm install`, that error does not occur: an apply request to an existing object is an update. By my reading of `pkg/action/install.go` and `pkg/kube/client.go` there are three outcomes:
> - Helm owns the differing fields, or nobody else does: **the CRD is changed** to the version in the chart. This can also be an older version.
> - Another manager owns a differing field: the install fails with a conflict. The public issue helm/helm#32706 reports this for CRDs that Helm 3 had installed.
> - The CRD is identical: nothing happens.
>
> Before you install a second release of a chart that contains CRDs, compare the versions. Pass `--skip-crds` if the CRDs are managed elsewhere.

Ways to manage CRDs properly:

| Way | Advantage | Disadvantage |
|---|---|---|
| Apply the CRDs yourself before each upgrade, with `kubectl apply --server-side`, and use `--skip-crds` | Clear and explicit | An extra step that people forget |
| A separate chart with the CRDs in `templates/` | Upgrades and rollbacks work | `helm uninstall` of this chart deletes all data, unless each CRD has the `keep` policy |
| CRDs in `templates/` of the main chart, behind a value | One command | The same danger. Custom resources in the same chart may fail at the first install, because Helm looks up all kinds before it creates the CRD. |
| A GitOps controller | Order and drift are handled | One more system |

[[08 - Operators - Patterns, Pitfalls and Lifecycle]] discusses the order of CRD and controller upgrades.

## Rendering without installing

| | `helm template` | `helm install --dry-run=client` | `helm install --dry-run=server` |
|---|---|---|---|
| Contacts the cluster | No | No | Yes, reads only |
| `lookup` | Empty | Empty | Real objects |
| `.Capabilities.KubeVersion` | The version that Helm was built with (v1.37.0 for Helm 4.3), or `--kube-version` | The version that Helm was built with | The real version |
| `.Capabilities.APIVersions` | A built-in list, plus `--api-versions` | A built-in list | The real list |
| Unknown kinds are found | No | No | Yes |
| Ownership conflicts are found | No | No | Yes |
| Shows hooks | Yes, mixed into the output | Yes, separately | Yes, separately |

Details that explain "it works in the pipeline and fails in the cluster":

- **The built-in list contains group versions, not kinds.** `.Capabilities.APIVersions.Has "apps/v1"` is true in `helm template`, but `Has "apps/v1/Deployment"` is false. For CRD-based APIs both are false. Pass `--api-versions gateway.networking.k8s.io/v1` to render those branches.
- **`--dry-run=server` does not send the objects.** It connects, reads capabilities, runs `lookup` and checks that the kinds exist. Admission webhooks, quotas, immutable fields, field conflicts and spelling mistakes in fields are **not** tested. For that, pipe the output of `helm template` into `kubectl apply --server-side --dry-run=server --field-manager=helm -n shop -f -`. The field manager must be `helm`, otherwise every changed field is reported as a conflict with Helm.
- **`helm upgrade --dry-run=client` does need the cluster**, because it must read the last revision.
- Dry runs print Secrets in plain text. Use `--hide-secret` in pipelines with visible logs.

`helm lint` checks the structure of the chart and renders it with the default values. In lint mode `required` and `fail` do not stop the rendering, so a clean lint does not mean that an install works.

## Post-rendering

A **post-renderer** is a program that receives the rendered manifests and returns changed ones. It is the way to adapt a chart that offers no setting for what you need, without copying it.

In Helm 4 it must be installed as a plugin of type `postrenderer/v1`, and `--post-renderer` takes the plugin's name. A path to a script, as in Helm 3, no longer works. The plugin itself may still be a small script around `kustomize build`.

- The changed manifest is what Helm stores and compares later. A rollback therefore needs no post-renderer.
- **Everybody who upgrades the release must use the same post-renderer.** Without it, the next upgrade removes the changes. This is a documented caveat.
- In Helm 4 hooks are sent through the post-renderer too, in the same stream. A Kustomize post-renderer can then fail, for example when a ServiceAccount exists both as a hook and as a normal template. The strategies `separate` and `nohooks` solve this, but only programs that use the Go library can select them.

## Distribution: repositories and registries

A chart is packed with `helm package` into an archive `web-0.4.0.tgz`. There are two ways to publish it.

| | Chart repository | OCI registry |
|---|---|---|
| What it is | A web server with archives and one `index.yaml` | A container registry (OCI, Open Container Initiative, is the standard for images and registries) |
| Commands | `helm repo add`, `helm repo update`, `helm repo index` | `helm registry login`, `helm push`, `helm pull` |
| Reference | `myrepo/web` | `oci://registry.example.com/charts/web` |
| Login | Per repository | Per registry host |
| Search | `helm search repo` | None built in |
| Recommendation | | **Preferred** by the documentation |

```text
helm package ./web
helm push web-0.4.0.tgz oci://registry.example.com/charts
helm install web oci://registry.example.com/charts/web --version 0.4.0 -n shop
```

Note the asymmetry: `push` takes the reference **without** the chart name, all other commands take it **with** the name. The tag is always the chart version. A `+` in a version is stored as `_`, because tags do not allow `+`.

In the registry a chart is an ordinary manifest with one layer of the type `application/vnd.cncf.helm.chart.content.v1.tar+gzip`. [[02 - Containers from First Principles]] explains manifests, layers and digests.

### Pinning

A version is a tag, and a tag can be moved to other content if the registry permits it. A **digest** is a hash of the content and cannot be moved:

```text
helm install web oci://registry.example.com/charts/web@sha256:<digest> -n shop
```

Without `--version`, Helm takes the newest stable version. Never do this in automation.

`Chart.lock` pins the *versions* of dependencies, not their content. If you need that guarantee, commit the archives in `charts/` or build one package and refer to it by digest.

### Provenance: signing and verifying

Helm has its own signature format, based on PGP keys. `helm package --sign` writes a file `web-0.4.0.tgz.prov` next to the archive. It contains `Chart.yaml`, the SHA-256 hash of the archive, and a signature over both. `helm push` uploads it as an extra layer.

`--verify` on `install`, `upgrade` and `pull`, or `helm verify` on a file, checks two things: the signature belongs to a key in your keyring, and the hash fits the archive. **Without `--verify` nothing is checked and nothing is reported.** Since v4.3.3, `helm dependency build --verify` fails if a dependency has no provenance file. Earlier versions only printed a warning.

What a valid signature proves: this archive was packed by the owner of this key. It says nothing about the container images inside. The chart documentation for OCI also names Sigstore as an alternative. [[09 - Image and Supply Chain Security]] covers signatures on artifacts in registries and their enforcement.

> [!danger] A chart is code with your permissions
> Installing a chart means that somebody else's templates create objects with **your** rights. A chart can contain a ClusterRoleBinding, a privileged DaemonSet or a hook Job. Read the output of `helm template` before the first install and compare it at every upgrade. Update Helm itself too: the advisories of 2026-12-06 all describe harm by untrusted charts or repositories.

## Plugins in outline

| Type | Purpose | Example of use |
|---|---|---|
| `cli/v1` | Adds a subcommand | A command that shows the differences before an upgrade |
| `getter/v1` | Adds a protocol for downloads | Charts in an object store |
| `postrenderer/v1` | Changes rendered manifests | A wrapper for Kustomize |

A plugin is a directory with a `plugin.yaml`. It runs in one of two runtimes. `subprocess` starts a normal program with all rights of the user. `extism/v1` runs a WebAssembly module in a sandbox: it has no network access except to hosts listed in `allowedHosts`, and limited memory. Plugins in the format of Helm 3 keep working during the lifetime of Helm 4.

`helm plugin install` verifies a signature by default. The flag `--verify=false` skips this. Treat it like running an unknown script.

## Helm and Kustomize

| Question | Helm | [[01 - Kustomize]] |
|---|---|---|
| Idea | Templates with parameters | Plain manifests with patches on top |
| Unit | A versioned package | A directory |
| What can users change? | What the author made configurable | Everything |
| Is the source valid YAML? | No, only after rendering | Yes |
| State in the cluster | The release record | None |
| Deletes objects that left the source | Yes | No. The tool that applies the result must do it. |
| Hooks, rollback, history | Yes | No |
| Logic | Conditions, loops, functions | None, on purpose |
| Typical use | Software that you give to others or get from others | Your own services in several environments |

They can be combined in three ways:

1. **Helm calls Kustomize**, as a post-renderer. Release, history and hooks of Helm stay.
2. **Kustomize calls Helm**, with its Helm chart inflation. It runs `helm template`, so there is no release: no history, no `helm rollback`, no real `lookup`.
3. **A GitOps controller renders the chart** and applies the result, perhaps with patches. In Argo CD the controller, not Helm, owns the state.

- **Rule of thumb:** use Helm for third-party software, because the packages exist. Use Kustomize for your own services as long as the differences between environments are small. Change when a chart has more switches than fixed lines, or when overlays start to copy each other. To test it, ask a colleague to predict the final manifest for production from the source.

## Worked examples

> [!info] How these examples were built
> The chart, names and numbers are invented. All results are derived by hand from the template rules, the merge rules and the source code of Helm v4.3.3. Nothing was run on a cluster.

### Example 1: from template to manifest

The chart `web` has these defaults:

```yaml
replicaCount: 3
image:
  repository: registry.example.com/web
  tag: ""
podAnnotations: {}
env:
  LOG_LEVEL: info
  PORT: 8080
```

`templates/_helpers.tpl`:

```yaml
# not-validated: Helm template source
{{- define "web.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "web.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}
```

`templates/deployment.yaml`:

```yaml
# not-validated: Helm template source
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "web.fullname" . }}
  labels:
    {{- include "web.selectorLabels" . | nindent 4 }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      {{- include "web.selectorLabels" . | nindent 6 }}
  template:
    metadata:
      {{- with .Values.podAnnotations }}
      annotations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      labels:
        {{- include "web.selectorLabels" . | nindent 8 }}
    spec:
      containers:
        - name: {{ .Chart.Name }}
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          {{- with .Values.env }}
          env:
            {{- range $name, $value := . }}
            - name: {{ $name }}
              value: {{ $value | quote }}
            {{- end }}
          {{- end }}
```

With `appVersion: "1.4.2"`, `helm template web ./web -n shop` gives:

```yaml
# Source: web/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels:
    app.kubernetes.io/name: web
    app.kubernetes.io/instance: web
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: web
      app.kubernetes.io/instance: web
  template:
    metadata:
      labels:
        app.kubernetes.io/name: web
        app.kubernetes.io/instance: web
    spec:
      containers:
        - name: web
          image: "registry.example.com/web:1.4.2"
          env:
            - name: LOG_LEVEL
              value: "info"
            - name: PORT
              value: "8080"
```

How to read it:

1. `contains "web" "web"` is true, so the name is just the release name. For a release `blue` it would be `blue-web`.
2. `image.tag` is an empty string. `default` treats this as missing and takes `appVersion`.
3. `podAnnotations` is an empty map. `with` counts it as false, so the key `annotations` is not written at all.
4. `range` over a map visits the keys in sorted order. The output is therefore stable from one render to the next, which matters for the comparison.
5. `quote` turns the number 8080 into the string that `env` needs.
6. There is no `namespace` in the output, and no ownership label. Helm takes the namespace from `-n` when it sends the request, and adds the ownership data at that moment.

### Example 2: merging values from five sources

| Source | Content |
|---|---|
| Subchart `cache`, `values.yaml` | `port: 6379`, `memory: 64Mi`, `persistence: {enabled: true, size: 1Gi}` |
| Parent `web`, `values.yaml` | `env: {LOG_LEVEL: info}`, `args: ["--http"]`, `cache: {memory: 128Mi, persistence: {size: 5Gi}}` |
| `-f prod.yaml` | `env: {REGION: eu}`, `args: ["--http", "--metrics"]`, `cache: {persistence: {enabled: false}}` |
| `--set-string image.tag=1.4.3` | written first on the command line |
| `--set image.tag=1.4.2,env.LOG_LEVEL=null` | written second |

Step by step:

- `env` is a map and is merged: `LOG_LEVEL` and `REGION`. Then `null` removes `LOG_LEVEL`.
- `args` is a list. The one from `prod.yaml` replaces the default as a whole.
- `image.tag`: `--set-string` is processed after `--set`, whatever the order on the command line. The result is `1.4.3`.
- `cache` is merged at every depth: `port` from the subchart, `memory` and `size` from the parent, `enabled` from `prod.yaml`.

The parent's templates see:

```yaml
args: ["--http", "--metrics"]
env:
  REGION: eu
image:
  tag: "1.4.3"
cache:
  port: 6379
  memory: 128Mi
  persistence:
    enabled: false
    size: 5Gi
```

The templates of `cache` see only the block under `cache`, without the prefix. (Helm also adds an empty `global` map to the subchart, left out here.)

### Example 3: one manual change, two methods

Revision 4 of `web` is deployed with `replicas: 3` and image `1.4.2`. During an incident somebody ran `kubectl edit` and set `replicas: 5`. Now a pipeline upgrades to image `1.4.3`. The chart still says 3.

| | Old (revision 4) | Live | New (revision 5) |
|---|---|---|---|
| `replicas` | 3 | 5 | 3 |
| `image` | 1.4.2 | 1.4.2 | 1.4.3 |

**Client-side** (a release from Helm 3): live and new differ in both fields. The patch sets `replicas: 3` and the new image. The upgrade succeeds, two pods disappear, and nobody is told.

**Server-side** (a release from Helm 4): the edit made `kubectl-edit` the owner of `.spec.replicas`. Helm asks for another value, so the API server refuses the **whole** request for this Deployment. The image is not changed either. Helm continues with the other objects, then reports the conflict. Revision 5 is `failed`, revision 4 stays `deployed`, and Helm deletes nothing in this run.

Neither is "right". The first hides a decision, the second makes you take it. Possible continuations: accept 5 in `prod.yaml`, or run again with `--force-conflicts`.

### Example 4: a stuck release

1. A pipeline runs `helm upgrade web ./web --wait`. Helm creates revision 7 as `pending-upgrade`, applies the objects and waits.
2. The pipeline reaches its own time limit and **kills** the process (SIGKILL). Helm has no chance to write a status. With SIGTERM or Ctrl+C it would still mark the revision `failed`.
3. The next run finds `pending-upgrade` as the last status and stops:

```text
Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress
```

This state never ends by itself, because there is no controller that could clean it up. The way out:

1. **Make sure that no Helm process is still running.** The message may be true.
2. `helm history web -n shop` shows the last revision with status `deployed`, here 6.
3. `helm rollback web 6 -n shop` creates revision 8 from revision 6. It does not check for pending states. Afterwards the last revision is `deployed`, and upgrades work again.

If the **first** install was killed, there is no good revision. Then `helm uninstall web -n shop` and a new install is the simple way, provided that no data is lost with it.

Prevention: give the pipeline a longer limit than Helm needs, and calculate that limit as in the next example.

### Example 5: how long can one upgrade take?

The chart has one `pre-upgrade` hook and one `post-upgrade` hook. The command uses `--timeout 5m --rollback-on-failure`. Each operation has its own 5 minutes:

| Phase | At most |
|---|---|
| `pre-upgrade` hook | 5 min |
| Wait for the objects | 5 min |
| `post-upgrade` hook, fails at the end | 5 min |
| Rollback: wait for the objects | 5 min |
| **Sum** | **20 min** |

The time for applying the objects and for deleting old hook objects comes on top. A pipeline limit of 10 minutes would kill Helm in the middle of this and produce example 4.

## Good practice

For chart authors:

- **Documented:** quote strings, and do not quote integers. Prefer maps over lists in values that users may extend.
- **Documented:** make optional dependencies switchable with `condition: <name>.enabled`.
- **Documented:** put a checksum of the configuration into the pod template, so that a changed ConfigMap starts a rollout: `checksum/config: {{ include (print $.Template.BasePath "/configmap.yaml") . | sha256sum }}`.
- **Rule of thumb:** ship a `values.schema.json` with `additionalProperties: false` for the parts you control. It catches spelling mistakes, which otherwise change nothing and say nothing. To test it, misspell a key and run `helm template`.
- **Rule of thumb:** never put a version into selector labels, because selectors of workloads are immutable. To test it, render two chart versions and compare the `selector` blocks.
- **Rule of thumb:** leave out fields that another controller owns, such as `replicas` with an autoscaler. To test it, look at `managedFields` for two owners of one field.
- **Rule of thumb:** give each hook its own weight and a deletion policy. To test it, run the same upgrade twice.

For users of charts:

- **Documented:** update releases to supported API versions **before** you upgrade the cluster ([[06 - Upgrades, Version Skew and API Deprecations]]).
- **Rule of thumb:** use `helm upgrade --install` with an exact `--version`, all values from files, and `--wait` in pipelines. To test it, delete the release in a test cluster and run the same command again.
- **Rule of thumb:** compare the rendered manifests before every upgrade of a third-party chart. To test the habit, look for changed ClusterRoles in the last upgrade you made.
- **Rule of thumb:** read the CRD changes of each new chart version and apply them on purpose.
- **Rule of thumb:** choose one owner. Do not mix `kubectl edit`, Helm and a GitOps controller on the same object. To test it, list the field managers of your most important Deployment.
- **Rule of thumb:** use `--rollback-on-failure` only if the logs of failed pods are collected outside the cluster ([[01 - Logging]]). To test it, provoke a failure and try to find its reason afterwards.

## Failure modes

Messages are copied from the source of Helm v4.3.3 or Kubernetes v1.38.0. Variable parts are shown with example names.

| Symptom | Cause | Fix |
|---|---|---|
| `another operation (install/upgrade/rollback) is in progress` | The last revision is `pending-...`: another process works, or it was killed | Check for running pipelines, then roll back to the last `deployed` revision |
| `release: already exists` during an upgrade | Two upgrades at the same moment | Serialise the pipelines per release |
| `"web" has no deployed releases` | An upgrade without a release of this name in this namespace, often a wrong `-n` | `helm list -A`. Use `helm upgrade --install`. |
| `cannot reuse a name that is still in use` | An install with an existing name, also if the first try failed | `helm upgrade --install`, or uninstall first |
| `... exists and cannot be imported into the current release: invalid ownership metadata; ...` | The object was created by another tool or release | Rename, delete, or adopt it on purpose |
| `conflict occurred while applying object ...: Apply failed with 1 conflict` | Another field manager owns a field with another value | Remove the field from the chart, or `--force-conflicts` |
| `failed to install CRD crds/...: conflict occurred while applying object ...` | The CRD exists and has another field owner, for example from Helm 3 | Update the CRD yourself, then `--skip-crds` |
| `cannot patch "web" with kind Deployment: ... field is immutable`, or `server-side apply failed for object ...: ... field is immutable` | The chart changed a selector, a Job template, or `volumeClaimTemplates` of a StatefulSet | Delete the object with `kubectl delete` and upgrade again. For a StatefulSet add `--cascade=orphan` to keep the pods running. `--force-replace` does not help. |
| `context deadline exceeded` | Something was not ready within `--timeout` | Read the lines before it, then the pods ([[04 - Troubleshooting Workloads]]) |
| `current release manifest contains removed kubernetes api(s) for this kubernetes version ...` | The **stored** manifest names an API version that the cluster no longer serves | Edit the stored release, for example with the plugin `mapkubeapis`. The documentation describes both ways. |
| `YAML parse error on web/templates/...` | The rendered text is not valid YAML, usually wrong indentation | `helm template --debug` prints the broken text |
| `nil pointer evaluating interface {}.x` | A parent key is missing, often after `--reuse-values` with a new chart version | Pass all values from files |
| `data: Too long: may not be more than 1048576 bytes` | The release record is too large | `.helmignore`, move CRDs and dashboards out of the chart |
| `chart requires kubeVersion: ... which is incompatible with Kubernetes ...` | The cluster is outside the range, or its version has a suffix | Another chart version. As the author: add `-0` to the range. |
| `helm upgrade` succeeds, the controller complains about unknown fields | CRDs in `crds/` are not upgraded | Apply the new CRDs |
| The upgrade succeeds, the pods keep the old configuration | Only a ConfigMap changed, not the pod template | A checksum annotation |
| The first install fails with `failed calling webhook` for a custom resource | The chart contains the webhook and objects that need it. Custom resources are applied right after the webhook configuration, and the webhook's pods are not ready yet. | Two charts, or create the custom resources in a `post-install` hook |
| Old objects remain although the chart no longer has them | They came from a failed revision, or they have the `keep` policy | Delete them by hand. Use `--cleanup-on-fail`. |
| Settings disappeared after an upgrade | One `--set` was passed, and Helm dropped the old values | Pass all values every time |

## Debugging

Work from the record to the cluster:

| Question | Command |
|---|---|
| Which releases exist, in which state? | `helm list -A` |
| What happened to this release? | `helm history web -n shop --show-rollback-revision` |
| What did somebody configure? | `helm get values web -n shop`, with `--all` for the merged result |
| What did Helm send? | `helm get manifest web -n shop` and `helm get hooks web -n shop` |
| Server-side or client-side? | `helm get metadata web -n shop`, line `APPLY_METHOD` |
| What would the next upgrade contain? | `helm upgrade web ./web -n shop -f prod.yaml --dry-run=server` |
| Which line of the template is wrong? | `helm template web ./web --debug --show-only templates/deployment.yaml` |
| What does the live object differ in? | `helm get manifest web -n shop`, piped into `kubectl diff -n shop -f -` |
| Who changed this field? | `kubectl get deployment web -n shop -o yaml --show-managed-fields` |

`kubectl diff` also shows the ownership label and annotations as differences, because the stored manifest does not contain them.

**To read a record by hand**, decode it twice. This only reads:

```text
kubectl get secret sh.helm.release.v1.web.v3 -n shop -o jsonpath='{.data.release}' | base64 -d | base64 -d | gzip -d
```

> [!danger] Editing or deleting release Secrets
> Deleting the Secret of a pending revision makes the previous one the last again. Many guides recommend this. Know the consequence: Helm forgets everything that the pending revision created, and these objects can stay for ever. Prefer a rollback. Before you edit a record, save a copy of the Secret.

### Where the docs and the code differ

Documentation: `helm/helm-www`, directory `docs/`, commit 25911ba (2026-12-23). Several of its pages still carry a banner that says they have not been updated for Helm 4. Code: `helm/helm` at tag v4.3.3.

| Topic | What the docs say | What v4.3.3 does | What it means for you |
|---|---|---|---|
| Existing CRDs at an install | "CRDs are never reinstalled", an existing one is skipped ("Charts", "Custom Resource Definitions") | With server-side apply, the default, `installCRDs` sends an apply request. An existing CRD is updated, or the install fails with a conflict (`pkg/action/install.go`, `pkg/kube/client.go`) | Compare CRD versions before an install, or use `--skip-crds` |
| `import-values`, same key in parent and child | The imported value replaces the parent's ("Charts", child-parent example) | The parent's value wins (`pkg/chart/v2/util/dependencies.go`, and its test) | Do not define the key in both places |
| Order of hooks with equal weight | Weight, then kind, then name ("Chart Hooks") | Weight, then name. The kind decides only between equal names (`pkg/action/hooks.go`) | Use different weights |
| `--wait` for Services and Deployments | Load balancers need an address, Deployments need `replicas` − `maxUnavailable` pods ("Using Helm") | True for `legacy`. `watcher` needs all replicas, but no external address (`fluxcd/cli-utils` v1.2.2) | Check the external address yourself after an install |
| `--dry-run=client` on `upgrade` | "avoids cluster connections" (`helm upgrade`) | It checks that the cluster is reachable and reads the last revision (`pkg/action/upgrade.go`) | It does not work offline. Use `helm template`. |
| `--dry-run=client` on `install` | It checks for conflicting resources in the cluster ("Debugging Templates") | It does not contact the cluster (`pkg/action/install.go`) | Use `--dry-run=server` |
| `--dry-run=server` | "simulates the operation on the server" (`helm install`) | It reads from the server, but sends no apply request with the dry-run option (`pkg/action/install.go`) | Admission and field errors are not found |
| Post-renderer | A path to an executable ("Advanced Helm Techniques") | A plugin name (`pkg/cmd/flags.go`). The "Helm 4 Overview" says so too | Migrate scripts to a plugin |
| Remote references in a schema | Mentioned as a use case for `--skip-schema-validation` in closed networks ("Charts") | Always refused since v4.3.3 (`pkg/chart/common/util/jsonschema.go`) | Put the definitions into the chart |
| `.Release.IsUpgrade` | True for an upgrade or a rollback ("Built-in Objects") | A rollback does not render templates (`pkg/action/rollback.go`) | You cannot write a template that behaves differently in a rollback |
| Text of the ownership error | "resource already exists and is not owned by this release" ("Advanced Helm Techniques") | `... exists and cannot be imported into the current release: invalid ownership metadata; ...` (`pkg/action/validate.go`) | Search logs for the second text |
| `lookup` without permission | May return an empty result ("Debugging Templates"). The page on functions says that rendering fails. | Rendering fails for every error except "not found" (`pkg/engine/lookup_func.go`) | A missing permission is visible |

## Checklist

- [ ] The Helm version supports the Kubernetes version of the cluster.
- [ ] Chart version pinned, for third-party charts by digest. `Chart.lock` is committed.
- [ ] All values come from files in version control. No secrets in values.
- [ ] The chart has a schema, and `helm lint` and `helm template` run in the pipeline.
- [ ] `--api-versions` and `--kube-version` in the pipeline match the cluster.
- [ ] The rendered difference was read before the upgrade, including RBAC and hooks.
- [ ] New CRD versions were applied first, and `--skip-crds` is set if something else owns them.
- [ ] The pipeline limit is longer than the sum of all Helm timeouts.
- [ ] Only one pipeline at a time works on a release.
- [ ] Hooks have weights and deletion policies and can run twice.
- [ ] Nothing permanent is created by a hook.
- [ ] It is known which releases still use client-side apply.
- [ ] Stateful objects have the `keep` policy where needed, and a backup exists ([[07 - Backup, Restore and Disaster Recovery]]).
- [ ] Read access to Secrets in release namespaces is limited.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **See the record.** Install any small chart twice under different names, upgrade one of them, and look at the Secrets of type `helm.sh/release.v1`. Find your values in the decoded record.
2. **Provoke a conflict.** Change a field of a Helm-managed Deployment with `kubectl edit`, then upgrade with a different value for this field. Do it once with a server-side and once with a client-side release. Compare the status of the new revision.
3. **Get stuck and get out.** Kill a Helm process hard while it waits for a Deployment that cannot become ready. Repair the release without deleting a Secret.
4. **Find an orphan.** Create a failed revision that adds a new object, then a good revision without it. Check whether the object is still there, and which command would have prevented it.

## Sources

**Helm documentation**: the GitHub repository `helm/helm-www` at commit 25911ba (2026-12-23), `docs/`

- "Helm 4 Overview" (`overview.md`), "Helm 4 Full Changelog" (`changelog.md`)
- "Charts", "Chart Hooks", "Chart Tests", "Library Charts", "Use OCI-based registries", "Helm Provenance and Integrity", "The Chart Repository Guide", "Advanced Helm Techniques", "Deprecated Kubernetes APIs", "Helm Version Support Policy" (`topics/`)
- "Built-in Objects", "Values Files", "Template Functions and Pipelines", "Flow Control", "Named Templates", "Subcharts and Global Values", "The .helmignore file", "Debugging Templates" (`chart_template_guide/`)
- "Values", "Dependencies", "Labels and Annotations", "Custom Resource Definitions" (`chart_best_practices/`)
- "Chart Development Tips and Tricks" (`howto/`), "Using Helm" (`intro/`), "Plugins Overview", "Using Plugins", "Migrate v3 Plugins to Helm 4" (`plugins/`), and the command reference (`helm/`)
- Blog: "Helm 4 Released" (2025-11-17), the Helm 3 end of life announcement (2026-06-02), "Security Release: Helm v4.3.3 and v3.22.2" (2026-12-07)

**Helm source**: the GitHub repository `helm/helm` at tag v4.3.3

- `pkg/action/`: `install.go`, `upgrade.go`, `rollback.go`, `uninstall.go`, `hooks.go`, `validate.go`, `action.go`, `release_testing.go`
- `pkg/kube/`: `client.go`, `statuswait.go`, `wait.go`, `ready.go`, `resource.go`
- `pkg/engine/`: `engine.go`, `funcs.go`, `lookup_func.go`, `files.go`
- `pkg/chart/common/`: `capabilities.go`, `util/coalesce.go`, `util/values.go`, `util/jsonschema.go`; `pkg/chart/v2/`: `metadata.go`, `dependency.go`, `loader/load.go`, `util/dependencies.go`, `util/create.go`
- `pkg/storage/`, `pkg/release/`, `pkg/registry/client.go`, `pkg/downloader/chart_downloader.go`, `pkg/provenance/sign.go`, `pkg/cli/values/options.go`, `pkg/cmd/`
- Issue 32706, "Helm 4: install fails on an existing CRD previously installed client-side" (open, read 2026-12-28)

**Libraries that Helm uses**

- kstatus: the GitHub repository `fluxcd/cli-utils` at tag v1.2.2, `pkg/kstatus/status/core.go`, `pkg/kstatus/status/generic.go`, `pkg/kstatus/polling/statusreaders/`
- The GitHub repository `kubernetes/kubectl` at tag v0.37.2, `pkg/cmd/util/factory_client_access.go`, `pkg/validation/schema.go`

**Kubernetes**

- Server-Side Apply: /docs/reference/using-api/server-side-apply/
- Kubernetes API Concepts, "Field validation": /docs/reference/using-api/api-concepts/
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/apis/core/validation/validation.go` (size of a Secret), `pkg/apis/apps/validation/validation.go` (immutable fields), `pkg/apis/apps/v1/defaults.go`, `staging/src/k8s.io/apimachinery/pkg/util/managedfields/internal/conflict.go`

## Self-check questions

1. A release has the status `deployed`, and all its pods crash. Is this a bug in Helm? What does the status mean?
2. You run `helm upgrade web ./web --set image.tag=1.4.3`. Afterwards the hosts from `prod.yaml`, which you used last time, are gone. Why, and which way of working avoids it?
3. After the change to Helm 4 your old releases behave as before, but a newly installed release fails at its second upgrade with a conflict on `.spec.replicas`. Explain both observations and give the best fix if an autoscaler is involved.
4. `helm template` in the pipeline omits the HTTPRoute, although the cluster has the Gateway API. Why, and what do you add?
5. An upgrade was killed. The next one says that another operation is in progress. Why does this not go away by itself, and why is a rollback possible although an upgrade is not?
6. A chart moves from version 2 to 3 and brings a new CRD version in `crds/`. What does `helm upgrade` do with it? What could `helm install` of a second release of version 2 do afterwards?
7. A chart creates its ServiceAccount in a `pre-install` hook, because the migration Job needs it. Name two problems that follow.
8. `helm upgrade --dry-run=server` succeeded, and the real upgrade fails because a field is immutable. Why did the dry run not find it?

> [!success]- Answers
> 1. No. `deployed` means that the API server accepted all objects and that all hooks succeeded. With `--wait` it also means that the objects were ready at that moment. Helm has no controller and does not look again.
> 2. As soon as any value is passed, Helm does not reuse the old values. Pass the complete set of values files every time, plus the `--set`.
> 3. Releases from Helm 3 keep client-side patches, because `--server-side=auto` follows the last revision. New installs use server-side apply, which reports a field that has another owner and another value. Remove `replicas` from the chart, because the autoscaler owns it. `--force-conflicts` would only continue the fight.
> 4. `helm template` does not ask the cluster. Its built-in list has no CRD-based APIs, so `.Capabilities.APIVersions.Has` is false. Add `--api-versions gateway.networking.k8s.io/v1`, in the exact form that the chart tests.
> 5. The status is only a value in a Secret, and no controller corrects it. The upgrade checks the last status and uses it as a lock. The rollback code has no such check.
> 6. The upgrade ignores `crds/` and reports success, so you must apply the new CRD yourself. A later `helm install` of version 2 uses server-side apply by default. According to the source, it can set the CRD back to the old version or fail with a conflict. Use `--skip-crds`.
> 7. Hook resources are not managed: later changes in the chart follow the rules for hooks and not those of an upgrade, and `helm uninstall` leaves the ServiceAccount in the cluster. With the default deletion policy the ServiceAccount is also deleted and created again each time the hook runs.
> 8. This mode reads from the server, but it does not send the changed objects. Immutable fields are checked only when the API server receives the change. Use `kubectl apply --server-side --dry-run=server` with the rendered output for this test.

**Next:** [[03 - GitOps and Progressive Delivery]]
