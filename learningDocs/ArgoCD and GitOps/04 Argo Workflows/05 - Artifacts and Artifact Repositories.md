#argocd #workflows #secrets #troubleshooting

# Artifacts and artifact repositories

> [!abstract] What you will learn
> - What an artifact is, how it differs from a parameter, and the full life of one: upload by the `wait` container, a reference in the node status, download by the next pod's `init` container.
> - The artifact sources and stores (S3 and compatibles, GCS, Azure Blob, OSS, HDFS, Artifactory, HTTP, Git, raw, and v4.0 artifact plugins) and which ones can be inputs, outputs or garbage-collected.
> - How the controller picks a repository (`artifactRepositoryRef`, the namespace's `artifact-repositories` ConfigMap, the controller default), why the choice is frozen into the workflow status, and how output keys are built from `keyFormat`.
> - Archive strategies, `mode`, `optional`, `subPath`, `fromExpression`, `globalName` and key-only artifacts.
> - Artifact garbage collection: strategies, the finalizer, GC pods, and what to do when GC fails.
> - Where repository credentials live, which containers can see them, and what that means for multi-tenant clusters.

## The problem

Asha's pipeline from [[04 - Parameters, Variables and Expressions]] passed a commit SHA and an image name between steps. Real pipelines also pass files: a checked-out source tree, a built website, test reports, a software bill of materials. These can be megabytes or gigabytes, binary, and needed long after the pods are gone. Parameters cannot carry them: a parameter is a string stored inside the Workflow object, and Kubernetes objects have a size limit.

Argo Workflows solves this with **artifacts**: files or directories that a step writes to a path, which Argo uploads to an object store, records by location in the workflow's status, and downloads into the next step's container at a path of its choosing. The object store is the **artifact repository**. Getting artifacts right means choosing the repository, giving pods credentials for it without leaking them to every tenant, laying out keys so that runs do not overwrite each other, and cleaning up afterwards.

## The life of an artifact

```mermaid
sequenceDiagram
    participant C as "Workflow controller"
    participant P1 as "Pod of step build"
    participant S as "Artifact repository (S3)"
    participant P2 as "Pod of step test"
    C->>C: "Resolve repository once, store it in status.artifactRepositoryRef"
    C->>P1: "Create pod with template, archive location and secret volumes"
    P1->>S: "init container downloads input artifacts (for example Git)"
    P1->>P1: "main container writes /out/site"
    P1->>S: "wait container archives and uploads outputs"
    P1->>C: "WorkflowTaskResult with outputs.artifacts (location and key)"
    C->>C: "Store outputs in status.nodes, add tasks.build.outputs.artifacts.site to scope"
    C->>P2: "Create pod with input artifact = resolved location and key"
    P2->>S: "init container downloads, unpacks to the input path"
    Note over C,S: "Later: artifact GC pods delete objects on completion or deletion"
```

The roles inside a pod (`init`, `main`, `wait`) are explained in [[09 - Executors, the Pod Model and Security Context]]. What matters here:

- **Inputs** are downloaded by the `init` container before `main` starts, into a shared volume that is mounted into `main` at the artifact's `path` (`loadArtifact` in `workflow/executor/executor.go`). If the path overlaps a volume you mounted yourself, the artifact is written into that volume instead.
- **Outputs** are collected by the `wait` container after `main` exits (`SaveArtifacts`, `saveArtifact`, `stageArchiveFile`). If the path is on a shared volume, `wait` reads it directly; otherwise it copies it out of the main container's filesystem.
- **References.** The executor reports each saved artifact, including its storage location and key, back to the controller. The controller stores it in `status.nodes[].outputs.artifacts` and makes it available as `steps.<s>.outputs.artifacts.<name>` or `tasks.<t>.outputs.artifacts.<name>` (`addNodeOutputsToLocalScope` in `operator.go`). A later step's `from:` resolves to that object, so the next pod knows exactly which key to download.
- **Credentials** are Kubernetes Secrets referenced by the artifact location. The controller mounts them as read-only volumes under `/argo/secret/<secret-name>/` into the `init` and `wait` containers only, not into `main` (except for data templates) (`createSecretVolumesAndMounts` and the loop after it in `workflow/controller/workflowpod.go`). The drivers read them from there (`GetSecret` in `executor.go`). Because they are pod volumes, the Secrets must exist in the workflow's namespace.

> [!info] v4.1: init-less pod layout (Beta)
> With `initlessPod.enabled: true` in the controller ConfigMap, a `supervisor` container takes over input download and output upload and there is no `init` container (`docs/new-features.md`). The secret volumes are mounted into `supervisor` in that layout (same loop in `workflowpod.go`). It is Beta and off by default; [[09 - Executors, the Pod Model and Security Context]] covers it.

## The Artifact type

An artifact in a template is the `Artifact` type in `pkg/apis/workflow/v1alpha1/workflow_types.go`:

| Field | Meaning |
|---|---|
| `name` | Unique within the template's inputs or outputs; pattern `^[-a-zA-Z0-9_{}.]+$` |
| `path` | Where the file or directory is in the container: written by `main` for outputs, placed by `init` for inputs |
| `mode`, `recurseMode` | File mode (0 to 0777) applied after download, optionally recursively |
| `from`, `fromExpression` | On arguments: take another step's artifact, by reference or by expr expression |
| location (inline) | Exactly one of `s3`, `gcs`, `azure`, `oss`, `hdfs`, `artifactory`, `http`, `git`, `raw`, `plugin` (`ArtifactLocation`) |
| `archive` | `tar` (default, with optional `compressionLevel`), `zip`, or `none` |
| `optional` | Missing is not an error |
| `subPath` | Use a sub-key of the referenced artifact |
| `globalName` | Also publish as `workflow.outputs.artifacts.<globalName>` |
| `artifactGC` | Per-artifact garbage collection strategy, service account and pod metadata |
| `deleted` | Set by the controller after GC deleted it |

### Where artifacts can come from and go to

From `docs/configure-artifact-repository.md` at v4.1.7:

| Store | Inputs | Outputs | Garbage collection |
|---|---|---|---|
| S3 (and S3-compatible: MinIO, GCS interoperability, OSS) | Yes | Yes | Yes |
| GCS (native API) | Yes | Yes | Yes |
| Azure Blob | Yes | Yes | Yes |
| OSS (Alibaba Cloud) | Yes | Yes | Yes |
| HDFS | Yes | Yes | No |
| Artifactory | Yes | Yes | No |
| HTTP | Yes | Yes | No |
| Plugin | Yes | Yes | Possible |
| Git | Yes | No | No |
| Raw (inline text in the spec) | Yes | No | No |

- **Git** input fields: `repo`, `revision`, `depth`, `fetch`, `branch`, `singleBranch`, `disableSubmodules`, `usernameSecret`, `passwordSecret`, `sshPrivateKeySecret`, `insecureIgnoreHostKey`, `insecureSkipTLS` (`GitArtifact`).
- **HTTP** fields: `url`, `headers`, `auth`, and since v4.1 `saveStreamViaFile`, which buffers a streamed upload to a temporary file so that 307 and 308 redirects (for example WebHDFS) still work (`docs/new-features.md`).
- **Raw**: `raw.data` is written as the file; handy for small config files without a ConfigMap.
- **S3** bucket fields: `endpoint`, `bucket`, `region`, `insecure`, `accessKeySecret`, `secretKeySecret`, `sessionTokenSecret`, `roleARN`, `useSDKCreds` (use the AWS SDK credential chain, for IRSA or EC2 roles), `createBucketIfNotPresent`, `encryptionOptions`, `caSecret`, and since v4.1 `addressingStyle` (`""` auto-detect, `path` or `virtual-hosted`). TLS is on unless `insecure: true` (`newDriver` in `workflow/artifacts/artifacts.go`).
- **S3 upload tuning (v4.1).** The executor uploads with 4 threads by default; `ARTIFACT_S3_UPLOAD_THREADS` and `ARTIFACT_S3_UPLOAD_PART_SIZE_MIB` change that (`docs/environment-variables.md`).

### Artifact plugins (v4.0 and later)

An artifact plugin is a container image that implements Argo's artifact driver interface over gRPC, the remote-procedure-call protocol, on a Unix socket (`docs/artifact-plugin.md`, `pkg/apiclient/artifact/artifact.proto`). The administrator registers it under `artifactDrivers` in the workflow controller ConfigMap, adds it as a sidecar to the Argo Server so the UI can read artifacts, and workflows use `plugin: {name, configuration, key}`. In workflow pods plugins run beside the executor; since v4.1 a plugin can also advertise streaming uploads (`SaveStream`). Plugins are not supported on Windows. Because `configuration` is a free-form string in the workflow spec, putting credentials in it puts them in the Workflow object; prefer a plugin that reads its own Secret.

## Choosing the repository

Most artifacts do not name a bucket. They rely on a repository configured elsewhere, and the controller decides which one when it first reconciles the workflow (`Resolve` in `workflow/artifactrepositories/artifactrepositories.go`, called from `operate` in `operator.go`).

```mermaid
flowchart TD
    A["Workflow first reconciled"] --> B{"spec.artifactRepositoryRef set?"}
    B -->|"yes"| C["ConfigMap ref.configMap (default artifact-repositories) in the workflow namespace"]
    C -->|"not found or key missing"| D["Same ConfigMap name in the controller's namespace"]
    D -->|"not found"| X["Workflow Error: failed to find any artifact repository"]
    B -->|"no"| E["ConfigMap artifact-repositories in the workflow namespace"]
    E -->|"not found or key missing"| F["artifactRepository in the workflow-controller ConfigMap"]
    C --> K["Key: ref.key, else the annotation workflows.argoproj.io/default-artifact-repository"]
    D --> K
    E --> K
    K --> S["Copy the whole repository config into status.artifactRepositoryRef"]
    F --> S
```

Details from the code:

- The ConfigMap key is `ref.key`, or else the value of the annotation `workflows.argoproj.io/default-artifact-repository` on the ConfigMap (`get` in `artifactrepositories.go`). A missing ConfigMap or a missing key moves on to the next candidate; any other error fails the workflow.
- With an explicit ref, the fallback is the same ConfigMap name in the **controller's** namespace (the controller passes its own namespace to `artifactrepositories.New` in `workflow/controller/config.go`). The Argo Server passes its managed namespace instead (`server/apiserver/argoserver.go`). The docs describe this second location as "the managed namespace"; in a namespaced install the two are usually the same.
- The resolved repository, including its full configuration, is written to `status.artifactRepositoryRef` and never re-resolved. Changing the ConfigMap later does not affect running workflows, which is what you want for reproducibility; it also means a fixed bucket name or endpoint in a long-running workflow cannot be corrected without resubmitting.
- If nothing is configured at all, the empty default still "resolves", and an artifact that needs it fails when the executor tries to build its key, with "artifact storage is not configured; see the docs for setup instructions: …" (`ArtifactLocation.Get` in `workflow_types.go`).

### Keys and `keyFormat`

An output artifact with no explicit key is stored under the repository's key format plus a file name (`saveArtifactFromFile` in `executor.go`):

- The key prefix is the repository's `keyFormat`, or `{{workflow.name}}/{{pod.name}}` if it is empty (`DefaultArchivePattern` in `pkg/apis/workflow/v1alpha1/artifact_repository_types.go`). For S3 the deprecated `keyPrefix` is joined in front of the default.
- The controller copies the repository into the template as `archiveLocation` (`addArchiveLocation` in `workflowpod.go`) and substitutes global variables, input parameters and `pod.name` into the whole pod spec, including that key (`substitutePodParams`). So `keyFormat` may use `{{workflow.uid}}`, `{{workflow.creationTimestamp.Y}}`, `{{workflow.namespace}}` and so on.
- The file name is `<artifact name>.tgz` for the default tar strategy, `<artifact name>.zip` for zip, and the base name of `path` for `archive: none` (`stageArchiveFile`).

An artifact with an explicit key but no bucket or credentials (`s3: {key: reports/latest.xml}`) is a **key-only artifact**: the bucket and credentials come from the resolved repository (`docs/key-only-artifacts.md`). This keeps workflows portable across clusters and keeps secrets out of templates. Since v3.0 the location is then no longer copied into `status.nodes`, so tools that read node status must combine the key with `status.artifactRepositoryRef`.

> [!warning] Explicit keys are shared by every run
> An explicit `key: site.tgz` is the same object for every workflow that uses it. Two concurrent runs overwrite each other, and one run's garbage collection deletes the other's output. The docs recommend parameterising explicit keys with `{{workflow.uid}}` or `{{workflow.name}}` (`docs/walk-through/artifacts.md`).

## Archive, mode, optional and subPath

**Archive.** Outputs are tarred and gzipped with default compression unless `archive` says otherwise (`stageArchiveFile`): `tar: {compressionLevel: 0}` stores without compression, `zip: {}` zips, and `none: {}` uploads the file or directory as is. With `none`, a directory becomes a set of objects under a common prefix, which is what lets a consumer use `subPath`. On download, an input with no explicit strategy is auto-detected: a tarball is unpacked, anything else is used as is; zip is never auto-detected (`unarchiveArtifact`). When an input comes from another step with `from`, it carries the producer's archive setting, because `ProcessArgs` copies the whole resolved artifact and only keeps the consumer's `path`, `mode` and `recurseMode` (`workflow/common/util.go`).

**Mode.** `mode: 0755` makes a downloaded binary executable. The API server stores it in decimal, so `kubectl get` shows `mode: 493`, which is the same value (`docs/walk-through/artifacts.md`).

**Optional.** On an output, a missing path logs "Ignoring optional artifact which does not exist in path" and the artifact is simply not reported (`saveArtifact`). On an input, a missing location logs "Ignoring optional artifact which was not supplied" and a not-found download logs "Skipping optional input artifact that was not found" (`loadArtifact`). Without `optional`, the first case fails with "required artifact '<name>' not supplied". When a consumer's argument references an optional output that was never produced, the argument must also be `optional: true`; a DAG then logs "Optional artifact was not found; it won't be available as an input" and drops it (`resolveDependencyReferences` in `dag.go`, the same rule in `resolveReferences` in `steps.go`), and the consuming template's input must be optional too, or `ProcessArgs` fails with "inputs.artifacts.<name> was not supplied".

**subPath.** `subPath` on an argument appends a path to the referenced artifact's key (`resolveArtifact` in `workflow/controller/scope.go`, `examples/artifact-passing-subpath.yaml`). It only makes sense for an artifact stored with `archive: none`, because a `.tgz` object has no sub-keys. `subPath` may contain variables, and since v4.0.7 an absent output referenced in it fails like any other ([[04 - Parameters, Variables and Expressions]]).

**fromExpression and globalName.** `fromExpression` picks an artifact with an expr expression, typically in a steps or DAG template's outputs to return whichever branch ran (`docs/conditional-artifacts-parameters.md`). `globalName` publishes an output as `workflow.outputs.artifacts.<name>` and in `status.outputs.artifacts`; a later step with the same global name overwrites it (`addArtifactToGlobalScope` in `operator.go`).

**Logs as artifacts.** With `archiveLogs: true` on the repository, on the workflow (`spec.archiveLogs`) or on a template's `archiveLocation`, the `wait` container uploads each main container's log as an artifact named `<container>-logs` (`SaveLogs`, `saveContainerLogs`). The precedence is "controller(on) > template > workflow > controller(off)" (`IsArchiveLogs` in `workflowpod.go`): if the repository turns it on, nothing can turn it off.

## Artifact garbage collection

Objects in the repository outlive the workflow unless something deletes them. Artifact garbage collection (GC) does that, configured on the workflow (`spec.artifactGC`) and overridable per output artifact (`artifactGC`) (`docs/walk-through/artifacts.md`):

| Strategy | When objects are deleted |
|---|---|
| `OnWorkflowCompletion` | When the workflow completes (or is deleted first) |
| `OnWorkflowDeletion` | When the Workflow object is deleted |
| `Never` | Never |
| unset | Treated as `Never` (`GetArtifactGCStrategy` in `workflow_types.go`) |

How it works, from `workflow/controller/artifact_gc.go`:

1. If any output artifact in the workflow's templates, or in templates stored from referenced WorkflowTemplates, resolves to a strategy other than `Never`, the controller adds the finalizer `workflows.argoproj.io/artifact-gc` (`addArtifactGCFinalizer`, `HasArtifactGC`). A finalizer is a marker that stops Kubernetes from removing an object until a controller clears it.
2. When a strategy becomes due, the controller creates `WorkflowArtifactGCTask` objects listing the artifacts and pods named `<workflow>-artgc-…` that delete them (`processArtifactGCStrategy`, `createArtifactGCPod`). The GC pods mount the same repository Secrets, and run as `artifactGC.serviceAccountName` with `artifactGC.podMetadata` (for example an IAM role annotation) if set; a workflow-level `artifactGC.podSpecPatch` patches the pod.
3. The GC pod's service account needs `list` and `watch` on `workflowartifactgctasks` and `patch` on `workflowartifactgctasks/status` (the `artifactgc` Role in the docs). The bucket credentials need delete permission.
4. When every GC-eligible artifact is marked `deleted`, the finalizer is removed (`processArtifactGCCompletion`, `allArtifactsDeleted`).

If deletion fails, the workflow gets the condition `ArtifactGCError` and a Warning event `ArtifactGCFailed` (`addArtGCCondition`, `addArtGCEvent`). If the controller cannot even start GC (for example an admission webhook rejects the GC pod), it retries until the workflow has been complete or deleted for longer than `ARGO_ARTIFACT_GC_RETRY_WINDOW` (default `60m`), then abandons the strategy. A Workflow stuck in deletion because of the finalizer can be released with `argo delete --force`, by removing the finalizer with `kubectl patch`, or in advance with `spec.artifactGC.forceFinalizerRemoval: true`. `ARGO_ARTIFACT_GC_ENABLED=false` on the controller disables GC globally; workflows that already have the finalizer then block deletion until it is re-enabled or the finalizer is removed (`docs/environment-variables.md`).

## Example

Asha's static site pipeline: check out the site from Git, build it, test it, publish the assets and keep the software bill of materials (SBOM, a list of every component in the build) forever. Ravi has configured an S3 repository for the `ci` namespace.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: artifact-repositories
  namespace: ci
  annotations:
    workflows.argoproj.io/default-artifact-repository: ci-s3
data:
  ci-s3: |
    s3:
      endpoint: s3.example.com
      bucket: ci-artifacts
      keyFormat: "ci/{{workflow.creationTimestamp.Y}}/{{workflow.name}}/{{pod.name}}"
      accessKeySecret:
        name: ci-s3-credentials
        key: accessKey
      secretKeySecret:
        name: ci-s3-credentials
        key: secretKey
---
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: build-site-
  namespace: ci
spec:
  entrypoint: main
  artifactRepositoryRef:
    configMap: artifact-repositories
    key: ci-s3
  artifactGC:
    strategy: OnWorkflowDeletion
    serviceAccountName: artifact-gc
  arguments:
    parameters:
      - name: revision
        value: main
  templates:
    - name: main
      dag:
        tasks:
          - name: build
            template: build
            arguments:
              parameters:
                - name: revision
                  value: "{{workflow.parameters.revision}}"
          - name: test
            depends: build
            template: test
            arguments:
              artifacts:
                - name: site
                  from: "{{tasks.build.outputs.artifacts.site}}"
          - name: publish
            depends: test
            template: publish
            arguments:
              artifacts:
                - name: assets
                  from: "{{tasks.build.outputs.artifacts.site}}"
                  subPath: assets
                - name: junit
                  from: "{{tasks.test.outputs.artifacts.junit}}"
                  optional: true

    - name: build
      inputs:
        parameters:
          - name: revision
        artifacts:
          - name: source
            path: /src
            git:
              repo: https://git.example.com/shop/site.git
              revision: "{{inputs.parameters.revision}}"
              depth: 1
              usernameSecret:
                name: git-credentials
                key: username
              passwordSecret:
                name: git-credentials
                key: token
      container:
        image: alpine:3.20
        command: [sh, -c]
        args:
          - |
            mkdir -p /out/site/assets
            cp -r /src/public/. /out/site/
            echo 'console.log("app")' > /out/site/assets/app.js
            echo '{"spdxVersion": "SPDX-2.3"}' > /out/sbom.spdx.json
      outputs:
        artifacts:
          - name: site
            path: /out/site
            archive:
              none: {}
          - name: sbom
            path: /out/sbom.spdx.json
            globalName: sbom
            archive:
              none: {}
            artifactGC:
              strategy: Never

    - name: test
      inputs:
        artifacts:
          - name: site
            path: /site
      container:
        image: alpine:3.20
        command: [sh, -c]
        args: ["test -f /site/index.html && mkdir -p /out && echo '<testsuite/>' > /out/junit.xml"]
      outputs:
        artifacts:
          - name: junit
            path: /out/junit.xml
            optional: true

    - name: publish
      inputs:
        artifacts:
          - name: assets
            path: /assets
          - name: junit
            path: /reports/junit.xml
            optional: true
          - name: publish-config
            path: /etc/publish/config.yaml
            raw:
              data: |
                target: https://cdn.example.com/shop/
                cacheSeconds: 300
      container:
        image: alpine:3.20
        command: [sh, -c]
        args: ["ls -R /assets; cat /etc/publish/config.yaml; ls /reports || true"]
```

What happens:

1. On first reconcile the controller resolves `artifact-repositories`/`ci-s3` in `ci` and copies it into `status.artifactRepositoryRef`.
2. Because `site` and `junit` fall under the workflow-level `OnWorkflowDeletion` strategy, the workflow gets the `workflows.argoproj.io/artifact-gc` finalizer. `sbom` overrides it with `Never`.
3. The `build` pod's `init` container clones `main` at depth 1 into `/src`, using the `git-credentials` Secret mounted under `/argo/secret/git-credentials/`. `main` writes `/out/site` and the SBOM. `wait` uploads `site` unarchived as the objects under `ci/2026/<workflow name>/<pod name>/site/` and the SBOM as `…/sbom.spdx.json`, and publishes `workflow.outputs.artifacts.sbom`.
4. `test` downloads the whole `site` prefix into `/site`. If the test command fails before writing `junit.xml`, the step fails anyway because the command exits non-zero; if it succeeds without the file, the optional output is skipped.
5. `publish` downloads only `site/assets` (the `subPath`) into `/assets`, the JUnit report if one exists, and the inline `raw` config. No credentials reach the `main` container of any step.
6. When Ravi deletes the workflow, a `…-artgc-…` pod running as `artifact-gc` deletes the `site` and `junit` objects; the SBOM stays. The finalizer is then removed.

> [!info] Built from
> `docs/walk-through/artifacts.md`, `docs/configure-artifact-repository.md`, `docs/artifact-repository-ref.md`, `docs/key-only-artifacts.md`, `docs/walk-through/hardwired-artifacts.md` and `examples/artifact-passing-subpath.yaml` in `argo-workflows` at v4.1.7, with key construction, archive and optional behaviour checked against `workflow/executor/executor.go` and repository resolution against `workflow/artifactrepositories/artifactrepositories.go`. The Workflow was validated against the v4.1.7 full CRDs.

> [!danger] The repository credentials are a namespace-wide key to the bucket
> Every workflow in `ci` that uses the repository gets pods with `ci-s3-credentials` mounted, and can set any explicit key under that bucket. The docs say plainly that Argo "explicitly allows path traversal where a key containing "../" may allow users to traverse up the "directory structure"" (`docs/configure-artifact-repository.md`). So the effective permission of anyone who can submit a workflow in `ci` is whatever those credentials allow: reading other runs' artifacts, overwriting them, and deleting them if GC permissions are granted. Scope credentials per namespace (one bucket or one prefix-restricted IAM policy per tenant), prefer workload identity (`useSDKCreds` with IRSA, Azure workload identity, GCP workload identity) over static keys, and never point two tenants at the same credentials. [[07 - Threat Model - Argo Workflows]] develops this.

## Under the hood

In the order the code runs, all paths in `argo-workflows` at v4.1.7:

1. **Resolve the repository.** `operate` (`operator.go`) calls `artifactRepositories.Resolve` if `status.artifactRepositoryRef` is empty, stores the result, and on every reconcile calls `Get`, which returns the stored configuration without reading the ConfigMap again. A failure marks the workflow Error: "failed to resolve artifact repository: …".
2. **Validate.** `validateInputs` (`workflow/validate/validate.go`) checks artifact names, rejects `from` on template inputs ("from not valid in inputs") and a `path` on non-leaf templates, and validates Git and HDFS locations (`validateArtifactLocation`). `validateArgumentsValues` rejects an argument artifact with neither `from`, a location nor a key, and one with both `from` and `fromExpression`.
3. **Resolve references.** When a step or task is about to run, `resolveReferences` (`steps.go`) or `resolveDependencyReferences` (`dag.go`) calls `wfScope.resolveArtifact` (`scope.go`) for each argument with `from` or `fromExpression`. It looks the reference up in the scope (the producer's reported `wfv1.Artifact`), applies `subPath` with `AppendToKey`, and drops optional arguments that cannot be resolved.
4. **Bind inputs.** `common.ProcessArgs` (`workflow/common/util.go`) checks that every non-optional input without its own location is supplied ("inputs.artifacts.<name> was not supplied", "missing location information") and replaces the input with the resolved argument, keeping the input's `path`, `mode` and `recurseMode`.
5. **Build the pod.** `podBuilder.addArchiveLocation` (`workflowpod.go`) sets `archiveLocation` to the repository if any artifact lacks a location or logs are archived; `createSecretVolumesAndMounts` turns every referenced Secret (archive location, inputs, outputs, data source) into a secret volume mounted under `/argo/secret` in `init` and `wait` (or `supervisor`); `substitutePodParams` resolves `{{...}}` in the whole pod including the archive key; `populateAllPluginArtifactTimeouts` fills plugin connection timeouts from `artifactDrivers`.
6. **Download.** In the pod, `loadArtifacts` and `loadArtifact` (`executor.go`) skip optional unsupplied inputs, clean the path (rejecting `..` traversal out of a safe directory, `Artifact.CleanPath`), pick a driver with `artifacts.NewDriver` (`workflow/artifacts/artifacts.go`), download to `<path>.tmp`, unpack with `unarchiveArtifact`, and apply `mode`.
7. **Upload.** After `main` exits, `SaveArtifacts` calls `saveArtifact` for each output: `stageArchiveFile` tars, zips or stages as is, `saveArtifactFromFile` builds the key from `archiveLocation` when the artifact has none, and the driver's `Save` uploads it. Errors from several artifacts are aggregated into one error. `SaveLogs` uploads logs when archiving is on.
8. **Report and record.** The executor reports outputs in a WorkflowTaskResult; the controller copies them into the node, into the parent scope (`addNodeOutputsToLocalScope`) and into `status.outputs.artifacts` for `globalName` (`addArtifactToGlobalScope`).
9. **Collect garbage.** `addArtifactGCFinalizer` and `garbageCollectArtifacts` (`artifact_gc.go`) add the finalizer, start GC pods per strategy when `artifactGCStrategiesReady` says so, process the results of `WorkflowArtifactGCTask`s, record failures, and remove the finalizer.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Step fails: "artifact storage is not configured; see the docs for setup instructions: …" | No repository anywhere and the artifact has no location of its own | Configure a repository (namespace ConfigMap or controller default) or give the artifact a full location |
| Workflow Error: "failed to resolve artifact repository: failed to find any artifact repository …" | `artifactRepositoryRef` names a ConfigMap or key that exists in neither the workflow's nor the controller's namespace | Create it, fix the key, or add the default annotation |
| Step fails before `main` starts; `init` log shows a Secret error, or the pod is stuck with a volume mount error | Repository Secret missing in the workflow's namespace (it is mounted as a volume there) | Create the Secret in every namespace that uses the repository, or use workload identity |
| "required artifact '<name>' not supplied" | Input with no location, no argument, not optional | Pass it with `from`, give it a location, or make it optional |
| "inputs.artifacts.<name> was not supplied" | Argument dropped because its optional reference did not resolve, but the template input is not optional | Make the template input `optional: true` too |
| Output step fails after `main` exited 0 | Output path missing and not optional, or upload error | Write the path on every code path, mark it optional, check the `wait` log |
| Next step sees a `.tgz` file instead of a directory, or a directory instead of a file | Archive strategy mismatch for an input with an explicit location and no `archive` | Set `archive` explicitly on both sides; remember zip is never auto-detected |
| `subPath` finds nothing | Producer used the default tar archive, so there are no sub-keys | Use `archive: none` on the producer |
| Concurrent runs overwrite or delete each other's artifacts | Explicit fixed keys | Put `{{workflow.uid}}` or `{{workflow.name}}` in explicit keys, or use repository-derived keys |
| `init` container OOMKilled on a large artifact | Download and unpack in a small default container | `podSpecPatch` to raise the `init` container's resources (`docs/walk-through/artifacts.md`) |
| Workflow stuck deleting | Finalizer `workflows.argoproj.io/artifact-gc` with GC failing | Read the `<wf>-artgc-*` pod logs and the `ArtifactGCError` condition; fix RBAC or credentials; `argo delete --force` or `forceFinalizerRemoval: true` |
| Artifacts never deleted | No strategy set (unset means `Never`), or `ARGO_ARTIFACT_GC_ENABLED=false` | Set `spec.artifactGC.strategy`; check the controller environment |
| Artifacts for a directory key with `archive: none` cannot be deleted | Explicit directory key without a trailing `/` (documented) | End explicit directory keys with `/` when not archiving; do not end `.tgz` keys with `/` |
| S3-compatible store rejects requests, log browsing fails | Provider supports only virtual-hosted addressing | `addressingStyle: virtual-hosted` (v4.1) |
| Changed the repository ConfigMap, running workflow still uses the old bucket | Repository is frozen into `status.artifactRepositoryRef` | Expected; resubmit |

## Debugging

- `argo get -n ci <workflow> -o yaml`: `status.artifactRepositoryRef` (which repository was chosen and its configuration), `status.nodes[].outputs.artifacts` (names and keys; for key-only artifacts the location is in the repository ref), `status.outputs.artifacts` for global ones, `status.artifactGCStatus` and `status.conditions` for `ArtifactGCError`.
- `argo cp <workflow> ./out -n ci` downloads output artifacts through the Argo Server; `--artifact-name`, `--template-name`, `--node-id` and `--path` narrow and lay them out (`docs/cli/argo_cp.md`).
- `kubectl logs <pod> -c init` shows "Start loading input artifacts...", "Downloading artifact", "Successfully download file", "Ignoring optional artifact which was not supplied" and driver errors (`executor.go`).
- `kubectl logs <pod> -c wait` shows "Saving output artifacts", "Staging artifact", "Staging from mirrored volume mount" or "Copying from container base image layer", "Successfully saved file", "The file is empty. It may not be uploaded successfully depending on the artifact driver", and "No output artifacts".
- `kubectl get pod <pod> -o yaml` shows the secret volumes under `/argo/secret` and, in the template environment, the resolved `archiveLocation`.
- For GC: `kubectl get workflowartifactgctasks -n ci`, `kubectl logs -n ci <workflow>-artgc-…` for each GC pod, and events with reason `ArtifactGCFailed` on the Workflow (`kubectl describe workflow -n ci <workflow>`).

## When to use artifacts

| Need | Use | Why |
|---|---|---|
| A few kB of text between steps | Output parameter ([[04 - Parameters, Variables and Expressions]]) | No object store round trip |
| Files or directories between steps | Output artifact plus `from` | Stored outside the Workflow object, any size |
| Source code at the start of a run | Git input artifact | Cloned by `init`, credentials stay out of `main` |
| A small fixed file | `raw` input artifact | No ConfigMap or bucket needed |
| The same bucket for all workflows of a team | `artifact-repositories` ConfigMap in the namespace plus key-only artifacts | Credentials and bucket out of the templates |
| One platform default | `artifactRepository` in the controller ConfigMap | Works for namespaces without their own ConfigMap; but every namespace then needs the same Secret |
| Huge data or data reused across many runs | A PersistentVolumeClaim, or the store directly from your code | Avoids repeated tar, upload and download through the executor |
| Temporary intermediates | `artifactGC: OnWorkflowCompletion` | Deleted as soon as the run ends |
| Results you must keep | `artifactGC: Never` on that artifact, plus bucket lifecycle rules | GC skips them; lifecycle rules handle the rest |
| A store Argo does not support | Artifact plugin (v4.0+) | gRPC driver in a container, registered by the administrator |

## Sources

- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` at v4.1.7: `Artifact`, `Artifact.CleanPath`, `ArtifactLocation`, `ArtifactGC`, `WorkflowLevelArtifactGC`, `ArtifactGCStrategy` constants, `Workflow.GetArtifactGCStrategy`, `ArtifactRepositoryRefStatus`, `GitArtifact`, `HTTPArtifact`, `RawArtifact`, `S3Bucket`, `ArchiveStrategy`, `TarStrategy`, `ConditionTypeArtifactGCError`
- `argo-workflows` `pkg/apis/workflow/v1alpha1/artifact_repository_types.go` at v4.1.7: `DefaultArchivePattern`, `ArtifactRepository`, `IsArchiveLogs`, `ToArtifactLocation`, `KeyFormat`
- `argo-workflows` `workflow/artifactrepositories/artifactrepositories.go` at v4.1.7: `New`, `Resolve`, `Get`, `get`
- `argo-workflows` `workflow/controller/config.go` and `server/apiserver/argoserver.go` at v4.1.7: `artifactrepositories.New` calls
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `operate` (repository resolution), `addNodeOutputsToLocalScope`, `addArtifactToGlobalScope`
- `argo-workflows` `workflow/controller/workflowpod.go` at v4.1.7: `addArchiveLocation`, `IsArchiveLogs`, `createSecretVolumesAndMounts`, `secretVolumesAndMountsFromMap`, `substitutePodParams`, `populateAllPluginArtifactTimeouts`
- `argo-workflows` `workflow/controller/scope.go`, `steps.go`, `dag.go` at v4.1.7: `resolveArtifact`, `resolveReferences`, `resolveDependencyReferences`
- `argo-workflows` `workflow/controller/artifact_gc.go` at v4.1.7: `addArtifactGCFinalizer`, `garbageCollectArtifacts`, `HasArtifactGC`, `artifactGCStrategiesReady`, `processArtifactGCStrategy`, `createArtifactGCPod`, `processArtifactGCCompletion`, `allArtifactsDeleted`, `addArtGCCondition`, `addArtGCEvent`
- `argo-workflows` `workflow/common/util.go` and `common.go` at v4.1.7: `ProcessArgs`, `SecretVolMountPath`, `FinalizerArtifactGC`
- `argo-workflows` `workflow/validate/validate.go` at v4.1.7: `validateInputs`, `validateArtifactLocation`, `validateArgumentsValues`
- `argo-workflows` `workflow/executor/executor.go` at v4.1.7: `loadArtifacts`, `loadArtifact`, `unarchiveArtifact`, `SaveArtifacts`, `saveArtifact`, `saveArtifactFromFile`, `stageArchiveFile`, `SaveLogs`, `saveContainerLogs`, `GetSecret`
- `argo-workflows` `workflow/artifacts/artifacts.go` and `workflow/artifacts/common/common.go` at v4.1.7: `NewDriver`, `newDriver`, `ArtifactDriver`
- `argo-workflows` `docs/walk-through/artifacts.md`, `docs/walk-through/hardwired-artifacts.md`, `docs/configure-artifact-repository.md`, `docs/artifact-repository-ref.md`, `docs/key-only-artifacts.md`, `docs/artifact-plugin.md`, `docs/conditional-artifacts-parameters.md`, `docs/environment-variables.md`, `docs/new-features.md`, `docs/cli/argo_cp.md` at v4.1.7
- `argo-workflows` `examples/artifact-passing-subpath.yaml` at v4.1.7

## Key takeaways

- Artifacts are files in an object store, referenced by location in the workflow status; parameters are strings inside the Workflow object. Use artifacts for anything large or binary.
- `init` downloads inputs, `wait` uploads outputs; repository Secrets are mounted only into those containers, from the workflow's namespace.
- The repository is chosen once per workflow (explicit ref, then the namespace's `artifact-repositories` ConfigMap, then the controller default) and frozen into `status.artifactRepositoryRef`.
- Derived keys are `keyFormat` (default `{{workflow.name}}/{{pod.name}}`) plus `<name>.tgz`, `<name>.zip` or the file name; explicit keys are shared by every run unless you parameterise them.
- Outputs are tar-gzipped by default; `archive: none` is required for `subPath`. Optional artifacts must be optional on the output, the argument and the input.
- Artifact GC is off unless a strategy is set; it works through a finalizer and GC pods, and needs its own RBAC and delete permission.
- Repository credentials grant every submitter in the namespace their full scope, and key traversal is allowed by design: one set of credentials per tenant.

## Common misconceptions

- **"Artifacts are copied between pods directly."** They always go through the repository (or a plugin); the controller only passes the location.
- **"Updating the artifact-repositories ConfigMap fixes running workflows."** The configuration is copied into each workflow's status at first reconcile.
- **"The main container can read the S3 credentials."** It cannot by default; they are mounted into `init` and `wait` only (data templates are the exception).
- **"Artifacts are deleted when the workflow is deleted."** Only with an `artifactGC` strategy; unset means `Never`.
- **"A key is scoped to my workflow."** A derived key includes the workflow and pod name; an explicit key is global to the bucket, and `../` is allowed.
- **"optional on the output is enough."** The consumer's argument and input must be optional too.

## Self-check questions

1. A workflow has no `artifactRepositoryRef`. Its namespace has a ConfigMap `artifact-repositories` with no default annotation and no matching key. Which repository is used?
2. What is the full key of an output artifact `report` with the default archive strategy, in a repository with `keyFormat: "ci/{{workflow.name}}"`?
3. Why can a consumer not use `subPath` on an artifact produced with the default settings?
4. Which containers of a workflow pod can read the repository Secret, and why does the Secret have to exist in the workflow's namespace?
5. A Workflow will not delete and has the finalizer `workflows.argoproj.io/artifact-gc`. Name three places to look and two ways to release it.
6. Ravi sets `archiveLogs: true` in the controller's repository config. Asha sets `spec.archiveLogs: false` in her workflow. Are her logs archived?
7. Mallory can submit workflows in the `ci` namespace but should not read other teams' build outputs in the same bucket. What prevents her today, and what would?

> [!success]- Answers
> 1. `get` reads the ConfigMap but finds no key, which counts like "not found", so `Resolve` moves on to the default `artifactRepository` from the workflow-controller ConfigMap.
> 2. `ci/<workflow name>/report.tgz`: `saveArtifactFromFile` joins the substituted archive key with the staged file name, which is `<name>.tgz` for the tar strategy.
> 3. With the default tar strategy the artifact is a single `.tgz` object, so there are no sub-keys for `AppendToKey` to point at. The producer must use `archive: none`.
> 4. `init` and `wait` (or `supervisor` in the init-less layout), plus `main` for data templates. They are mounted as pod volumes, and a pod can only mount Secrets from its own namespace.
> 5. Look at the `ArtifactGCError` condition in `status.conditions`, Warning events `ArtifactGCFailed`, and the logs of the `<workflow>-artgc-*` pods (and the `WorkflowArtifactGCTask` objects). Release it with `argo delete --force`, by removing the finalizer with `kubectl patch`, or in advance with `spec.artifactGC.forceFinalizerRemoval: true`.
> 6. Yes. `IsArchiveLogs` checks the repository first, and if it is on nothing else is consulted: "controller(on) > template > workflow > controller(off)".
> 7. Nothing in Argo: any workflow with the shared credentials can name any key, including with `../`. Separate credentials per team, scoped by IAM policy to that team's bucket or prefix, ideally through workload identity bound to the team's service account, would.

## Exercises

1. Read `stageArchiveFile` in `workflow/executor/executor.go` and draw the decision tree for an output artifact: shared volume or base image, tar, zip or none, file or directory. Mark where the file name used in the key is chosen.
2. Predict `status.artifactRepositoryRef` for a workflow in namespace `team-a` with `artifactRepositoryRef: {key: big-bucket}`, when `team-a` has an `artifact-repositories` ConfigMap without that key and the controller's namespace has one with it. Verify against `Resolve`.
3. Design a repository layout for three teams sharing one S3 account: ConfigMaps, Secrets or workload identity, IAM policies, `keyFormat`, GC strategy and bucket lifecycle rules. Explain how a member of one team is prevented from reading another team's artifacts.
4. Rewrite the example so that the SBOM is stored under an explicit key that is unique per run and survives workflow deletion, and the site is deleted on completion. Which fields change?
5. Read `docs/artifact-plugin.md` and sketch the gRPC methods a plugin for an internal storage service would implement, and where its credentials should come from.

## What changed in your mental model?

Before: artifacts are files that Argo moves from one step to the next. After: an artifact is an object in a store that a pod's helper containers upload and download, with the controller passing only its location. The repository is a per-workflow decision frozen at start, keys are either derived (per pod) or explicit (shared), and deletion is an opt-in process with its own finalizer, pods and permissions. The credentials behind the repository define what every submitter in a namespace can reach, so the repository design is a tenancy design.

## Can you explain this to a teammate?

A teammate asks why two runs of the same nightly workflow sometimes publish each other's reports. In two minutes, explain derived versus explicit keys, show them where the key of each output is visible in `argo get -o yaml`, and propose the smallest change that fixes it.

## Red-team this design

> The platform team runs one MinIO bucket for all teams. The workflow-controller ConfigMap sets it as the default repository with static access keys that have full bucket permissions, and the same Secret is copied into every team namespace. `archiveLogs: true` is set there so logs are always kept. Workflows use explicit keys like `reports/latest.xml` so dashboards can find them. No `artifactGC` is configured "because storage is cheap". Teams are allowed to submit any workflow in their own namespace.

What can go wrong?

> [!success]- Discussion
> - **Cross-team access:** every team's pods mount credentials for the whole bucket. Any submitter can read, overwrite or delete any team's artifacts by naming their keys, and `../` traversal is allowed by design. Use one credential per team, scoped by policy to a bucket or prefix, ideally workload identity.
> - **Shared explicit keys:** `reports/latest.xml` is overwritten by every run of every workflow that uses it, including concurrent runs and other teams. Dashboards can be poisoned by anyone with submit rights.
> - **Logs as data leaks:** `archiveLogs: true` at the controller level cannot be turned off per workflow, so any secret a step prints ends up in the shared bucket, readable with the shared credentials.
> - **No GC and no lifecycle:** the bucket grows without bound; if GC is added later with full-permission keys, a misconfigured strategy can delete other teams' data.
> - **Credential sprawl:** a copied static Secret in every namespace multiplies the places it can leak from, and rotating it means touching every namespace while running workflows still hold the old configuration in their status.

## Common interview and system-design question

*"Design artifact storage for a multi-team workflow platform."* A strong answer separates parameters from artifacts, chooses an object store per tenant boundary, and configures it per namespace (`artifact-repositories` ConfigMap with key-only artifacts) rather than in every template. It covers credentials (workload identity bound to each namespace's service account, or one scoped key per team), key layout (`keyFormat` with namespace, workflow name or UID, and pod name), retention (artifact GC for intermediates, `Never` plus bucket lifecycle rules for keepers), and failure handling (GC finalizer, `forceFinalizerRemoval`, retry window). Strong candidates mention that the repository is frozen per workflow, that helper containers rather than user code hold the credentials, that log archiving can leak secrets, and that path traversal in keys is allowed, so the credential's scope is the real boundary.

## What to build next

Extend the example with an artifact plugin of your choice on paper: register it in the controller ConfigMap, add the Argo Server sidecar, and switch one artifact to it. Then read [[06 - WorkflowTemplates and CronWorkflows]], which turns pipelines like this one into reusable, scheduled building blocks, and shows where `artifactRepositoryRef` and `artifactGC` settings should live when many workflows share one template.

**Next:** [[06 - WorkflowTemplates and CronWorkflows]]
