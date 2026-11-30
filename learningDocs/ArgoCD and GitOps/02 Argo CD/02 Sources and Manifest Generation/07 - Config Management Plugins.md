#argocd #repo-server #manifests #supply-chain

# Config management plugins

> [!abstract] What you will learn
> - What a Config Management Plugin (CMP) is at v3.6.3: a sidecar container in the repo-server pod that runs `argocd-cmp-server` and your own commands, reached over a Unix socket.
> - How the plugin configuration file (`plugin.yaml`, kind `ConfigManagementPlugin`) is shaped, and why it looks like a Kubernetes resource but is not one.
> - How the repo server picks a plugin: by name, or by discovery rules, and why discovery runs before Helm and Kustomize detection and can be expensive.
> - Exactly what a plugin receives: a tarball of the repository with reset file modes, the build environment, `ARGOCD_ENV_` variables, parameters as `ARGOCD_APP_PARAMETERS` and `PARAM_` variables, and optionally Git credentials.
> - How timeouts really work for plugin commands, and where the code and the documentation disagree.
> - How parameter announcements drive the UI, and how plugin output is cached, locked and returned.
> - The trust a plugin is given, and how to install one without widening the repo server's attack surface.

## The problem

Argo CD renders Helm charts, Kustomize overlays, Jsonnet and plain YAML by itself ([[01 - Application Sources and Tool Detection]]). Real platforms use more: Helmfile, cdk8s, Tanka, Kustomize with a decryption step, an in-house templating tool, or Helm with a post-render step. Before v2.4 you added such tools by listing commands in `argocd-cm` and baking binaries into the repo-server image. That meant every tool ran with the repo server's privileges and credentials, every tool shared one filesystem with every checkout, and every tool upgrade meant a custom Argo CD image. That mechanism was deprecated in v2.4 and removed in v2.8 (`docs/operator-manual/config-management-plugins.md` at v3.6.3).

The replacement is the sidecar plugin. You run your tool in its own container next to the repo server, with its own image and its own filesystem, and Argo CD streams it the files it needs and reads back manifests. This chapter explains how that exchange works, what crosses the container boundary, and what you are trusting when you install a plugin. The repo server itself (caching, locks, isolation) is covered in [[04 - The Repo Server]]; this chapter covers only the plugin path through it.

## The sidecar model

A plugin is a container added to the `argocd-repo-server` Deployment. Its entrypoint is `argocd-cmp-server`, a small gRPC server (gRPC, a remote procedure call protocol over HTTP/2) built from the same `argocd` binary. It reads one plugin configuration file and listens on a Unix socket named after the plugin. The repo server finds plugins by listing that socket directory.

```mermaid
flowchart LR
    subgraph POD["argocd-repo-server pod"]
        INIT["init container copyutil<br/>copies argocd binary"]
        RS["repo-server container<br/>clones, caches, locks"]
        CMP["plugin sidecar<br/>argocd-cmp-server + your tool"]
        VF[("var-files emptyDir<br/>/var/run/argocd")]
        PL[("plugins emptyDir<br/>/home/argocd/cmp-server/plugins")]
        T1[("repo-server /tmp")]
        T2[("sidecar /tmp")]
    end
    INIT -->|"writes argocd and argocd-cmp-server"| VF
    VF -->|"entrypoint"| CMP
    CMP -->|"listens on my-plugin-v1.0.sock"| PL
    RS -->|"lists sockets, dials"| PL
    RS --- T1
    CMP --- T2
```

The stock manifests already prepare for this. `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3 has an init container `copyutil` that runs `/bin/cp /usr/local/bin/argocd /var/run/argocd/argocd && /bin/ln -sf /var/run/argocd/argocd /var/run/argocd/argocd-cmp-server` into the `var-files` volume, and mounts an `emptyDir` called `plugins` at `/home/argocd/cmp-server/plugins` in the repo-server container. A plugin sidecar mounts both volumes, runs `/var/run/argocd/argocd-cmp-server`, and can use any image, because the server binary comes from the shared volume rather than from the image. The `argocd` binary dispatches on its own file name (`cmd/main.go`, `main`), which is why a symlink called `argocd-cmp-server` is enough.

Three paths matter, all from `common/common.go` at v3.6.3:

| Path | Default | Override |
|---|---|---|
| Plugin config directory | `/home/argocd/cmp-server/config` (file `plugin.yaml`) | `--config-dir-path` on `argocd-cmp-server` |
| Socket directory | `/home/argocd/cmp-server/plugins` | `ARGOCD_PLUGINSOCKFILEPATH`, on both containers |
| Sidecar work directory | `os.TempDir()/_cmp_server`, so `/tmp/_cmp_server` | `ARGOCD_CMP_WORKDIR` (the `_cmp_server` suffix is always appended) |

The documentation asks for three things on the sidecar: the entrypoint above, `runAsUser: 999`, and its own `/tmp` volume. The last one is a security boundary, not a convenience: "Starting with v2.4, do NOT mount the same tmp volume as the repo-server container. The filesystem separation helps mitigate path traversal attacks." The repo server keeps every clone under its `/tmp`; a plugin that shared it could read other tenants' checkouts.

## The plugin configuration file

The sidecar reads `plugin.yaml` once at startup (`cmpserver/plugin/config.go`, `ReadPluginConfig`). It uses Kubernetes-style fields, but it is not a custom resource. The `ConfigManagementPlugin` CRD (CustomResourceDefinition, a schema that lets Kubernetes store a new resource type) existed briefly and was removed in v2.8; applying one to the cluster fails with `no matches for kind "ConfigManagementPlugin"`. You put the file in the image or mount it from a ConfigMap.

The Go type is `PluginConfigSpec`:

| Field | Type | Meaning |
|---|---|---|
| `metadata.name` | string | Required. Becomes the socket name and the plugin name |
| `spec.version` | string | Optional. If set, the plugin name is `<name>-<version>` |
| `spec.init` | `command`, `args` | Optional. Runs before `generate`; its output is discarded |
| `spec.generate` | `command`, `args` | Required. Its standard output must be Kubernetes objects in YAML or JSON |
| `spec.discover.fileName` | glob | Matches files in the application directory with Go's `filepath.Glob` |
| `spec.discover.find.glob` | glob | Same, but supports `**` across directories |
| `spec.discover.find.command` | `command`, `args` | Matches if it exits 0 and prints something |
| `spec.parameters.static` | list | Parameter announcements shown in the UI |
| `spec.parameters.dynamic` | `command`, `args` | Prints more announcements as JSON |
| `spec.preserveFileMode` | bool | Keep file modes from the repository (default false) |
| `spec.provideGitCreds` | bool | Let commands use the repository's Git credentials (default false) |

`ValidatePluginConfig` enforces only three rules: `metadata.name` is non-empty, `kind` is `ConfigManagementPlugin`, and `spec.generate.command` is non-empty. Everything else is optional. A missing `apiVersion` is not rejected.

The socket address comes from `PluginConfig.Address`: `<socket dir>/<name>-<version>.sock`, or `<socket dir>/<name>.sock` without a version. `ArgoCDCMPServer.Run` removes any file at that path before listening, so two sidecars with the same name and version silently replace each other's socket. Plugin names must be unique per Argo CD instance.

## How a plugin is chosen

An Application uses a plugin in one of two ways. It names the type explicitly with a `spec.source.plugin` block (`plugin: {}` is enough), or it says nothing and lets detection decide. `ApplicationSource.ExplicitType` in `pkg/apis/application/v1alpha1/types.go` returns "plugin" when the `plugin` block is present and rejects a source that sets more than one of `helm`, `kustomize`, `directory` and `plugin`.

```mermaid
flowchart TD
    A["GenerateManifests"] --> B{"source sets plugin, helm, kustomize or directory?"}
    B -->|"plugin"| N{"plugin.name set?"}
    B -->|"none"| D["discovery.AppType: ask every plugin with discovery rules"]
    D -->|"a plugin matches"| P["type = Plugin"]
    D -->|"no plugin matches"| H["look for Chart.yaml or kustomization, else Directory"]
    P --> N
    N -->|"yes"| S["dial name.sock only"]
    N -->|"no"| L["list sockets in name order, first match wins"]
    S --> M{"plugin has discovery rules?"}
    M -->|"no"| G["use it"]
    M -->|"yes"| MR["MatchRepository: rules must match"]
    MR -->|"match"| G
    MR -->|"no match"| F["error: could not find cmp-server plugin with name ... supporting the given repository"]
    L --> G
```

Four consequences follow from `util/app/discovery/discovery.go` at v3.6.3:

1. **Discovery runs before Helm and Kustomize detection.** `Discover` calls `DetectConfigManagementPlugin` first and only walks the directory for `Chart.yaml` and `kustomization.yaml` if no plugin claims it. A plugin with a broad rule such as `find.glob: "**/*.yaml"` takes over every Application that does not set an explicit type, including plain Helm and Kustomize apps.
2. **The first matching socket wins.** Without a name, `DetectConfigManagementPlugin` reads the socket directory with `os.ReadDir`, which returns entries sorted by file name, and stops at the first plugin whose rules match. Plugins without discovery rules are skipped.
3. **A named plugin must still match its own rules.** `cmpSupports` with `namedPlugin=true` accepts a plugin without discovery rules immediately. A plugin that has rules is still asked, and if the rules do not match, the call fails. Name a plugin and give it no discovery rules if you want it to apply only where you ask for it; `argocd-cmp-server` logs `No discovery configuration is defined for plugin ...` at startup in that case.
4. **Discovery is not free.** Every `MatchRepository` call tars the whole repository root (`matchRepositoryCMP` passes `repoPath`) and streams it to the sidecar. For an Application with no explicit type, discovery runs once in `GetAppSourceType` and again in `runConfigManagementPluginSidecars`, and each run may stream the repository to every plugin with rules until one matches. On a large monorepo that is a lot of disk and CPU for each manifest generation that misses the cache. Setting `plugin.name` on Applications avoids the listing; giving the plugin no discovery rules avoids the match stream too.

The three discovery rules are tried in a fixed order in `Service.matchRepository` (`cmpserver/plugin/plugin.go`): `fileName` if set, else `find.glob`, else `find.command`. Only the first one defined counts. All three are evaluated relative to the application directory inside the received tarball: the glob patterns are joined to `appPath`, and the find command runs with `appPath` as its working directory.

> [!warning] Docs and code disagree on where `find.command` runs
> The example in `docs/operator-manual/config-management-plugins.md` says "The find command runs in the repository's root directory." At v3.6.3, `matchRepository` calls `runCommand(ctx, config.Spec.Discover.Find.Command, appPath, env)`, so it runs in the application's source directory. The code wins: write find commands relative to the application path.

## What the plugin receives

### Files

The repo server sends files, not a path. `cmp.SendRepoStream` (`util/cmp/stream.go`) builds a gzip-compressed tarball with `tgzstream.CompressFiles`, sends a metadata message first (application directory name, application path relative to the tarball root, SHA-256 checksum, size, environment), then streams the tarball in chunks of `ARGOCD_CMP_CHUNK_SIZE` bytes (default 1024). On the sidecar, `cmp.ReceiveRepoStream` writes the chunks to a file, verifies the checksum (`file checksum validation error` if it differs), and extracts it into a fresh random directory under `_cmp_server`.

- **Root of the tarball.** By default, the repository root. With `--plugin-use-manifest-generate-paths` (or `reposerver.plugin.use.manifest.generate.paths: "true"` in `argocd-cmd-params-cm`), `getApplicationRootPath` computes the common parent of the application path and every path in the `argocd.argoproj.io/manifest-generate-paths` annotation, and only that subtree is sent. A plugin that reads files outside that subtree will not find them.
- **Exclusions.** `--plugin-tar-exclude` (repeatable), `reposerver.plugin.tar.exclusions` or `ARGOCD_REPO_SERVER_PLUGIN_TAR_EXCLUSIONS` (semicolon-separated) drop files from the tarball. Since v3.6, a pattern containing `/` is matched with `**` support against the path relative to the tarball root, so `.git/**` excludes everything in the Git directory. A pattern without `/` is matched with Go's `filepath.Match` against that same relative path (`matchesExclusionPattern` in `util/io/files/tar.go`), and because `*` never crosses `/`, it only matches entries at the top level: `.git` skips the top-level Git directory, but `*.md` does not exclude `docs/readme.md`. The upstream docs recommend excluding `.git` unless the plugin needs it.
- **File modes.** `files.Untgz` creates regular files as `0644` and directories as `0755` unless `preserveFileMode: true`. A repository cannot ship an executable that the plugin then runs by accident.
- **Symlinks.** Extraction goes through Go's `os.Root`, which refuses to write outside the destination, and `rejectSymlinkAncestors` refuses entries whose parent path is a symlink. This is the fix for GHSA-rq7v-q562-vwcq (published 2026-11-20, high), where a crafted chain of symlinks in a tarball could write files outside the extraction directory; the advisory notes that in a CMP sidecar such a write "can replace the plugin's own executable and run code with the plugin's credentials". Patched in v3.6.0, v3.5.5, v3.4.11 and v3.3.16.
- **No size cap on extraction.** The sidecar extracts with `math.MaxInt64` as the limit. The only cap is the gRPC message size (`ARGOCD_GRPC_MAX_SIZE_MB`, default 100 MB, `cmpserver/apiclient/clientset.go`), which bounds each message, not the whole stream. The repo server's out-of-bounds symlink check has already run on the checkout before the tarball is built.

`Service.Init` deletes and recreates `_cmp_server` with mode `0700` when the sidecar starts, and each request's directory is removed when the request ends (`getTempDirMustCleanup`). Nothing survives between requests unless your command writes it elsewhere.

### Environment

`runConfigManagementPluginSidecars` (`reposerver/repository/repository.go`) builds the environment in this order, and the sidecar appends it to its own process environment (`env := append(os.Environ(), environ(envEntries)...)` in `generateManifest`):

| Variables | Source |
|---|---|
| The sidecar container's own environment | Whatever the sidecar spec and image set |
| `ARGOCD_APP_NAME`, `ARGOCD_APP_NAMESPACE`, `ARGOCD_APP_PROJECT_NAME`, `ARGOCD_APP_REVISION`, `ARGOCD_APP_REVISION_SHORT`, `ARGOCD_APP_REVISION_SHORT_8`, `ARGOCD_APP_SOURCE_REPO_URL`, `ARGOCD_APP_SOURCE_PATH`, `ARGOCD_APP_SOURCE_TARGET_REVISION` | `newEnv`, the build environment |
| `KUBE_VERSION`, `KUBE_API_VERSIONS` | `getPluginEnvs`, from the destination cluster's version and API list |
| `ARGOCD_ENV_<name>` | Each `spec.source.plugin.env` entry, with `$VAR` references to build variables expanded (`Env.Envsubst`) |
| `ARGOCD_APP_PARAMETERS` | All `spec.source.plugin.parameters` as one JSON array |
| `PARAM_<NAME>`, `PARAM_<NAME>_<i>`, `PARAM_<NAME>_<KEY>` | `ApplicationSourcePluginParameters.Environ`: names upper-cased, anything outside `A-Z0-9_` replaced by `_` |
| `GIT_ASKPASS`, `ARGOCD_GIT_ASKPASS_NONCE`, and others | Only with `provideGitCreds: true` (below) |

The `ARGOCD_ENV_` prefix is deliberate. Application authors control `plugin.env`, and without the prefix they could set `PATH`, `LD_PRELOAD` or `HELM_*` for your tool. With it, they can only set variables your plugin chooses to read. Parameters get the same protection from the `PARAM_` prefix.

> [!danger] Application authors control plugin input
> `ARGOCD_ENV_*`, `PARAM_*` and the files in the repository all come from whoever can edit the Application or push to the repository. If your `generate` script interpolates them into a shell command (`sh -c "helm template $ARGOCD_ENV_RELEASE ..."`), a value like `x; curl ...` runs in your sidecar. Quote every variable, prefer passing values as separate arguments, and validate them. The upstream docs say it plainly: "Be sure to escape user input in your plugin to prevent malicious input from causing unwanted behavior."

### Git credentials

By default, a plugin that needs to fetch another Git repository during generation must bring its own credentials. With `provideGitCreds: true`, the sidecar's `CheckPluginConfiguration` reply tells the repo server to call `creds.Environ()` for the application's repository and add the result to the plugin environment.

For HTTPS credentials, `HTTPSCreds.Environ` (`util/git/creds.go`) stores the username and password in the repo server's askpass server under a random nonce and returns `GIT_ASKPASS=argocd`, `ARGOCD_BINARY_NAME=argocd-git-ask-pass`, `ARGOCD_GIT_ASKPASS_NONCE=<uuid>`, `GIT_TERMINAL_PROMPT=0` and `ARGOCD_ASK_PASS_SOCK=<socket path>` (`util/askpass/server.go`, `Environ`). When `git` in the sidecar needs a password, it runs `argocd` as its askpass helper; the binary, renamed by `ARGOCD_BINARY_NAME`, dials the socket and exchanges the nonce for the credentials (`cmd/argocd-git-ask-pass/commands`). The nonce is removed when the request finishes. For this to work the socket must be reachable from both containers: the default is `/tmp/reposerver-ask-pass.sock` inside the repo server's `/tmp`, which the sidecar must not share, so the docs recommend a dedicated shared volume and setting `ARGOCD_ASK_PASS_SOCK` on both containers. The `argocd` binary must also be on the sidecar's `PATH` (it is in the shared `/var/run/argocd`).

Two details are less obvious. If the repository has a bearer token, or a password with `forceHttpBasicAuth`, `HTTPSCreds.Environ` also puts the full `Authorization` header into `ARGOCD_GIT_BEARER_AUTH_HEADER` or `ARGOCD_GIT_AUTH_HEADER` in plain text (Argo CD's own `git` calls pass it with `--config-env http.extraHeader=...`), so the plugin sees the secret directly. For SSH credentials, `SSHCreds.Environ` writes the private key to a temporary file in the repo-server container and returns a `GIT_SSH_COMMAND` pointing at that path, which the sidecar cannot read through its own filesystem. Plan on HTTPS credentials if a plugin needs them.

> [!danger] provideGitCreds hands the plugin your repository credentials
> The upstream warning: "If you set `provideGitCreds` to `true` then the plugin will receive credentials used to clone the source Git repository." Anything that runs in the sidecar during generation, including code pulled in by the tool from the repository, can ask the askpass socket for them while the request is in flight. Use it only with plugins you have audited, and give Argo CD read-only repository credentials ([[08 - Private Repositories and Credential Templates]]).

## Running the commands

`Service.generateManifest` runs `init` (if set) and then `generate`, both with the application directory as the working directory. `runCommand` starts the process in its own process group (`Setpgid`), captures standard output and standard error separately, and logs the command line and directory with a random `execID`.

- **Output.** Standard output of `generate`, minus a trailing newline, is split into documents with `kube.SplitYAMLToString`. The repo server parses each again with `kube.SplitYAML`, unpacks `List` kinds, adds tracking metadata and caches the result like any other tool's output ([[04 - The Repo Server]]).
- **Errors.** A non-zero exit returns a `CmdError` whose text is `` `<command line>` failed <cause>: <stderr> ``. That text travels back to the repo server, into the Application's `ComparisonError` condition and the UI. Do not print secrets to stderr.
- **Empty output.** A zero exit with empty output is a success with zero manifests. The sidecar logs `Plugin command returned zero output` at warn level, nothing more. If the Application has automated prune enabled, Argo CD will delete everything the Application owns.

> [!danger] A pipe hides failures
> `kustomize build . | envsubst` exits with `envsubst`'s status. If `kustomize build` fails, `generate` prints nothing and exits 0, the repo server sees an empty, successful render, and automated prune removes every resource. The upstream note: "Consider setting `set -o pipefail` so anything piped will pass errors on failure." Use a shell that supports it (`bash`, or a recent `sh` that implements `pipefail`), and test the failure path.

### Timeouts

A plugin command is bounded by the caller's deadline, not by a timer of its own.

```mermaid
sequenceDiagram
    participant C as "Controller or API server"
    participant R as "repo-server"
    participant S as "argocd-cmp-server"
    participant P as "generate command"
    C->>R: "GenerateManifest (deadline = now + 60s by default)"
    R->>S: "GenerateManifest stream (same deadline, propagated by gRPC)"
    Note over S: "WithEarlierDeadline: deadline minus 100ms"
    S->>P: "exec in its own process group"
    Note over S,P: "on deadline: SIGTERM to the group, 5s later SIGKILL"
    S-->>R: "error or manifests"
    R-->>C: "error or manifests"
```

- The controller and API server create their repo-server clients with `controller.repo.server.timeout.seconds` and `server.repo.server.timeout.seconds` (both default `60` in `docs/operator-manual/argocd-cmd-params-cm.yaml`), applied as a unary gRPC timeout (`reposerver/apiclient/clientset.go`, `NewConnection`). The repo server passes its request context down to `generateManifestsCMP`, so the sidecar's stream inherits that deadline.
- The sidecar subtracts `cmpTimeoutBuffer` (100 ms) with `buffered_context.WithEarlierDeadline`, so it can still send an error before the client gives up.
- `runCommand` uses `exec.CommandContext` with that context. When the context ends, a goroutine sends `SIGTERM` to the whole process group, sleeps 5 seconds, and sends `SIGKILL` to the group, so child processes die too.

> [!warning] Docs and code disagree on `ARGOCD_EXEC_TIMEOUT` for plugins
> The CMP page says "Each CMP command will also independently timeout on the `ARGOCD_EXEC_TIMEOUT` set for the CMP sidecar. The default is 90s", and that a command which ignores it is killed after `ARGOCD_EXEC_FATAL_TIMEOUT`. At v3.6.3, `cmpserver/plugin/plugin.go` `runCommand` does not go through `util/exec` (the package that reads those variables); it imports it only for `GetCommandArgsToLog`. The only bounds are the propagated request deadline and the hard-coded 5-second gap between `SIGTERM` and `SIGKILL`. Following the code: to give a slow plugin more time, raise the repo-server timeouts on the controller and API server; setting `ARGOCD_EXEC_TIMEOUT` on the sidecar changes nothing in this path.

## Parameters and the UI

Parameters have two halves that are easy to confuse.

- **Values** live in the Application: `spec.source.plugin.parameters`, each with a `name` and one of `string`, `array` or `map`. They reach the plugin as `ARGOCD_APP_PARAMETERS` and `PARAM_*` variables, and they are part of the source, so changing them changes the manifest cache key.
- **Announcements** live in the plugin: `spec.parameters.static` and the output of `spec.parameters.dynamic.command`. They only tell the UI which fields to draw on the Parameters tab. The repo server fetches them through `GetAppDetails`, which calls the sidecar's `GetParametersAnnouncement` (`populatePluginAppDetails`).

`getParametersAnnouncement` puts dynamic announcements first and static ones after them, with the comment "static should take precedence by being later". Announced defaults are never sent to the plugin: "Only parameters explicitly set in the Application spec are sent to the plugin. It is up to the plugin to apply the same defaults as the ones announced to the UI." A plugin that announces `replicas: 2` but defaults to 1 when the variable is missing will show 2 and render 1.

The UI's plugin drop-down comes from `ListPlugins` on the repo server, which lists the socket directory and strips `.sock` from each name.

## Caching, locking and the cost of a plugin

A plugin render is a normal `GenerateManifest` call from the repo server's point of view, so everything in [[04 - The Repo Server]] applies: the 24-hour manifest cache, error caching and pausing, the parallelism limit and the per-repository lock. Three points are specific to plugins.

- **The cache key does not know about the plugin.** It includes the source spec (so plugin name, env and parameters) and the commit, but not the sidecar image, the tool version or `plugin.yaml`. After upgrading a plugin, existing Applications keep the old output until the cache expires or you hard refresh. The upstream debugging list says the same: "CMP errors are cached by the repo-server in Redis. Restarting the repo-server Pod will not clear the cache."
- **The lock is held only for the copy.** `GetCompressedRepoAndMetadata` signals `tarDoneCh` as soon as the tarball is written. `GenerateManifest` then releases the repository lock while the sidecar renders, so a slow plugin does not block other renders of the same repository. That is also why the old `lockRepo` setting has no meaning for sidecar plugins.
- **Each request copies the repository.** Building, streaming and extracting a tarball for every cache miss (plus discovery streams) costs disk in both `/tmp` volumes, CPU for gzip, and time. Use tar exclusions, `manifest-generate-paths` with `--plugin-use-manifest-generate-paths`, explicit plugin names, and size both `emptyDir` volumes for the largest repository. [[05 - Manifest Generation at Scale]] covers the fleet-wide picture.

## Example

Ravi wants Applications to render Kustomize overlays and then substitute a few environment values with `envsubst`. He builds a small image with `kustomize`, `envsubst` and `bash`, and installs it as a named plugin without discovery rules, so it applies only to Applications that ask for it.

The plugin configuration, in a ConfigMap:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: cmp-kustomize-envsubst
  namespace: argocd
data:
  plugin.yaml: |
    apiVersion: argoproj.io/v1alpha1
    kind: ConfigManagementPlugin
    metadata:
      name: kustomize-envsubst
    spec:
      version: v1.0
      generate:
        command: [bash, -c]
        args:
          - |
            set -euo pipefail
            # Only variables the plugin chooses are substituted.
            export CLUSTER_NAME="${ARGOCD_ENV_CLUSTER_NAME:?CLUSTER_NAME is required}"
            export IMAGE_TAG="${PARAM_IMAGE_TAG:-latest}"
            kustomize build . | envsubst '$CLUSTER_NAME $IMAGE_TAG'
      parameters:
        static:
          - name: image-tag
            title: Image tag substituted for $IMAGE_TAG
            string: latest
      preserveFileMode: false
      provideGitCreds: false
```

The `plugin.yaml` inside the ConfigMap is not validated against any schema by the checker, because it is a file for `argocd-cmp-server`, not a Kubernetes object. The sidecar, as a strategic-merge patch to the repo-server Deployment:

```yaml
# not-validated: strategic-merge patch fragment for the argocd-repo-server Deployment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-repo-server
  namespace: argocd
spec:
  template:
    spec:
      containers:
        - name: kustomize-envsubst
          image: registry.example.com/platform/cmp-kustomize-envsubst:1.0.0
          command: [/var/run/argocd/argocd-cmp-server]
          securityContext:
            runAsNonRoot: true
            runAsUser: 999
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
          volumeMounts:
            - mountPath: /var/run/argocd
              name: var-files
            - mountPath: /home/argocd/cmp-server/plugins
              name: plugins
            - mountPath: /home/argocd/cmp-server/config/plugin.yaml
              subPath: plugin.yaml
              name: cmp-kustomize-envsubst
            - mountPath: /tmp
              name: cmp-kustomize-envsubst-tmp
      volumes:
        - name: cmp-kustomize-envsubst
          configMap:
            name: cmp-kustomize-envsubst
        - name: cmp-kustomize-envsubst-tmp
          emptyDir: {}
```

Ravi also excludes the Git directory from every plugin tarball:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  reposerver.plugin.tar.exclusions: ".git/**"
```

Asha's Application names the plugin (`<name>-<version>`), sets one environment value and one parameter:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: shop-staging
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: overlays/staging
    plugin:
      name: kustomize-envsubst-v1.0
      env:
        - name: CLUSTER_NAME
          value: staging
      parameters:
        - name: image-tag
          string: "1.42.0"
  destination:
    name: staging
    namespace: shop
  syncPolicy:
    automated:
      prune: true
```

In the sidecar, the `generate` script sees `ARGOCD_ENV_CLUSTER_NAME=staging`, `PARAM_IMAGE_TAG=1.42.0` and `ARGOCD_APP_PARAMETERS=[{"name":"image-tag","string":"1.42.0"}]`. `set -o pipefail` turns a failed `kustomize build` into a failed render instead of an empty one, which matters here because the Application prunes automatically. Passing an explicit variable list to `envsubst` keeps it from expanding `$ARGOCD_*` or anything else that happens to appear in the manifests.

> [!info] Built from
> `argo-cd` `docs/operator-manual/config-management-plugins.md`, `manifests/base/repo-server/argocd-repo-server-deployment.yaml`, `cmpserver/plugin/config.go` and `pkg/apis/application/v1alpha1/types.go` (`ApplicationSourcePluginParameters.Environ`) at v3.6.3. The image name and tool choice are illustrative.

## Under the hood

The plugin path, in the order the code runs (all `argo-cd` at v3.6.3):

1. **Sidecar start: `cmd/argocd-cmp-server/commands/argocd_cmp_server.go`, `NewCommand`.** Reads `plugin.yaml` with `plugin.ReadPluginConfig`, logs the hint when no discovery is defined, optionally starts tracing (`--otlp-address`), and calls `cmpserver.NewServer`.
2. **`cmpserver/server.go`, `ArgoCDCMPServer.Run` and `CreateGRPC`.** Removes any stale socket, listens on the Unix socket from `PluginConfig.Address`, registers the version, `ConfigManagementPluginService` and gRPC health services plus reflection, and calls `Service.Init`, which wipes and recreates the `_cmp_server` work directory. The gRPC server metrics are registered in a private Prometheus registry; no HTTP endpoint serves them.
3. **Repo server: `reposerver/repository/repository.go`, `GenerateManifests`.** `GetAppSourceType` merges `.argocd-source*.yaml` overrides and calls `ExplicitType`; with no explicit type it calls `discovery.AppType`, which tries plugins first (step 4).
4. **`util/app/discovery/discovery.go`, `DetectConfigManagementPlugin` and `cmpSupports`.** With a name, dials `<name>.sock` only (after a `files.Inbound` check that the name does not escape the socket directory); without one, iterates sockets in name order. For each: `CheckPluginConfiguration` (is discovery configured, does it want Git credentials), then `matchRepositoryCMP`, which streams the whole repository and calls `MatchRepository`.
5. **Sidecar: `Service.matchRepository`.** Applies `fileName` (`filepath.Glob`), else `find.glob` (`zglob.Glob`), else `find.command` (`runCommand` in the application directory).
6. **Repo server: `runConfigManagementPluginSidecars`.** Builds the environment (`getPluginEnvs`, `getPluginParamEnvs`), detects the plugin again, computes the tarball root (`getApplicationRootPath` when `useManifestGeneratePaths` is on), asks `CheckPluginConfiguration` and, if `ProvideGitCreds`, appends `creds.Environ()`. Then `generateManifestsCMP` opens the stream with retries disabled and calls `cmp.SendRepoStream`.
7. **`util/cmp/stream.go`, `SendRepoStream`.** `GetCompressedRepoAndMetadata` tars and gzips the root with exclusions, refuses an empty result (`no files to send(...)`), signals `tarDoneCh` (the repository lock can now be released), sends the metadata message, then the chunks.
8. **Sidecar: `Service.generateManifestGeneric`.** Shortens the deadline by 100 ms, creates a work directory, `ReceiveRepoStream` (checksum check, `files.Untgz` with `os.Root` and mode reset), rejects an application path outside the work directory (`illegal appPath: out of workDir bound`), then `generateManifest` runs `init` and `generate` and splits the output.
9. **Repo server, back in `runConfigManagementPluginSidecars`.** Parses each returned document with `kube.SplitYAML`. `GenerateManifests` continues as for any tool: unpack lists, set tracking metadata, marshal to JSON; `runManifestGenAsync` writes the cache entry.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `could not find plugin supporting the given repository` | No socket in the directory has discovery rules that match, or the sidecar is not running | Check that the sidecar container is up and its socket exists; check the rules against the application directory, not the repository root; or name the plugin |
| `could not find cmp-server plugin with name "x" supporting the given repository` | Wrong name (missing `-<version>`), or the named plugin has discovery rules that do not match this app | Use `<metadata.name>-<spec.version>`; remove discovery rules from a plugin meant to be used by name |
| Plain Helm or Kustomize apps suddenly render through a plugin | A newly installed plugin's discovery rule matches them, and discovery runs before tool detection | Narrow or remove the rule; set an explicit type (`helm: {}`, `kustomize: {}`) on those Applications |
| All resources pruned after a plugin change | `generate` printed nothing and exited 0 (pipe without `pipefail`, or a tool that writes errors to stdout and exits 0) | `set -o pipefail`, fail on empty output in the script, consider disabling automated prune while developing |
| `context deadline exceeded` from slow plugins | The caller's repo-server timeout (60 s default) expired; the sidecar killed the process group | Raise `controller.repo.server.timeout.seconds` and `server.repo.server.timeout.seconds`; make the plugin faster |
| Plugin change has no effect | Manifests or errors served from the repo-server cache; or the ConfigMap changed but the sidecar only reads `plugin.yaml` at start | Restart the repo-server pod after config changes, then hard refresh |
| Plugin cannot find a file elsewhere in the repo | `--plugin-use-manifest-generate-paths` sends only the common root of the annotation paths, or a tar exclusion removed it | Add the path to `manifest-generate-paths`; review exclusions |
| A script in the repo fails with `permission denied` | File modes are reset to `0644` | Call it through its interpreter (`bash script.sh`); only set `preserveFileMode` if you trust every repository the plugin serves |
| `git` in the plugin cannot authenticate | `provideGitCreds` off; askpass socket not shared; `argocd` not on `PATH`; SSH credentials (key file is not visible in the sidecar) | Enable it deliberately, share the socket on a dedicated volume with `ARGOCD_ASK_PASS_SOCK` on both containers, use HTTPS credentials |
| Two plugins seem to swap | Two sidecars with the same name and version; the second removed the first's socket | Unique `metadata.name` or `spec.version` per sidecar |
| Repo-server pod evicted for disk | Repository copied per discovery and per render into two `/tmp` volumes | Tar exclusions, explicit plugin names, larger `emptyDir` with `sizeLimit` set to a value you have measured |

## Debugging

- **Is the sidecar up?** `kubectl -n argocd get pod -l app.kubernetes.io/component=repo-server` should show one more container than before. In the sidecar log, look for `argocd-cmp-server <version> serving on <socket>`.
- **What did the plugin run?** Each command logs its command line and `dir` with an `execID`. On failure the log line is the `CmdError` text with stderr. On success you get `Plugin command successful` (with stderr attached) or the warning `Plugin command returned zero output`. Set `--loglevel=info` (the default) or `debug` on `argocd-cmp-server` (`ARGOCD_CMP_SERVER_LOGLEVEL`); at `debug`, the command's stdout is logged too.
- **How long did it have?** `Generating manifests with deadline <d> from now` tells you the remaining request budget when generation started.
- **What does the repo server say?** Errors arrive wrapped as `CMP processing failed for application "<app>": error generating manifests in cmp: ...`. Detection errors come from `DetectConfigManagementPlugin`. These end up in the Application's `ComparisonError` condition: `argocd app get <app>`.
- **See the plugin's output.** `argocd app manifests <app> --source git` renders through the repo server and prints the result.
- **Force a fresh render.** `argocd app get <app> --hard-refresh` bypasses the manifest cache.
- **Inspect the files the plugin received.** The work directory is deleted after each request, so add a temporary copy step at the start of `generate` that copies `.` to a directory outside `_cmp_server` without writing to stdout, as shown in the upstream "Inspecting the files received by a plugin" section, then `kubectl exec` into the sidecar. Remove the step afterwards, because the copy stays in the `emptyDir` and may contain sensitive data.
- **Tracing.** With `--otlp-address` on both containers, the spans `repository.runConfigManagementPluginSidecars`, `repository.generateManifestsCMP`, `cmp.SendRepoStream`, `cmp.CompressFiles`, `plugin.generateManifestGeneric`, `cmp.ReceiveRepoStream` and `plugin.runCommand` show where the time goes ([[04 - Logs, Tracing and Observability]]).
- **Metrics.** The sidecar exposes no metrics endpoint at v3.6.3. Use the repo server's `argocd_repo_pending_request_total` and the controller's reconciliation timings to spot slow plugin renders.

## When to use a config management plugin

| Need | Use | Why |
|---|---|---|
| Helm chart with values, Kustomize overlay, Jsonnet | Native support ([[03 - Kustomize in Argo CD]], [[04 - Helm in Argo CD]], [[02 - Directories and Jsonnet]]) | Cached, hardened, no extra container or trust |
| Helm with values from another repository | Multiple sources with `$ref` ([[06 - Multiple Sources]]) | Native, no plugin needed |
| A tool Argo CD does not ship (Helmfile, cdk8s, Tanka, in-house generators) | CMP | The supported way to run custom tools |
| Decrypting secrets during rendering | CMP only with care, or a cluster-side secrets operator | Decrypted secrets end up in the manifest cache in Redis and in the UI's desired state; [[05 - Secrets in GitOps]] compares the options |
| Rendering should be reviewable as plain YAML in Git | Source hydrator or CI rendering ([[09 - The Source Hydrator]]) | The rendered output is committed and diffable; no tool runs at sync time |
| Untrusted tenants choose repositories and parameters | Native tools, or a plugin designed for hostile input | A plugin is code you run on tenant input |

## Sources

- `argo-cd` `docs/operator-manual/config-management-plugins.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`reposerver.plugin.tar.exclusions`, `reposerver.plugin.use.manifest.generate.paths`, repo-server timeouts)
- `argo-cd` `docs/user-guide/build-environment.md` at v3.6.3
- `argo-cd` `cmd/argocd-cmp-server/commands/argocd_cmp_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `cmpserver/server.go`, `NewServer`, `Run`, `CreateGRPC`, at v3.6.3
- `argo-cd` `cmpserver/plugin/config.go`, `PluginConfigSpec`, `ReadPluginConfig`, `ValidatePluginConfig`, `Address`, at v3.6.3
- `argo-cd` `cmpserver/plugin/plugin.go`, `Init`, `runCommand`, `generateManifestGeneric`, `generateManifest`, `matchRepository`, `getParametersAnnouncement`, `CheckPluginConfiguration`, at v3.6.3
- `argo-cd` `cmpserver/apiclient/clientset.go`, `NewConnection`, `MaxGRPCMessageSize`, at v3.6.3
- `argo-cd` `util/app/discovery/discovery.go`, `Discover`, `DetectConfigManagementPlugin`, `cmpSupports`, `matchRepositoryCMP`, at v3.6.3
- `argo-cd` `util/cmp/stream.go`, `SendRepoStream`, `GetCompressedRepoAndMetadata`, `ReceiveRepoStream`, at v3.6.3
- `argo-cd` `util/io/files/tar.go`, `Untgz`, `untar`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `GenerateManifests`, `GetAppSourceType`, `newEnv`, `getPluginEnvs`, `getPluginParamEnvs`, `runConfigManagementPluginSidecars`, `generateManifestsCMP`, `populatePluginAppDetails`, `ListPlugins`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationSource.ExplicitType`, `ApplicationSourcePluginParameters.Environ`, at v3.6.3
- `argo-cd` `util/git/creds.go`, `HTTPSCreds.Environ`, `SSHCreds.Environ`; `util/askpass/server.go`, `util/askpass/common.go`; `cmd/argocd-git-ask-pass/commands`, at v3.6.3
- `argo-cd` `reposerver/apiclient/clientset.go`, `NewConnection`, at v3.6.3
- `argo-cd` `common/common.go` (plugin paths, `ARGOCD_CMP_WORKDIR`, `ARGOCD_CMP_CHUNK_SIZE`) at v3.6.3
- `argo-cd` `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3
- GitHub security advisory GHSA-rq7v-q562-vwcq, "Symlinks in a tar archive allow writing files outside the extraction directory", https://github.com/argoproj/argo-cd/security/advisories/GHSA-rq7v-q562-vwcq (read 2026-11-30)

## Key takeaways

- A CMP is a sidecar running `argocd-cmp-server` (copied in from the shared `var-files` volume) plus your tool. The repo server finds it by its socket in `/home/argocd/cmp-server/plugins` and streams it a tarball for every render.
- `plugin.yaml` is a configuration file, not a CRD. Only `metadata.name`, `kind` and `spec.generate.command` are required. The plugin's name is `<name>-<version>` when `version` is set.
- Discovery runs before Helm and Kustomize detection, picks the first matching socket in name order, evaluates rules relative to the application directory, and streams the whole repository for each match attempt. Naming the plugin and omitting discovery rules is cheaper and more predictable.
- The plugin gets the build environment, `KUBE_VERSION`, prefixed `ARGOCD_ENV_` and `PARAM_` variables, and the repository files with modes reset. All of it is tenant-controlled input.
- `provideGitCreds` exposes the repository's HTTPS credentials to the sidecar through the askpass socket (and bearer or forced basic headers directly). SSH keys do not reach the sidecar.
- Plugin commands are bounded by the caller's repo-server deadline minus 100 ms, then `SIGTERM` and `SIGKILL` 5 s later. At v3.6.3 `ARGOCD_EXEC_TIMEOUT` does not apply to them, despite the docs.
- An empty, successful `generate` means "no resources". With automated prune, that deletes the application. Use `pipefail`.
- The manifest cache does not know about plugin versions: hard refresh after changing a plugin.

## Common misconceptions

- **"ConfigManagementPlugin is a CRD I apply to the cluster."** It was, briefly; it was removed in v2.8. Now it is a file inside the sidecar.
- **"Naming a plugin skips its discovery rules."** Not if the plugin has rules: they are still checked and a mismatch is an error.
- **"Discovery only matters for apps that use plugins."** Every Application without an explicit type asks every plugin with rules first, so a broad rule can capture Helm and Kustomize apps.
- **"The plugin runs in the repository's checkout."** It runs in a fresh copy extracted in its own container, with reset file modes, deleted after the request.
- **"Parameter defaults in `plugin.yaml` are passed to the plugin."** They only drive the UI. The plugin must apply its own defaults.
- **"Setting `ARGOCD_EXEC_TIMEOUT` on the sidecar gives plugins more time."** At v3.6.3 the request deadline set by the controller and API server is what counts.
- **"A sidecar is isolated, so a plugin can be trusted with anything."** It is separated from the repo server's filesystem, but it processes tenant input, may receive Git credentials, and its output becomes what Argo CD applies to clusters.

## Self-check questions

1. Where does `argocd-cmp-server` come from if the sidecar image is plain `ubuntu`?
2. A plugin has `metadata.name: tanka` and `spec.version: v2`. What must `plugin.name` be in the Application, and what is the socket file called?
3. Ravi installs a plugin with `discover.find.glob: "**/*.yaml"`. Next day, several Helm Applications render through it. Why, and give two fixes.
4. An Application names a plugin that has `discover.fileName: "tanka.json"`, but the Application's directory has no such file. What happens?
5. List the environment variable an Application author sets with `plugin.env: [{name: TAG, value: v1}]`, and explain why it is not just `TAG`.
6. A plugin's `generate` is `helmfile template | yq ...`. `helmfile` fails on a bad commit. What does Argo CD do if the Application has automated prune?
7. A plugin regularly needs 75 seconds. Which settings let it finish, and which setting does not help at v3.6.3?
8. Why might `provideGitCreds: true` work for one repository and not another?
9. You change `plugin.yaml` in its ConfigMap and nothing changes in the rendered output. Name the two things you must do.

> [!success]- Answers
> 1. The `copyutil` init container copies `/usr/local/bin/argocd` into the `var-files` `emptyDir` and symlinks it as `argocd-cmp-server`. The sidecar mounts that volume at `/var/run/argocd` and uses `/var/run/argocd/argocd-cmp-server` as its entrypoint; the binary picks its role from its file name.
> 2. `tanka-v2`. The socket is `/home/argocd/cmp-server/plugins/tanka-v2.sock` (`PluginConfig.Address`).
> 3. Applications without an explicit type go through `discovery.AppType`, which asks plugins before looking for `Chart.yaml`, and the glob matches any chart's YAML files. Fixes: narrow or remove the rule (and use the plugin by name), or set `helm: {}` on the Helm Applications so their type is explicit.
> 4. `cmpSupports` with `namedPlugin=true` still runs `MatchRepository` because discovery is configured. The glob finds nothing, `isDiscoveryEnabled` is true, so the plugin is rejected and generation fails with `could not find cmp-server plugin with name "..." supporting the given repository`.
> 5. `ARGOCD_ENV_TAG=v1`. The prefix stops Application authors from setting arbitrary variables like `PATH` or tool configuration in the sidecar; the plugin opts in by reading `ARGOCD_ENV_*` names.
> 6. Without `pipefail`, the pipeline's exit status is `yq`'s, likely 0 with empty or partial output. The repo server treats it as a successful render with no (or fewer) resources, the Application goes OutOfSync, and automated prune deletes the missing resources. With `set -o pipefail` the render fails, the error is shown, and nothing is pruned.
> 7. Raise `controller.repo.server.timeout.seconds` and `server.repo.server.timeout.seconds` (default 60) above 75 seconds; the deadline propagates to the sidecar. `ARGOCD_EXEC_TIMEOUT` on the sidecar is not read by `cmpserver/plugin/plugin.go` `runCommand`.
> 8. Only HTTPS credentials are shared through askpass (and headers for bearer or forced basic auth). For SSH credentials, `GIT_SSH_COMMAND` points at a key file in the repo-server container that the sidecar cannot see. It also fails if the askpass socket is not on a volume both containers mount, or the `argocd` binary is not on the sidecar's `PATH`.
> 9. Restart the repo-server pod (the sidecar reads `plugin.yaml` only at startup), then hard refresh the affected Applications so the 24-hour manifest cache does not serve the old output.

## Exercises

1. Read `util/app/discovery/discovery.go` and `reposerver/repository/repository.go` `GetAppSourceType`. Count how many times the repository is tarred and streamed for one cache-missing render of an Application with no explicit type, on an instance with three plugins that all have discovery rules, of which only the last (in name order) matches. Then count again with `plugin.name` set.
2. Write a `generate` script for a fictional tool that reads two parameters, `values-files` (array) and `set` (map). List the exact environment variable names it receives for `values-files: [a.yaml, b.yaml]` and `set: {image.tag: v1}`, using `ApplicationSourcePluginParameters.Environ`.
3. Design a plugin that must fetch a private remote base during rendering. Decide between `provideGitCreds` and a credential mounted into the sidecar, list what each exposes and to whom, and write the volume layout for the askpass socket.
4. Read `cmpserver/plugin/plugin.go` `runCommand` and describe, step by step, what happens to a `generate` command that starts a background child process and then sleeps past the deadline.
5. Predict what the UI shows for a plugin whose `static` announcement and `dynamic` command both announce a parameter called `replicas` with different defaults. Check your answer against `getParametersAnnouncement`.

## What changed in your mental model?

Before: a plugin is a script Argo CD runs in the repository's checkout, chosen by name. After: a plugin is a separate gRPC server in its own container that receives a fresh, mode-reset copy of the repository for every render, picked either by name or by discovery rules that run before any other tool detection. Its inputs (files, `ARGOCD_ENV_`, `PARAM_`) are tenant-controlled, its time budget is the caller's deadline, its output is cached by the repo server without regard to the plugin's version, and an empty output is a valid answer that can delete an application.

## Can you explain this to a teammate?

A teammate wants to add a "universal" plugin with `discover.find.glob: "**/*"` that runs `helmfile` when it finds `helmfile.yaml` and `kustomize build` otherwise, and turn on `provideGitCreds` "so it can fetch anything". In two minutes, explain what discovery order does to every other Application, what the per-render cost becomes, who can now obtain the repository credentials, and what you would do instead.

## Red-team this design

> The platform team runs one Argo CD instance for twelve tenant teams. To support "any tool", they install a plugin sidecar with `discover.find.command: [sh, -c, "ls"]`, `preserveFileMode: true` and `provideGitCreds: true`. Its `generate` is `sh -c "./render.sh $ARGOCD_ENV_ARGS"`, so each team can ship its own `render.sh` in its repository. The sidecar mounts the same `/tmp` volume as the repo server "to save disk", runs as root because some teams' scripts install packages, and uses the image `ubuntu:latest`. Repository credentials are organisation-wide tokens with write access. Automated sync with prune is enabled on all Applications.

What can go wrong?

> [!success]- Discussion
> - **Discovery captures everything.** `ls` prints something in every non-empty directory and exits 0, so every Application without an explicit type, including Helm and Kustomize ones, renders through `render.sh`.
> - **Arbitrary code execution by design.** `preserveFileMode: true` plus `./render.sh` means any tenant who can push to a repository runs code in the sidecar. Unquoted `$ARGOCD_ENV_ARGS` adds shell injection from anyone who can edit an Application.
> - **Credential theft.** With `provideGitCreds`, that code can exchange the askpass nonce for the repository's credentials during the render. With write-capable organisation-wide tokens, one tenant can push to every team's repository, including their deployment repositories, and Argo CD will deploy the result.
> - **Shared `/tmp`.** The repo server keeps every clone under `/tmp`; a sidecar with the same volume can read other tenants' checkouts and tamper with them, which the upstream docs warn against.
> - **Root and `latest`.** Root makes container escapes and package installs easy; `ubuntu:latest` makes the plugin's behaviour change silently on any pull, and the manifest cache will not notice.
> - **Prune amplifies mistakes.** Any `render.sh` that prints nothing on failure deletes that team's application.
> - **Fix:** native tools for Helm and Kustomize; for custom tools, a curated plugin per tool, used by name with no discovery rules, `preserveFileMode: false`, no repository scripts executed, quoted inputs, `pipefail`, its own `/tmp`, non-root user 999, a pinned image digest, and `provideGitCreds` off with read-only, per-repository credentials. Consider rendering in CI or with the source hydrator for teams that need arbitrary tooling.

## Common interview and system-design question

*"How would you let teams use a templating tool that Argo CD does not support natively, on a shared Argo CD instance?"* A strong answer explains the sidecar CMP model (own image, own `/tmp`, Unix socket, `argocd-cmp-server` from the shared volume), chooses explicit plugin names over broad discovery and explains why (discovery precedence and cost), treats `ARGOCD_ENV_`, `PARAM_` and repository files as untrusted input, keeps `preserveFileMode` and `provideGitCreds` off unless audited, uses `pipefail` and thinks about prune, sizes timeouts on the controller and API server, and plans for cache invalidation on plugin upgrades. Strong candidates also offer the alternative of rendering outside Argo CD (CI or the source hydrator) so the cluster only applies reviewed YAML, and explain the trade-off: less runtime trust, more pipeline and an extra commit per change.

## What to build next

Read [[08 - Private Repositories and Credential Templates]] to see where the credentials a plugin might receive come from and how to scope them. Then read [[04 - Threat Model - Repo Server and Manifest Generation]] for the full attack surface of manifest generation, including plugins. On your own cluster, if you have one, install the example plugin by name and use the debugging copy step to see exactly which files and variables it receives.

**Next:** [[08 - Private Repositories and Credential Templates]]
