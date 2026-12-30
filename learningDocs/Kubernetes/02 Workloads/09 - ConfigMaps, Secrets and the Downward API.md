#kubernetes #workloads

# ConfigMaps, Secrets and the Downward API

> [!abstract] What you will learn
> - What ConfigMap and Secret objects hold, how big they may be, and what the API server checks.
> - The three ways into a container (variables, files, API calls) and how to choose.
> - How the kubelet writes a mounted volume, and why readers never see a half-written file.
> - How long an update takes to reach a pod, which consumers never see it, and why.
> - What `immutable` protects, and the trap when you delete and recreate an immutable object.
> - How a pod learns its own name, IP address and limits through the downward API, with the rounding rules.
> - How to combine sources in one projected volume, including a service account token.
> - How to roll out a configuration change so that it can be watched, stopped and undone.

## Summary

The same image should run in every environment. What differs, such as addresses, log levels and passwords, must come from outside the image. Kubernetes has three sources for that:

| Source | Holds | Written by |
|---|---|---|
| **ConfigMap** | Configuration that is not confidential | You |
| **Secret** | Small amounts of confidential data | You or a controller |
| **Downward API** | Facts about the pod itself: name, IP address, labels, limits | Kubernetes |

A container receives the data in one of two forms, as **environment variables** or as **files** in a volume. The kubelet (the agent on each node) produces both. The form decides what happens when the source changes later:

| Consumed as | After the source changes |
|---|---|
| Environment variable, `command` or `args` | Nothing, until the container starts again |
| File in a volume | The file is replaced, usually within about a minute and a half |
| File mounted with `subPath` | Nothing, until the container starts again |

Three facts prevent most mistakes:

- **A changed ConfigMap or Secret does not start a rollout.** The pod template contains only its name, and the name did not change.
- **A replaced file does not make an application reload.** The application has to look.
- **A Secret is not encrypted by being a Secret.** Its values are base64, an encoding that anyone can reverse.

The safest pattern follows from the first fact: give every version of the configuration a new name. Then a change of configuration is a change of the pod template, and it gets the same gradual rollout and rollback as a new image.

Everything here describes Kubernetes v1.38.0 on Linux nodes. Protecting Secrets (encryption at rest, external stores, rotation) is covered in [[08 - Secrets Management and Encryption at Rest]].

## The ConfigMap object

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: web-config
  namespace: shop
data:
  LOG_LEVEL: info
  CACHE_TTL_SECONDS: "300"
  app.yaml: |
    listen: ":8080"
    features:
      checkout: true
```

A ConfigMap has no `spec` and no `status`. No controller acts on it. It is stored data, waiting for something to read it.

- **`data`** maps keys to UTF-8 strings. Values are always strings, so numbers and booleans need quotes. Kubernetes does not care whether a value is one word or a whole file.
- **`binaryData`** maps keys to arbitrary bytes, written as base64. A key may not appear in both maps.
- **Keys** may contain letters, digits, `-`, `_` and `.`, up to 253 characters. A key may not be `.` or start with `..`, because keys become file names, and the kubelet reserves names that start with two dots.
- **`immutable`** is optional and explained below.

You can also let kubectl build one:

```bash
kubectl create configmap web-config --from-file=app.yaml --from-literal=LOG_LEVEL=info
kubectl create configmap web-config --from-env-file=web.env
```

`--from-file` creates one key per file and uses the file name as the key. `--from-env-file` creates one key per `KEY=value` line. The two cannot be combined in one command. To keep the result in Git, add `--dry-run=client -o yaml` and save the output.

### The size limit

All values of one ConfigMap or Secret together may be at most **1 MiB** (1,048,576 bytes). The documentation gives the reason: very large objects could exhaust the memory of the API server and the kubelet. Three details matter near the limit (derived from `ValidateConfigMap` and `ValidateSecret`):

- The sum counts decoded bytes, not the longer base64 text.
- The sum counts values only, not the keys.
- Plain `kubectl apply` fails much earlier, at 256 KiB, because it stores a copy of the manifest in an annotation. Use server-side apply for larger objects ([[06 - Declarative Management and Server-Side Apply]]).

If you come close to the limit, the data is probably not configuration. The documentation suggests a volume, a database or a file service. For a fixed data set, an image is another option.

### Same namespace only

A pod can refer only to ConfigMaps and Secrets in its own namespace. The kubelet fetches them with its own rights. If a pod could name a Secret in another namespace, anyone who may create a pod could borrow those rights ([[07 - Namespaces, Labels, Annotations and Selectors]]).

Static pods cannot refer to either type. The kubelet reads static pods from local files, and they must be able to start without an API server.

## The Secret object

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: db
  namespace: shop
type: Opaque
data:
  username: c2hvcA==
stringData:
  password: example-only
```

- **`data`** maps keys to base64-encoded bytes. There is no separate `binaryData`, because every value is treated as bytes.
- **`stringData`** accepts plain text. It is write-only. The API server merges it into `data` on every write, `stringData` wins if a key is in both, and you never get it back in a read.
- **`type`** says what the Secret is for. It cannot be changed later.

> [!warning] Base64 is not encryption
> Base64 exists because JSON and YAML cannot carry arbitrary bytes. It has no key. `c2hvcA==` is `shop`, and anyone can decode it. The documentation says it plainly: base64 provides no additional confidentiality over plain text. Never commit a Secret manifest with real values to a repository.

> [!warning] By default, a Secret is stored unencrypted
> Documented: Secrets are stored unencrypted in etcd (the cluster's database) unless an administrator configures encryption at rest. In addition, anyone who may create a pod in a namespace can read every Secret in that namespace, by mounting it.

**`stringData` and server-side apply.** The documentation warns that the two do not work well together. The API server never stores `stringData`, only the merged `data`. So if you remove a key from `stringData` in your manifest, nothing tells the API server to remove it from `data`. Prefer `data` when you use server-side apply.

**The newline trap.** `echo 'secret' | base64` encodes a newline as part of the password. Use `echo -n` or `printf`, and `base64 -w 0` on Linux so that long values are not split over several lines.

### What is different from a ConfigMap

| | ConfigMap | Secret |
|---|---|---|
| Values in the manifest | Text, binary data separate | Base64 bytes |
| `kubectl get` and `kubectl describe` | `describe` prints the values | Both hide the values, unless you ask with `-o yaml` or similar |
| On the node | Files on the node's disk | Files in `tmpfs`, a file system in memory |
| Permissions | Resource `configmaps` | Resource `secrets`, not included in the default `view` role |
| `type` field | No | Yes |

The value of a separate type is that you can treat it differently: other permissions, encryption for this one resource type, and tools that know what to hide. The protection comes from those measures, not from the object.

### Secret types

The type tells programs which keys to expect. For the built-in types the API server checks that the keys exist:

| Type | Required content | Used for |
|---|---|---|
| `Opaque` (default) | Nothing | Anything |
| `kubernetes.io/tls` | `tls.crt` and `tls.key` | Certificates, for example for an Ingress |
| `kubernetes.io/dockerconfigjson` | `.dockerconfigjson`, valid JSON | Registry logins, named in `imagePullSecrets` |
| `kubernetes.io/dockercfg` | `.dockercfg`, valid JSON | The older format of the same |
| `kubernetes.io/basic-auth` | At least one of `username`, `password` | Basic authentication |
| `kubernetes.io/ssh-auth` | `ssh-privatekey`, not empty | SSH keys |
| `kubernetes.io/service-account-token` | Annotation `kubernetes.io/service-account.name` | Legacy long-lived tokens. A controller fills in the token |
| `bootstrap.kubernetes.io/token` | `token-id` and `token-secret` (documented) | Joining nodes ([[02 - Building a Cluster with kubeadm]]) |

The checks are shallow. An expired certificate, or a registry login for the wrong server, is accepted. You can also invent your own type. Kubernetes does not check it, and the documentation recommends a domain prefix, such as `example.com/api-credentials`.

> [!info] Avoid the service account token type
> Such a token does not expire. Documented: use it only if you cannot use the TokenRequest API and accept a permanent credential in a readable object. See [[04 - Service Accounts and Workload Identity]].

## Into the container as environment variables

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      envFrom:
        - configMapRef:
            name: web-config
        - prefix: DB_
          secretRef:
            name: db
      env:
        - name: LOG_LEVEL
          value: debug
        - name: CACHE_TTL
          valueFrom:
            configMapKeyRef:
              name: web-config
              key: CACHE_TTL_SECONDS
        - name: SEARCH_KEY
          valueFrom:
            secretKeyRef:
              name: search
              key: api-key
              optional: true
```

`envFrom` imports every key, with an optional `prefix`. Here the keys `username` and `password` become `DB_username` and `DB_password`. `env` with `valueFrom` picks one key and can rename it. Precedence, the `$(NAME)` syntax and the variables for Services are explained in [[01 - Pods]].

What the kubelet does, each time it is about to create a container (derived from `makeEnvironmentVariables`):

1. It processes the `envFrom` sources in order. A later source overwrites an earlier one.
2. It processes the `env` list in order. These entries overwrite `envFrom`, so `LOG_LEVEL` is `debug` above.
3. It adds the variables for Services, unless a variable with that name already exists.
4. It passes the finished list to the container runtime.

The consequences:

- **Variables are a snapshot per container start.** Linux copies the environment into a process when the process starts, and nothing outside can replace it afterwards.
- **A restart of the container reads the new value.** The pod does not have to be replaced. This has an unpleasant side: if you edit a ConfigMap and one of three replicas crashes, that replica comes back with the new values while the others keep the old ones.
- **`binaryData` is never imported.** Only `data` is used for variables.
- **References are not expanded inside imported values.** If a ConfigMap value contains `$(HOST)`, it stays as text. Only `value`, `command` and `args` in the pod are expanded.

**Names.** Since v1.34 a variable name may be any printable ASCII text without `=` (KEP-4369). Every valid ConfigMap key is therefore a valid variable name, including `app.yaml` or `1st`. The process receives them, but a shell cannot refer to `$app.yaml`. So `envFrom` on a ConfigMap that also holds whole files puts those files into the environment. Keep variables and files in separate ConfigMaps.

**Size.** Linux limits a single environment string, name included, to 32 memory pages, which is 128 KiB with 4 KiB pages (`execve(2)`). A longer value can be stored in a ConfigMap, but a process cannot be started with it.

### Command and arguments

There is no separate mechanism. Define a variable, then use it:

```yaml
command: ["/app/web"]
args: ["--log-level=$(LOG_LEVEL)"]
```

Do not do this with a Secret. Arguments are visible in the process list to everyone who can see the process.

### Variables from a file

A fourth source, `fileKeyRef`, reads a variable from a file in an `emptyDir` volume. An init container can compute or fetch a value and hand it over, without a shell wrapper in the main container. It is beta and on by default since v1.35 (feature gate `EnvFiles`).

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: env-from-file
spec:
  restartPolicy: Never
  initContainers:
    - name: prepare
      image: registry.example.com/tools:2.0.0
      command: ["sh", "-c", "echo \"REGION='eu-1'\" > /work/app.env"]
      volumeMounts:
        - name: work
          mountPath: /work
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      env:
        - name: REGION
          valueFrom:
            fileKeyRef:
              volumeName: work
              path: app.env
              key: REGION
  volumes:
    - name: work
      emptyDir: {}
```

The volume must be an `emptyDir`, and the consuming container does not need to mount it. The format is strict: `NAME='value'`, with single quotes and no spaces around `=`. Unquoted and double-quoted values are errors. The documentation advises against using it for confidential values, because an `emptyDir` lacks the protection of a Secret.

## Into the container as files

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      args: ["--config=/etc/web/app.yaml"]
      volumeMounts:
        - name: config
          mountPath: /etc/web
          readOnly: true
        - name: db
          mountPath: /etc/web-db
          readOnly: true
  volumes:
    - name: config
      configMap:
        name: web-config
        items:
          - key: app.yaml
            path: app.yaml
    - name: db
      secret:
        secretName: db
        defaultMode: 0440
```

- Without `items`, every key becomes a file. With `items`, only the listed keys do, and `path` may contain subdirectories.
- These volumes are always read-only. An image whose start script edits its configuration in place must copy the file to an `emptyDir` first.
- The volume hides whatever the image has at `mountPath`. Mount it on a directory of its own.
- The field is `configMap.name` but `secret.secretName`. In a projected volume, both are `name`.

### Permissions

Files get mode `0644` unless you set `defaultMode`, or `mode` for a single item. YAML accepts octal numbers. JSON does not, so write `256` there for `0400`. By default the files belong to root. A container that runs as another user therefore cannot read a file with mode `0400`. There are two solutions:

- **Group access.** Set `securityContext.fsGroup` on the pod. The kubelet gives the files to that group and adds read permission for it. Mode `0400` becomes `0440`.
- **Ownership.** Set `defaultUser` on the volume, or `user` on an item, to the user ID of the container. This is beta and on by default since v1.38 (feature gate `AtomicWriteVolumeUserFields`). KEP-5936 gives the reason: some programs have strict rules for file ownership, for example `sshd` for its host keys and MongoDB for its key files. The old workaround was an init container that ran `chown` as root, which the `restricted` Pod Security Standard forbids.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: strict-owner
spec:
  securityContext:
    runAsUser: 1000
    runAsNonRoot: true
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: key
          mountPath: /etc/key
          readOnly: true
  volumes:
    - name: key
      secret:
        secretName: signing-key
        defaultMode: 0400
        defaultUser: 1000
```

### Optional and missing sources

| Situation | Required (default) | `optional: true` |
|---|---|---|
| Object missing, used in `env` or `envFrom` | Container waits with `CreateContainerConfigError` | Variable is not set |
| Key missing, used in `env` | Same | Variable is not set |
| Object missing, used as a volume | Container waits in `ContainerCreating`, event `FailedMount` | Empty directory |
| Key in `items` missing | Same | That file is absent |

A required source that is missing is not a permanent failure. The kubelet keeps trying, and the pod starts once the object exists. So the order in which you apply a ConfigMap and a Deployment does not matter in the end.

Use `optional` only if the application has a sensible default. Otherwise it turns a clear error at startup into a strange behaviour later.

## How a mounted volume is written

A program could read its configuration at any moment, so the kubelet must never show it a half-written file, or a mix of old and new files. It solves this with one level of symbolic links. For a volume with the keys `app.yaml` and `limits.yaml`, the directory looks like this (names are illustrative):

```text
/etc/web/
  ..2026_12_28_09_15_02.1234567890/     the real files
      app.yaml
      limits.yaml
  ..data      -> ..2026_12_28_09_15_02.1234567890
  app.yaml    -> ..data/app.yaml
  limits.yaml -> ..data/limits.yaml
```

To update, the kubelet's **atomic writer** does the following:

1. Compare the new content with the files on disk. If nothing differs, stop.
2. Create a new directory with a new timestamp and write **all** files into it.
3. Set permissions and ownership.
4. Create a link `..data_tmp` that points to the new directory.
5. Rename `..data_tmp` to `..data`. On Linux, a rename replaces the old name in one indivisible step.
6. Add links for new keys, and remove links for deleted keys.
7. Delete the old directory.

Step 5 is the whole trick. Before it, every path leads to the old files. After it, every path leads to the new ones. The visible links, such as `app.yaml`, never change.

What this guarantees, and what it does not:

- **One file is always complete.** If a program has the old file open, it can finish reading it, because Linux keeps an open file until it is closed.
- **Two files may come from different versions.** A program that opens `tls.crt` before the swap and `tls.key` after it gets a pair that does not match. The documentation describes this risk for pod certificates and recommends a single combined file. If you must use two files, check that they match, and read them again if not.
- **Watch the directory, not the file.** `inotify` is the Linux mechanism that reports file changes. A watch on `app.yaml` follows the links to the old file, and that file is never modified, only deleted. Watch the mount directory for the change of `..data`. The kubelet's source code names this as the intended way.

### Why `subPath` files never change

```yaml
volumeMounts:
  - name: config
    mountPath: /etc/nginx/nginx.conf
    subPath: nginx.conf
```

`subPath` mounts one file into a directory of the image without hiding its other files. The price is documented: such a container receives no updates.

The atomic writer explains why. When the container is created, the kubelet follows all links to the real file inside the timestamped directory, and mounts exactly that file. The mount is attached to the file, not to the path. A later swap of `..data` changes a link that this mount does not use.

When the container restarts in the same pod, the kubelet resolves the path again and mounts the new file (derived from `doBindSubPath`). So `subPath` behaves like an environment variable: a snapshot per container start.

## How an update reaches the node

### The path of an update

```mermaid
sequenceDiagram
    participant U as User
    participant A as API server
    participant C as Kubelet cache
    participant W as Kubelet pod worker
    participant V as Kubelet volume manager
    participant F as Files in the pod
    U->>A: Update ConfigMap web-config
    A-->>C: Watch event with the new object
    Note over C,W: Nothing happens yet
    W->>V: Periodic sync: process this pod's volumes again
    V->>C: Read web-config from the cache
    V->>F: Write new directory, swap ..data
```

There are two independent steps, and the second one is slow:

1. **The kubelet learns about the change.** With the default strategy, `Watch`, it holds one watch (an open request that streams changes) for each ConfigMap and Secret that its pods refer to. The new version arrives almost at once.
2. **The kubelet processes the volume again.** The watch event only updates the cache. It does not wake the pod. The files are compared when the kubelet next synchronizes the pod. The interval is `syncFrequency`, 1 minute by default. The kubelet adds a random extra of up to 50%, so that not all pods are processed together. The gap between two syncs is therefore 60 to 90 seconds (derived from `completeWork` in `pkg/kubelet/pod_workers.go`).

The documentation states the upper bound as the sync period plus the propagation delay of the cache. Any other reason to synchronize the pod also refreshes the files. That is why the documentation recommends changing an annotation of the pod if you need the update immediately.

The design has an advantage (my reading of the code, not a documented reason). Some volume contents change without a watch event, for example a token that is about to expire. One periodic pass handles all of them, and it repairs an earlier failed attempt as well. It is the same idea as in every controller: compare the desired and the observed state again and again ([[01 - How Kubernetes Works - From kubectl apply to a Running Container]]).

### The three strategies

The kubelet configuration field `configMapAndSecretChangeDetectionStrategy` selects how step 1 works:

| Value | How it reads | Extra delay | Cost |
|---|---|---|---|
| `Watch` (default) | One watch per object and node | Very small | Many open watches |
| `Cache` | Fetches again when the cached copy is too old | Up to the cache's lifetime | Repeated requests |
| `Get` | Asks the API server every time | None | Most requests |

With `Watch`, an object that is used only for environment variables is not needed after the containers have started. The kubelet stops such a watch when nothing has asked for the object during five sync periods, and starts it again when a container restarts.

The kubelet can read only what it needs. The Node authorizer allows it to get a ConfigMap or Secret only if a pod bound to that node refers to it ([[03 - Authorization and RBAC]]).

### When the source is deleted

These cases are derived from the volume plugins in v1.38.0:

- **Required source deleted.** The kubelet fails before it touches the volume. The old files stay, the running application notices nothing, and the pod collects `FailedMount` events. New pods cannot start. With environment variables there is no event at all, until a container restarts and hangs in `CreateContainerConfigError`.
- **Optional source deleted.** The kubelet treats it as empty and **removes the files** from the running pod.

> [!warning] A deleted ConfigMap is a delayed outage
> Everything looks healthy after the deletion, because running pods keep their data. The failure comes with the next node drain, scale-up or crash. Before you delete one, search all pod templates for its name, including old ReplicaSets that you may want to roll back to.

## Immutable ConfigMaps and Secrets

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: web-config-v7
  namespace: shop
immutable: true
data:
  LOG_LEVEL: info
```

With `immutable: true`, the API server rejects every change to `data`, `binaryData` and to `immutable` itself. Labels and annotations can still change. The field is stable since v1.21. You can set it on an existing object, but you can never remove it. The only way back is to delete the object.

KEP-1412 gives two reasons for the feature:

1. **Safety.** An update of a mounted object reaches all pods within about a minute, with no gradual rollout. One bad edit can break every replica at once.
2. **Load.** The kubelet closes its watch once it has seen that the object is immutable. The documentation recommends this for clusters with tens of thousands of unique mounts.

> [!danger] Do not recreate an immutable object under the same name
> The kubelet never asks again for an object that it knows to be immutable. If you delete `web-config-v7` and create it with other content, a node that has the old version in its cache keeps using it. It drops the entry only when the last pod on that node that refers to the name is gone (derived from `watch_based_manager.go`). In a rolling update, a new pod can land on such a node next to an old pod and start with the **old** data, while its siblings on other nodes get the new data. The documentation lists the ways out: use a new name, restart the kubelet on the affected nodes, or replace those nodes. Use a new name.

## The downward API

An application often needs to know something about its own pod: a name for its log lines, its IP address to register itself, its memory limit to size a cache. It could ask the API server, but then it would need a client library, a token and permissions, and it would be tied to Kubernetes. The **downward API** hands these values down as plain variables and files. It is not an API that you call.

### Pod fields: `fieldRef`

| Field | Variable | File |
|---|---|---|
| `metadata.name`, `metadata.namespace`, `metadata.uid` | Yes | Yes |
| `metadata.labels['<key>']`, `metadata.annotations['<key>']` | Yes | Yes |
| `metadata.labels`, `metadata.annotations` (all of them) | No | Yes |
| `spec.nodeName`, `spec.serviceAccountName` | Yes | No |
| `status.podIP`, `status.podIPs`, `status.hostIP`, `status.hostIPs` | Yes | No |

No other field is available. The `IPs` variants contain all addresses, separated by commas. Labels and annotations as a file have one `key="value"` line each, sorted by key, with special characters escaped.

Prefer files for labels and annotations. They can change while the pod runs, and only a file can show the change. A single label that does not exist gives an empty value and no error.

### Container resources: `resourceFieldRef`

You can read `requests` and `limits` for `cpu`, `memory`, `ephemeral-storage` and `hugepages-<size>`. In a volume, `containerName` is required, because the volume belongs to the pod. In a variable, it defaults to the container itself.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
  labels:
    app: web
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          cpu: 250m
          memory: 256Mi
        limits:
          memory: 512Mi
      env:
        - name: POD_NAME
          valueFrom:
            fieldRef:
              fieldPath: metadata.name
        - name: POD_IP
          valueFrom:
            fieldRef:
              fieldPath: status.podIP
        - name: MEMORY_LIMIT_MIB
          valueFrom:
            resourceFieldRef:
              resource: limits.memory
              divisor: 1Mi
      volumeMounts:
        - name: podinfo
          mountPath: /etc/podinfo
          readOnly: true
  volumes:
    - name: podinfo
      downwardAPI:
        items:
          - path: labels
            fieldRef:
              fieldPath: metadata.labels
          - path: cpu-request-millicores
            resourceFieldRef:
              containerName: web
              resource: requests.cpu
              divisor: 1m
```

Two rules surprise people:

- **The result is divided by `divisor` and rounded up to a whole number.** The default divisor is `1`, which means whole CPUs, or bytes. A request of `250m` is therefore reported as `1`. For CPU, only the divisors `1` and `1m` are allowed. Use `1m`.
- **A missing CPU or memory limit is not reported as empty.** Documented: you get the node's allocatable amount, the part of the node that is available to pods. An application that starts one thread per CPU then starts as many as the whole node has. A missing request is reported as `0`.

If a container is resized in place, the documentation says that the volume is updated, but the variables are not until the container restarts ([[08 - Resource Requests, Limits and Quality of Service]]).

### The zone of the node

Node labels are not in the list above. There is an exception by a detour. When a pod is bound to a node, the admission plugin `PodTopologyLabels` copies the node's labels `topology.kubernetes.io/zone` and `topology.kubernetes.io/region` to the pod (beta, on by default since v1.35). From there you can read them with `metadata.labels['topology.kubernetes.io/zone']`. It is a copy made at binding time and does not follow later changes of the node.

## Projected volumes

A volume of type `projected` places several sources in one directory:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  serviceAccountName: web
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: runtime
          mountPath: /etc/web
          readOnly: true
  volumes:
    - name: runtime
      projected:
        defaultMode: 0440
        sources:
          - configMap:
              name: web-config
              items:
                - key: app.yaml
                  path: app.yaml
          - secret:
              name: db
              items:
                - key: password
                  path: db/password
          - downwardAPI:
              items:
                - path: pod/labels
                  fieldRef:
                    fieldPath: metadata.labels
          - serviceAccountToken:
              path: token
              audience: https://vault.example.com
              expirationSeconds: 3600
```

Why use it instead of several volumes? The application gets one directory, and the atomic writer swaps all sources together. The whole volume is kept in memory, also the parts from ConfigMaps.

| Source | Content | State in v1.38 |
|---|---|---|
| `configMap`, `secret`, `downwardAPI` | As described above | Stable |
| `serviceAccountToken` | A short-lived token for the pod's service account | Stable |
| `clusterTrustBundle` | Certificates of authorities to trust | Stable, on by default since v1.37 |
| `podCertificate` | A private key and certificate, renewed by the kubelet | Stable, on by default since v1.37 |

If two explicit `path` values are the same, the API server rejects the pod. If you leave out `items`, it cannot know the keys, and the check is not possible. Then the source that is listed later silently wins (derived from `collectData`). List `items` when you combine sources.

### Service account tokens in outline

The kubelet requests the token from the API server for this one pod. `audience` names the system that should accept it, and other systems should reject it. The default audience is the API server. `expirationSeconds` defaults to 3600 and must be at least 600. The token becomes invalid when the pod is deleted. The kubelet replaces it when it is older than 80% of its lifetime or older than 24 hours, so the application must read the file again from time to time.

Almost every pod already has such a volume. An admission plugin adds one named `kube-api-access-<suffix>`, which combines a token, the certificate authority from the ConfigMap `kube-root-ca.crt`, and the namespace from the downward API. It is mounted at `/var/run/secrets/kubernetes.io/serviceaccount`. How to turn it off, and how other systems verify such tokens, is in [[04 - Service Accounts and Workload Identity]].

## Variables, files or the API

| | Variables | Files | Reading from the API |
|---|---|---|---|
| Changes without a restart | No | Yes | Yes, immediately with a watch |
| Needs changes in the application | No | Little | Yes, plus a token and permissions |
| Other namespaces | No | No | Yes, if permitted |
| Large or structured data | Poor | Good | Good |
| Exposure of a Secret | Inherited by child processes, often printed in crash reports | Only what opens the file | In the application's memory |

Rule of thumb: use variables for a few simple settings, files for everything structured and for Secrets, and the API only for programs that are Kubernetes clients anyway, such as controllers. To test the choice for Secrets, run your application's debug page or crash report and see whether it prints the environment.

## Rolling out a configuration change

Changing a ConfigMap in place looks convenient and has four weaknesses:

- **No gradual rollout.** Mounted files change in all replicas within about a minute and a half. No readiness probe stops the process after the first failure.
- **No rollback.** `kubectl rollout undo` restores the pod template. The template contains only the name.
- **Mixed state.** Replicas that restarted have new variables. The others have old ones.
- **Delayed failure.** If the application reads its file only at startup, a syntax error stays hidden until the next restart, which may be weeks later during a node upgrade.

### The patterns

| Pattern | How it works | Gradual | Rollback | Weakness |
|---|---|---|---|---|
| **New name per version** | Create `web-config-v8` and change the reference in the template | Yes | Yes | Old objects must be cleaned up |
| **Hash in an annotation** | A tool writes a hash of the content into the template's annotations | Yes | No, the old content is gone | Old pods that restart get the new content |
| **`kubectl rollout restart`** | kubectl writes a timestamp into the template's annotations | Yes | No | A manual step that is easily forgotten |
| **Application reloads** | The application watches the mounted directory | No | No | Needs code that validates before it switches |
| **Reload controller** | A third-party controller watches the objects and triggers a rollout | Yes | No | One more component with access to your Secrets |

The first three use the same mechanism: the pod template changes, so the Deployment controller creates a new ReplicaSet ([[04 - ReplicaSets and Deployments]]).

**New name per version** is the only one in which old and new configuration exist at the same time. Each ReplicaSet refers to its own version. A rollback works because the old ReplicaSet still names the old object. Combine it with `immutable: true`.

You do not have to invent the names. Kustomize generates ConfigMaps and Secrets with a hash of the content in the name and updates the references ([[01 - Kustomize]]). `kubectl create configmap --append-hash` adds the hash to the name, but the references are your task.

> [!warning] Keep old versions as long as old ReplicaSets
> If a tool deletes `web-config-v7` as soon as `web-config-v8` is applied, two things break. During the rollout, a replacement for a lost old pod cannot start. After it, a rollback cannot start any pod. Keep at least as many versions as you want to be able to roll back.

**Application reloads** is the right choice when a restart is expensive, or for certificates and tokens that rotate by themselves. A good implementation validates the new content first, keeps the old one if it is invalid, and reports the version in use as a metric.

## Worked examples

> [!info] These examples are illustrative
> Nothing here was run on a cluster. Times and values were calculated from the defaults and formulas in the v1.38.0 source.

### Example 1: when does the new file arrive?

The strategy is `Watch` and `syncFrequency` is 1 minute. The kubelet last synchronized the pod at t = -10 s and picked a gap of 80 s, within its range of 60 to 90 s.

1. t = 0 s: you apply the changed `web-config`. The API server stores it.
2. Shortly after: the watch event reaches the kubelet's cache. The files are still old.
3. t = -10 + 80 = 70 s: the pod is synchronized. The kubelet marks its volumes for processing.
4. The two loops of the volume manager run every 100 ms each. The atomic writer finds a difference and swaps `..data` at about t = 70.2 s.
5. Your application notices when it next checks.

The worst case for steps 1 to 4 is a sync just before the change with the longest gap, about 90 s. Three replicas on three nodes have independent timers, so for up to a minute and a half they can run with different files. An application that compares configuration between replicas must tolerate this.

### Example 2: downward API arithmetic

The container has `requests: {cpu: 250m, memory: 256Mi}` and `limits: {memory: 512Mi}`. The node's allocatable CPU is `3920m`.

| Resource | Divisor | Calculation | Result |
|---|---|---|---|
| `requests.cpu` | Default `1` | 250m / 1000m = 0.25, rounded up | `1` |
| `requests.cpu` | `1m` | 250 / 1 | `250` |
| `limits.memory` | Default `1` | 512 x 1,048,576 | `536870912` |
| `limits.memory` | `1Mi` | 512 / 1 | `512` |
| `limits.memory` | `1Gi` | 0.5, rounded up | `1` |
| `limits.cpu` (not set) | `1` | Node value 3920m / 1000m = 3.92, rounded up | `4` |

The first and the fifth row are wrong by a factor of four and two. The last row describes the node and not the container.

### Example 3: a file of 900 KiB

A binary file of 900 KiB has 921,600 bytes. As base64 it needs 921,600 / 3 x 4 = 1,228,800 characters, more than 1 MiB.

- **Is the ConfigMap valid?** Yes. The limit applies to the decoded 921,600 bytes, which are less than 1,048,576.
- **Can you use plain `kubectl apply`?** No. The copy in the annotation would be larger than the 262,144 bytes allowed for annotations.
- **Can it be a variable?** No. It would have to be in `data` and shorter than 128 KiB.

### Example 4: a versioned rollout that fails, and its rollback

The Deployment `web` has 3 replicas and uses `web-config-v7`. The new `web-config-v8` contains a syntax error.

1. You apply `web-config-v8` and the Deployment with the new name. The template has changed, so the Deployment controller creates a second ReplicaSet and scales it to 1. With the default limits it may add one pod and may not remove any.
2. The kubelet mounts `web-config-v8`. The application fails to parse it and exits. The pod never becomes ready.
3. The Deployment controller does not continue. Three old pods keep serving with `web-config-v7`.
4. `kubectl rollout undo deployment/web` restores the template with `web-config-v7`. That object still exists, so nothing else is needed.

With an edit in place, all three replicas would have received the broken file, and `undo` would have had no effect on it.

## Good practice

- **Version the name and set `immutable: true`** for anything that a rollout should control. Documented: changing the name and moving the pods to it is one of the recommended ways to change an immutable ConfigMap. Rule of thumb: make it the default for all of them. To test, break a value on purpose in a test cluster and see whether the rollout stops at the first pod.
- **Validate configuration before it is applied.** Rule of thumb: Kubernetes checks the keys but never the meaning of a value. Run the application's own check in the pipeline. To test the pipeline, feed it a file with a syntax error.
- **Let the application stop at startup if the configuration is invalid.** Rule of thumb: a crash during a rollout is contained by the rollout. A silent fallback to defaults is not. To test, start it with a broken file and look at the exit code.
- **Mount directories, not `subPath` files,** if you want updates. Documented: `subPath` mounts do not receive them.
- **Give a Secret only to the container that needs it.** Documented: define the mount or variable only in that container, so that the others cannot read it.
- **Set divisors explicitly** in `resourceFieldRef`. Rule of thumb: `1m` for CPU and `1Mi` for memory avoid the rounding traps. To test, print the values in a container with small requests.
- **Set limits, or do not use `limits.*` from the downward API.** Rule of thumb: without a limit you size your application for the whole node. To test, compare the value with the output of `kubectl describe node`.
- **Limit the number of objects with a ResourceQuota.** Documented: many small Secrets can exhaust memory just as a few large ones can.
- **Never print the whole environment.** Rule of thumb: startup banners and crash reports are the most common way in which variables end up in logs. To test, search your logs for a known test password.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod waits with `CreateContainerConfigError`, message `configmap "web-config" not found` | The object is missing in the pod's namespace | Create it, or correct the name. The pod then starts by itself |
| Same reason, message `couldn't find key X in ConfigMap shop/web-config` | The key does not exist, often a different spelling | Correct the key, or mark it `optional` |
| Pod stays in `ContainerCreating`, event `FailedMount` | Volume source or a key in `items` is missing | As above |
| ConfigMap changed, application unchanged | Used as a variable or with `subPath`, or the application does not reload | Trigger a rollout |
| Files update, but the file watcher never fires a second time | The watch is on the file, not on the directory | Watch the mount directory |
| Replicas behave differently after a ConfigMap edit | Some containers have restarted since | Trigger a rollout, then version the names |
| New pods on some nodes have old data | An immutable object was recreated under the same name | Use a new name |
| `permission denied` when reading a Secret file | Mode without access for the container's user, owner is root | `fsGroup` or `defaultUser` |
| `read-only file system` at startup | The image wants to edit its configuration | Copy it to an `emptyDir` in an init container |
| Other files in the directory have disappeared | The volume hides the image's directory | Mount elsewhere, or use `subPath` and accept no updates |
| Login fails although the password looks right | A newline was encoded with it | Encode with `printf` or `echo -n` |
| ``field is immutable when `immutable` is set`` | Change to an immutable object | Create a new object with a new name |
| Rollback starts pods that cannot start | The old ConfigMap was deleted | Restore it from Git, and keep old versions |
| Application starts far too many threads | `limits.cpu` without a limit reports the node | Set a limit, or configure the number |
| Apply fails because annotations are too long | Client-side apply of a large object | Use server-side apply |

## Debugging

Go from the source to the process, and stop at the first step that is wrong.

1. **Is the object right?** Look at it in the pod's namespace. For a Secret, list the keys and sizes without printing the values:

   ```bash
   kubectl -n shop get configmap web-config -o yaml
   kubectl -n shop describe secret db
   ```

   `describe` shows the size of each value in bytes. One byte more than you expect is usually a newline.

2. **Does the pod refer to it?** Look at the running pod and not at your manifest:

   ```bash
   kubectl -n shop get pod <pod> -o jsonpath='{.spec.volumes}'
   kubectl -n shop get pod <pod> -o jsonpath='{.spec.containers[*].envFrom}'
   ```

3. **Did the kubelet deliver it?** `kubectl -n shop describe pod <pod>` shows the waiting reason and the events. It does not print the waiting message. That text is in `status.containerStatuses[*].state.waiting.message` (use `-o yaml`), and the kubelet repeats it after `Error:` in a Warning event with the reason `Failed` (derived from `describeContainerState` in kubectl and `startContainer` in `pkg/kubelet/kuberuntime/kuberuntime_container.go`). `FailedMount` on a pod that is **running** means that updates no longer arrive, usually because the source was deleted.
4. **What does the container see?** Compare the target of `..data` with the time of your change. The directory name contains the time of the last write in UTC:

   ```bash
   kubectl -n shop exec <pod> -c web -- ls -la /etc/web
   kubectl -n shop exec <pod> -c web -- cat /etc/web/app.yaml
   ```

5. **What does the process use?** Variables belong to a process. `kubectl exec -- env` starts a new process with the container's configured environment, so it does not show changes that a start script made. Read `/proc/1/environ` for the main process (in a pod with a shared process namespace, its number is not 1). Take care with Secrets in the output.
6. **When did it start?** Compare `status.containerStatuses[*].state.running.startedAt` with the time of the change. A container that started earlier has old variables.

Who changed the object, and when, is in the `managedFields` of the object ([[06 - Declarative Management and Server-Side Apply]]) and in the audit log ([[03 - Events, Audit Logs and Tracing]]).

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Keys that are not classic variable names | Such keys are not made available to the container (ConfigMaps; Secrets), and an event `InvalidEnvironmentVariableNames` lists them (Configure a Pod to Use a ConfigMap). The page Define Environment Variables for a Container allows all printable ASCII except `=` | Nothing is skipped, and the event no longer exists (`pkg/kubelet/kubelet_pods.go`). The relaxed rule is stable since v1.34 (KEP-4369) | The main text follows the page that agrees with the KEP. Expect every key of an `envFrom` source in the environment |
| How the kubelet caches ConfigMaps | A cache with a lifetime of 1 minute (Configure a Pod to Use a ConfigMap). The concept pages say `Watch` is the default | `Watch` (`pkg/kubelet/apis/config/v1beta1/defaults.go`) | The delay is about one sync period, not two minutes |
| Sync period | 1 minute by default | A random 60 to 90 seconds between syncs (`pkg/kubelet/pod_workers.go`) | Wait for at least 90 seconds before you suspect a fault |
| Variables after an update | A pod restart is required (ConfigMaps). The Secret task page says a restart of the container | A restart of the container is enough (`pkg/kubelet/kubelet_pods.go`) | A crash can bring in new values without any rollout |
| Values in a TLS Secret | The API server does not validate them (Secrets) | It accepts them, but returns a warning if certificate and key do not form a valid pair (`pkg/registry/core/secret/strategy.go`) | Read the warnings that kubectl prints |
| `node.alpha.kubernetes.io/ttl` | A deprecated label without effect (Well-Known Labels, Annotations and Taints) | An annotation, set by a controller according to cluster size (0 to 300 seconds). The kubelet uses it as cache lifetime if the strategy is `Cache` (`pkg/controller/ttl/ttl_controller.go`, `pkg/kubelet/util/manager/cache_based_manager.go`) | Only matters if you changed the strategy |
| CPU or memory limit missing, pod-level limit set | The node's allocatable amount is reported (Downward API) | A variable reports the pod-level limit. A volume reports the node's allocatable amount (`pkg/kubelet/kubelet_resources.go`, `pkg/volume/downwardapi/downwardapi.go`) | The same field can have two values in one pod. Set container limits if you read them |

## Checklist

- [ ] Nothing confidential is in a ConfigMap, and no real Secret is in Git
- [ ] Each ConfigMap or Secret that a rollout should control has a versioned name and `immutable: true`
- [ ] Old versions are kept as long as I may roll back to them
- [ ] Variables and whole files are in separate ConfigMaps
- [ ] I know for each consumer whether it sees updates: variable no, `subPath` no, volume yes
- [ ] The application either reloads, or a change triggers a rollout
- [ ] File watchers watch the directory
- [ ] The application checks its configuration at startup and exits if it is invalid
- [ ] File modes and ownership fit the user of the container
- [ ] Every `resourceFieldRef` has an explicit divisor, and the limits it reads are set
- [ ] `optional: true` is used only where the application has a real default
- [ ] Combined sources in a projected volume list their `items`

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Measure the delay.** Goal: see the two steps of an update. Mount one ConfigMap in a pod in three ways: as a volume, as a `subPath` file and as a variable. Change it and record when each of them changes. Repeat it several times, and then once with a changed pod annotation right after the edit. Observe how the times spread, and what a container restart changes.
2. **Look at the swap.** Goal: understand the atomic writer. Observe the links in a mounted volume before and after an update, and after you removed a key. Find out what a program sees that keeps the old file open.
3. **Break a rollout twice.** Goal: compare editing in place with versioned names. Give a Deployment a configuration that makes the application exit, once with each method. Observe how many replicas are affected, when they are affected, and what a rollback does.
4. **Mislead an application.** Goal: learn the rounding rules. Expose `limits.cpu` and `requests.cpu` of a container with small requests and no limits, with and without a divisor. Explain every number you see.

## Sources

Official documentation (kubernetes.io), read from the website source of 2026-12-27:

- ConfigMaps: `/docs/concepts/configuration/configmap/`
- Secrets: `/docs/concepts/configuration/secret/`
- Good practices for Kubernetes Secrets: `/docs/concepts/security/secrets-good-practices/`
- Downward API: `/docs/concepts/workloads/pods/downward-api/`
- Projected Volumes: `/docs/concepts/storage/projected-volumes/`
- Volumes: `/docs/concepts/storage/volumes/`, and the volume types reference: `/docs/reference/storage/volume-types/`
- Configure a Pod to Use a ConfigMap: `/docs/tasks/configure-pod-container/configure-pod-configmap/`
- Updating Configuration via a ConfigMap: `/docs/tutorials/configuration/updating-configuration-via-a-configmap/`
- Distribute Credentials Securely Using Secrets: `/docs/tasks/inject-data-application/distribute-credentials-secure/`
- Managing Secrets using kubectl and using a configuration file: `/docs/tasks/configmap-secret/`
- Define Environment Variables for a Container: `/docs/tasks/inject-data-application/define-environment-variable-container/`
- Define Environment Variable Values Using An Init Container: `/docs/tasks/inject-data-application/define-environment-variable-via-file/`
- Expose Pod Information to Containers Through Files: `/docs/tasks/inject-data-application/downward-api-volume-expose-pod-information/`
- Configure Service Accounts for Pods: `/docs/tasks/configure-pod-container/configure-service-account/`, and Managing Service Accounts: `/docs/reference/access-authn-authz/service-accounts-admin/`
- Admission Control in Kubernetes (`PodTopologyLabels`): `/docs/reference/access-authn-authz/admission-controllers/`
- Using RBAC Authorization (default roles): `/docs/reference/access-authn-authz/rbac/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Declarative Management of Kubernetes Objects Using Kustomize: `/docs/tasks/manage-kubernetes-objects/kustomization/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`

Kubernetes Enhancement Proposals:

- KEP-1412 Immutable Secrets and ConfigMaps, KEP-4369 Allow Special Characters Environment Variable, KEP-4742 (node topology labels through the downward API), KEP-5936 Add User Fields to Atomic Write Volumes, KEP-3721 Support for Env Files

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/apis/core/validation/validation.go` (keys, sizes, Secret types, immutability, field paths, divisors), `pkg/apis/core/v1/conversion.go` (`stringData`), `pkg/registry/core/secret/strategy.go`
- `staging/src/k8s.io/api/core/v1/types.go` (field descriptions and defaults), `staging/src/k8s.io/apimachinery/pkg/util/validation/validation.go` (key and variable names)
- `pkg/kubelet/kubelet_pods.go` (`makeEnvironmentVariables`), `pkg/kubelet/kubelet_resources.go`, `pkg/api/v1/resource/helpers.go` (rounding), `pkg/fieldpath/fieldpath.go`
- `pkg/volume/util/atomic_writer.go`, `pkg/volume/configmap/configmap.go`, `pkg/volume/secret/secret.go`, `pkg/volume/projected/projected.go`, `pkg/volume/downwardapi/downwardapi.go`, `pkg/volume/volume_linux.go` (group permissions), `pkg/volume/util/subpath/subpath_linux.go`
- `pkg/kubelet/util/manager/watch_based_manager.go`, `pkg/kubelet/util/manager/cache_based_manager.go`, `pkg/kubelet/pod_workers.go`, `pkg/kubelet/volumemanager/volume_manager.go`, `pkg/kubelet/token/token_manager.go`
- `plugin/pkg/admission/serviceaccount/admission.go`, `plugin/pkg/auth/authorizer/node/node_authorizer.go`, `pkg/controller/ttl/ttl_controller.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other:

- Linux manual page `execve(2)`, limits on size of arguments and environment

## Self-check questions

1. You change a ConfigMap that a Deployment uses through `envFrom`. An hour later, two of three replicas use the old value and one uses the new value. What happened?
2. Why does a file mounted with `subPath` not change, while the same file in a normal volume does?
3. An application watches `/etc/web/app.yaml` with `inotify` and never reports a modification. Why, and what should it watch?
4. A container requests `100m` CPU. `resourceFieldRef` with `requests.cpu` and no divisor gives `1`. Is this a bug?
5. A colleague deletes an unused-looking ConfigMap. All pods stay healthy. Why is this no proof that it was unused?
6. You delete an immutable ConfigMap and create it again with new content under the same name. Which pods may see the old content?
7. Why does `kubectl rollout undo` repair a bad configuration with versioned names, but not after an edit in place?
8. A Secret is mounted with `defaultMode: 0400`, and the container runs as user 1000. What happens, and what are two fixes?

> [!success]- Answers
> 1. One container restarted after the change. The kubelet builds the environment at each container start, so only that replica has the new value.
> 2. The normal volume is reached through the link `..data`, which the kubelet swaps. The `subPath` mount is attached to the real file from the time when the container was created.
> 3. The watch follows the links to the real file, which is never modified, only replaced and deleted. It should watch the mount directory for the change of `..data`.
> 4. No. The default divisor is one whole CPU, and the result is rounded up. Use the divisor `1m` to get `100`.
> 5. Running pods keep their variables and mounted files. The deletion shows only when a container restarts or a new pod starts. For a mounted volume, `FailedMount` events are an early sign.
> 6. New pods on nodes where another pod still refers to that name, because the kubelet there keeps the immutable object in its cache. Pods that were already running keep the old content as well.
> 7. `undo` restores the old pod template. With versioned names, the template points to the old object, which still exists. After an edit in place, both templates point to the same changed object.
> 8. The file belongs to root, so user 1000 cannot read it. Set `fsGroup` on the pod, which adds group read access, or set `defaultUser: 1000` on the volume.

**Next:** [[10 - Disruptions, Eviction and Graceful Shutdown]]
