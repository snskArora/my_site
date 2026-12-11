#argocd #patterns #promotion #progressive-delivery #supply-chain

# End-to-end delivery with the Argo projects

> [!abstract] What you will learn
> - How the Argo projects join into one delivery system: Argo Events receives the push, Argo Workflows builds and tests, the image lands in a registry, a Workflow commit or Image Updater changes Git, Argo CD syncs, and Argo Rollouts releases it step by step.
> - Which identity acts at every hop, what it may write, and which input it must not trust.
> - The two ways to get a new image into Git, a CI commit from a Workflow or Image Updater, compared on unit, ordering, credentials and evidence.
> - The cross-hop problems no single chapter covers: duplicate events, builds that finish out of order, two writers on one branch, a sync that waits for a canary, and tracing one commit through every system.
> - Where each decision lives, from "is this push worth building" to "is this canary healthy".
> - A complete example: a GitHub EventSource, a Sensor, a CI WorkflowTemplate that builds with BuildKit and commits a digest, and the Image Updater alternative.
> - Implementation and security review checklists, and when to use each part of the Argo stack or something else.

## The problem

Asha pushes a change to `cart`'s source repository. She wants it running in `staging` a few minutes later, rolled out as a canary, and ready for promotion to `prod`, without a CI (continuous integration) system outside the cluster. Ravi's platform already runs every Argo project, and each has its own chapter: Argo Events turns webhooks into actions ([[01 - Event-Driven Architecture with Argo Events]]), Argo Workflows runs pipelines ([[01 - Workflow Concepts and Architecture]]), Image Updater writes new image versions to Git ([[01 - Image Updater Architecture]]), Argo CD reconciles Git ([[01 - Argo CD Architecture Overview]]), and Argo Rollouts releases progressively ([[08 - Rollouts with Argo CD]]).

Joining them raises questions that live between chapters:

- What stops a forged webhook from building and deploying an attacker's commit?
- GitHub retries a delivery. Does that build twice and commit twice?
- Two pushes a minute apart produce two builds. The second finishes first. Which digest ends up in `staging`?
- Who holds the registry credential, who holds the Git write credential, and can either reach `prod`?
- A failed canary aborts in `staging`. What tells Asha, and what stops promotion?

This chapter designs the whole path from push to canary. It stops where promotion to `prod` begins, because [[02 - Environment Promotion Patterns]] and [[04 - Promotion Pipelines]] cover that, and links each mechanism to its chapter instead of repeating it.

## Architecture

```mermaid
flowchart LR
    subgraph Src["git.example.com"]
        SR["shop/cart (source)"]
        DR["shop/shop-deploy (desired state)"]
    end
    subgraph CI["namespace ci on in-cluster"]
        ES["EventSource cart-git (HMAC check)"]
        EB[("EventBus default (JetStream)")]
        SN["Sensor cart-ci (filter: push to main)"]
        WF["Workflow ci-cart-SHA from WorkflowTemplate cart-ci"]
    end
    REG[("registry.example.com/shop/cart")]
    subgraph ACD["namespace argocd"]
        AC["Argo CD: Application cart-staging"]
        IU["Image Updater (alternative path)"]
        NC["notifications controller"]
    end
    subgraph STG["staging cluster"]
        RO["Rollout cart: canary with analysis"]
    end
    SR -->|"1 push webhook"| ES
    ES -->|"2 CloudEvent"| EB
    EB -->|"3 subscribe"| SN
    SN -->|"4 submit, name from commit SHA"| WF
    WF -->|"5 clone and test"| SR
    WF -->|"6 build and push, record digest"| REG
    WF -->|"7a commit digest to envs/staging"| DR
    IU -.->|"7b watch tag main, commit digest"| DR
    IU -.->|"read tags"| REG
    DR -->|"8 webhook or poll"| AC
    AC -->|"9 sync"| RO
    RO -->|"10 pull by digest"| REG
    AC -.->|"11 health: Healthy, Suspended or Degraded"| NC
    NC -.->|"12 on-deployed, on-health-degraded"| P["promotion job and alerts (pattern 02)"]
```

Each hop is a different component with a different identity, and only two hops write desired state: step 7 (a Workflow or Image Updater writes `envs/staging`) and, later, the promotion step that writes `envs/prod`. Everything else either moves events, builds artifacts or reconciles.

| Hop | Component | What it does | Chapter |
|---|---|---|---|
| 1 to 2 | EventSource `cart-git` | Receives the push, verifies the HMAC signature (a keyed hash proving the sender knows the shared secret), publishes a CloudEvent | [[03 - EventSources and Webhook Authentication]] |
| 2 to 3 | EventBus | Stores and delivers events; de-duplicates by event ID | [[02 - The EventBus]] |
| 3 to 4 | Sensor `cart-ci` | Filters for pushes to `main`, submits a Workflow | [[04 - Sensors, Dependencies and Filters]], [[05 - Triggers and Trigger Conditions]] |
| 5 to 7a | Workflow from `cart-ci` | Clones, tests, builds, pushes, commits the digest | [[06 - WorkflowTemplates and CronWorkflows]], [[08 - Synchronization, Parallelism and Workflow Restrictions]], [[09 - Executors, the Pod Model and Security Context]] |
| 7b | Image Updater | Alternative: follows a tag, writes its digest to Git | [[02 - Update Strategies and Write-Back Methods]], [[03 - Registries and Authentication]] |
| 8 to 9 | Argo CD | Refreshes on the deploy repository's webhook, syncs `cart-staging` | [[12 - Reconciliation Timing and Webhooks]], [[07 - Automated Sync, Self-Heal and Prune]] |
| 9 to 10 | Argo Rollouts | Canary steps, analysis, abort | [[04 - Canary Deployments]], [[06 - Analysis and Metric Providers]] |
| 11 to 12 | Argo CD Notifications | Reports deployed or degraded | [[01 - Notifications]] |

### Two ways to get the image into Git

| | 7a. The CI Workflow commits | 7b. Image Updater writes back |
|---|---|---|
| Unit written | The digest this build produced | The digest a tag points to when Image Updater looks (`digest` strategy, `docs/basics/update-strategies.md`) |
| Link between source commit and digest | Exact: the same Workflow built it | Indirect: whatever was last pushed to the tag |
| When it happens | Right after the push | On the next check: every `--interval`, default 2 minutes (`cmd/run.go`), or a registry webhook ([[03 - Registries and Authentication]]) |
| Needs the image already running | No | Yes: only images in the Application's `status.summary.images` are updated, unless `forceUpdate` is set (`pkg/argocd/update.go`, `UpdateApplication`) |
| Git write credential held by | The CI namespace | Image Updater, for every Application it manages |
| Out-of-order builds | Must be guarded in the Workflow (below) | The last push to the tag wins, which may be the older build |
| Extra moving part | None | Image Updater controller and its `ImageUpdater` resources |
| Good for | Teams whose CI already runs in Argo Workflows | Images built elsewhere, or third-party images you only consume |

This chapter's main path is 7a, because the build and the commit share one identity for the artifact: the Workflow knows exactly which digest came from which commit. Path 7b is shown in the example for images that Ravi does not build himself.

## Actors and trust boundaries

| Actor | Identity | May write | Must not trust | Must not be able to |
|---|---|---|---|---|
| Git server | Webhook sender with the shared HMAC secret | Events into `cart-git` | | |
| EventSource pod | ServiceAccount with no Kubernetes permissions | The EventBus | Any request without a valid signature | Touch Kubernetes objects |
| Sensor pod | `cart-ci-submitter`: `create` and `list` on `workflows.argoproj.io` in `ci` (`docs/service-accounts.md` in argo-events) | Workflows in `ci` | The event body for anything but the commit SHA and ref | Choose the WorkflowTemplate, the namespace or CLI flags from event data |
| CI Workflow pods | `cart-ci`, plus the `workflowtaskresults` permissions the executor needs (`docs/workflow-rbac.md` in argo-workflows) | The registry (push secret); `envs/staging` in `shop-deploy` (Git token) | The source code it builds (it is untrusted input to the build) | Write `envs/prod`; read Argo CD or cluster credentials |
| Registry | | | | Rewrite a digest (digests are content addresses) |
| Image Updater (7b) | Its own Kubernetes identity, registry credentials and Git token | `envs/staging` for Applications in its `ImageUpdater` resources | Tags (mutable) | Write `prod` without review ([[02 - Environment Promotion Patterns]]) |
| Argo CD | Repository read credential, cluster credentials | The `staging` cluster, inside project `shop-staging` | | Change Git (apart from the source hydrator) |
| Rollouts controller | Its ServiceAccount on `staging` | ReplicaSets, Services, analysis runs | | |
| Mallory | Anyone on the internet, any `cart` contributor, anyone who can push a tag to the registry | Whatever her access allows | | |

The boundaries, in the order an attack would cross them:

1. **Internet to EventSource.** Without `webhookSecret`, a GitHub EventSource "accepts any well-formed request" ([[03 - EventSources and Webhook Authentication]]; `pkg/eventsources/sources/github/start.go` at v1.9.11). With it, a forged push is rejected with 400. TLS (transport encryption) at the Ingress and a NetworkPolicy complete this hop.
2. **Event to Workflow.** The event chooses only the commit SHA, through parameters into `spec.arguments`. The Sensor fixes the WorkflowTemplate, the namespace and the ServiceAccount. A parameter that writes `metadata.namespace` or `args` from event data hands those choices to the sender ([[05 - Triggers and Trigger Conditions]]). Who can edit the Sensor is close to who can run a pod with any ServiceAccount in `ci` ([[06 - Argo Events Security and Service Accounts]]).
3. **Source code to the build.** The build runs whatever the commit contains: build scripts, test code, Dockerfile instructions. Anyone who can push to a branch the Sensor builds can run code in the CI pod with its mounted credentials. Build only protected branches with secrets, keep pull request builds in a namespace without registry push or Git write credentials, and give the build step no Kubernetes permissions.
4. **CI to the registry.** The push credential can overwrite any tag in its repository. Downstream, everything refers to the digest, so an overwritten tag cannot change what `staging` runs; with path 7b, Image Updater follows the tag, so a tag pushed by Mallory becomes the next `staging` image. Signature verification in Image Updater closes part of that ([[03 - Registries and Authentication]], [[02 - Supply Chain and Source Integrity]]).
5. **CI to desired state.** The Git token in `ci` may push only to `envs/staging` paths, enforced by the Git server ([[05 - Repository Layouts]]). This is what keeps a compromised build from being a production deployment.
6. **Desired state to cluster.** Argo CD applies `envs/staging` through project `shop-staging`, which cannot target `prod` ([[01 - AppProjects]]).
7. **Health to promotion.** Notifications are hints. The promotion job re-reads facts from Git and Argo CD, exactly as [[02 - Environment Promotion Patterns]] describes.

## Request and data flow

```mermaid
sequenceDiagram
    participant G as "git.example.com"
    participant ES as "EventSource cart-git"
    participant SN as "Sensor cart-ci"
    participant W as "Workflow ci-cart-3f9a1c2b7d4e"
    participant R as "registry"
    participant D as "shop-deploy"
    participant A as "Argo CD"
    participant RO as "Rollout cart (staging)"
    G->>ES: "POST push (ref refs/heads/main, after 3f9a1c2b7d4e...), X-Hub-Signature-256"
    ES->>ES: "verify HMAC, publish CloudEvent"
    ES-->>SN: "via EventBus"
    SN->>SN: "data filter body.ref == refs/heads/main"
    SN->>W: "argo submit, workflowTemplateRef cart-ci, revision=3f9a1c2b7d4e..."
    W->>G: "clone at revision, run tests"
    W->>R: "BuildKit build and push, metadata file gives sha256:ab12..."
    W->>D: "mutex shop-deploy-staging: ancestor check, commit digest to envs/staging, push"
    D-->>A: "webhook to /api/webhook"
    A->>A: "refresh cart-staging, render, diff"
    A->>RO: "sync: new pod template with digest sha256:ab12..."
    RO->>RO: "canary steps and analysis#59; Application Progressing, then Healthy or Degraded"
    A-->>G: "on-deployed notification to the promotion job (pattern 02)"
```

The GitHub push payload gives two fields the pipeline relies on: `ref`, "The full git ref that was pushed", and `after`, "The SHA of the most recent commit on ref after the push" (GitHub documentation, "Webhook events and payloads", push). The Sensor filters on the first and passes the second as the Workflow's only input. From then on the commit SHA is the correlation key across every system.

### Cross-hop problems

**Duplicate events.** The EventBus de-duplicates published messages by CloudEvent ID, and a Sensor ignores IDs it processed within the last minute (`pkg/eventbus/jetstream/sensor/trigger_conn.go`, "older than 1 minute"). But a sender's retry is a new HTTP request and therefore a new event with a new ID ([[02 - The EventBus]]). So GitHub redeliveries and manual "redeliver" clicks reach the Sensor. The defence is a deterministic Workflow name: `ci-cart-` plus the first 12 characters of the commit SHA. The second submission fails with "already exists", which is harmless ([[05 - Triggers and Trigger Conditions]], "Idempotency").

**Fire-and-forget triggers.** By default a trigger runs in a new goroutine and the event is acknowledged at once; retries do nothing unless `atLeastOnce: true` (`pkg/sensors/listener.go`: "Fire-and-forget triggers (AtLeastOnce=false) do not go through the caller's DoWithRetry loop"). For CI, set `atLeastOnce: true` so a Sensor crash during submission leads to redelivery rather than a lost build, and rely on the deterministic name to absorb the duplicate.

**Builds that finish out of order.** Push A, then push B. B's build is faster and commits first; then A's Workflow commits A's older digest over it, and `staging` silently goes backwards. A template-level mutex on the commit step serialises the writers ("Using a mutex will limit to a single concurrent execution of the Template", `docs/synchronization.md` in argo-workflows), and waiting Workflows are queued by priority and then creation time. That stops two pushes racing on the same branch, but not the reordering. The commit step therefore records the source SHA it deployed and refuses to write unless the recorded SHA is an ancestor of its own (`git merge-base --is-ancestor`). The example does both.

**A sync that waits for a canary.** If `cart-staging` has sync waves or a PostSync hook after the Rollout, the sync operation stays running for the whole canary, and automated sync of the next commit waits behind it ([[08 - Rollouts with Argo CD]]). With frequent pushes, keep the Rollout out of multi-wave syncs in `staging`, or accept that commits batch up.

**An aborted canary.** When analysis fails, the Rollout aborts and the cluster returns to the previous version while Git still names the new digest. The Application is `Synced` and `Degraded`, a stable state that nothing will fix by itself ([[08 - Rollouts with Argo CD]]). Alert on it with a notification trigger for degraded health, and fix forward or revert the staging commit in Git.

### Tracing one commit

| System | Where the commit SHA appears |
|---|---|
| Argo Events | The event body (`body.after`) in Sensor logs |
| Argo Workflows | The Workflow name `ci-cart-<sha12>`, its `revision` parameter, and the labels the trigger adds (`events.argoproj.io/sensor`, `events.argoproj.io/trigger`, `events.argoproj.io/action-timestamp`; `pkg/sensors/triggers/argo-workflow/argo-workflow.go`) |
| Registry | The tag `<sha12>` pushed with the image, and the digest in the BuildKit metadata file |
| `shop-deploy` | The commit message and the `SOURCE_REVISION` file written by the commit step |
| Argo CD | `status.sync.revision` of `cart-staging` (the deploy repository's commit) and `status.summary.images` (the digest running) |
| Argo Rollouts | The pod template hash of the canary ReplicaSet, which carries the digest |

## Where decisions live

| Decision | Lives in | Mechanism | Owner |
|---|---|---|---|
| Whether a request is a real push | EventSource `webhookSecret` | HMAC verification | Platform |
| Whether a push is worth building | Sensor filters | `body.ref` must be `refs/heads/main` | Team, reviewed |
| What the pipeline does | WorkflowTemplate `cart-ci` in Git, synced by Argo CD | Steps, images, ServiceAccount | Team, reviewed |
| How many pipelines may write `staging` at once | Template-level mutex | `synchronization.mutexes` | Team |
| What the unit of deployment is | The commit step | Digest from the build's metadata file | Team |
| Who may write which environment | Git server branch and path rules | CI token limited to `envs/staging` | Platform |
| What `staging` runs | `shop-deploy/apps/cart/envs/staging` | Kustomize `images` digest | CI Workflow or Image Updater |
| When it is applied | Argo CD | Webhook refresh, automated sync | Platform |
| How it is released | The Rollout | Canary steps and analysis | Team |
| Whether it may go to `prod` | Promotion job and pull request review | [[02 - Environment Promotion Patterns]] | Team and prod owners |

## Example

The EventSource in namespace `ci`. `git.example.com` is a GitHub Enterprise Server in this example; the hook was created by hand with the shared secret, so no API token is configured.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: EventSource
metadata:
  name: cart-git
  namespace: ci
spec:
  template:
    serviceAccountName: cart-git-eventsource
  github:
    push:
      repositories:
        - owner: shop
          names:
            - cart
      webhook:
        port: "12000"
        endpoint: /cart
        method: POST
      events:
        - push
      webhookSecret:
        name: cart-git-webhook
        key: secret
```

The Sensor. It accepts only pushes to `main`, names the Workflow after the commit, and passes the SHA as the only argument. The WorkflowTemplate, namespace and ServiceAccount are fixed here, not taken from the event.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: cart-ci
  namespace: ci
spec:
  template:
    serviceAccountName: cart-ci-submitter
  dependencies:
    - name: push
      eventSourceName: cart-git
      eventName: push
      filters:
        data:
          - path: body.ref
            type: string
            value:
              - "^refs/heads/main$"
  triggers:
    - template:
        name: build
        argoWorkflow:
          operation: submit
          source:
            resource:
              apiVersion: argoproj.io/v1alpha1
              kind: Workflow
              metadata:
                name: ci-cart-placeholder
                namespace: ci
              spec:
                workflowTemplateRef:
                  name: cart-ci
                arguments:
                  parameters:
                    - name: revision
                      value: unknown
          parameters:
            - src:
                dependencyName: push
                dataTemplate: "ci-cart-{{ .Input.body.after | trunc 12 }}"
              dest: metadata.name
            - src:
                dependencyName: push
                dataKey: body.after
              dest: spec.arguments.parameters.0.value
      atLeastOnce: true
      retryStrategy:
        steps: 3
        duration: "5s"
        factor: 2
```

The CI WorkflowTemplate, managed in Git and synced by Argo CD into `ci`. It follows the upstream BuildKit example's shape (clone, build, push without a privileged container), adds a digest step and the guarded commit to `shop-deploy`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: cart-ci
  namespace: ci
spec:
  serviceAccountName: cart-ci
  entrypoint: main
  activeDeadlineSeconds: 3600
  podGC:
    strategy: OnPodSuccess
  ttlStrategy:
    secondsAfterCompletion: 86400
  arguments:
    parameters:
      - name: revision
  volumeClaimTemplates:
    - metadata:
        name: work
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 2Gi
  templates:
    - name: main
      dag:
        tasks:
          - name: clone
            template: clone
          - name: test
            template: test
            depends: clone
          - name: image
            template: image
            depends: test
          - name: digest
            template: digest
            depends: image
          - name: update-staging
            template: update-staging
            depends: digest
            arguments:
              parameters:
                - name: digest
                  value: "{{tasks.digest.outputs.result}}"

    - name: clone
      container:
        image: alpine/git:v2.26.2
        workingDir: /work
        command: [sh, -c]
        args:
          - git clone https://git.example.com/shop/cart.git src && git -C src checkout "{{workflow.parameters.revision}}"
        volumeMounts:
          - name: work
            mountPath: /work

    - name: test
      container:
        image: golang:1.25
        workingDir: /work/src
        command: [go, test, ./...]
        volumeMounts:
          - name: work
            mountPath: /work

    - name: image
      volumes:
        - name: registry-push
          secret:
            secretName: cart-registry-push
      container:
        image: moby/buildkit:v0.35.1-rootless
        workingDir: /work/src
        env:
          - name: BUILDKITD_FLAGS
            value: --oci-worker-no-process-sandbox
          - name: DOCKER_CONFIG
            value: /.docker
        command: [buildctl-daemonless.sh]
        args:
          - build
          - --frontend
          - dockerfile.v0
          - --local
          - context=.
          - --local
          - dockerfile=.
          - --metadata-file
          - /work/metadata.json
          - --output
          - type=image,name=registry.example.com/shop/cart:{{=sprig.trunc(12, workflow.parameters.revision)}},push=true
        volumeMounts:
          - name: work
            mountPath: /work
          - name: registry-push
            mountPath: /.docker

    - name: digest
      script:
        image: python:3.13-alpine
        command: [python]
        source: |
          import json
          print(json.load(open("/work/metadata.json"))["containerimage.digest"])
        volumeMounts:
          - name: work
            mountPath: /work

    - name: update-staging
      synchronization:
        mutexes:
          - name: shop-deploy-staging
      retryStrategy:
        limit: "3"
      inputs:
        parameters:
          - name: digest
      script:
        image: alpine/git:v2.26.2
        command: [sh]
        env:
          - name: GIT_TOKEN
            valueFrom:
              secretKeyRef:
                name: shop-deploy-staging-writer
                key: token
          - name: REVISION
            value: "{{workflow.parameters.revision}}"
          - name: DIGEST
            value: "{{inputs.parameters.digest}}"
          - name: WORKFLOW
            value: "{{workflow.name}}"
        source: |
          set -eu
          git clone --filter=blob:none "https://ci-cart:${GIT_TOKEN}@git.example.com/shop/cart.git" /tmp/src
          git clone "https://ci-cart:${GIT_TOKEN}@git.example.com/shop/shop-deploy.git" /tmp/deploy
          cd /tmp/deploy/apps/cart/envs/staging
          RECORDED="$(cat SOURCE_REVISION 2>/dev/null || true)"
          if [ -n "$RECORDED" ] && ! git -C /tmp/src merge-base --is-ancestor "$RECORDED" "$REVISION"; then
            echo "staging runs $RECORDED, which is not an ancestor of $REVISION; not writing"
            exit 0
          fi
          sed -i "s|digest: sha256:.*|digest: ${DIGEST}|" kustomization.yaml
          echo "$REVISION" > SOURCE_REVISION
          git add kustomization.yaml SOURCE_REVISION
          if git diff --cached --quiet; then echo "nothing to change"; exit 0; fi
          git -c user.name=ci-cart -c user.email=ci-cart@example.com \
            commit -m "cart: staging ${DIGEST}" -m "source ${REVISION}, workflow ${WORKFLOW}"
          git push origin HEAD:main
```

Points to notice:

- The Workflow's only input is the commit SHA. Everything else (repositories, registry, paths) is fixed in the template, so a crafted event cannot redirect the build.
- The digest comes from BuildKit's metadata file: "To output build metadata such as the image digest, pass the `--metadata-file` flag", and the file holds `containerimage.digest` (BuildKit `README.md`, "Metadata", v0.35.1). The tag `<sha12>` exists only for humans; Git gets the digest.
- `update-staging` holds the `shop-deploy-staging` mutex, so only one Workflow writes the staging overlay at a time; its ancestor check stops an older build from overwriting a newer one; `retryStrategy` covers a push rejected because another writer got there first.
- The Git token `shop-deploy-staging-writer` belongs to a Git identity the server allows to push only under `apps/*/envs/staging/`. The Workflow has no way to write `prod`.
- The test step runs the source repository's own code. It mounts no credential; only `image` mounts the registry secret and only `update-staging` the Git token.
- Rootless BuildKit still needs a Pod security profile that allows it (the BuildKit README runs its rootless daemonless image with seccomp and AppArmor unconfined). Keep builds in a namespace dedicated to CI, with Pod Security set for that, never in a namespace shared with workloads ([[09 - Executors, the Pod Model and Security Context]]).

The `staging` overlay the commit step edits, in `shop-deploy/apps/cart/envs/staging/kustomization.yaml`:

```yaml
# not-validated: Kustomize file, not a Kubernetes resource
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
images:
  - name: registry.example.com/shop/cart
    digest: sha256:0000000000000000000000000000000000000000000000000000000000000000
```

Path 7b, for an image Ravi does not build (an internal sidecar published by another team to the tag `stable`): Image Updater follows the tag and writes its digest into the same overlay. It sees the image only because it already runs in `cart-staging`.

```yaml
apiVersion: argocd-image-updater.argoproj.io/v1alpha1
kind: ImageUpdater
metadata:
  name: cart-staging-sidecar
  namespace: argocd
spec:
  writeBackConfig:
    method: "git:secret:argocd/shop-deploy-staging-image-updater"
    gitConfig:
      branch: main
      writeBackTarget: "kustomization"
  applicationRefs:
    - namePattern: "cart-staging"
      images:
        - alias: sidecar
          imageName: "registry.example.com/platform/log-sidecar:stable"
          commonUpdateSettings:
            updateStrategy: digest
          manifestTargets:
            kustomize:
              name: "registry.example.com/platform/log-sidecar"
```

> [!info] Built from
> `argo-events` v1.9.11 `examples/` and `docs/service-accounts.md`, the GitHub EventSource and `argoWorkflow` trigger as described in [[03 - EventSources and Webhook Authentication]] and [[05 - Triggers and Trigger Conditions]]; `argo-workflows` v4.1.7 `examples/buildkit-template.yaml`, `docs/synchronization.md`, `docs/workflow-rbac.md`; BuildKit `README.md` at v0.35.1 ("Metadata", "Daemonless"); `argocd-image-updater` v1.5.1 `docs/basics/update-strategies.md`, `docs/basics/update-methods.md` ("kustomization" write-back target), `docs/configuration/images.md`. The EventSource, Sensor, WorkflowTemplate and ImageUpdater were validated against the CRDs at the pinned tags by this book's checker. Image tags for `golang` and `python`, repository names and the Git server type are illustrative; the `git:secret:<namespace>/<name>` form follows the Image Updater write-back docs, which require the namespace to equal the `ImageUpdater` resource's own; its Secret is a separate Git identity from the CI Workflow's, limited to the same staging paths. The Git token in the clone URL is for brevity; a credential helper keeps it out of `.git/config`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Builds start for commits nobody pushed | EventSource without `webhookSecret`, or the endpoint exposed without TLS | Set `webhookSecret`; Ingress with TLS; NetworkPolicy ([[03 - EventSources and Webhook Authentication]]) |
| Two Workflows for one push | Sender retry creates a new event; `generateName` used | Deterministic name from the commit SHA |
| A push was never built and no error is visible | Default fire-and-forget trigger and a Sensor restart; or the filter regex did not match | `atLeastOnce: true`; check Sensor logs and the `body.ref` filter ([[04 - Sensors, Dependencies and Filters]]) |
| `staging` went back to an older version | Builds finished out of order and the later commit was older | Template mutex plus ancestor check on the commit step |
| Commit step fails with a rejected push | Another writer (a second Workflow, Image Updater, a person) pushed first | Mutex for Workflows, `retryStrategy` with a fresh clone, one writer per path where possible |
| A contributor's branch build leaked the Git token | Branch builds share the namespace and secrets of `main` builds | Separate namespace without secrets for untrusted branches; credentials only in the steps that need them |
| Image Updater never updates the sidecar | The image is not in `status.summary.images` (no running Pod uses it yet, or the registry name differs) | Match `imageName` exactly; deploy once by hand or set `forceUpdate` |
| `staging` deployed an image nobody built from `main` | Path 7b following a tag that someone else pushed | Restrict who can push the tag; signature verification in Image Updater; prefer 7a for your own images |
| New commits wait for minutes before syncing | A sync operation is still running while the canary progresses (waves or PostSync hooks after the Rollout) | Keep the Rollout out of multi-wave syncs in fast-moving environments ([[08 - Rollouts with Argo CD]]) |
| `cart-staging` is `Synced` and `Degraded` for hours | Canary aborted by failed analysis; Git still names the new digest | Alert on degraded health; fix forward or revert the staging commit |
| Promotion opened a pull request for a build that aborted | Promotion job trusted the notification body | Re-read health and revision from Argo CD and Git ([[02 - Environment Promotion Patterns]]) |

## Implementation checklist

- [ ] The webhook EventSource verifies signatures (`webhookSecret` or the equivalent for the Git server), sits behind TLS, and its pod has a ServiceAccount without Kubernetes permissions.
- [ ] The Sensor filters on ref (and repository, if the EventSource serves several), passes only the commit SHA into `spec.arguments`, and fixes template, namespace and ServiceAccount.
- [ ] Workflow names are deterministic from the commit SHA; triggers use `atLeastOnce: true`.
- [ ] The Sensor's ServiceAccount has only `create` and `list` on Workflows in the CI namespace.
- [ ] WorkflowTemplates are in Git and synced by Argo CD; Workflow restrictions (`templateReferencing: Strict`) stop ad-hoc Workflows in the CI namespace ([[08 - Synchronization, Parallelism and Workflow Restrictions]]).
- [ ] Credentials are mounted per step: the registry secret only in the build step, the Git token only in the commit step, nothing in test steps.
- [ ] Builds of untrusted branches or pull requests run in a separate namespace with no push or write credentials.
- [ ] The commit step writes a digest, holds a mutex, checks ancestry, and records the source SHA.
- [ ] The CI Git identity can push only to `envs/staging` paths; `envs/prod` is pull-request-only ([[02 - Environment Promotion Patterns]]).
- [ ] The deploy repository sends webhooks to Argo CD so refreshes are immediate ([[12 - Reconciliation Timing and Webhooks]]).
- [ ] `staging` uses a Rollout with analysis; notifications alert on degraded health; the promotion job consumes `on-deployed` as a hint.
- [ ] Path 7b, where used, has tag push restrictions and, where possible, signature verification.
- [ ] Every component's metrics are scraped: EventSource and Sensor ([[07 - Argo Events HA, DR and Operations]]), Workflows ([[11 - Scaling and Operating Argo Workflows]]), Argo CD ([[03 - Argo CD Metrics and Alerting]]) and Rollouts ([[09 - Operating Rollouts]]).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Forged webhooks are rejected | Send an unsigned request to the endpoint; expect 400 | Boundary 1 |
| Events cannot choose templates, namespaces or flags | Read every Sensor parameter's `dest`; none writes `metadata.namespace`, `args`, `workflowTemplateRef` or `serviceAccountName` | Boundary 2 |
| Who can edit Sensors and EventSources | `kubectl auth can-i create sensors.argoproj.io -n ci --as <user>`; aggregated `edit` roles | Editing them is close to running pods as any ServiceAccount in `ci` ([[06 - Argo Events Security and Service Accounts]]) |
| Untrusted code never meets credentials | Which branches the Sensor builds; which steps mount which Secrets | Boundary 3 |
| The CI Git identity cannot write `prod` | Git server rules for that identity; try a push to `envs/prod` from a test run | Boundary 5 |
| Registry tags followed by Image Updater are protected | Registry permissions on the tag; signature verification settings | Boundary 4 |
| Workflow pods have no cluster power | `kubectl auth can-i --list -n ci --as system:serviceaccount:ci:cart-ci` | Only the executor's `workflowtaskresults` permissions are needed |
| Argo CD's project for `staging` cannot reach `prod` | `shop-staging` destinations | Boundary 6 |

The attacker's view of the pipeline components is in [[07 - Threat Model - Argo Workflows]] and [[08 - Threat Model - Argo Events Webhooks]].

## When to use this pattern

| Situation | Use | Why |
|---|---|---|
| CI should run in-cluster, Kubernetes-native, with the same GitOps tooling as deployments | This pattern: Events, Workflows, path 7a, Argo CD, Rollouts | One platform; pipelines are Kubernetes objects managed in Git |
| An existing CI system builds and tests well | Keep it; let it commit the digest to `envs/staging`; Argo CD and Rollouts from here on | Events and Workflows add moving parts without adding capability |
| Images built by others, consumed as-is | Path 7b with Image Updater, tag protection and signature checks | No build to run; Image Updater follows the tag |
| Many artifacts that must move together through stages | A promotion platform such as Kargo for the promotion half ([[04 - Promotion Pipelines]]) | Freight bundles several artifacts |
| Low-risk services | Deployments instead of Rollouts in `staging` | Canary analysis costs metrics and time |
| Events from many sources must fan into many pipelines | Argo Events with one EventBus per tenant namespace | Filters and triggers keep pipelines from parsing every event |

## Sources

- `argo-events` `pkg/eventsources/sources/github/start.go`, `pkg/sensors/listener.go` (fire-and-forget comment), `pkg/sensors/triggers/argo-workflow/argo-workflow.go` (CLI submit, labels), `pkg/eventbus/jetstream/sensor/trigger_conn.go` (one-minute de-duplication), `docs/service-accounts.md` at v1.9.11
- `argo-workflows` `examples/buildkit-template.yaml`, `docs/synchronization.md` (template-level mutex, queuing), `docs/workflow-rbac.md` at v4.1.7
- `argocd-image-updater` `docs/basics/update-strategies.md` (`digest`), `docs/basics/update-methods.md`, `docs/configuration/images.md`, `cmd/run.go` (interval default), `pkg/argocd/update.go` (`UpdateApplication`) at v1.5.1
- `argo-cd` `docs/operator-manual/webhook.md`, `notifications_catalog/triggers/on-deployed.yaml`, `resource_customizations/argoproj.io/Rollout/health.lua`, `pkg/apis/application/v1alpha1/types.go` (`ApplicationSummary.Images`) at v3.6.3
- BuildKit `README.md` at v0.35.1 ("Metadata", "Daemonless"): https://github.com/moby/buildkit/blob/v0.35.1/README.md (read 2026-11-30)
- GitHub documentation, "Webhook events and payloads" (push: `ref`, `after`; `X-GitHub-Delivery`): https://docs.github.com/en/webhooks/webhook-events-and-payloads (read 2026-11-30)

## Key takeaways

- The Argo projects join at well-defined hops: a signed webhook becomes an event, an event becomes a Workflow, a Workflow becomes a digest and a commit, a commit becomes a sync, and a sync becomes a canary.
- The commit SHA is the only thing an event should choose. Templates, namespaces, credentials and repositories are fixed by the Sensor and the WorkflowTemplate.
- Only two hops write desired state, and they are the boundaries that matter: CI may write `staging`, and only reviewed pull requests write `prod`.
- Duplicates are normal: sender retries are new events. Make the action idempotent with names derived from the commit.
- Out-of-order builds are the silent failure of CI-driven commits. A mutex serialises writers; an ancestor check stops regressions.
- Build steps run untrusted code. Credentials go only into the steps that need them, and untrusted branches build without any.
- A CI commit links source to digest exactly; Image Updater follows a tag, which fits images you consume but do not build.

## Common misconceptions

- **"The EventBus guarantees each push is built exactly once."** It de-duplicates identical message IDs; a sender's retry is a new event.
- **"A trigger with `retryStrategy` retries."** Only with `atLeastOnce: true`.
- **"A mutex keeps `staging` in commit order."** It serialises writers. Without an ancestor check, a slower older build still overwrites a newer one.
- **"Image Updater deploys what CI built."** It deploys what the tag points to when it looks, and only for images already running.
- **"If the canary aborts, Argo CD reverts Git."** Git still names the new digest; the Application is `Synced` and `Degraded` until someone fixes forward or reverts.
- **"The test step is safe because it only runs tests."** It runs whatever code the commit contains.

## Self-check questions

1. Trace a push from the Git server to the canary, naming the identity that acts at each hop.
2. GitHub redelivers a push event. Why does the bus not drop it, and what in this design makes it harmless?
3. Push A then push B; B builds faster. Walk through what the example's commit step does for each.
4. Why does the Sensor write only `metadata.name` and `spec.arguments` from the event?
5. Compare paths 7a and 7b for an image you build yourself. Which links the deployed digest to a source commit, and why?
6. A canary aborts in `staging`. What is the Application's state, what tells Asha, and what stops promotion?
7. Which steps of the WorkflowTemplate mount which credentials, and why is the test step given none?

> [!success]- Answers
> 1. The Git server signs the request with the shared secret; the EventSource verifies it and publishes to the EventBus; the Sensor (`cart-ci-submitter`) submits a Workflow; the Workflow pods (`cart-ci`) clone, test, build and push with the registry secret, then commit with the staging Git token; Argo CD (its repository and cluster credentials) syncs through project `shop-staging`; the Rollouts controller runs the canary.
> 2. Each HTTP request becomes a new CloudEvent with a new ID, and the bus and Sensor de-duplicate only by ID. The Workflow name is derived from the commit SHA, so the second submission fails with "already exists".
> 3. B's Workflow takes the mutex, finds A's or an older SHA recorded (an ancestor of B), commits B's digest and records B. A's Workflow then takes the mutex, finds B recorded, B is not an ancestor of A, and exits without writing.
> 4. Anything else the event writes is a choice handed to the sender: a namespace, a template, a ServiceAccount or CLI flags. The SHA is the only input the pipeline needs, and the clone step only fetches that commit from a fixed repository.
> 5. 7a: the Workflow that built the image from that commit writes its digest, so the link is exact. 7b follows a tag; whatever was last pushed to the tag is deployed, which may be another build.
> 6. `Synced` and `Degraded`: the cluster runs the old version, Git names the new one. A notification on degraded health alerts Asha. Promotion does not happen because the `on-deployed` trigger needs a healthy Application and the promotion job re-checks health and revision itself.
> 7. Only `image` mounts the registry push secret and only `update-staging` the Git token. The test step runs the commit's own code, so any credential mounted there could be stolen by a malicious commit.

## Exercises

1. Read `pkg/sensors/triggers/argo-workflow/argo-workflow.go` at v1.9.11 and list what the trigger adds to the Workflow before submitting it. Which of those would you use to find all Workflows a Sensor started?
2. Rewrite the Sensor to use the `k8s` trigger with `operation: create` instead of `argoWorkflow`. What changes in RBAC and in duplicate handling?
3. Design the pull request pipeline for `cart`: a second Sensor and WorkflowTemplate that build and test pull requests in a namespace without push or write credentials, and report a status back to the Git server.
4. Replace the ancestor check with a Workflow-level mutex that serialises whole CI runs. Compare throughput and correctness.
5. Extend the design to `prod` using design A from [[02 - Environment Promotion Patterns]]: which Sensor, which Workflow, which credentials, and which review gate.

## What changed in your mental model?

Before: the Argo projects are separate tools, and "end to end" means pointing each at the next. After: the system is a chain of identities, each trusted for one hop. The event chooses only a commit, the build runs untrusted code without credentials it does not need, the digest is the unit from the build onwards, only two hops write desired state, and duplicates and reordering are normal conditions that the design absorbs with deterministic names, a mutex and an ancestor check. Argo CD and Rollouts then turn the commit into a measured release, and health flows back as a hint for promotion.

## Can you explain this to a teammate?

A teammate wants to drop the ancestor check "because the mutex already prevents races". In two minutes, explain the difference between serialising writers and preserving order, give the push A, push B example, and show what `staging` would run without the check.

## Red-team this design

> Ravi's colleague builds the pipeline quickly. The GitHub EventSource has no `webhookSecret` "because it is behind the VPN". The Sensor builds every push to any branch and sets the Workflow's namespace, ServiceAccount and image tag from fields in the push payload. Workflows use `generateName`. All steps mount both the registry secret and a Git token that can push anywhere in `shop-deploy`. Image Updater also watches `registry.example.com/shop/cart:latest` for `cart-staging` and `cart-prod`, with `git` write-back to `main`. Triggers have `retryStrategy` but no `atLeastOnce`.

What can go wrong?

> [!success]- Discussion
> - **No webhook secret:** anyone on the network can post a push event and start builds of any commit they name. Verify signatures regardless of network location.
> - **Every branch builds with full credentials:** any contributor's branch runs code in a pod holding the registry and Git tokens. Separate namespace without credentials for untrusted branches.
> - **Namespace, ServiceAccount and tag from the payload:** the event chooses where and as whom the Workflow runs. Fix them in the Sensor; pass only the SHA.
> - **`generateName`:** sender retries build and commit twice. Deterministic names.
> - **Token that can push anywhere:** a compromised build can write `envs/prod`. Limit the CI identity to `envs/staging` paths.
> - **Image Updater on `latest` for `prod` with direct write-back:** whatever is pushed to `latest`, by anyone with registry push, reaches production without review, and it can race the CI commits on `staging`. One writer per path; pull request mode and promotion gates for `prod`.
> - **`retryStrategy` without `atLeastOnce`:** retries never happen and a Sensor crash loses the build.
> - **Fix:** the design in this chapter.

## Common interview and system-design question

*"Design a Kubernetes-native CI/CD pipeline with the Argo projects, from git push to a canary in staging."* A strong answer names the hops and the identity at each: a signature-verifying EventSource, a Sensor that filters by ref and passes only the commit SHA, a WorkflowTemplate in Git that clones, tests and builds without privileged containers, a digest as the unit, a commit to a staging overlay by an identity limited to that path, an Argo CD webhook refresh and automated sync through a staging-only project, and a Rollout with analysis. Strong candidates handle duplicates with deterministic names, ordering with a mutex plus an ancestor check, credential exposure by mounting secrets per step and isolating untrusted builds, compare CI commits with Image Updater, and hand off to a reviewed promotion for `prod`.

## What to build next

Write the pull request pipeline from exercise 3, then read [[08 Security and Threat Models/_landing]], starting with [[07 - Threat Model - Argo Workflows]] and [[08 - Threat Model - Argo Events Webhooks]], to attack the pipeline you just designed.

**Next:** [[08 Security and Threat Models/_landing]]
