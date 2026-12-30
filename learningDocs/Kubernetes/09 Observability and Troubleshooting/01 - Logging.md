#kubernetes #operations

# Logging

> [!abstract] What you will learn
> - Where logs come from in a cluster: containers, node components and the control plane.
> - The complete path of one line, from a write on standard output to the output of `kubectl logs`, with every process and file in between.
> - What each `kubectl logs` option really does, and which logs it can never show.
> - How the kubelet rotates files, how to calculate disk use and history, and what happens to a reader during a rotation.
> - What node agents, sidecars and direct push cost, and what each of them loses.
> - How Fluent Bit, Vector and the OpenTelemetry Collector read the files, join split lines and add pod metadata.
> - Every point at which a log line can be lost or can block the program that wrote it.
> - How to configure and read the logs of the Kubernetes components themselves.

## Summary

Kubernetes does not have a logging system. It has a **file convention on each node** and an API that reads one of those files. Your program writes to standard output. The container runtime writes each line to a file under `/var/log/pods`, in a fixed format. The kubelet (the node agent) rotates the file and serves it to `kubectl logs`. Storing logs elsewhere, searching them and keeping them is your job. The documentation calls that part *cluster-level logging* and says that Kubernetes provides no native solution for it.

Five facts explain most surprises:

1. **`kubectl logs` reads one file.** It shows the current file of one container instance. Rotated files are never shown.
2. **The files belong to the pod.** When the pod is deleted or evicted, its logs on the node go too.
3. **Rotation does not wait for anybody.** The kubelet does not know whether a log agent has read a file. By default, a container keeps at most 5 files of about 10 MiB. For a chatty container that can be a few minutes.
4. **One line of your program can be several lines in the file.** The runtime splits long lines and marks the parts. A stack trace is many lines from the start. These are two different problems with two different fixes.
5. **Nothing in the chain gives an end-to-end guarantee.** You get "usually complete" by sizing buffers and measuring loss, not by default.

This file describes Kubernetes v1.38.0. Runtime details were checked against containerd v2.4.4. The collectors are Fluent Bit v5.2.2, Vector v0.64.0 and the OpenTelemetry Collector contrib distribution v0.167.0.

## The three sources of logs

| Source | Who writes | Where it lands on a Linux node with systemd | Who rotates |
|---|---|---|---|
| Containers of pods | The container runtime, for the container's standard output and standard error | `/var/log/pods/...` | The kubelet |
| Node components: kubelet, container runtime | The process itself | The systemd journal, read with `journalctl -u kubelet` | The journal's own limits |
| Control plane components in static pods | The component writes to standard error. The runtime does the rest | `/var/log/pods/kube-system_<component>-<node>_<hash>/...` | The kubelet |

A *static pod* is a pod that the kubelet starts from a file on the node ([[01 - Pods]]). Clusters built with kubeadm run the API server, the scheduler, the controller manager and etcd this way. Their logs are therefore ordinary container logs. They also stay readable on the node when the API server is down.

Two more records are often called logs, but they are produced and stored differently: **events** are API objects, and **audit logs** record every request to the API server. Both are covered in [[03 - Events, Audit Logs and Tracing]].

## The path of a container log line

```mermaid
flowchart LR
  P["Program: write to stdout"] --> Pipe["Pipe"]
  Pipe --> SH["Shim"]
  SH --> FF["FIFO"]
  FF --> CD["containerd: timestamp, stream, tag"]
  CD --> F["/var/log/pods/.../0.log"]
  F --> K["kubelet"]
  K --> A["API server"]
  A --> U["kubectl logs"]
  F --> AG["Log agent"]
  AG --> B["Log backend"]
```

### Step 1: the program writes

The container's standard output and standard error are pipes, not terminals (unless the container sets `tty: true`). This matters to the program. The C library buffers standard output in blocks when it is not a terminal (`setvbuf(3)`), and many language runtimes do something similar. Two effects follow:

- Lines arrive late and in bursts.
- Lines that are still in the program's own buffer are lost when it is killed with `SIGKILL`, for example by the out-of-memory killer. No log system can recover them.

Turn on line buffering in your logging library, or flush after each record.

### Step 2: the runtime adds a header

With containerd, a small process called the *shim* copies the pipe into a FIFO (a named pipe). The containerd daemon reads the FIFO and writes the file ([[04 - Container Runtimes - CRI, containerd and runc]]). The file format is part of the **CRI** (Container Runtime Interface, the API between kubelet and runtime), so every runtime produces the same one:

```text
2026-12-28T10:15:30.123456789Z stdout F GET /orders 200 12ms
2026-12-28T10:15:30.123998012Z stderr F warning: cache miss rate is high
2026-12-28T10:15:31.004410277Z stdout P {"level":"info","payload":"aaaaaaaa...
2026-12-28T10:15:31.004415903Z stdout F ...aaaa"}
```

| Field | Meaning |
|---|---|
| Timestamp | RFC 3339 with up to nine decimals. It is the moment at which **the runtime** wrote the record, not the moment at which the program logged it |
| Stream | `stdout` or `stderr` |
| Tag | `F` (full) for a complete line or the last part of one. `P` (partial) for a part that continues. The format allows more tags, separated by `:` |
| Content | Everything after the third space |

containerd cuts a line when it is longer than `max_container_log_line_size`, 16 KiB by default. Each part gets its own header and its own timestamp. A last piece without a newline at the end, as when a program ends in the middle of a line, is also written with `P` (derived from `internal/cri/io/logger.go`).

Standard output and standard error are read by two independent routines. So **the order between the two streams is not guaranteed**. Within one stream it is.

### Step 3: the file on the node

The kubelet chooses the path and tells the runtime. The runtime only writes.

```text
/var/log/pods/<namespace>_<pod name>_<pod UID>/<container name>/<restart count>.log
/var/log/containers/<pod name>_<namespace>_<container name>-<container ID>.log   (symbolic link)
```

- **The number is the restart count.** The first instance writes `0.log`, the next one `1.log`. If the runtime has lost its memory of the container, for example after a node reboot, the kubelet reads the directory and continues with the next number, so that an old file is not overwritten.
- **The links in `/var/log/containers` are a compatibility layer.** The source calls them "legacy". They exist because older agents expect them. Each link points to the current file only, never to rotated ones.
- **Names have a limit.** The kubelet cuts the link's name at 255 characters, and the container ID is at the end. If pod name, namespace and container name add up to more than 184 characters, the ID is damaged and an agent that parses it fails (derived from `pkg/kubelet/kuberuntime/legacy.go`). The path under `/var/log/pods` does not contain a container ID.
- **Static pods use a different UID.** For them, the UID in the path is a hash that the kubelet calculated from the manifest. The API shows a *mirror pod* with another UID. The annotation `kubernetes.io/config.mirror` on the mirror pod holds the hash. This detail breaks metadata lookups for exactly the pods of the control plane. See "Metadata" below.

The root directory can be changed with the kubelet setting `podLogsDir`. The documentation advises caution: many tools assume `/var/log/pods`, and if the directory is on a different filesystem from `/var`, the kubelet does not track its usage.

> [!info] Why files, and why the kubelet owns them
> When Docker was the only runtime, Docker wrote and rotated the logs. With the CRI there are several runtimes. KEP-2411 (a KEP is a Kubernetes Enhancement Proposal) gives the reasoning: the kubelet already decides the directory structure and hands it to the runtime, so it is the best place to manage the files, and one structure lets any agent work with any runtime. Shipping logs to remote storage is named as a non-goal.

### Step 4: `kubectl logs` asks for it

```mermaid
sequenceDiagram
  participant U as kubectl
  participant A as API server
  participant K as kubelet
  participant R as Runtime
  participant F as Log file
  U->>A: "GET pod web-x"
  U->>A: "GET pods/web-x/log?container=web&follow=true"
  A->>A: "authorize: get on pods/log"
  A->>K: "GET /containerLogs/shop/web-x/web?follow=true"
  K->>A: "is the API server allowed to do this? (cached)"
  K->>R: "ContainerStatus: log path"
  K->>F: "open, seek, read"
  F-->>K: "lines with headers"
  K-->>A: "content without headers"
  A-->>U: "plain text stream"
```

1. **kubectl** reads the pod and chooses a container: the one named with `-c`, or the one in the annotation `kubectl.kubernetes.io/default-container`, or the first in `spec.containers`. For a Deployment or another owner, it chooses **one** pod and prints `Found 3 pods, using pod/...`. Use `--all-pods` or a label selector for all of them.
2. **The API server** checks that the user may `get` the subresource `pods/log`. The default role `view` includes it. This is a read, so admission control does not run. The server treats all log requests as long-running, so its normal request timeout does not apply ([[01 - The API Server Request Path]]), and they bypass priority and fairness ([[04 - API Priority and Fairness]]). Since v1.38, the flag `--disable-pod-subresources=log` turns the endpoint off for everybody.
3. **The API server connects to the kubelet.** It reads the Node object for the address and port, and opens HTTPS to `/containerLogs/<namespace>/<pod>/<container>`. If the pod has no node yet, it answers `204 No Content`, and kubectl prints nothing at all.
4. **The kubelet authenticates and authorizes the API server**, not the user. This path has no subresource of its own, so the kubelet asks for `get` on `nodes/proxy` ([[03 - Cluster PKI and Certificates]]).
5. **The kubelet finds the container instance** in the pod's status, asks the runtime for its log path, opens the file and streams it. It removes the headers and joins partial lines.

The bytes go through the API server. A hundred people who follow busy logs are load on the control plane. That is one reason not to use this API as a log collector.

### What the options do

Everything below is derived from `staging/src/k8s.io/cri-client/pkg/logs`, `pkg/kubelet/kubelet_pods.go` and `kubectl/pkg/cmd/logs`.

| Option | Mechanism | What to know |
|---|---|---|
| none | Read the current file from start to end | At most about one rotation size. Right after a rotation it is almost empty |
| `--tail=N` | Read the file backwards in blocks of 1 KiB, count newlines, start there | It counts lines **of the file**. Every 16 KiB part of a long line counts. The default is all lines, but **10 when you use a selector** (`-l`) |
| `--since`, `--since-time` | Read from the start and skip records with an older header timestamp | The whole file is still read. `--since-time` is passed to the kubelet with a precision of one second |
| `--tail` with `--since` | First the tail position, then the time filter | You can get fewer than N lines, although older ones match |
| `--timestamps` | Print the header timestamp before each line | It is the runtime's time. A joined line shows only the time of its first part |
| `--previous` | Use the container ID in `lastState.terminated` | One instance back, not more. The kubelet keeps one dead container by default |
| `--limit-bytes` | Stop after that many bytes | It can end in the middle of a line |
| `-f` | At the end of the file, watch the directory with inotify (a kernel interface that reports file changes), and check at least once per second | Ends when the container stops. It does not move on to the next instance after a restart |
| `--max-log-requests` | A limit in kubectl for parallel streams with `-f` | Default 5. More pods give an error, not a partial result |

If a container waits in `CrashLoopBackOff`, plain `kubectl logs` already shows the last finished instance. `--previous` is needed when a new instance is running.

**Choosing one stream.** The API parameter `stream` (`Stdout`, `Stderr` or `All`) is alpha since v1.32 and off by default, behind the gate `PodLogsQuerySplitStreams`. It cannot be combined with `tailLines`. There is no kubectl flag for it: you use `kubectl get --raw`.

**A follow has an upper limit.** The kubelet's HTTP server is created with a write timeout of 4 hours (`pkg/kubelet/server/server.go`). One log stream therefore cannot last longer than that.

### When the node does not answer

`kubectl logs` needs a living kubelet and a network path from the API server to it. The API server has no copy of the logs.

- **Node down or unreachable:** the API server's attempt to open a connection times out after 30 seconds (derived from the default dialer in `client-go/transport`), and kubectl shows the error. The logs may still be on the disk. You can read them only after the node returns.
- **Kubelet stopped:** the same command fails at once with a refused connection. Containers continue to run, and the runtime continues to write. But nobody rotates, so files grow without a limit until the kubelet is back.
- **Node object deleted:** the API server cannot look up the address, so the request fails even if the machine is healthy.

This is the strongest argument for shipping logs off the node. You need them most when the node is gone.

## Rotation

### The algorithm

| Kubelet setting | Default | Meaning |
|---|---|---|
| `containerLogMaxSize` | `10Mi` | Rotate a file that has reached this size. A negative value turns rotation off |
| `containerLogMaxFiles` | `5` | Files for each container instance, with the active one. Must be more than 1 |
| `containerLogMonitorInterval` | `10s` | Time between two checks. At least 3 s |
| `containerLogMaxWorkers` | `1` | Parallel rotations |

The settings apply to the whole node. There is no setting for one pod. Every 10 seconds the kubelet lists the **running** containers and puts them into a queue. For each one, a worker compares the file size with the limit. If the file is large enough, the worker does this, in this order (`pkg/kubelet/logs/container_log_manager.go`):

1. Remove leftovers of an earlier failed rotation.
2. Delete the oldest rotated files until at most `containerLogMaxFiles - 2` are left.
3. Compress every rotated file that is not yet compressed, with gzip.
4. Rename `0.log` to `0.log.20261228-101530`.
5. Call `ReopenContainerLog`. The runtime creates a new `0.log`. If the call fails, the file gets its old name back.

So a busy container has this set of files after a few rotations:

```text
0.log                          active, readable with kubectl logs
0.log.20261228-101530          newest rotated file, not compressed
0.log.20261228-101403.gz
0.log.20261228-101236.gz
0.log.20261228-101109.gz
```

**Why is the newest rotated file not compressed?** Because an agent may still be reading it, and the runtime may still write to it for a moment. KEP-2411 and the source comment both say so. This one file is the only grace that a reader gets.

[[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] explains how this fits with disk eviction and the removal of dead containers.

### Limits of the mechanism

- **The size is a trigger, not a ceiling.** Between two checks a file can grow freely. A container that writes 20 MiB per second adds 200 MiB in one interval.
- **One worker is shared by all containers.** While it compresses a large file, all others wait. The documentation recommends tuning workers and interval for nodes with a high log volume.
- **A full disk stops rotation.** Compression needs space for a temporary file. If step 3 fails, steps 4 and 5 do not happen, and the active file continues to grow until a later round succeeds (derived).
- **Stopped containers are not rotated.** The last file of a finished container stays as it is until the container or the pod is removed.

### What happens to a reader

| Reader | During a rotation |
|---|---|
| `kubectl logs` | Reads the new file only. The older lines are out of reach |
| `kubectl logs -f` | Reads the old file to its end, sees that a new `0.log` was created, and switches. Lines that the runtime writes to the old file in the very last moment can be missed. |
| `kubectl logs -f` with a slow client | If the file rotates twice while the client is still reading, the file in the middle is skipped. If the rotation happens before the kubelet has reached the end of the file for the first time, the kubelet has not started its watch yet. It then waits on the old file and shows nothing new until the **next** rotation |
| An agent with the file open | Continues to read, because a rename does not change the open file. Even a compressed and deleted original stays readable as long as it is open |
| An agent that was not running | Finds the new `0.log`, and perhaps one uncompressed older file. Everything older exists only as `.gz` |

The behaviour of `-f` is derived from the reader's code. If a follow on a busy container goes quiet, restart it with `--since=1m` before you conclude that the program is silent.

A line that is being written at the moment of a rotation can also be cut in two: the first part, tagged `P`, ends the old file, and the rest begins the new one (derived from containerd's `ReopenContainerLog`).

## Termination messages: the log of last resort

A container can leave a short text in its **status**, which survives longer than its log file. The mechanism has two fields for each container ([[02 - Pod Lifecycle, Probes and Termination]]):

- `terminationMessagePath`, default `/dev/termination-log`: a file that the kubelet reads when the container has ended.
- `terminationMessagePolicy`, default `File`. With `FallbackToLogsOnError`, the kubelet takes the end of the container's log if the file is empty **and** the exit code is not 0.

The limits are 4,096 bytes from the file, and from the log 2,048 bytes or 80 lines, whichever is smaller. All containers of a pod share 12 KiB in equal parts. A pod with 12 containers has 1,024 bytes for each.

The fallback reads the same current log file as `kubectl logs --tail=80`. So a crash directly after a rotation can give a short message. It is still worth turning on, because the reason then appears in `kubectl describe pod`, even when the log backend is down. Do not use it for programs that print secrets when they fail: everybody who may read the pod can read its status.

## Collection architectures

The documentation describes three ways to get logs out of a cluster.

```mermaid
flowchart TB
  subgraph A["Node agent"]
    A1["app"] --> A2["file on the node"] --> A3["one agent per node"]
  end
  subgraph B["Sidecar"]
    B1["app writes files"] --> B2["shared volume"] --> B3["sidecar"]
  end
  subgraph C["Direct push"]
    C1["app with a logging library"]
  end
  A3 --> S["Log backend"]
  B3 --> S
  C1 --> S
```

| | Node agent (DaemonSet) | Sidecar that streams to its own stdout | Sidecar with an agent | Direct push from the application |
|---|---|---|---|---|
| Change to the application | None | None | None | Library and configuration |
| Cost | One process per node | One small container per log file. **Log data is on the disk twice** | One full agent per pod | CPU and memory inside the application |
| `kubectl logs` works | Yes | Yes, in the sidecar | No | Only if the application also writes to stdout |
| Survives a crash of the application | Yes, what reached the file | Yes | Yes, what reached the volume | Loses the buffer in memory |
| Backend is down | Files wait on the node, for as long as rotation allows | The same | Waits in the volume | The application must buffer, drop or block |
| Output before the logger starts, and of a crash in the runtime | Collected | Collected if it goes to the container's own stdout | Not collected from the log volume | Not collected |
| Isolation between teams | Weak: one agent reads all pods of the node | Weak | Strong: own configuration and credentials | Strong |

The rows on cost, `kubectl logs` and doubled storage are documented. The other rows are my analysis.

**Which one to choose.** Documented: writing to standard output and running a node agent as a DaemonSet needs no change to applications, and the documentation recommends writing to `/dev/stdout` over adding a streaming sidecar. Rule of thumb: start with the node agent for everything, and add another path only for a named reason. Good reasons are software that can only write files, a tenant that needs its own destination, and platforms where you cannot run a DaemonSet.

If you use a sidecar, make it a *native sidecar* (an init container with `restartPolicy: Always`). It then starts before the application and stops after it, so it sees the last lines ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]).

### What a node agent needs

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: log-agent
  namespace: logging
spec:
  selector:
    matchLabels:
      app: log-agent
  template:
    metadata:
      labels:
        app: log-agent
    spec:
      serviceAccountName: log-agent
      priorityClassName: system-node-critical
      tolerations:
        - operator: Exists
      containers:
        - name: agent
          image: registry.example.com/log-agent:1.0.0
          env:
            - name: KUBE_NODE_NAME
              valueFrom:
                fieldRef:
                  fieldPath: spec.nodeName
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              memory: 512Mi
          volumeMounts:
            - name: varlog
              mountPath: /var/log
              readOnly: true
            - name: state
              mountPath: /var/lib/log-agent
      volumes:
        - name: varlog
          hostPath:
            path: /var/log
        - name: state
          hostPath:
            path: /var/lib/log-agent
            type: DirectoryOrCreate
```

- **`/var/log` as a whole.** The links in `/var/log/containers` point into `/var/log/pods`. Mounting only the first gives you broken links.
- **A state directory on the host.** It holds the read position of each file. Without it, every restart of the agent loses or repeats data.
- **Tolerations and priority.** The agent should also run on tainted nodes and on control plane nodes, and should not be the first pod to be evicted. See [[06 - DaemonSets]].
- **The right to read the files.** containerd creates log files with mode 0640 and the owner root, and the kubelet creates `/var/log/pods` with 0750. In practice the agent runs as user 0. It does not need to be privileged. `hostPath` alone is already forbidden by the Baseline Pod Security Standard, so the namespace needs an exception ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).

> [!warning] A log agent can read every secret that any pod prints
> It sees the output of all pods on its node, and its backend has the output of all pods. Treat both like a database with production data. Give the agent's namespace to few people, and never put tokens into log lines.

## Collectors in outline

### Fluent Bit (v5.2.2)

- **Reads** with the `tail` input, usually `/var/log/containers/*.log`. It uses inotify and looks for new files every 60 seconds (`refresh_interval`).
- **Parses and joins** with `multiline.parser: cri`. The parser joins `P` parts until an `F` arrives, separately for each stream. An unfinished line is sent after 4 seconds. A joined line is limited to 2 MB by default, and then marked as truncated.
- **Adds metadata** with the `kubernetes` filter. It takes pod, namespace and container from the file name, and labels and annotations from the API server, with a cache.
- **Permissions:** `get` on `pods`, and on `namespaces` if you want namespace labels or annotations. With `use_kubelet` it asks the local kubelet for pods instead of the API server. Its documentation then grants `nodes/proxy`. That is far too much (see the warning below).
- **Remembers positions** only if you set `db`. Without it, files that exist at start are read from the **end** (`read_from_head` is `false`).

Three defaults deserve attention:

| Default | Effect |
|---|---|
| `rotate_wait: 5` | A rotated file is dropped 5 seconds after rotation, **even if it was not read to the end**. If the input was paused, the agent logs `purged rotated file while data ingestion is paused, consider increasing rotate_wait` |
| `Retry_Limit: 1` on each output | After one failed retry, the data is discarded |
| `buffer_max_size: 32k` | If one line in the file is longer, Fluent Bit **stops watching the file** unless `skip_long_lines` is on. With containerd's 16 KiB parts this does not happen. It does if you raise `max_container_log_line_size` |

### Vector (v0.64.0)

- **Reads** with the source `kubernetes_logs`. It learns the pods of its node from the API, and then reads `/var/log/pods/<pod>/*/*.log*`, without `.gz` and `.tmp`. So it also picks up the uncompressed rotated file. It looks for new files once per minute (`glob_minimum_cooldown_ms`), and the documentation recommends a lower value where files rotate fast.
- **Joins** partial lines by default (`auto_partial_merge`). It limits single file lines to 32 KiB and discards longer ones.
- **Adds metadata** from its watch on pods, namespaces and nodes. It keeps a deleted pod for one more minute (`delay_deletion_ms`). It knows about static pods and uses the mirror annotation to find their directory.
- **Permissions:** `list` and `watch` on `pods`, `namespaces` and `nodes`.
- **Remembers positions** in its data directory. Without a stored position it reads from the beginning. It keeps rotated files open without a time limit by default.
- **Guarantee:** the documentation classifies this source as *best effort*, without support for acknowledgements. A disk buffer on the sink protects what Vector has already read.

### OpenTelemetry Collector (contrib v0.167.0)

The receiver is now called `file_log` and the processor `k8s_attributes`. The names `filelog` and `k8sattributes` are deprecated aliases.

```yaml
extensions:
  file_storage:
    directory: /var/lib/log-agent
receivers:
  file_log:
    include: [/var/log/pods/*/*/*.log]
    include_file_path: true
    start_at: beginning
    storage: file_storage
    retry_on_failure:
      enabled: true
    operators:
      - type: container
processors:
  k8s_attributes:
    filter:
      node_from_env_var: KUBE_NODE_NAME
    pod_association:
      - sources:
          - from: resource_attribute
            name: k8s.pod.uid
      - sources:
          - from: resource_attribute
            name: k8s.pod.name
          - from: resource_attribute
            name: k8s.namespace.name
```

This is a fragment. Exporters and pipelines are missing.

- **Reads** by polling every 200 ms. It recognises a file by its first 1,000 bytes and follows it through a rename, even if the new name no longer matches.
- **Parses and joins** with the `container` operator. It detects the format, joins parts until the tag `F`, up to 1 MiB, and takes namespace, pod, UID, container and restart count from the path. The path is available only with `include_file_path: true`.
- **Adds metadata** with `k8s_attributes`. By default it matches by the **IP address of the connection**, which means nothing for files. You must configure `pod_association`, as above. The second rule is for static pods, whose UID in the path is not the one in the API (my derivation). Always set the node filter, or every agent caches all pods of the cluster.
- **Permissions:** `get`, `list` and `watch` on `pods` and `namespaces`, plus `replicasets` or `nodes` only for certain attributes.
- **Remembers positions** only with a `storage` extension. The default `start_at` is `end`. `retry_on_failure` in the receiver is off by default. An exporter retries for 5 minutes and then drops the data, and it also drops data when its queue is full.

> [!warning] Do not give a log agent `nodes/proxy`
> The Kubernetes documentation warns that even `get` on `nodes/proxy` allows running commands in every container of the node. If you want the agent to read pods from the local kubelet, the documented fine-grained subresource for `/pods` is `nodes/pods`. Test it with your agent ([[03 - Authorization and RBAC]]).

### The three side by side

| | Fluent Bit | Vector | OpenTelemetry Collector |
|---|---|---|---|
| Files existing at the first start | From the end | From the beginning | From the end |
| Position survives a restart | With `db` | Yes, needs a persistent data directory | With `storage` |
| New files found after | Up to 60 s | Up to 60 s | 200 ms |
| Rotated file kept open | 5 s | No limit | Until read, tracked by fingerprint |
| Partial lines | `multiline.parser: cri` | Automatic | `container` operator |
| Metadata for static pods | By name | By mirror annotation | Needs a rule by name |

New files that are found late are a risk for short pods. A Job pod that runs for 5 seconds and is deleted at once may be gone before the agent has looked. Keep finished Jobs for a few minutes with `ttlSecondsAfterFinished` ([[07 - Jobs and CronJobs]]).

## Long lines and multi-line records

These look similar, but they are different problems.

| | Split line | Multi-line record |
|---|---|---|
| Example | One JSON object of 40 KB | A Java stack trace |
| Written by the program as | One line | Many lines |
| In the file | `P`, `P`, `F` | `F`, `F`, `F`, ... |
| Who can join it | Anybody, from the tag, without guessing | Only somebody who knows the program's format |
| Tool | The agent's CRI support | A pattern for the first line, and a timeout |

**Order matters.** Join the partial parts first, and then apply the multi-line pattern. A pattern on unjoined parts sees text that starts in the middle.

**Pattern matching is a guess with a timer.** The agent cannot know that a record is complete until the next one begins, so it waits. Too short a wait cuts slow stack traces. Too long a wait delays every last line. Records of several threads can also mix, and no pattern can separate them again.

**The real fix is in the program.** Write one record on one line, as JSON, with the line breaks of the stack trace escaped. Then the problem does not exist, and level, time and trace ID are fields.

## Where lines are lost, and where the program is blocked

There is no acknowledgement between any two stages up to the agent. In particular, the kubelet does not ask an agent before it deletes a file.

| # | Stage | What can go wrong | Effect |
|---|---|---|---|
| 1 | The program's own buffer | `SIGKILL`, crash | **Lost** |
| 2 | Pipe and FIFO | containerd is down or slow | **The program blocks** on its next write when the pipes are full. Nothing is lost if containerd returns ([[04 - Container Runtimes - CRI, containerd and runc]]) |
| 3 | Write to the file | Disk full, I/O error | **Lost, and the program does not notice.** containerd logs the error and continues to read, on purpose, so that the program does not block (derived) |
| 4 | File on the node | Power loss | The last seconds can be lost. containerd does not force each line to the disk (derived) |
| 5 | Rotation | The agent is slower than rotation | **Lost** when the file is deleted |
| 6 | Removal of the pod | Deletion, eviction, a second restart | **Lost** if not yet read. The kubelet keeps one dead container, and removes log directories of deleted pods in a cycle of one minute |
| 7 | The agent's buffer | Backend is down | Paused, dropped or stored on disk, depending on configuration |
| 8 | The backend | Rate limits, field conflicts, too old timestamps | Rejected. The agent often counts it only as an error |

Stages 2 and 3 are a design decision with two sides. A runtime that blocks protects the data. A runtime that drops protects the program. containerd blocks when the daemon is away and drops when the disk refuses.

**What is guaranteed.** For what has reached the file: order within one stream, and at-least-once reading if the agent stores its position and the file still exists. "At least once" means that duplicates after a crash are normal. **What is not guaranteed:** completeness, order between streams or pods, and timestamps that match the program's clock reading.

**Pausing only moves the loss.** An agent that stops reading under load does not stop the containers. They fill the files, and rotation deletes. A pause is safe only for as long as the history on the node lasts. The worked examples calculate this time.

For records that must never be lost, such as payments or legal audit trails, logs are the wrong tool. Write them to a database or a message queue as part of the transaction.

## Metadata and cardinality

A line is useful only if you know where it came from. Take metadata from the outside and not from the text, because a program can write any pod name into its message. The trustworthy sources are the file path (set by the kubelet) and the API.

| Useful to add | Source |
|---|---|
| Namespace, pod, container, restart count | File path |
| Node, cluster | The agent's own configuration |
| Workload name, `app.kubernetes.io/*` labels | API |
| Level, trace ID, request ID | The structured record itself |

**Three race conditions:** the agent sees the file before it knows the pod, or it reads the last lines after the pod has been deleted, or labels change while the pod runs. Agents answer with waiting, with a delay before they forget a pod, and with a cache. All three can produce records without labels. Count them.

**Cardinality** is the number of different values, or combinations of values, that a field has. It matters because most backends build an index over some fields. In Grafana Loki, for example, every combination of label values is a separate *stream*. Its documentation says to use labels with bounded values, and never to use a trace ID as a label. It gives a general limit of 100,000 active streams for one tenant, for very large tenants (read 2026-12-28).

The rule is to separate **index fields** from **content**. Index what is bounded and what every search uses: cluster, namespace, workload, container. Keep the pod name, request ID and user ID in the record, where a search can still find them. Do not copy all labels and annotations of a pod into every record. The annotation `kubectl.kubernetes.io/last-applied-configuration` and similar ones can be larger than the log line itself.

**Volume** is the other cost, and it is simple: bytes per line times lines per second times replicas times days kept. Reduce it at the source, in the order of effect: stop debug output, stop logging health checks, sample successful requests, and keep all errors.

## Logs of the Kubernetes components

### Where they are

| Component | Location | Read with |
|---|---|---|
| kubelet | systemd journal | `journalctl -u kubelet` |
| containerd or CRI-O | systemd journal | `journalctl -u containerd` |
| API server, scheduler, controller manager, etcd as static pods | `/var/log/pods/kube-system_*` | `kubectl logs -n kube-system`, or `crictl logs <id>` on the node if the API is down |
| kube-proxy, cluster DNS, network plugin | `/var/log/pods/...` | `kubectl logs -n kube-system` |
| Managed control plane | Not on your nodes | The provider's log service. For EKS see [[01 - EKS - What Differs]] |

All components write to standard error, and leave redirection to whoever starts them. The old klog flags for files, such as `--log-dir` and `--log-file`, were removed in v1.26. Where no shell is available, the small program `kube-log-runner` can start a component and redirect its output to a file, with optional rotation by size or age.

A log agent does not see the journal unless you configure it. If you collect only `/var/log/pods`, you lack the two components that explain most node problems.

### The text format

**klog** is the logging library of the Kubernetes components. A line looks like this:

```text
I1228 10:15:30.123456    1234 controller_utils.go:116] "Pod status updated" pod="kube-system/kubedns" status="ready"
```

The header is: severity (`I` info, `W` warning, `E` error, `F` fatal), month and day, time, thread ID, file and line. It contains **neither the year nor the time zone**. Use the timestamp of the CRI header or of the journal instead.

- **Structured logging** (beta) means that the message is a constant text, followed by key and value pairs. Not all messages have been migrated. A parser must accept both.
- **Contextual logging** (beta, on by default since v1.30, gate `ContextualLogging`) passes a logger from caller to callee. In the output you see it as extra pairs, such as `logger="..."`, which the calling code added.

Values can contain line breaks in the text format, so one record can cover several lines.

> [!warning] Component logs are not an API
> The documentation says that log messages and their format can change in every release. Do not build alerts on their text if a metric exists ([[02 - Metrics and Monitoring]]).

### The JSON format

`--logging-format=json` writes one JSON object per line. kube-apiserver, kube-controller-manager, kube-scheduler and the kubelet are the documented components.

| Key | Meaning |
|---|---|
| `ts` | Time as a number. Unix time according to the documentation. See the note |
| `v` | Verbosity, only on info messages |
| `msg` | Message |
| `err` | Error text |
| `caller`, `logger` | Source position, and name of the contextual logger |

> [!warning] Check the unit of `ts` before you parse it
> The documentation's example shows seconds (`1580306777.04728`). The v1.38.0 code writes **milliseconds** (`staging/src/k8s.io/component-base/logs/json/json.go`). A parser that expects seconds puts the records tens of thousands of years into the future, and backends then reject or hide them.

Objects are nested here (`"pod":{"name":"...","namespace":"..."}`), while they are one string in the text format. JSON is easier to search, larger, and harder to read at a terminal. Some output, for example at process start or in a crash of the Go runtime, is not JSON in either case.

### The options

The kubelet and kube-proxy take these settings from the `logging` section of their configuration file. The other components use flags.

| Field in `logging` | Flag | Default | Notes |
|---|---|---|---|
| `format` | `--logging-format` | `text` | `text` or `json` |
| `verbosity` | `-v` | 0 | Errors are always logged |
| `vmodule` | `--vmodule` | empty | Verbosity for single source files, such as `scheduler*=5`. Only for `text` |
| `flushFrequency` | `--log-flush-frequency` | 5 s | Maximum time between flushes. No effect on a backend that writes without a buffer |
| `options.text.splitStream`, `options.json.splitStream` | `--log-text-split-stream`, `--log-json-split-stream` | false | Info to stdout, errors to stderr. Alpha |
| `options.*.infoBufferSize` | `--log-text-info-buffer-size`, `--log-json-info-buffer-size` | 0 | Buffer for the info stream when it is split. Alpha |

The alpha options need the gate `LoggingAlphaOptions`, which is off and by design will never graduate. It only guards a group of options. By default, output is not buffered, so the flush interval matters only together with `infoBufferSize`. With a buffer, a hard kill loses up to that interval of info messages.

A fragment of a kubelet configuration:

```yaml
logging:
  format: json
  verbosity: 2
  flushFrequency: 5s
```

### Verbosity levels

The project's conventions for developers define the levels like this:

| Level | Contents according to the conventions | Use |
|---|---|---|
| 0 | What an operator should always see | Minimum |
| 1 | Configuration, frequent errors that can be corrected | Quiet default |
| 2 | Steady state information and important changes. "The recommended default log level for most systems" | Normal operation |
| 3 | Extended information about changes | Short investigations |
| 4 | Debug | With a hypothesis |
| 5 | Trace | One component, for minutes |

The built-in default is 0, and kubeadm v1.38.0 does not set `-v` for the control plane. If you want level 2, you have to ask for it.

Two facts from the code add to this table. The API server and the kubelet write one line for **every HTTP request** from level 3 on (`apiserver/pkg/server/httplog/httplog.go`). That is a large step in volume on a busy cluster. And from level 8 on, the client library logs request and response bodies. These can contain Secrets.

> [!danger] Never leave a component at level 8 or higher
> Bodies of API objects end up in the log files and in your log backend. Use such levels only in a test cluster, or for minutes, and delete the output afterwards.

**Changing the level without a restart.** With profiling enabled (the default), the API server, controller manager and scheduler accept an authenticated `PUT` to `/debug/flags/v` with the new number as the body. The kubelet has the same path (`enableDebugFlagsHandler`, default true). The change lasts until the process restarts. This is useful for a problem that disappears with a restart. If you have turned profiling off, as hardening guides recommend, the path is gone too.

### What to collect from the control plane

| Source | Level | Why keep it |
|---|---|---|
| kube-apiserver | 2 | Failed webhooks, etcd errors, authentication errors. For "who did what", use the audit log and not a higher level |
| etcd | Its default | Slow disk and leader changes explain most control plane trouble |
| kube-controller-manager, kube-scheduler | 2 | Leader changes, failed syncs, volume and node decisions |
| kubelet, container runtime | 2 for the kubelet | Every problem in pod start, probes, eviction and volumes |
| CoreDNS, network plugin, kube-proxy | Its default or 2 | Network problems. Logging every DNS query is expensive |

The levels are a rule of thumb that follows the conventions above. To test it, set the level on one control plane node and compare the volume for a day.

### Node log query

You can read the journal of a node through the API, without SSH. The feature is stable since v1.36, and its gate `NodeLogQuery` is locked on. It still has to be switched on for each kubelet:

```yaml
enableSystemLogHandler: true
enableSystemLogQuery: true
```

`enableSystemLogHandler` serves the path `/logs/` on the kubelet and is true by default (kubelet configuration reference). `enableSystemLogQuery` adds the query function and is false by default. The reference recommends turning it on only when you need it for debugging.

```text
kubectl get --raw "/api/v1/nodes/node-1.example.com/proxy/logs/?query=kubelet&tailLines=200"
kubectl get --raw "/api/v1/nodes/node-1.example.com/proxy/logs/?query=kubelet&pattern=error&sinceTime=2026-12-28T10:00:00Z"
kubectl get --raw "/api/v1/nodes/node-1.example.com/proxy/logs/?query=/syslog"
```

| Option | Meaning | Limits in v1.38.0 |
|---|---|---|
| `query` | One or more services, or one file under `/var/log` (with a slash in the name) | At most 4 services. Services and files cannot be mixed |
| `sinceTime`, `untilTime` | RFC 3339 times | Services only |
| `tailLines` | Last lines | At most 100,000. Services only |
| `pattern` | Regular expression (Perl-compatible) | Services only |
| `boot` | 0 for the current boot, -1 for the one before | Services only, not on Windows |

For a service, the kubelet runs `journalctl` on the node with fixed arguments. If the journal does not know the service, the kubelet tries `/var/log/<name>`, `/var/log/<name>.log` and `/var/log/<name>/<name>.log`. Each query ends after 30 seconds.

> [!warning] What this gives away
> These commands need `get` on `nodes/proxy`, which the documentation describes as enough to run commands in any container of the node. A caller who talks to the kubelet directly needs only `nodes/log`. But `/var/log` contains the logs of all pods. Give neither right to application teams.

## Worked examples

> [!info] These examples are illustrative
> They were calculated from the defaults and code paths named in this file. Nothing was run on a cluster. The log rates and the compression ratio are assumptions. Measure your own.

### Example 1: how much history does a chatty container keep?

The container `web` writes 500 lines per second. A message has 200 bytes on average. The CRI header adds up to 40 bytes (30 for the timestamp, 6 for the stream, 1 for the tag, 3 spaces), and the newline adds 1.

```text
bytes per line            200 + 40 + 1          = 241
bytes per second          500 x 241             = 120,500
time to fill 10 MiB       10,485,760 / 120,500  = 87 s
```

The kubelet checks every 10 seconds, so a rotation happens about every 87 to 97 seconds.

| Question | Calculation | Result |
|---|---|---|
| What does `kubectl logs` show at most? | 1 file | About 1.5 minutes. Right after a rotation: nothing |
| How much is on the node? | 4 full files right after a rotation, 5 just before the next | 5.8 to 7.3 minutes |
| How long may a **running** agent be blocked? | The files that it holds open, or can still find uncompressed | Depends on the agent. Fluent Bit with defaults: until the first rotation plus 5 seconds |
| How long may an agent be **stopped**, if it reads only `*.log`? | Until the next rotation | At most about 1.5 minutes |
| Volume for one day | 120,500 x 86,400 | 10.4 GB for one replica |

The last two rows are the ones that surprise people. A slow image pull during an update of the agent is enough to lose data.

**What would survive a one-hour outage of the backend?** One hour is 120,500 x 3,600 = 434 MB, or 414 MiB. Right after a rotation only `containerLogMaxFiles - 1` files are full, so four files must hold it: 414 / 4 = 103.5, so `containerLogMaxSize: 104Mi`. But the agent must be able to *read* those files, and three of the four are compressed. So a larger file helps more than more files, and a disk buffer in the agent helps more than both.

### Example 2: how much disk does a node need for logs?

Assume 110 pods with 1.5 containers on average, so 165 containers. S is the maximum size, F the number of files, and r the compression ratio.

```text
one instance    = S x (2 + (F - 2) / r)
defaults, r=10  = 10 MiB x (2 + 3/10) = 23 MiB
defaults, r=1   = 10 MiB x 5          = 50 MiB      (data that does not compress)
```

| Case | Calculation | Result |
|---|---|---|
| All containers full, r = 10 | 165 x 23 MiB | 3.7 GiB |
| All containers full, no compression | 165 x 50 MiB | 8.1 GiB |
| In addition, one dead instance for each container | x 2 | 7.4 to 16.1 GiB |
| `containerLogMaxSize: 104Mi`, r = 10 | 165 x 104 x 2.3 MiB | 38.5 GiB |

Add the growth between two checks. Then remember that logs are on the node's main filesystem and count for eviction. When the disk runs low, pods that use more than they request go first, then those with lower priority, then those with the largest use. The container's `ephemeral-storage` limit also counts its logs. A limit of `20Mi` on a container with default rotation evicts a pod that does nothing wrong except talk ([[08 - Resource Requests, Limits and Quality of Service]]).

### Example 3: a JSON line of 40,000 bytes

1. The program writes one line of 40,000 bytes and a newline.
2. containerd writes three records of 16,384, 16,384 and 7,232 bytes, with the tags `P`, `P`, `F` and three timestamps.
3. `kubectl logs --timestamps` prints one line with the first timestamp.
4. `kubectl logs --tail=1` prints only the last 7,232 bytes. That is not valid JSON.
5. An agent without CRI joining sends three records, and none of them parses as JSON. With joining it sends one.
6. The metric `containerd_cri_split_entries_total` grows by 2. The name is derived from the source: the counter does not include the original record.

### Example 4: the lines before a crash

A pod `web-x` is killed for using too much memory. Its log is empty at the end, and the backend shows nothing.

1. The kernel sends `SIGKILL`. Lines in the program's own buffer are gone. That is stage 1.
2. The rest of the pipe is still copied to `0.log`.
3. The kubelet starts the next instance with `1.log`. `0.log` stays, because one dead container is kept.
4. `kubectl logs --previous` shows `0.log`.
5. The second instance crashes too, and the third starts. The kubelet removes the first instance together with `0.log` and its rotated files.
6. An agent that finds new files within 60 seconds may have missed `0.log` if all of this was fast. The backoff between restarts grows to 5 minutes, so later instances are safe.

The exit code and the reason are in the pod's status, whatever happened to the log. Look there first ([[04 - Troubleshooting Workloads]]).

## Good practice

- **Write one JSON object per line to standard output.** Documented: standard output is the recommended way. Rule of thumb for the format: it removes both the multi-line problem and most parsing. Test: does every line of `kubectl logs` pass a JSON parser?
- **Put a time with a zone, a level and a trace ID into the record.** Rule of thumb: the CRI timestamp is the runtime's, and it is late when the program buffers.
- **Never log secrets or personal data.** Everybody with `pods/log` reads them, and the default role `view` has it.
- **Persist the agent's read position on the host.** Documented by all three projects.
- **Give the agent a disk buffer with a limit.** Rule of thumb: size it for the longest backend outage that you want to survive. Test: block the backend for that time and count the lines.
- **Set rotation from a calculation.** Rate times the time that you need, as in Example 1. Then check the disk with Example 2. Rule of thumb: prefer larger files to more files, because agents do not read `.gz`.
- **Collect the journal too.** Without the kubelet and the runtime, you cannot explain a node failure afterwards.
- **Run the components at `-v=2`.** Documented in the project's logging conventions as the recommended default for most systems.
- **Set `terminationMessagePolicy: FallbackToLogsOnError`** for programs that do not print secrets.
- **Measure loss.** Run one pod that writes a counter at a fixed rate, and alert when numbers are missing in the backend. Rule of thumb: it is the only test that covers all eight stages.
- **Exclude the agent's own logs,** or limit them strictly. An agent that logs an error for each failed line, and then collects this error, feeds itself.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl logs` shows only the last minutes | Rotation. Only the active file is read | Use the backend. Raise `containerLogMaxSize` |
| `kubectl logs` prints nothing and no error | The pod has no node yet, or the file was just rotated, or the program buffers | Check `kubectl get pod -o wide`. Turn off buffering |
| `previous terminated container "web" in pod "web-x" not found` | There was no earlier instance, or it is a new Pod with a new name | Look for the old pod's logs in the backend |
| `container "web" in pod "web-x" is waiting to start: ...` | The container never ran | The cause is in the events, not in logs |
| `unable to retrieve container logs for containerd://...` | The runtime no longer knows the container. It was removed | Use the backend |
| `you are attempting to follow 12 log streams, but maximum allowed concurrency is 5` | kubectl's limit | `--max-log-requests` |
| `failed to create fsnotify watcher` with `-f` | The node ran out of inotify instances for the user | Raise `fs.inotify.max_user_instances` ([[04 - Node Operating System, Kernel and Runtime Setup]]) |
| A follow goes quiet although the program logs | The follow stayed on a rotated file | Restart it with `--since` |
| Error with `x509` or `tls: internal error` | The kubelet's serving certificate | Fix the certificate ([[03 - Cluster PKI and Certificates]]). `--insecure-skip-tls-verify-backend` helps only for an expired or untrusted one |
| Gaps in the backend at busy times | The agent is slower than rotation, or paused | More CPU for the agent, larger files, longer rotation wait |
| Gaps after each agent update | Position not stored, or the stop was longer than one file | State directory on the host, faster updates |
| Duplicates after a node crash | At-least-once reading | Expected. Remove duplicates in the backend if you must |
| JSON records arrive broken | Partial lines not joined | Turn on the agent's CRI support |
| Control plane logs have no labels | Static pod UID in the path | Match by name and namespace |
| A log file of many GiB | Rotation is off or stuck, or the kubelet is down | Check the kubelet journal for `Failed to rotate log for container` |
| Pods evicted for disk use, and their logs are gone | Logs count as ephemeral storage | Reduce output, set requests and limits, ship logs |

## Debugging

Work along the path, and find the first place where the line is missing.

```mermaid
flowchart TB
  S["A line is missing in the backend"] --> Q1{"In kubectl logs?"}
  Q1 -- "yes" --> Q2{"Do other pods on this node arrive?"}
  Q1 -- "no" --> Q3{"In a file under /var/log/pods?"}
  Q3 -- "in a rotated file" --> Q2
  Q3 -- "no" --> Q4{"Does the program really write it?"}
  Q4 -- "yes" --> D["Buffering, disk full, or containerd errors"]
  Q4 -- "no" --> E["Log level or log to a file"]
  Q2 -- "no" --> F["Agent: running, paused, errors, permissions"]
  Q2 -- "yes" --> G["Filter, exclude label, parse error, rejected by the backend"]
```

| Question | Where to look |
|---|---|
| Which files exist, and how fast do they rotate? | `ls -l /var/log/pods/<ns>_<pod>_<uid>/<container>/` on the node. The names show the rotation times |
| What is in the older files? | `zcat` for `.gz` files. This is the way to history that `kubectl logs` does not show |
| How much space do logs use? | Metric `kubelet_container_log_filesystem_used_bytes`, by namespace, pod and container (alpha) |
| Does the runtime drop lines? | Metrics `containerd_cri_input_entries_total` and `containerd_cri_output_entries_total`. Input that grows while output stands still means failed writes. Do not subtract one from the other: input is counted in blocks of up to 4 KiB, output in records. The message in the containerd journal is `Fail to write "stdout" log to log file` |
| Is rotation working? | Kubelet journal. At level 7 it explains each file that it does not rotate |
| Can the API server reach the kubelet? | `kubectl logs` for another pod on the same node, then for a pod on another node |
| Is it a certificate problem? | Metric `kube_apiserver_pod_logs_backend_tls_failure_total` (alpha) |
| The API is down | On the node: `crictl ps -a`, then `crictl logs <container ID>`, or read the files directly |

To test the chain end to end, start a pod that writes a numbered line each second, and look for its numbers at each stage.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Switch for node log query | "System Logs": since v1.36 `enableSystemLogHandler` is the only option required, and it defaults to false | It defaults to true, and `enableSystemLogQuery`, default false, is still required (`pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/kubelet/kubelet.go`). The kubelet configuration reference agrees with the code | Set `enableSystemLogQuery` for queries. The files under `/var/log` are already served to callers with the right permission. Set `enableSystemLogHandler: false` if you do not want that |
| Unit of `ts` in JSON logs | "System Logs": Unix time, with an example in seconds | Milliseconds (`component-base/logs/json/json.go`) | Check one real line before you configure the parser |
| State of the JSON format | "System Logs": alpha since v1.19 | Registered under `LoggingBetaOptions`, beta and on by default (`component-base/logs/json/register`) | No gate is needed |
| Output of components in containers | "System Logs" and "Logging Architecture": they write to `.log` files in `/var/log` and bypass the default mechanism. The klog section of "System Logs" says that output always goes to stderr | They write to stderr (`component-base/logs/api/v1`). Files appear only if the pod redirects the output | On kubeadm clusters, look in `/var/log/pods` |
| Default stream | Flag reference for `--log-text-split-stream`: a single stream to stdout | A single stream to stderr | Matters only if you redirect the streams separately |
| `containerLogMaxSize` | "Logging Architecture": the maximum size of each file | A threshold that is checked every 10 s | Files can be larger. Plan a reserve |

## Checklist

- [ ] Applications write one record per line to standard output, with level, time and trace ID.
- [ ] No secrets in logs, and `pods/log` is granted on purpose.
- [ ] A node agent runs on **all** nodes, also on tainted and control plane nodes.
- [ ] The agent mounts `/var/log`, and stores its positions on the host.
- [ ] Partial lines are joined. A test with a line of 40 KB arrives as one record.
- [ ] The rotation settings follow from a calculated rate and outage time, and the disk can hold them.
- [ ] The agent's buffer, retry limit and behaviour under pressure are known and tested.
- [ ] The agent has no `nodes/proxy` permission.
- [ ] The journals of kubelet and runtime are collected.
- [ ] Control plane components run at `-v=2`, and nobody left a component at 8 or higher.
- [ ] Index fields are bounded. Pod name and request ID are not index fields.
- [ ] A counter pod measures loss from end to end.
- [ ] The team knows how to read logs on the node when the API server is down.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **Watch a rotation.** Goal: see the five files appear. Run a pod that writes quickly, and observe its directory under `/var/log/pods` and the output of `kubectl logs` at the same time. Compare the interval with your calculation.
2. **Break a long line.** Goal: understand `P` and `F`. Write one line of 40,000 characters. Compare the file, `kubectl logs`, `kubectl logs --tail=1` and the record in your backend.
3. **Measure loss.** Goal: find the limit of your agent. Write numbered lines at a rising rate, stop the backend for five minutes, start it again, and look for the first missing number.
4. **Lose the API.** Goal: be ready for a bad day. With the API server stopped, find its last log lines on the node in two different ways.

## Sources

Kubernetes documentation (kubernetes.io, repository state of 2026-12-27):
- Logging Architecture: `/docs/concepts/cluster-administration/logging/`
- System Logs, with the section on log query: `/docs/concepts/cluster-administration/system-logs/`
- Determine the Reason for Pod Failure: `/docs/tasks/debug/debug-application/determine-reason-pod-failure/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- kube-apiserver and kubelet flag references: `/docs/reference/command-line-tools-reference/`
- Resource Management for Pods and Containers: `/docs/concepts/configuration/manage-resources-containers/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Debugging Kubernetes nodes with crictl: `/docs/tasks/debug/debug-cluster/crictl/`

KEPs, in the GitHub repository `kubernetes/enhancements`: KEP-2411 CRI Container Log Rotation, KEP-3288 Split Stdout and Stderr Log Stream of Container, KEP-2258 Node Log Query, KEP-1602 Structured Logging, KEP-3077 Contextual Logging, KEP-2845 Deprecate klog specific flags.

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:
- `staging/src/k8s.io/cri-client/pkg/logs/logs.go`, `tail.go`, and `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/constants.go`
- `pkg/kubelet/logs/container_log_manager.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/kubelet/apis/config/validation/validation.go`
- `pkg/kubelet/kuberuntime/legacy.go`, `helpers.go`, `kuberuntime_container.go`, `kuberuntime_gc.go`
- `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/kubelet_server_journal.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/server/server.go`, `pkg/kubelet/server/auth.go`, `pkg/kubelet/config/common.go`
- `pkg/registry/core/pod/strategy.go`, `pkg/registry/core/pod/rest/log.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/responsewriters/writers.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/logs/logs.go`, `staging/src/k8s.io/kubectl/pkg/polymorphichelpers/logsforobject.go`
- `staging/src/k8s.io/component-base/logs/api/v1/`, `staging/src/k8s.io/component-base/logs/json/`, `staging/src/k8s.io/apiserver/pkg/server/httplog/httplog.go`, `staging/src/k8s.io/client-go/rest/request.go`

Other projects:
- The GitHub repository `kubernetes/community`, `contributors/devel/sig-instrumentation/logging.md` (logging conventions)
- The GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/io/logger.go`, `internal/cri/io/metrics.go`, `internal/cri/server/container_log_reopen.go`, `internal/cri/server/container_start.go`
- The GitHub repository `fluent/fluent-bit` at tag v5.2.2, `plugins/in_tail`, `src/multiline`, and `fluent/fluent-bit-docs` (read 2026-12-28): Tail, Kubernetes filter, Multiline parsing, Backpressure, Scheduling and retries
- The GitHub repository `vectordotdev/vector` at tag v0.64.0, `src/sources/kubernetes_logs`, `website/cue/reference/components/sources/kubernetes_logs.cue`, `distribution/kubernetes/vector-agent`
- The GitHub repository `open-telemetry/opentelemetry-collector-contrib` at tag v0.167.0, `receiver/filelogreceiver`, `processor/k8sattributesprocessor`, `pkg/stanza/docs/operators/container.md`, and `open-telemetry/opentelemetry-collector` at v0.167.0, `exporter/exporterhelper/README.md`
- Grafana Loki documentation, "Label best practices" (read 2026-12-28)
- Linux manual page `setvbuf(3)`

## Self-check questions

1. A container has written 60 MiB of logs. `kubectl logs` shows 2 MiB. Where is the rest, and how much of it still exists with the default settings?
2. Why does the kubelet leave one rotated file uncompressed?
3. A log agent was stopped for ten minutes for an update. Its position is stored on the host. Why can lines still be missing?
4. `kubectl logs --tail=1` prints half a JSON object. What happened?
5. containerd is restarted, and at another time the node's disk is full. What happens to a program that logs in each case?
6. Your agent matches pods by UID. All pods have labels except those of the control plane. Why?
7. Which right does the user need for `kubectl logs`, and which right does the API server need at the kubelet?
8. Someone wants to add the request ID as an index field in the log backend. What do you answer?

> [!success]- Answers
> 1. It was rotated. At most 5 files exist: the active one with 2 MiB, one uncompressed and up to three compressed files of about 10 MiB of data each. So about 40 MiB more are on the node, and the oldest part is deleted.
> 2. An agent may still be reading it, and the runtime may still write to it for a moment after the rename.
> 3. Rotation continued. The files that it had not read were compressed or deleted. A stored position helps only if the file is still there under a name that the agent looks for.
> 4. The line was longer than 16 KiB, so the runtime wrote it in parts. `--tail` counts lines in the file, so it started at the last part.
> 5. During the containerd restart, the pipes fill up, and then the program blocks until containerd is back. With a full disk, containerd drops the lines and the program notices nothing.
> 6. They are static pods. The UID in the file path is a hash of the manifest, and the mirror pod in the API has a different UID. Match by name and namespace, or by the annotation `kubernetes.io/config.mirror`.
> 7. The user needs `get` on `pods/log` in the namespace. The API server needs `get` on `nodes/proxy`, checked by the kubelet.
> 8. No. It has a new value for every request, so the index grows without a limit. Keep it as a field in the record, and find it with a text or field search inside a namespace and workload.

**Next:** [[02 - Metrics and Monitoring]]
