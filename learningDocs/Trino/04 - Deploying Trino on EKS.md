#trino #kubernetes #hardware

# Deploying Trino on EKS

> [!abstract] What you will learn
> - What Helm chart 1.45.0 creates, and which defaults are unsafe to carry into production.
> - Where coordinator and worker settings go, and why one wrong property can stop every worker.
> - How catalogs, secrets and configuration changes reach the pods, and which changes restart them.
> - What the probes really test, and how long they wait before Kubernetes acts.
> - How to fit one Trino server on each EC2 instance, with Karpenter, taints, anti-affinity and memory arithmetic.
> - How to use local NVMe for the file system cache without running out of disk.
> - How zones affect cost, and how pods get AWS permissions with EKS Pod Identity or IRSA.
> - How to put Trino behind an Application Load Balancer, and why the default settings return HTTP 406.

This file uses the terms from [[01 - How Trino Works]]. It covers Trino 484 and the open-source `trino` Helm chart 1.45.0. Chart behaviour was checked by reading the chart's values and templates. **Nothing was rendered with Helm or deployed.** AWS, Karpenter and Kubernetes facts come from official pages read on 2026-12-01.

## Summary

- EKS (Elastic Kubernetes Service) is AWS's managed Kubernetes. Helm fills in Kubernetes templates from a values file. The chart creates one coordinator **Deployment** (a Kubernetes object that keeps a set number of pods running), one worker Deployment, two Services and several ConfigMaps (Kubernetes objects that hold configuration).
- The chart defaults are for a first try: an 8 GiB heap, `query.max-memory-per-node=1GB`, no CPU or memory requests, the namespace's `default` service account, and the `tpch` and `tpcds` sample catalogs.
- Use **one Trino server per Kubernetes node**. Leave room for Kubernetes, the operating system and DaemonSets (pods that run on every matching node).
- Put shared properties in `additionalConfigProperties`. Put role-specific ones in `server.coordinatorExtraConfig` or `server.workerExtraConfig`. **Trino exits at startup if it doesn't use a server property.**
- A ready worker pod is not proof that the worker has joined the cluster. Check `system.runtime.nodes` as well.
- A zone boundary in the middle of an exchange costs money. Keeping one cluster in one zone avoids that cost, but a zone failure then stops the whole cluster.
- Use EKS Pod Identity for new EKS deployments where it is supported. With Pod Identity, leave `s3.auth-type` at `DEFAULT`. `WEB_IDENTITY` is for IRSA.
- Behind an Application Load Balancer, set `http-server.process-forwarded=true`, and make sure that clients can't reach Trino without going through the load balancer.

## What the chart creates

```mermaid
flowchart LR
  client["Clients"] --> alb["Application Load Balancer"]
  alb --> coord["Coordinator pod: one replica"]
  svc["Coordinator Service"] --> coord
  worker["Worker pods"] -->|"announcements"| svc
  coord <-->|"tasks and status"| worker
  worker <-->|"exchange data"| worker
  hsvc["Headless worker Service"] -.->|"DNS and metrics discovery"| worker
  coord --> aws["S3 and Glue"]
  worker --> aws
```

The names below use **`<fullname>`**. This is the release name if it's the same as the chart name, `trino`. Otherwise it's `<release>-trino`. `nameOverride` changes the `trino` part of both rules, and `fullnameOverride` replaces the whole name. The chart cuts long names to 63 characters.

| Object | Name | When it is created |
|---|---|---|
| Coordinator Deployment | `<fullname>-coordinator` | Always. `replicas: 1` is fixed in the template. |
| Worker Deployment | `<fullname>-worker` | If `server.workers` is above 0 or KEDA (Kubernetes Event-driven Autoscaling, an add-on that scales pods) is enabled. |
| Coordinator Service | `<fullname>` | Always. The type is `ClusterIP` (reachable only inside the cluster) by default, on port 8080. |
| Worker Service | `<fullname>-worker` | Always. It's **headless**: DNS (the name lookup system) returns the pod addresses, and there is no virtual IP address. |
| Server ConfigMaps | `<fullname>-coordinator` and `<fullname>-worker` | With the matching role. They hold files such as `config.properties`, `jvm.config`, `node.properties` and `log.properties`. |
| Catalog ConfigMap | `<fullname>-catalog` | If either catalog value has content. Both roles mount it. |
| Schema ConfigMaps | `<fullname>-schemas-volume-coordinator` and `-worker` | With the matching role. They hold Kafka table descriptions and can be empty. |
| ServiceAccount | `serviceAccount.name`, or `<fullname>` | Only with `serviceAccount.create=true`. Both roles always use the same account. |
| Worker PodDisruptionBudget | `<fullname>-worker` | If `worker.podDisruptionBudget` isn't empty and there's a worker Deployment. A PodDisruptionBudget (PDB) limits evictions that go through Kubernetes. The chart has no coordinator PDB value. |
| Ingress or HTTPRoute | `<fullname>-coordinator` | If `ingress.enabled` or `gateway.enabled` is true. |
| NetworkPolicy | `<fullname>` | If `networkPolicy.enabled` is true. |
| Optional objects | Various | Autoscalers, metrics, access control, authentication, resource groups, OPA (Open Policy Agent, a policy service) and `extraManifests`, when enabled. |

`coordinatorNameOverride` and `workerNameOverride` change the role's Deployment and main ConfigMap. They **don't** rename the two Services. `coordinatorNameOverride` also renames the Ingress or HTTPRoute, and `workerNameOverride` also renames the worker autoscaler and PDB.

### Defaults to review

| Helm value | Default | When to change it | Risk |
|---|---|---|---|
| `image.tag` | Empty, so the chart uses its app version, `484` | Pin it, or pin `image.digest`, for repeatable deployments. A digest identifies the exact image and overrides the tag. | Every server must run the same version. See [[05 - Scaling, Upgrades and Fault Tolerance]]. Setting a digest or using most mirrors also [removes two JVM options](#jvm-options). |
| `server.workers` | `2` | Set it from your sizing, or let an autoscaler manage it. | `0` removes the worker Deployment and its configuration unless KEDA is enabled. |
| `server.node.environment` | `production` | Give each cluster its own name. | All servers in one cluster must use the same value. |
| `server.config.query.maxMemory` | `4GB` (Trino's own default is `20GB`) | Set the cluster-wide user memory limit from your worker count and memory. | Too low fails queries. Too high lets one query use too much of the cluster. |
| `coordinator.jvm.maxHeapSize` and `worker.jvm.maxHeapSize` | `8G` each | Size each role separately. | Too much heap leaves too little memory outside it, and the container can be killed. |
| `coordinator.config.query.maxMemoryPerNode` and the worker equivalent | `1GB` each (Trino's own default is 30% of the heap) | Set it with the heap. `30%` restores Trino's default. | Together with the headroom, it must be **less than** the heap. If the sum is larger, Trino won't start. See [[02 - Memory, the JVM and Spill]]. |
| `coordinator.config.memory.heapHeadroomPerNode` and the worker equivalent | Empty, so Trino uses 30% of the heap | Change it only after the checks in [[02 - Memory, the JVM and Spill]]. | Too little leaves no room for memory that Trino doesn't track. |
| `coordinator.config.nodeScheduler.includeCoordinator` | `false` | Keep it in multi-node production clusters. | `true` puts query work on the coordinator. |
| `coordinator.resources` and `worker.resources` | `{}` | Always set memory requests and limits, and CPU requests. | Without requests, the scheduler can't reserve space for Trino. |
| `serviceAccount.create` | `false` | Use `true`, or name an account that you manage. | With the default and no name, Trino shares the namespace's `default` account. |
| `catalogs` | `tpch` and `tpcds` | Remove sample catalogs you don't need. | Users can generate large sample data sets and load the cluster. |

Memory values such as `4GB` are binary in Trino, so `1GB` is 1,024 MB. In `jvm.config`, `86G` means 86 GiB. A GiB (gibibyte) is 1,024 MiB (mebibytes). Kubernetes calls the same units `Gi` and `Mi`.

## Configuration

### Where each setting goes

| What you need | Helm value | What it renders |
|---|---|---|
| The same server property on both roles | `additionalConfigProperties` | Lines in **both** `config.properties` files |
| A coordinator property | `server.coordinatorExtraConfig` | A block at the end of the coordinator's `config.properties` |
| A worker property | `server.workerExtraConfig` | A block at the end of the workers' `config.properties` |
| Node properties | `additionalNodeProperties` | Lines in both `node.properties` files |
| Extra JVM options for one role | `coordinator.additionalJVMConfig` or `worker.additionalJVMConfig` | Lines in that role's `jvm.config` |
| Another configuration file | `coordinator.additionalConfigFiles` or `worker.additionalConfigFiles` | A new file in that role's ConfigMap, mounted under `/etc/trino` |
| Logging levels | `server.log.trino.level` and `additionalLogProperties` | `log.properties` on both roles |
| A volume and its mount | `<role>.additionalVolumes` and `<role>.additionalVolumeMounts` | Two matching parts of that role's pod. Set both. |

The JVM (Java Virtual Machine) runs Trino. Airlift, the server library Trino uses, reports an error for each server property that nothing used. Trino then exits with code 100. Some properties are only read by the coordinator. Examples are the `web-ui.*` settings and `node-scheduler.cache-preferred-hosts-count`. In `additionalConfigProperties`, they also go to the workers and **stop them from starting**.

> [!info] Illustrative configuration
> This was built from chart 1.45.0 and the configuration classes in Trino 484. It is not a complete deployment.

```yaml
# helm-values
additionalConfigProperties:
  - http-server.process-forwarded=true
server:
  coordinatorExtraConfig: |
    web-ui.enabled=true
    node-scheduler.cache-preferred-hosts-count=2
```

Four more rules matter:

- **Don't define a property twice.** The chart already writes settings such as ports, discovery and memory limits. Use their Helm values instead of adding a second line.
- **Leave `server.config.path` at `/etc/trino`.** The image always starts Trino with `--etc-dir /etc/trino`, and its health check reads that path. The chart doesn't change either one.
- **The chart replaces the image's default `/etc/trino` directory.** The image's sample configuration, its catalogs and its `CATALOG_MANAGEMENT` setting therefore don't control a chart deployment. To change catalog management, set the property in the chart's configuration.
- **Most `additional...Properties` lists are templates.** Helm processes their entries, so escape `{{` if you need it as literal text. The role-specific `ExtraConfig` values aren't templates.

**Documented:** every server needs its own `node.id`, and it should stay the same after restarts and upgrades. The chart doesn't set one, so each pod gets a random ID at startup. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Don't put one fixed `node.id` in `additionalNodeProperties`, because every pod would then use the same ID.

### JVM options

Choose one way to set the heap:

- **Fixed size:** set `maxHeapSize`. This is the chart's default.
- **Percentage of the container's memory limit:** set `maxHeapPercent`, clear the default with `maxHeapSize: ""`, **and set a container memory limit**. If you don't clear `maxHeapSize`, the chart renders both `-Xmx` and `-XX:MaxRAMPercentage`, and `-Xmx` sets the maximum. Without a memory limit, the percentage isn't based on a size that you set for the container.

The chart uses G1 (the Garbage-First garbage collector, which frees unused Java memory). It also sets options such as `ExitOnOutOfMemoryError` and `HeapDumpOnOutOfMemoryError`. A **heap dump** is a file with the contents of the heap. By default, Java writes it to its working directory. The chart doesn't set another path, and the launcher starts Java in `node.data-dir`, which is `/data/trino` by default. The chart doesn't mount a volume there, so a dump is lost when the container is replaced. It can be close to the size of the heap and can contain query data and secrets. If you need dumps, plan for a separate volume, its size, access control and an explicit heap dump path.

The documented `jvm.config` includes `--add-modules=jdk.incubator.vector`, but the chart's doesn't. **That isn't a problem with the chart's standard start command.** Trino requires this module, and launcher 321, the version Trino 484 ships, adds it on Java 25. An image or command that skips the launcher must supply it another way.

**The launcher adds its JVM flags after the ones in `jvm.config`, so they don't appear in the ConfigMap.** It then adds any options passed with `-J`. To see every flag, check the arguments of the running Java process. [[02 - Memory, the JVM and Spill]] lists the flags and shows how.

> [!warning] An ECR mirror usually removes two JVM options
> The chart adds `-XX:+UnlockDiagnosticVMOptions` and `-XX:G1NumCollectionsKeepPinned=10000000` only when **all** of these are true:
>
> - `image.repository` is exactly `trinodb/trino`.
> - `image.registry` and `image.digest` are empty.
> - `image.useRepositoryAsSoleImageReference` is `false`.
> - The number at the start of the image tag is above 447. If `image.tag` is empty, the chart uses `484`. A tag that doesn't start with a number fails this check.
>
> Copies in Amazon ECR (Elastic Container Registry, AWS's image storage) usually need a different registry or repository value, so the chart leaves out both options. This happens even if the image is identical. The same is true when you pin a digest. To keep the same options as the standard image, add both to **both roles'** `additionalJVMConfig`, with the unlock option first. Before adding them to a custom image, check its Java build. The template gives OpenJDK bug `JDK-8329528` as the reason, but this file doesn't claim which Java builds need the options. [[02 - Memory, the JVM and Spill]] explains the setting.

[[02 - Memory, the JVM and Spill]] explains how to choose the heap and limits.

### Catalogs

Each key under `catalogs` becomes a properties file and then a catalog. A key called `lake` becomes `lake.properties` and the catalog `lake`. Helm processes the text as a template. `additionalCatalogs` is deprecated and isn't processed that way. If both maps have the same key, `catalogs` wins.

Helm **merges** your map with the chart's default map. Adding `lake` therefore keeps `tpch` and `tpcds`. Set the ones you don't want to `null`:

> [!info] Illustrative catalog
> This was built from chart 1.45.0 and the Trino 484 S3, Glue and Iceberg documentation. It uses AWS's default credential lookup. The Region is a placeholder.

```yaml
# helm-values
catalogs:
  tpch: null
  tpcds: null
  lake: |
    connector.name=iceberg
    iceberg.catalog.type=glue
    hive.metastore.glue.region=us-east-1
    fs.s3.enabled=true
    s3.region=us-east-1
```

Iceberg is a table format, Glue is AWS's metadata catalog, and S3 (Simple Storage Service) is AWS's object storage. See [[09 - Table Formats]] and [[08 - Object Storage, File Formats and Caching]].

The chart's connection test queries `tpch.tiny.nation`. If you remove `tpch`, that optional `helm test` fails even when your own catalogs work.

### Secrets

**Don't put passwords directly in `catalogs`, `additionalConfigProperties` or other chart values.** These end up in ConfigMaps, and Helm also keeps the values in its release record. Trino can read an environment variable with `${ENV:NAME}`, so keep the value in a Kubernetes Secret:

> [!info] Illustrative secret reference
> This was built from the chart's `env` template and Trino 484's secrets documentation. The existing Secret is called `trino-internal`, with a key called `shared-secret`.

```yaml
# helm-values
env:
  - name: TRINO_SHARED_SECRET
    valueFrom:
      secretKeyRef:
        name: trino-internal
        key: shared-secret
additionalConfigProperties:
  - internal-communication.shared-secret=${ENV:TRINO_SHARED_SECRET}
```

The secret's value doesn't appear in the rendered configuration. The shared secret must be the same on all servers, and it's required if you use client authentication or internal TLS (Transport Layer Security, which encrypts connections). See [[12 - Authentication and TLS]]. Other secret options are in [[13 - Authorization, Secrets and AWS Permissions]].

The chart's comment for `envFrom` has an indentation mistake. `name` must be **inside** `secretRef`:

> [!info] Illustrative correction
> This was built from the chart's `envFrom` template and the structure of the Kubernetes field. The Secret name is a placeholder.

```yaml
# helm-values
envFrom:
  - secretRef:
      name: trino-extra-env
```

### Which changes restart pods

The chart adds a **checksum** (a short value calculated from content) of some rendered templates to each pod's annotations. When a checksum changes, the Deployment replaces its pods.

| Change | Effect |
|---|---|
| A catalog | Both roles restart. |
| Shared server properties | Both roles restart. |
| A coordinator or worker setting in its main ConfigMap | That role restarts. |
| Resource groups or session property configuration provided through the chart | The coordinator restarts. These files are part of its checksum. |
| Kafka table descriptions | Both roles restart. |
| File-based access control provided through a ConfigMap | The affected role restarts, unless `refreshPeriod` is set. In that case, Trino reloads the file. |
| Only the `server.workers` count | Existing pods don't restart. |
| A value inside an existing Secret | **No automatic restart.** Environment variables keep the old value until the container is replaced. |
| An existing ConfigMap that you mount yourself | **No automatic restart**, because the chart doesn't calculate a checksum for it. |
| Chart version or `commonLabels` | Both roles restart, because these labels are in the pod templates. They're also in the content used for the checksums. |

A value in `coordinator.annotations` or `worker.annotations` overrides a generated annotation with the same name. A fixed checksum value stops that checksum from causing restarts, but Trino may then keep using the old configuration.

> [!warning] A coordinator restart interrupts the service
> The chart doesn't set a Deployment strategy by default, so Kubernetes uses `RollingUpdate`. For one replica, Kubernetes rounds the default 25% surge **up** to 1 and the default 25% unavailable **down** to 0. It starts the new coordinator before it stops the old one, and the Service can send requests to both once the new one is ready. **These are two independent coordinators, not a high-availability pair.** Worker announcements and client requests can then reach the wrong one. **Rule of thumb:** use `Recreate`, plan for downtime, and test client reconnection outside production. `Recreate` stops the old pod before starting the new one during an update. Kubernetes doesn't guarantee that order when someone deletes the pod by hand. See [[05 - Scaling, Upgrades and Fault Tolerance]].

### Sidecars

A **sidecar** is a helper container in the same pod. The chart's comment says that `sidecarContainers` start before Trino. The template actually adds them to the pod's normal `containers` list, so **they aren't Kubernetes native sidecars, and that start order isn't guaranteed**. A native sidecar is an init container (one that runs during pod startup) with `restartPolicy: Always`. You can define one under `initContainers.<role>`. Include sidecars' CPU, memory and disk in your sizing.

## Probes

A **probe** is a health check run by the kubelet, the Kubernetes agent on each node. These are the chart's defaults for both roles:

| Probe | Check | Initial delay | Period | Timeout | Failures allowed | What happens after that |
|---|---|---:|---:|---:|---:|---|
| **Startup** | Runs `/usr/lib/trino/bin/health-check` | 10 s | 2 s | 2 s | 60 | The container is restarted. |
| **Liveness** | HTTP `GET /v1/info` on the `http` port | 30 s | 10 s | 5 s | 6 | The container is restarted. |
| **Readiness** | Runs the same health check | 10 s | 10 s | 5 s | 6 | The pod is removed from matching Service endpoints. |

Kubernetes doesn't run the liveness and readiness probes until the startup probe succeeds. The startup defaults allow **about two minutes**: 10 seconds, then 60 attempts about 2 seconds apart. Timeouts and the kubelet's timing can change this slightly. Large images are pulled before the container starts, so they don't use up this time. Slow catalog initialization does.

The health check runs `curl` against `/v1/info` inside the container and passes only when the response has `"starting": false`. The liveness probe only needs a successful HTTP response, which `/v1/info` can return **while Trino is still starting**. Neither check tests S3, Glue, a query or worker registration.

Readiness works differently for each role:

- **A worker that isn't ready may still get query work.** Its pod leaves the headless Service, but the coordinator uses Trino's own announcements and status checks to choose workers.
- **A coordinator that isn't ready can affect the whole cluster.** It leaves the Service that workers use for announcements. If that lasts long enough, their announcements expire, as described in [[01 - How Trino Works]].

The chart only renders five settings for each probe: initial delay, period, timeout, failure threshold and success threshold. You can't use these values to change the command or path. **You also can't set any of them to `0`**, because the template treats `0` as empty and uses its default instead.

**Rule of thumb:** give the startup probe more time before changing the liveness probe. Measure several cold starts, including slow metadata services, and add some extra. A more aggressive liveness probe can turn a long garbage-collection pause or temporary overload into a restart, which fails running queries in the default mode. **Documented:** Kubernetes warns that badly configured liveness probes can cause cascading failures. If you turn off HTTP completely, the chart's liveness probe still uses the HTTP port and will fail.

## One Trino server per node

**Documented:** Trino recommends fewer, larger pods and strongly recommends against running several Trino pods on one physical host. Memory, CPU, network and local disks are all shared. Two pods on one instance don't double its network or disk throughput, and losing the instance loses both pods.

The best setup uses several controls, because each one does a different job:

| Control | What it does | What it doesn't do |
|---|---|---|
| **CPU and memory requests** | Reserve most of the node for Trino. | Guarantee one pod on an unexpectedly large node. |
| **Required pod anti-affinity** on `kubernetes.io/hostname` | Stops the scheduler from placing matching Trino pods on the same node. | Stop unrelated pods. |
| **Node taint and Trino toleration** | Keep out pods that don't tolerate the taint. A taint marks a node, and a toleration lets a pod run there. | Attract Trino to the node. DaemonSets with the right toleration can still run there. |
| **Node selector or required node affinity** | Keeps Trino on the intended nodes. | Keep out other pods. |

By default, a pod anti-affinity rule only looks in the pod's own namespace. Add `namespaceSelector: {}` if Trino releases in different namespaces share nodes. This matches all namespaces. Your labels must match too: `app.kubernetes.io/name` is `trino` by default, but `nameOverride` changes it. **Documented:** Kubernetes advises against inter-pod affinity and anti-affinity in clusters with more than several hundred nodes, because they can slow down scheduling a lot.

> [!warning] Strict placement needs spare nodes for worker updates
> With 6 workers and the default rolling update, Kubernetes can create `ceil(6 × 25%) = 2` extra pods, and `floor(6 × 25%) = 1` may be unavailable. If all 6 nodes are occupied, the extra pods need 2 more nodes. Check the NodePool limit, EC2 quota and subnet IP addresses. Draining workers and planning upgrades are covered in [[05 - Scaling, Upgrades and Fault Tolerance]].

### Resource requests and limits

- **Memory:** **Rule of thumb:** set the request equal to the limit for the Trino container, so that it doesn't rely on memory the scheduler hasn't reserved. Test peak container memory, not just heap use.
- **CPU:** **Rule of thumb:** set a request close to the usable CPUs, but start without a CPU limit on a dedicated node. This lets Trino use spare CPU and avoids CPU throttling (being forced to wait after reaching a limit). **Code behaviour:** a limit can also lower the processor count that Trino uses for its task defaults. The documentation doesn't mention this. See [[01 - How Trino Works]]. Compare query time, CPU throttling and effective `task.concurrency` with and without a limit.
- **Local storage:** set requests and limits if you use a disk-backed `emptyDir` (temporary storage that is deleted with the pod). Include container logs, other files the container writes, and other `emptyDir` volumes.

Equal memory settings alone don't give the pod the `Guaranteed` quality-of-service class. That needs matching CPU **and** memory requests and limits for every container. Leaving out the CPU limit is a trade-off. Don't create a limit only to get the class.

### Work out the space on a node

For memory, start with this formula:

`space for pods = node capacity - kubeReserved - systemReserved - hard eviction threshold - hugepages`

`kubeReserved` and `systemReserved` hold memory back for Kubernetes and the operating system. The **hard eviction threshold** is the free-memory level at which the kubelet starts evicting pods. Hugepages are preallocated large blocks of memory. The result is called **allocatable** memory. Take away the DaemonSets and sidecars before you size Trino.

Karpenter creates EC2 instances for pods that can't be scheduled. It has to estimate the capacity of an instance type that it hasn't launched before. By default, **it reduces the advertised memory by 7.5%** (`VM_MEMORY_OVERHEAD_PERCENT=0.075`) when it doesn't have cached information. A pod that would fit on a real node can therefore stay pending because it doesn't fit Karpenter's estimate. Example 1 shows the calculation.

For instance families and heap sizing, see [[03 - Hardware and Sizing on AWS]].

## Nodes and placement

### Node groups, Karpenter or Auto Mode

| Option | Good fit | Main trade-off |
|---|---|---|
| **Managed node group** | A stable group of similar instances. AWS manages the group, and you choose how it scales. | Separate roles, zones or instance types often need separate groups. |
| **Karpenter** | Worker counts that change, with nodes chosen to fit the pods. | You need to control disruption, capacity and allowed instance types carefully. |
| **EKS Auto Mode** | Teams that want AWS to manage compute, load balancing and more of the node setup. | It allows less control over nodes. Its nodes have a **maximum lifetime of 21 days**, which you can reduce but not remove. Plan for node replacement. |

For Trino, **Rule of thumb:** use separate node pools for the coordinator and the workers. The coordinator needs stable capacity, while the workers may need local NVMe (Non-Volatile Memory Express, a fast storage interface) and different scaling rules. Use On-Demand capacity for the coordinator. Test replacing one node from each pool outside production. Spot workers are covered in [[05 - Scaling, Upgrades and Fault Tolerance]].

The examples below use self-managed Karpenter's `NodePool` (`karpenter.sh/v1`) and `EC2NodeClass` (`karpenter.k8s.aws/v1`) APIs. **Don't copy that EC2NodeClass to Auto Mode**, which uses its own NodeClass.

### Control node disruption

| Karpenter setting | Default | When to change it | Risk |
|---|---|---|---|
| `spec.disruption.consolidationPolicy` | `WhenEmptyOrUnderutilized` | **Rule of thumb:** consider `WhenEmpty` for Trino workers. A worker that looks underused may still hold query memory or exchange data. Compare cost and lost queries. | Underused nodes that still run pods aren't removed for consolidation. |
| `spec.disruption.consolidateAfter` | `0s` | Allow time for short gaps in demand. Compare node churn and idle cost. | Too short adds churn. Too long keeps idle nodes running. |
| `spec.disruption.budgets` | One budget of `nodes: 10%` | Set how many nodes Karpenter can voluntarily disrupt at once. | This doesn't prevent every type of node loss, including expiration. |
| `spec.template.spec.expireAfter` | `720h` (30 days) | Change it only if you have another tested way to replace nodes regularly. | Expiration is forceful. `Never` can leave nodes unpatched for too long. |
| `spec.template.spec.terminationGracePeriod` | Not stated on the page that was checked | Set it only after planning for pod shutdown. | When it ends, Karpenter deletes the remaining pods. It takes priority over a longer pod grace period. It can also allow drift replacement (replacing nodes that no longer match their configuration) despite a blocking PDB or `do-not-disrupt` pod. |

The `karpenter.sh/do-not-disrupt: "true"` pod annotation blocks consolidation, and it can block drift. **It doesn't block expiration, interruptions, manual deletion or node auto repair.** It isn't a replacement for high availability. A PDB has limits too: it can delay a drain, but it can't stop an instance failure or a Spot interruption.

### Choose zones

An **Availability Zone** (AZ) is an isolated location within an AWS Region. Spreading workers across zones can keep some of them running if a zone fails, but the coordinator is still a single point of failure. In the default mode, running queries also fail when they lose tasks that they still need. **Multiple worker zones don't make Trino highly available.**

Hash exchanges choose workers without keeping rows in the same zone. With workers spread evenly across 3 zones, about two thirds of the rows sent through an even hash exchange cross a zone boundary. Data sent between the coordinator and workers can cross zones too. AWS's billing guide says that, for a given resource, transfer between zones is charged **both inbound and outbound**. It also says to check each service's pricing page, because some in-Region traffic is free.

| Layout | Benefits | Costs |
|---|---|---|
| **One zone per Trino cluster** | Avoids cross-zone worker exchange charges and keeps that traffic local. | A zone failure or shortage of the chosen instances can stop the cluster. |
| **Workers across zones** | More places to find capacity, and some workers remain after a zone failure. | Cross-zone exchange traffic, with charges that grow as the exchanges do. |
| **A separate cluster in each zone** | Contains exchange traffic and allows traffic to move to another cluster. | More spare capacity, routing and operations. See [[07 - Workload Management and Multiple Clusters]]. |

**Rule of thumb:** start with one zone per cluster for exchange-heavy work, if its recovery plan allows it. Keep the coordinator and workers in that zone. Test a zone-loss recovery and compare measured cross-zone bytes with the cost of spare capacity. Don't make that choice from query speed alone.

To spread workers across zones, use `worker.topologySpreadConstraints`. There is **no equivalent coordinator value**.

- `DoNotSchedule` is a hard rule, so pods can stay pending.
- `ScheduleAnyway` is only a preference.
- Include `app.kubernetes.io/instance` in the selector, so that other Trino releases aren't counted.
- Adding `pod-template-hash` to `matchLabelKeys` makes each Deployment revision count separately. Check that your Kubernetes version supports this field.
- **Kubernetes doesn't rebalance existing pods after scale-in.** It also doesn't guarantee that the constraint still holds after pods are removed.

Topology settings control **where pods run**. They don't make Trino's hash exchanges stay within a zone. Settings on the worker Service, such as traffic distribution, don't control those exchanges either. Workers connect directly to each other, not through that Service.

For S3, use a **gateway endpoint** (a private route to S3 from your VPC) in the same Region as the bucket. Associate it with the route tables used by Trino's subnets. A VPC (Virtual Private Cloud) is your private AWS network. The endpoint itself has no extra charge and avoids sending this S3 traffic through a NAT gateway (a service that gives private subnets access outside the VPC). Creating or changing the endpoint can break open S3 connections, so do it during a quiet period. Cross-Region access and S3 requests can still have charges. See [[08 - Object Storage, File Formats and Caching]].

### Local NVMe

An **instance store** is storage physically attached to the EC2 host. Treat everything on it as temporary. It's a good place for a cache that can be rebuilt, but not for your only copy of data. [[08 - Object Storage, File Formats and Caching]] covers when a cache helps, and [[02 - Memory, the JVM and Spill]] covers spill.

By default, Karpenter ignores instance-store volumes. With `instanceStorePolicy: RAID0`, it makes them available as the node's temporary storage. **RAID0** combines disks for capacity and throughput but has no redundancy. If one disk fails, the array fails.

- On AL2023 (Amazon Linux 2023), the array is mounted at `/mnt/k8s-disks/0`. AWS's current setup script also puts `/var/lib/kubelet`, `/var/lib/containerd` and `/var/log/pods` on it unless you turn those mounts off.
- A normal disk-backed `emptyDir` therefore uses the array. **It doesn't need a `hostPath` volume** (a volume that gives a pod direct access to a node directory).
- The cache shares this space with images, container files, logs and other pods. `emptyDir.sizeLimit` is a limit, **not a reservation**. Set ephemeral-storage requests too.
- Karpenter sets up RAID0 automatically for its AL2, AL2023 and Bottlerocket AMI families. Bottlerocket needs v1.22.0 or later. An AMI (Amazon Machine Image) is the image used to start a node. Other AMI families need their own setup.
- The cache is lost when the pod or node is replaced. It survives a container restart in the same pod.

In Trino 484, cache directories and limits are set **per node, not per catalog**:

1. Add a cache manager file on the coordinator and all workers.
2. Point both roles to it with `cache-manager.config-files`.
3. Mount a writable cache directory on both roles.
4. Set `fs.cache.enabled=true` in each catalog that should cache table data.

**The coordinator needs this too.** If a catalog enables the data cache but a server has no suitable cache manager, the catalog fails to start there. **Documented:** use the same cache configuration on all servers. A percentage limit makes that easier when their disks are different sizes. If one node has several cache directories, their configured limits must match them in number and order.

`emptyDir` normally works with the chart's user and group IDs, which are both 1000. Other volumes may need different ownership. The chart doesn't set `fsGroup` (a group that Kubernetes can apply to supported volumes). Don't assume that a directory owned by `root` will be writable.

## AWS permissions

IAM (Identity and Access Management) controls access to AWS APIs. Both methods below link an IAM role to a Kubernetes **service account**. The coordinator and workers need AWS access, because the coordinator reads metadata and workers read and write data. **The chart gives both roles the same service account**, so it can't give them separate IAM roles through its normal values. [[13 - Authorization, Secrets and AWS Permissions]] covers the IAM policies.

| | EKS Pod Identity | IRSA (IAM roles for service accounts) |
|---|---|---|
| **How the role is linked** | An association in the EKS API | An annotation on the service account |
| **What the role trusts** | `pods.eks.amazonaws.com` | The cluster's OIDC provider. OIDC (OpenID Connect) is an identity standard. |
| **What the cluster needs** | The Pod Identity Agent on each node. Auto Mode doesn't need a separate installation. | An IAM OIDC provider for the cluster |
| **Where pods get credentials** | From the agent on their node | From AWS STS (Security Token Service, which issues temporary credentials), using a web identity token |
| **Where it works** | Linux EC2 nodes in EKS. Not Fargate (AWS's serverless compute), Windows, EKS Anywhere or self-managed Kubernetes. | EKS, EKS Anywhere and other supported Kubernetes environments |
| **Trino S3 authentication** | Leave `s3.auth-type` at `DEFAULT` | `DEFAULT` can use the token. `WEB_IDENTITY` uses only the web identity provider. |

**Documented:** AWS recommends Pod Identity whenever possible. AWS requires SDK for Java 2.21.30 or later. Trino 484's build uses the AWS SDK for Java 2.55.12 bill of materials (its shared list of library versions). This is for the native S3 and Glue clients. Check any other AWS client library separately.

> [!warning] IRSA takes priority if both methods are configured
> The AWS SDK's default lookup tries web identity **before** container credentials. Pod Identity uses the container provider. If a pod still has an IRSA annotation and its web identity variables, `DEFAULT` uses the IRSA role, even if there's a Pod Identity association. To migrate, create the association, remove the IRSA annotation and any explicit web identity settings, then replace the pods. Confirm which role is used. Static credentials in environment variables or Java properties come even earlier.

`s3.auth-type=WEB_IDENTITY` **doesn't work with Pod Identity alone**, because it skips the container credentials that Pod Identity provides. Glue has a separate setting, `hive.metastore.glue.use-web-identity-token-credentials-provider`. Its default is `false`, which lets Glue use the default lookup. Leave it unset for Pod Identity. Version 483 removed the old S3 property `s3.use-web-identity-token-credentials-provider`, so don't copy it from older examples.

### Set up Pod Identity

1. Install the Pod Identity Agent, or use Auto Mode.
2. Create an IAM role with the right trust policy and permissions.
3. Create an association for the cluster, namespace and exact service account name.
4. Wait a few seconds for the association to take effect. **Pods that were already running need to be replaced.** Their environment variables and token mount are only added when a pod is created.

For self-managed nodes, also check that the node's IAM role lets the agent call `eks-auth:AssumeRoleForPodIdentity`. Nodes must also be able to reach the EKS Auth API. **In private subnets, AWS requires an interface endpoint** (a private network connection to an AWS service) for that API.

This trust policy limits the role to one namespace and service account. It doesn't give any access to S3 or Glue.

> [!info] Illustrative trust policy
> This was built from AWS's Pod Identity role guide. The `data` namespace and `trino` service account are placeholders.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "pods.eks.amazonaws.com" },
      "Action": ["sts:AssumeRole", "sts:TagSession"],
      "Condition": {
        "StringEquals": {
          "aws:RequestTag/kubernetes-namespace": "data",
          "aws:RequestTag/kubernetes-service-account": "trino"
        }
      }
    }
  ]
}
```

If several clusters use the role, these conditions allow the same namespace and service account names in any of them. Add a cluster condition if you need to separate them. [[13 - Authorization, Secrets and AWS Permissions]] covers the full policy.

If pods use an HTTP proxy, add `169.254.170.23` to `NO_PROXY`. On IPv6, also add `[fd00:ec2::23]`. AWS also documents extra VPC CNI settings if you use security groups for pods. The VPC CNI (Container Network Interface plugin) connects pods to the VPC network.

### Set up IRSA

> [!info] Illustrative IRSA values
> This was built from the chart's ServiceAccount template and AWS's IRSA guide. The account ID and role name are placeholders.

```yaml
# helm-values
serviceAccount:
  create: true
  name: trino
  annotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::111122223333:role/trino-example
```

The role's trust policy must allow `sts:AssumeRoleWithWebIdentity` from the right OIDC provider. Limit its `sub` value to `system:serviceaccount:<namespace>:trino` and its `aud` value to `sts.amazonaws.com`. Replace existing pods after you add or change the annotation.

**Don't put AWS access keys in catalog files.** Also restrict access to IMDS (the EC2 Instance Metadata Service, which can provide the node's own IAM role). If pods can reach it, they may be able to use that role too. Karpenter's default IMDS hop limit is 1 when you don't set `metadataOptions`. AWS notes that pods using `hostNetwork: true` always have IMDS access.

## Ingress and network access

An **Ingress** describes HTTP access from outside the cluster. The AWS Load Balancer Controller can use it to create an ALB (Application Load Balancer). The controller and its IAM permissions must already be set up. This file uses an internal ALB with TLS. Users reach it over a private network.

### Configure the ALB

> [!danger] A load balancer doesn't authenticate Trino users
> TLS protects the connection, but it doesn't prove who the user is. **Don't expose this example to users until authentication, authorization and network restrictions are in place.** See [[12 - Authentication and TLS]] and [[13 - Authorization, Secrets and AWS Permissions]].

An ALB adds `X-Forwarded-*` headers when it sends requests to its targets. `http-server.process-forwarded` is `false` by default. **Documented:** behind a load balancer that handles TLS, the configuration must include `http-server.process-forwarded=true`. Trino then trusts the forwarded protocol, so a client that connects directly to its HTTP port could falsely claim to be using HTTPS. **Restrict direct access to port 8080.** `additionalConfigProperties` puts this setting on every server, as in Example 3. When you add authentication, use the coordinator-only setup in [[12 - Authentication and TLS]] and remove this line. Don't use both.

> [!warning] Without this setting, requests through the ALB fail
> The documentation doesn't say what happens to forwarded requests while this is `false`. The code's default is `REJECT`, so it refuses **any** request with an `X-Forwarded-*` header and returns **HTTP 406**. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `http-server.process-forwarded` (Trino) | `false` | **Documented:** set it to `true` behind a load balancer that handles TLS. | Anyone who can reach the HTTP port directly can send forged headers. |
| `alb.ingress.kubernetes.io/scheme` | `internal` | Set it explicitly. Use `internet-facing` only after a security review. | A public load balancer accepts connections from the internet if its network rules allow them. Changing the scheme replaces the ALB. |
| `alb.ingress.kubernetes.io/target-type` | `instance` (AWS Load Balancer Controller) | **Documented:** AWS recommends `ip` to reduce data transfer charges. It also works with the chart's `ClusterIP` Service. | Pod IP addresses must be reachable from the ALB. `instance` needs a `NodePort` or `LoadBalancer` Service. |
| `alb.ingress.kubernetes.io/healthcheck-path` | `/` for an HTTP target group | Set it to `/v1/info`. Trino redirects `/` to `/ui/`, so the default expected status, `200`, doesn't match. | `/v1/info` doesn't prove that a query can run. It can also return success during startup. |
| ALB `idle_timeout.timeout_seconds` | `60` seconds | Change it only if connection logs show that the idle timeout is closing valid requests. | A longer value keeps stalled connections open longer. It doesn't change Trino's query limits. |

Other details to check:

- **Subnets:** an ALB normally needs subnets in at least two zones, even if Trino runs in one. Enable the target's zone.
- **Pod access:** security groups and network policies must allow the ALB to reach the coordinator on TCP 8080.
- **Cross-zone load balancing:** it's on by default for ALBs. With one coordinator, each ALB address still sends requests to the same target. Don't turn off cross-zone balancing for that target group unless you have tested every enabled ALB zone.
- **Result downloads:** with Trino's direct protocol, results pass through the coordinator and the ALB. With the spooling protocol, clients may also need network access to object storage.
- **TLS:** here, TLS ends at the ALB and traffic to the coordinator uses HTTP. If your security rules require encryption for that part too, see [[12 - Authentication and TLS]].
- **Trino's own HTTPS:** `server.config.https.enabled` adds HTTPS only to the **coordinator's** server configuration. Worker configuration doesn't get HTTPS, and worker discovery still uses HTTP. The chart's Ingress or HTTPRoute uses the HTTPS Service port, but an ALB **still uses HTTP** to its targets unless you also change its backend protocol. This setting alone doesn't encrypt traffic between Trino servers.

For **Auto Mode**, use an IngressClass with the controller `eks.amazonaws.com/alb`. If you need parameters, use `IngressClassParams` from `eks.amazonaws.com/v1`. Its default target type is `ip`. Some annotations and fields differ, and AWS doesn't support moving an existing ALB from the self-managed controller to Auto Mode. Plan to create a new ALB and move traffic to it.

The chart can also create an **HTTPRoute**, which is part of the Kubernetes Gateway API. This has nothing to do with **Trino Gateway**, which routes queries between Trino clusters. You have to install the Gateway API and create a Gateway separately. Use either HTTPRoute or Ingress, not both. For Trino Gateway, see [[07 - Workload Management and Multiple Clusters]].

### Network policies

A **NetworkPolicy** limits pod traffic, but only if your cluster enforces it. AWS's current documentation says that standard and admin policies need VPC CNI 1.21.0 or later. **Check that enforcement is turned on. Creating the object doesn't prove that it works.**

With `networkPolicy.enabled=true`, the chart lets Trino pods from the same release and namespace talk to each other. It also adds any ingress rules you supply. You usually need to allow:

- The ALB, on TCP 8080. With IP targets, allow its subnet ranges as sources, and use security groups as well.
- Trino Gateway or other clients that connect from inside the cluster.
- The metrics system, on the ports it uses.

The policy applies to **both** roles. An IP range allowed by one of these rules can therefore also reach the workers on that port. Use a separate policy if you need rules for only one role. If the chart's policy is also active, its rules still apply, because Kubernetes adds together what all matching policies allow. A second policy can't take away access that the chart's policy allows.

If `networkPolicy.egress` is empty, the chart's policy doesn't restrict outgoing traffic. Once you add an egress rule, you also need to allow everything else Trino connects to. That includes DNS, other Trino servers, S3, Glue, databases, and STS or the Pod Identity Agent. The chart refuses to render its policy if the coordinator Service type is `NodePort`.

## Worked examples

### Example 1: fit one server on each node

> [!info] Illustrative calculation
> This was built from AWS's `r8gd.2xlarge` and `r8gd.4xlarge` specifications, Karpenter's default 7.5% memory reduction and the Kubernetes allocatable formula. Reservations, DaemonSet use and pod sizes are example choices. This isn't a benchmark or a recommendation for every workload.

| | Coordinator: `r8gd.2xlarge` | Worker: `r8gd.4xlarge` |
|---|---:|---:|
| vCPUs | 8 | 16 |
| Advertised memory | 64 GiB = 65,536 MiB | 128 GiB = 131,072 MiB |
| Local NVMe | 1 × 474 GB | 1 × 950 GB |

Both use Arm64 AWS Graviton4 processors. Example 2 explicitly sets `kubeReserved` to 2 GiB of memory and 200m CPU, and the hard memory eviction threshold to 500 MiB. `200m` means 0.2 CPU. It doesn't set `systemReserved` or hugepages, so these examples use zero for both. This is the calculation with Karpenter's estimate for an instance type it has no cached information about:

| Step | Coordinator | Worker |
|---|---:|---:|
| Memory after the 7.5% reduction | `65,536 × 0.925 ≈ 60,621 MiB` | `131,072 × 0.925 ≈ 121,242 MiB` |
| Minus `2,048 + 500 MiB` | `≈ 58,073 MiB` | `≈ 118,694 MiB` |
| Minus an assumed 2,048 MiB for DaemonSets | `≈ 56,025 MiB` | `≈ 116,646 MiB` |
| Trino memory request and limit | `50 Gi = 51,200 MiB` | `108 Gi = 110,592 MiB` |
| **Memory left over** | **`≈ 4,825 MiB`** | **`≈ 6,054 MiB`** |
| CPU after 0.2 for Kubernetes and an assumed 0.8 for DaemonSets | `8 - 0.2 - 0.8 = 7` | `16 - 0.2 - 0.8 = 15` |
| Trino CPU request | `6` | `14` |

The worker's heap is 86 GiB. That is `86 / 108 ≈ 80%` of the container limit and leaves `108 - 86 = 22 GiB` for other memory. The coordinator's 40 GiB heap is `40 / 50 = 80%` and leaves 10 GiB. Trino's documentation suggests 70 to 85% of **available** memory, possibly less on larger nodes. Check the result with the off-heap guidance in [[02 - Memory, the JVM and Spill]].

With 6 workers and Trino's default 30% for both the per-node query limit and the headroom:

- Per-node query limit: `86 × 30% = 25.8 GiB`.
- Headroom: `86 × 30% = 25.8 GiB`.
- Memory pool on each worker: `86 - 25.8 = 60.2 GiB`.
- Maximum for one query if it uses its full per-node limit on all 6 workers: `6 × 25.8 = 154.8 GiB`.

Example 3 sets `query.max-memory=150GB`, just below that last figure. This is a limit, not reserved memory. Skew can hit the per-node limit much earlier. With fewer workers, the query might never be able to reach the cluster-wide limit.

Two worker pods can't both request 108 GiB on this instance. Anti-affinity still matters if someone later adds larger instances.

### Example 2: Karpenter nodes

> [!info] Illustrative Karpenter configuration
> This was built from Karpenter's v1.15 documentation, AWS's instance specifications and Kubernetes' eviction documentation. Replace the cluster tag, IAM role, zone and AMI version. **The AMI alias is deliberately invalid until you choose a tested version.** Validate all the objects against the Karpenter version you have installed.

```yaml
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: trino
spec:
  role: KarpenterNodeRole-trino-example
  amiSelectorTerms:
    - alias: al2023@REPLACE_WITH_TESTED_VERSION
  subnetSelectorTerms:
    - tags:
        karpenter.sh/discovery: trino-example
  securityGroupSelectorTerms:
    - tags:
        karpenter.sh/discovery: trino-example
  instanceStorePolicy: RAID0
  kubelet:
    kubeReserved:
      cpu: 200m
      memory: 2Gi
    evictionHard:
      memory.available: 500Mi
      nodefs.available: 10%
      nodefs.inodesFree: 5%
      imagefs.available: 15%
      imagefs.inodesFree: 5%
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: trino-coordinator
spec:
  template:
    metadata:
      labels:
        example.com/trino-role: coordinator
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: trino
      requirements:
        - key: node.kubernetes.io/instance-type
          operator: In
          values: ["r8gd.2xlarge"]
        - key: kubernetes.io/arch
          operator: In
          values: ["arm64"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
        - key: topology.kubernetes.io/zone
          operator: In
          values: ["us-east-1a"]
      taints:
        - key: example.com/trino
          value: coordinator
          effect: NoSchedule
      expireAfter: 720h
  disruption:
    consolidationPolicy: WhenEmpty
    consolidateAfter: 10m
    budgets:
      - nodes: "1"
  limits:
    cpu: "16"
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: trino-worker
spec:
  template:
    metadata:
      labels:
        example.com/trino-role: worker
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: trino
      requirements:
        - key: node.kubernetes.io/instance-type
          operator: In
          values: ["r8gd.4xlarge"]
        - key: kubernetes.io/arch
          operator: In
          values: ["arm64"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
        - key: topology.kubernetes.io/zone
          operator: In
          values: ["us-east-1a"]
      taints:
        - key: example.com/trino
          value: worker
          effect: NoSchedule
      expireAfter: 720h
  disruption:
    consolidationPolicy: WhenEmpty
    consolidateAfter: 10m
    budgets:
      - nodes: "1"
  limits:
    cpu: "160"
```

A few points about this example:

- **Changing one hard eviction value normally resets the others to zero.** That's why all five are listed. There's a kubelet setting that keeps the defaults instead, but this example doesn't use it.
- The worker limit allows `160 / 16 = 10` nodes. That covers 6 workers and 2 extra pods during an update, with room for 2 more nodes. EC2 capacity and account quotas can still stop you from reaching it. The coordinator limit allows two nodes, so there's room for a replacement.
- **The 30-day expiration can interrupt Trino**, including the coordinator. It's Karpenter's default, not a promise that nodes can be replaced safely. Plan and test node replacement, or set up another way to keep nodes patched.
- One exact instance type makes the sizing easy to follow, but it can run out of capacity. Add alternatives only after checking memory, CPU, disk and architecture. An x86 alternative also needs a compatible image and a new performance test.
- The subnet tags must match a subnet in the chosen zone. The Availability Zone **name** `us-east-1a` can refer to different physical zones in different AWS accounts. Use Availability Zone IDs when you need to match zones across accounts.

### Example 3: a production values baseline

> [!info] Illustrative Helm values
> This was built from chart 1.45.0, Trino 484, Example 1 and AWS's ALB annotation documentation. It uses the release name `trino` in the `data` namespace. It was **not rendered or deployed**. The names, Region, network range and certificate are placeholders. Create the `trino-internal` Secret and the Pod Identity association first.

> [!danger] This isn't ready for users
> It doesn't set up client authentication or authorization, or encrypt traffic inside the cluster. Add the settings from [[12 - Authentication and TLS]] and [[13 - Authorization, Secrets and AWS Permissions]] before you allow users to connect. Add the worker shutdown and scaling settings from [[05 - Scaling, Upgrades and Fault Tolerance]] too.

```yaml
# helm-values
image:
  tag: "484"

server:
  workers: 6
  node:
    environment: analytics_example
  config:
    query:
      maxMemory: "150GB"

serviceAccount:
  create: true
  name: trino

env:
  - name: TRINO_SHARED_SECRET
    valueFrom:
      secretKeyRef:
        name: trino-internal
        key: shared-secret

additionalConfigProperties:
  - internal-communication.shared-secret=${ENV:TRINO_SHARED_SECRET}
  - http-server.process-forwarded=true
  - cache-manager.config-files=/etc/trino/cache-manager-alluxio.properties

catalogs:
  tpch: null
  tpcds: null
  lake: |
    connector.name=iceberg
    iceberg.catalog.type=glue
    hive.metastore.glue.region=us-east-1
    fs.s3.enabled=true
    s3.region=us-east-1
    fs.cache.enabled=true

coordinator:
  deployment:
    strategy:
      type: Recreate
  annotations:
    karpenter.sh/do-not-disrupt: "true"
  jvm:
    maxHeapSize: "40G"
  config:
    query:
      maxMemoryPerNode: "30%"
  resources:
    requests:
      cpu: "6"
      memory: 50Gi
      ephemeral-storage: 330Gi
    limits:
      memory: 50Gi
      ephemeral-storage: 350Gi
  nodeSelector:
    example.com/trino-role: coordinator
  tolerations:
    - key: example.com/trino
      operator: Equal
      value: coordinator
      effect: NoSchedule
  affinity:
    podAntiAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        - topologyKey: kubernetes.io/hostname
          namespaceSelector: {}
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: trino
  additionalConfigFiles:
    cache-manager-alluxio.properties: |
      cache-manager.name=alluxio
      fs.cache.directories=/cache
      fs.cache.max-disk-usage-percentages=60
  additionalVolumes:
    - name: trino-cache
      emptyDir:
        sizeLimit: 300Gi
  additionalVolumeMounts:
    - name: trino-cache
      mountPath: /cache

worker:
  podDisruptionBudget:
    maxUnavailable: 1
  jvm:
    maxHeapSize: "86G"
  config:
    query:
      maxMemoryPerNode: "30%"
  resources:
    requests:
      cpu: "14"
      memory: 108Gi
      ephemeral-storage: 630Gi
    limits:
      memory: 108Gi
      ephemeral-storage: 650Gi
  nodeSelector:
    example.com/trino-role: worker
  tolerations:
    - key: example.com/trino
      operator: Equal
      value: worker
      effect: NoSchedule
  affinity:
    podAntiAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        - topologyKey: kubernetes.io/hostname
          namespaceSelector: {}
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: trino
  additionalConfigFiles:
    cache-manager-alluxio.properties: |
      cache-manager.name=alluxio
      fs.cache.directories=/cache
      fs.cache.max-disk-usage-percentages=60
  additionalVolumes:
    - name: trino-cache
      emptyDir:
        sizeLimit: 580Gi
  additionalVolumeMounts:
    - name: trino-cache
      mountPath: /cache

ingress:
  enabled: true
  className: alb
  annotations:
    alb.ingress.kubernetes.io/scheme: internal
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
    alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:us-east-1:111122223333:certificate/00000000-0000-0000-0000-000000000000
    alb.ingress.kubernetes.io/healthcheck-path: /v1/info
    alb.ingress.kubernetes.io/inbound-cidrs: 10.20.0.0/16
  hosts:
    - host: trino.example.com
      paths:
        - path: /
          pathType: Prefix

networkPolicy:
  enabled: true
  ingress:
    - from:
        - ipBlock:
            cidr: 10.20.0.0/24
        - ipBlock:
            cidr: 10.20.1.0/24
      ports:
        - protocol: TCP
          port: 8080
```

This example assumes self-managed Karpenter and the AWS Load Balancer Controller, with an IngressClass called `alb`. `10.20.0.0/16` is the client range. The two `/24` ranges are the ALB's subnets. If you use metrics, add a rule that lets your metrics system connect. You also need DNS for the hostname and working security groups.

These files and settings are the important parts of what the chart should render, based on its templates:

| Values | Result |
|---|---|
| `worker.jvm.maxHeapSize: "86G"` | `-Xmx86G` in the workers' `jvm.config` |
| `worker.config.query.maxMemoryPerNode: "30%"` | `query.max-memory-per-node=30%` in the workers' `config.properties` |
| `server.config.query.maxMemory: "150GB"` | `query.max-memory=150GB` on both roles |
| Both cache files | `/etc/trino/cache-manager-alluxio.properties` on both roles |
| The release name `trino` | Discovery on the workers: `discovery.uri=http://trino:8080`. The coordinator uses `http://localhost:8080`. |
| `catalogs.lake` | `/etc/trino/catalog/lake.properties` on both roles |
| The Ingress | Sends `trino.example.com` to Service `trino` on port 8080 |

#### Check the disk space

An AWS GB is `10^9` bytes, while a GiB is `2^30` bytes. Before filesystem overhead:

| | Coordinator | Worker |
|---|---:|---:|
| NVMe capacity | `474 × 10^9 / 2^30 ≈ 441 GiB` | `950 × 10^9 / 2^30 ≈ 885 GiB` |
| 60% cache limit | `≈ 265 GiB` | `≈ 531 GiB` |
| `emptyDir` limit | 300 GiB | 580 GiB |
| Pod storage request / limit | 330 / 350 GiB | 630 / 650 GiB |
| Space used when 15% is free | `441 × 85% ≈ 375 GiB` | `885 × 85% ≈ 752 GiB` |

The cache limit is below the `emptyDir` limit, which is below the pod's storage request and limit. The pod limits are also below the point where 15% of the raw array is free. That percentage is the strictest of the two disk-space thresholds in the example. This leaves some room for images, other pods and filesystem overhead, but **it isn't a guarantee**. Measure the filesystem and allocatable storage on real nodes. If the percentage sees a different or larger filesystem than you expected, the cache can be too large for its `emptyDir`.

This budget has no separate space for a heap dump. An 86 GiB dump could bring a worker with a full cache to about `531 + 86 = 617 GiB`, before logs and other files. Plan for this if you need to keep dumps.

#### Create the Pod Identity association

> [!info] Illustrative command, not run
> This was built from AWS's description of Pod Identity associations and the names in Example 3. The cluster name, account ID and role are placeholders. Check the CLI reference for the version you use.

```bash
aws eks create-pod-identity-association \
  --cluster-name trino-example \
  --namespace data \
  --service-account trino \
  --role-arn arn:aws:iam::111122223333:role/trino-example
```

Don't add the IRSA annotation to these values. If `trino` already has pods, replace them after creating the association.

### Example 4: estimate cross-zone exchange cost

> [!info] Illustrative calculation
> This uses the even, partitioned join from Example 3 in [[01 - How Trino Works]]. It assumes 6 workers spread evenly across 3 zones and 302 GB of input to repartition. It ignores compression, retries, coordinator traffic, results and other exchanges. `P` is a **placeholder price per GB per charged direction**, not an AWS price.

For each row, 4 of the 6 possible destination workers are in another zone. The cross-zone traffic is:

`302 × 4/6 ≈ 201.3 GB`

Count the outbound and inbound charges on that traffic:

`201.3 × 2 = 402.7 GB of charged transfer` (using the unrounded 201.333 GB)

`exchange transfer cost = 402.7 × P`

If `P` is a placeholder of 0.01 currency units per GB, the result is about **4.03 currency units for this one join**. Replace `P` with the current price for your Region, and measure actual bytes before choosing a layout. If all 6 workers are in one zone, this join's cross-zone worker exchange is zero. About `302 × 5/6 = 251.7 GB` still crosses the network between workers. **One zone reduces transfer charges, but the exchange still uses each instance's network bandwidth.**

## Recommended starting points

| Area | Starting point | Basis and how to test it |
|---|---|---|
| **Node layout** | One Trino server on each node. | **Documented:** Trino strongly recommends avoiding several Trino pods on one physical host. Check that every Trino pod is on a different node. |
| **Coordinator** | A separate On-Demand pool, `includeCoordinator=false`, and `Recreate`. | **Rule of thumb:** this protects coordination and avoids overlapping coordinators during updates. Test restart time and client recovery. |
| **Worker resources** | Equal memory request and limit, a CPU request near usable capacity, and no initial CPU limit. | **Rule of thumb:** this reserves memory and avoids CPU throttling. Compare resource use and query time under normal load. |
| **Node allocation** | Use Karpenter's estimate, then check real allocatable capacity. | **Documented:** Karpenter reduces advertised memory when it has no cached information. Check it again after AMI, kubelet or DaemonSet changes. |
| **Probes** | Keep the defaults at first. Give the startup probe more time if normal startup needs it. | **Rule of thumb:** startup varies with images and catalogs. Test cold starts and metadata delays before changing the liveness probe. |
| **Placement** | Required hostname anti-affinity, plus taints, tolerations and selectors. | **Rule of thumb:** each one prevents a different placement problem. Test an update with no spare nodes, then with spare capacity. |
| **Zones** | One zone for an exchange-heavy cluster, if its availability needs allow it. | **Rule of thumb:** avoids cross-zone worker exchange charges. Test recovery from a zone failure and measure transfer. |
| **Local cache** | Add NVMe caching only when repeated reads and storage waits justify it. | **Rule of thumb:** not every workload benefits. Compare cold-cache and warm-cache results, and check disk use. |
| **AWS identity** | Pod Identity for supported EKS pods, with one role for this release. | **Documented:** AWS recommends Pod Identity whenever possible. Test allowed and denied access, and confirm which role is used. |
| **ALB** | Internal, HTTPS, IP targets, a `/v1/info` health check and `process-forwarded=true`. | **Documented** for forwarded headers and for using IP targets to reduce transfer charges. The rest is a **Rule of thumb** for private access. Test login and long-running queries through the ALB, and make sure direct client access fails. |
| **Changes** | Pin chart and image versions, and review rendered changes before applying them. If you use an ECR mirror or a digest, check whether [two JVM options](#jvm-options) are still set. | **Rule of thumb:** small-looking changes can restart both roles or change the JVM flags. Compare manifests, pod template checksums and Java process arguments in a safe pipeline. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A server exits with code `100`, and its log says that a property was not used | A typo, an old property, or a coordinator-only property sent to workers | Find the exact property in the log. Correct it, or move it to the right role. |
| A server exits with `Invalid memory configuration` | The per-node query limit and heap headroom add up to more than the heap | Recalculate all three values, and keep the sum less than the heap. Don't just increase the container limit, because a fixed heap won't grow with it. |
| JVM flags changed after moving to an ECR mirror or pinning a digest | The image settings no longer meet the chart's conditions for adding two G1 options | Compare the old and new Java process arguments. Then follow the advice in [JVM options](#jvm-options). |
| The container is `OOMKilled` (killed because it used too much memory) | Total container memory went over its limit. Heap size is only part of that total. | Check heap, native memory and sidecars. Then change the limit or heap using [[02 - Memory, the JVM and Spill]]. |
| The heap is 8 GiB even though `maxHeapPercent` is set | The chart's default `maxHeapSize` is still set | Set `maxHeapSize: ""`, and make sure that the container has a memory limit. |
| Workers are ready in Kubernetes but missing from Trino | Discovery, network, shared secret, environment name or version problem | Compare Kubernetes pods with `system.runtime.nodes`. Check both roles' logs and traffic in both directions. |
| A pod stays `Pending` on an instance that should fit it | Karpenter's estimate, DaemonSets, reservations, storage requests, placement rules or a NodePool limit | Read the pod events and Karpenter logs. Repeat the Example 1 calculation with real values. |
| A worker update gets stuck | There are no free nodes for the extra pods that strict anti-affinity requires | Add capacity or change the rollout plan. Check the NodePool limit, quota and subnet IP addresses. |
| Two coordinators run during an update | The default `RollingUpdate` strategy | Use `Recreate` and plan for downtime. |
| Queries fail when Karpenter replaces a node | Expiration, interruption, drift or another disruption removed a worker | Check NodeClaim events. `do-not-disrupt` doesn't stop forceful disruption. Set up shutdown and recovery using [[05 - Scaling, Upgrades and Fault Tolerance]]. |
| The startup probe restarts Trino before it's ready | Normal startup takes longer than about two minutes, or a dependency or catalog is slow | Find the slow step. If it's normal, increase the startup probe's `failureThreshold`. |
| Trino restarts during long pauses | Liveness probes failed while the process couldn't respond | Check GC (garbage collection, which frees unused memory), CPU and probe events. Fix the overload before allowing more failures. |
| Catalog startup says that there isn't a suitable cache manager | `fs.cache.enabled=true`, but a server doesn't have the Alluxio manager | Configure it on **all** servers, including the coordinator. |
| Trino reports that it can't write to the cache directory | The mount or its permissions are wrong | Check the effective user, mount path and directory. Don't assume that a `root`-owned volume is writable. |
| A pod is evicted for using too much ephemeral storage | The cache, heap dump, logs or another file went over a limit, or the node's disk was nearly full | Check all disk use and kubelet events. Reduce the cache limit, or adjust storage requests and limits. |
| AWS calls use the wrong IAM role | IRSA or static credentials come before Pod Identity in the lookup, or the pod is too old | Check the service account, association, environment variable **names** and pod age. Remove the credentials you don't want, and replace the pods. |
| S3 works in some setups but fails with Pod Identity and `WEB_IDENTITY` | This S3 mode skips container credentials | Use `s3.auth-type=DEFAULT`, and remove IRSA settings you don't want. |
| The ALB returns HTTP `406` | The code rejects `X-Forwarded-*` headers unless you change `http-server.process-forwarded` | Set `http-server.process-forwarded=true`, and restrict direct access. |
| The ALB target is unhealthy with HTTP `303` | Its health check uses `/`, which redirects to the Web UI | Set the health check path to `/v1/info`. |
| The ALB target times out | A security group, NetworkPolicy, subnet or target-type problem | Check the path from the ALB to the coordinator's pod address on port 8080. |
| Sample catalogs are still there | Helm merged your catalogs with the chart's defaults | Set `tpch: null` and `tpcds: null`. |
| A secret changed, but Trino still uses the old value | The process read the old environment variable, and the chart doesn't checksum an existing Secret | Plan a controlled replacement of the affected pods. Make sure that both roles get matching shared secrets. |

## Debugging

Start with checks that don't change anything. Don't restart pods, delete NodeClaims or change IAM roles until you've recorded the cause.

1. **Check which release you are looking at.** Confirm the cluster, namespace, release, chart version, image and service account. Make sure the command points to the cluster you intended.
2. **Read the pod's events and previous logs.** They usually show whether the cause is scheduling, an image pull, a mount, a probe, an OOM kill or a Trino configuration error.
3. **Compare the configuration.** Check the rendered ConfigMaps and the configuration that Trino logs at startup. Don't copy output that may contain secrets.
4. **Separate Kubernetes readiness from Trino membership.** Compare ready worker pods with active workers in `system.runtime.nodes`.
5. **Check the node.** Look at allocatable resources, all pod requests, labels, taints, zone, architecture and storage. If you use Karpenter, also read NodeClaim events and controller logs.
6. **Check AWS access.** Confirm the pod's service account and that its association or annotation is correct. Check that the expected environment variables **exist**. Never print tokens or credentials. Use AWS CloudTrail (AWS's record of API activity) to confirm the role.
7. **Test each part of the network path separately.** Check worker-to-coordinator DNS and HTTP, coordinator-to-worker traffic, ALB target health, and one query through the ALB. A successful `/v1/info` response doesn't prove that a query works.

These example commands only read information. They haven't been run. Replace the names, and confirm the context before you use them:

```bash
kubectl -n data get pods -o wide
kubectl -n data describe pod <pod-name>
kubectl -n data logs <pod-name> --previous
kubectl get nodeclaims
```

Don't treat `kubectl describe` output or logs as safe to share. They can contain internal addresses, role names and configuration. **Don't print the full pod environment**, because it can contain secrets.

This query lists the workers Trino can see:

```sql
SELECT node_id, http_uri, node_version, coordinator, state
FROM system.runtime.nodes
ORDER BY coordinator DESC, node_id;
```

This table leaves out some nodes with failed checks or mismatched versions. Compare it with the Kubernetes pod list and coordinator logs. More signals are covered in [[14 - Monitoring and Troubleshooting]].

### Where documentation and code differ in 484

The rest of this file follows the Trino documentation. Facts about the Helm chart come from its templates and values at tag `trino-1.45.0`. Trino documentation paths are under `docs/src/main/sphinx/`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `http-server.process-forwarded` default | `false`. It doesn't describe how `false` treats forwarded headers. (`admin/properties-http-server.md`) `security/tls.md` says the setting must be `true` behind a TLS load balancer. | The default is `REJECT`, and `false` also means `REJECT`. Any request with an `X-Forwarded-*` header gets HTTP 406. (Airlift 451 `HttpServerConfig.java` and `RejectForwardedRequestCustomizer.java`) | Requests through an ALB fail until you set it to `true`. Restrict direct access before you do. |
| Default Trino image tag | `latest` (`installation/kubernetes.md`) | Chart 1.45.0 uses its app version, `484` (`charts/trino/Chart.yaml`, `templates/_helpers.tpl`). | Without an image tag, upgrading the chart can upgrade Trino. Pin both versions. |
| 8 GiB heap example | Its `8G` heap values are described as higher than the defaults (`installation/kubernetes.md`). | Chart 1.45.0 already uses `8G` for both roles (`charts/trino/values.yaml`). | Copying the example doesn't increase the heap. Size it for your pods. |
| Vector module in `jvm.config` | The recommended options include `--add-modules=jdk.incubator.vector` (`installation/deployment.md`). | The chart leaves it out (`templates/configmap-coordinator.yaml`, `templates/configmap-worker.yaml`). Launcher 321 adds it on Java 25, after the `jvm.config` options. Trino won't start without the module (`core/trino-main/src/main/java/io/trino/server/TrinoSystemRequirements.java`). | With the standard start command, you don't need to add it. If you skip the launcher, supply it yourself. |
| `node.id` | It must be unique and should stay the same after restarts and upgrades (`installation/deployment.md`). | The chart doesn't set it (`templates/configmap-coordinator.yaml`, `templates/configmap-worker.yaml`). Airlift 451 then creates a random ID at each start (`NodeInfo.java`). | Node IDs change when servers restart. Don't use them to track a pod over time, and don't give every pod the same ID. |
| Per-node query limit plus headroom | The sum must be **less than** the heap (`admin/properties-resource-management.md`). | Startup fails only if the sum is larger, so it also accepts a sum equal to the heap (`core/trino-main/src/main/java/io/trino/memory/LocalMemoryManager.java`). | Keep the sum below the heap, even if Trino starts. |

### Where chart comments and templates differ

| Topic | Chart comment | What the templates do |
|---|---|---|
| Sidecar startup | The chart says sidecars start before Trino | The template adds them as normal containers. |
| `envFrom` example | The chart puts `name` beside `secretRef` | `name` must be inside `secretRef`. |
| Role override names | The chart describes resource name overrides | They rename Deployments and some related objects, but not the Services. |

## Checklist

- [ ] The chart and Trino versions are pinned, and all servers use the same Trino version.
- [ ] I have reviewed the chart defaults and removed unwanted sample catalogs.
- [ ] Coordinator-only properties don't go to the workers.
- [ ] The per-node query limit plus headroom is less than the heap, and the heap fits in the container memory.
- [ ] If I use a mirror, digest or custom image, I have checked the two JVM options that the chart may leave out. For a custom image, I have also checked its launcher, health check and Java build.
- [ ] I have checked the flags of the running Java process, not just `jvm.config`.
- [ ] Every Trino pod is on its own node, with a separate coordinator pool.
- [ ] Requests leave room for real reservations and every DaemonSet.
- [ ] There is enough spare capacity for updates with strict anti-affinity.
- [ ] I have tested slow startup and know what each probe checks.
- [ ] Ready workers also appear as active in Trino.
- [ ] Coordinator downtime, node expiration and zone failure have tested recovery plans.
- [ ] The zone layout reflects measured exchange traffic, not just the number of zones.
- [ ] Cache files, writable mounts and storage limits are in place on **both** roles.
- [ ] Temporary storage has room for logs, images and any heap dumps I need to keep.
- [ ] Pods use the intended IAM role, with no leftover IRSA or static credentials before it.
- [ ] Both the AWS permissions and the shared secret work after pods are replaced.
- [ ] The ALB uses `/v1/info`, and real queries work with forwarded headers enabled.
- [ ] Clients can't connect directly to Trino's HTTP port.
- [ ] Network policies are enforced and allow only the traffic that Trino needs.
- [ ] Authentication, authorization and any required internal encryption are in place before users connect.
- [ ] Worker shutdown and scaling follow [[05 - Scaling, Upgrades and Fault Tolerance]].

## Sources

Repository files were read at the stated versions on 2026-12-01. Web pages were also read on 2026-12-01. Online pages can change. Nothing here was verified on a running cluster.

### Helm chart

Trino charts repository, tag `trino-1.45.0`, under `charts/trino/`:

- `Chart.yaml` and `values.yaml`.
- `templates/`: `_helpers.tpl`, `deployment-coordinator.yaml`, `deployment-worker.yaml`, `configmap-coordinator.yaml`, `configmap-worker.yaml`, `configmap-catalog.yaml`, `service-coordinator.yaml`, `service-worker.yaml`, `serviceaccount.yaml`, `secret.yaml`, `ingress.yaml`, `httproute.yaml`, `networkpolicy.yaml`, `poddisruptionbudget-worker.yaml`, `autoscaler.yaml`, `keda-scaledobject.yaml`, `extra-manifests.yaml`, and the access control, OPA, JMX exporter and ServiceMonitor templates.
- `templates/tests/test-connection.yaml`.

### Trino and its libraries

Trino repository, tag `484`:

- Image and documentation: `core/docker/Dockerfile`, `core/docker/bin/health-check`, `core/docker/default/etc/`, and, under `docs/src/main/sphinx/`, `installation/kubernetes.md`, `installation/containers.md`, `installation/deployment.md`, `admin/properties-http-server.md`, `object-storage/file-system-s3.md`, `object-storage/file-system-cache.md`, `object-storage/metastores.md`, `security/secrets.md`, `security/tls.md`, `security/internal-communication.md` and `release/release-483.md`.
- Server code, under `core/trino-main/src/main/java/io/trino/`: `server/Server.java`, `server/ServerInfoResource.java`, `server/TrinoSystemRequirements.java`, `server/CoordinatorModule.java`, `server/ui/WebUiStaticResource.java`, `server/ui/WebUiConfig.java`, `memory/LocalMemoryManager.java`, `memory/NodeMemoryConfig.java`, `memory/MemoryManagerConfig.java`, `cache/CacheManagerRegistry.java` and `execution/scheduler/StableHostAddressProviderConfig.java`.
- Storage and cache code: `S3FileSystemConfig.java` and `S3FileSystemLoader.java` in `lib/trino-filesystem-s3`, `FileSystemModule.java` in `lib/trino-filesystem-manager`, `AlluxioConfigurationFactory.java` in `plugin/trino-blob-cache-alluxio`, and `GlueHiveMetastoreConfig.java` and `GlueMetastoreModule.java` in `plugin/trino-hive`.
- Versions: `pom.xml` sets Airlift 451, Airbase 418 and AWS SDK BOM 2.55.12. The [Airbase 418 POM](https://repo1.maven.org/maven2/io/airlift/airbase/418/airbase-418.pom) sets launcher 321.
- Airlift 451: [Bootstrap](https://raw.githubusercontent.com/airlift/airlift/451/bootstrap/src/main/java/io/airlift/bootstrap/Bootstrap.java), [NodeInfo](https://raw.githubusercontent.com/airlift/airlift/451/node/src/main/java/io/airlift/node/NodeInfo.java), [HttpServerConfig](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/HttpServerConfig.java), [HttpServer](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/HttpServer.java) and [RejectForwardedRequestCustomizer](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/RejectForwardedRequestCustomizer.java).
- Launcher 321: [Java options](https://raw.githubusercontent.com/airlift/launcher/321/src/main/go/args/java_static_config.go), [command order](https://raw.githubusercontent.com/airlift/launcher/321/src/main/go/args/java_execution.go) and [startup](https://raw.githubusercontent.com/airlift/launcher/321/src/main/go/main.go).

- Java 25: Oracle's [`java` command reference](https://docs.oracle.com/en/java/javase/25/docs/specs/man/java.html), for the default heap dump location. The available part didn't cover `MaxRAMPercentage`.

### AWS

- Pod Identity: [overview and limits](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html), [how it works](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-how-it-works.html), [agent setup](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-agent-setup.html), [role trust](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-role.html) and [supported SDKs](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-minimum-sdk.html).
- Identity choices: [Pod Identity and IRSA compared](https://docs.aws.amazon.com/eks/latest/userguide/service-accounts.html), [IRSA setup](https://docs.aws.amazon.com/eks/latest/userguide/associate-service-account-role.html) and the [Java SDK credential order](https://docs.aws.amazon.com/sdk-for-java/latest/developer-guide/credentials-chain.html).
- Auto Mode and network policy: [Auto Mode](https://docs.aws.amazon.com/eks/latest/userguide/automode.html), [Auto Mode networking](https://docs.aws.amazon.com/eks/latest/userguide/auto-networking.html), [Auto Mode ALB](https://docs.aws.amazon.com/eks/latest/userguide/auto-configure-alb.html) and [VPC CNI network policies](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html).
- Load balancing: [ALB attributes and subnets](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html), [forwarded headers](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html) and [AWS Load Balancer Controller annotations](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/ingress/annotations/). The controller page was the `latest` page. It didn't show a version.
- Cost and hardware: [network cost guidance](https://docs.aws.amazon.com/eks/latest/best-practices/cost-opt-networking.html), [data transfer line items](https://docs.aws.amazon.com/cur/latest/userguide/cur-data-transfers-charges.html), [S3 gateway endpoints](https://docs.aws.amazon.com/AmazonVPC/latest/UserGuide/vpc-endpoints-s3.html) and [memory-optimized instance specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/mo.html).
- AL2023 local disks: the [AWS setup script on the `main` branch](https://raw.githubusercontent.com/awslabs/amazon-eks-ami/main/templates/al2023/runtime/bin/setup-local-disks) and [nodeadm API](https://awslabs.github.io/amazon-eks-ami/nodeadm/doc/api/). The script's current behaviour doesn't prove what an older AMI does.

### Karpenter and Kubernetes

- Karpenter, whose version selector showed v1.15 as the latest: [NodePools](https://karpenter.sh/docs/concepts/nodepools/), [NodeClasses](https://karpenter.sh/docs/concepts/nodeclasses/), [disruption](https://karpenter.sh/docs/concepts/disruption/), [scheduling](https://karpenter.sh/docs/concepts/scheduling/) and [settings](https://karpenter.sh/docs/reference/settings/).
- Kubernetes workload behaviour: [Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/), [probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/), [pod placement](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/) and [topology spread](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/).
- Kubernetes resources: [ephemeral storage](https://kubernetes.io/docs/concepts/storage/ephemeral-storage/), [reserved node resources](https://kubernetes.io/docs/tasks/administer-cluster/reserve-compute-resources/) and [node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/).

## Self-check questions

1. You add `web-ui.enabled=true` to `additionalConfigProperties`. The coordinator starts, but the workers don't. Why, and how do you fix it?
2. A worker pod is ready, but Trino doesn't use it. Why can both be true, and what should you check?
3. You set `maxHeapPercent: 80`, but the heap is still 8 GiB. What did you miss?
4. A 108 GiB pod fits on a real 128 GiB node after all reservations. Why might Karpenter still not launch that instance type for it?
5. You created a Pod Identity association, but the pod still uses its old IRSA role. Why? What changes are needed?
6. The ALB health check passes, but client requests get HTTP 406. What should you change, and what access must you also restrict?
7. A catalog has `fs.cache.enabled=true`, and the cache is set up on all the workers. Why might the coordinator still fail?
8. What do you gain and lose by putting every worker in one zone?

> [!success]- Answers
> 1. The property also goes to the workers, which don't use it. Airlift reports this as an error, and Trino exits with code 100. Move it to `server.coordinatorExtraConfig`.
> 2. The readiness probe only checks that the local server has finished starting. Trino tracks workers separately. Compare the pod with `system.runtime.nodes`, then check discovery, network access, shared secrets, the environment name and version.
> 3. The chart's default `maxHeapSize: "8G"` still sets `-Xmx8G`. Set it to `""`, and make sure that the container has a memory limit.
> 4. Without cached information, Karpenter takes 7.5% off the advertised memory. It also has to allow for reservations, eviction thresholds and DaemonSets. Its estimate can therefore be too small even if the real node would fit. Compare Karpenter's estimate with the real node before changing the request.
> 5. The default AWS lookup uses web identity before container credentials, so IRSA comes first. Remove the IRSA annotation and any explicit web identity settings, then replace the pods. Confirm the role after the change.
> 6. Set `http-server.process-forwarded=true`, as the documentation requires behind a TLS load balancer. The 406 comes from the code's `REJECT` default. Stop clients from connecting directly to Trino's HTTP port, where they could send forged forwarded headers.
> 7. The catalog also needs a suitable cache manager on the coordinator. Give the coordinator the same configuration and a writable cache directory.
> 8. It avoids cross-zone charges for worker exchanges and keeps that traffic in one zone. The exchange still uses instance network bandwidth. A zone failure or lack of capacity in that zone can stop the cluster.

**Next:** [[05 - Scaling, Upgrades and Fault Tolerance]]
