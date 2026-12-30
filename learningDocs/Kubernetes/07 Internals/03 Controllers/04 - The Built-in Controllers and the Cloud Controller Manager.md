#kubernetes #internals

# The Built-in Controllers and the Cloud Controller Manager

> [!abstract] What you will learn
> - Every controller that kube-controller-manager v1.38.0 registers: its exact name, alias, feature gate, identity, and whether it runs by default.
> - What each important controller watches and writes, how often it works, how many workers it has, and what an operator must know about it.
> - How the process starts, in which order, and why one bad setting can stop all controllers together.
> - Which identity each controller uses, and which client rate limit applies to it.
> - What the health and metrics endpoints tell you, and what they hide.
> - What stops, and what continues, while no controller manager is leading.
> - What the cloud-controller-manager does, and how a new cloud node is initialised step by step.

## Summary

Most of the behaviour people call "Kubernetes" is a set of control loops. A **controller** is one such loop: it watches objects through the API server, compares desired with observed state, and writes the next step ([[01 - Controllers, Informers and the Reconciliation Loop]]). Two processes hold the loops that ship with a cluster:

- **kube-controller-manager** runs the loops that need only the Kubernetes API. v1.38.0 registers 52 of them.
- **cloud-controller-manager** (CCM) runs the loops that also call a cloud provider's API: node, node lifecycle, route and service. The provider builds and ships it. A cluster without a cloud provider has none.

Five facts explain most surprises:

1. **"Registered" does not mean "running".** A controller can be off by default, off by a feature gate, or idle because a flag or a key file is missing.
2. **They share one process, but not one fate per loop.** An error while *building* any controller stops the whole process. A loop that hangs later does not show up in `/healthz`.
3. **Each has its own identity** if `--use-service-account-credentials` is set, and each has its own client rate limit.
4. **Only the leader works.** The other copies build no controllers and no caches.
5. **The API server does not need them to answer.** Without a leader, running pods and existing Services continue, but the cluster stops reacting.

The mechanisms have their own files, linked in every table. This file is the map. It describes Kubernetes v1.38.0, and most of it is derived from the source, because the documentation has no complete description of the controllers.

## One name in the docs, several controllers in the code

The documentation often says "the node controller" or "the token controller". In the code these are several independent loops, with separate names, and you can switch off one without the others:

| The docs say | The code has |
|---|---|
| Node controller | In kube-controller-manager: `node-ipam-controller` (assigns pod ranges), `node-lifecycle-controller` (health, conditions, taints), `taint-eviction-controller` (deletes pods). In the CCM: `cloud-node-controller` (cloud details), `cloud-node-lifecycle-controller` (deletes Nodes whose machine is gone) |
| Token controller | `serviceaccount-token-controller` (legacy token Secrets). Not `token-cleaner-controller`, which deletes expired *bootstrap* tokens |
| TTL controller | `ttl-after-finished-controller` (deletes finished Jobs). Not `ttl-controller`, which writes a cache hint on Nodes |
| Garbage collector | `garbage-collector-controller` (owner references). Not `pod-garbage-collector-controller` (leftover Pods) |

The taint eviction loop was part of the node lifecycle controller until v1.29. KEP-3902 (a Kubernetes Enhancement Proposal, the project's design document) split them so that each can be changed or replaced on its own.

## The registry: all 52 controllers

The list comes from `NewControllerDescriptors` in `cmd/kube-controller-manager/app/controller_descriptor.go`. The count of 52 is the number of `register(...)` calls in that function, and `cmd/kube-controller-manager/names/controller_names.go` defines the same 52 names. A search for functions whose name ends in `ControllerDescriptor` finds only 50, because the descriptor functions of the ClusterTrustBundle publisher and of the service serving signer are named differently. Each entry has a name, optional aliases (older names that still work), an optional feature gate, and a constructor.

How to read the columns:

- **Runs by default** means: with the default `--controllers=*` and default gates. "Idle" means that the constructor returns no controller, because something it needs is not configured.
- **Identity** is the ServiceAccount in `kube-system` that the controller uses with `--use-service-account-credentials`. Several names are older than the controller names, so do not guess them.

| Name for `--controllers` | Alias | Runs by default | Feature gate, state in v1.38 | Identity (ServiceAccount) |
|---|---|---|---|---|
| `bootstrap-signer-controller` | `bootstrapsigner` | **No**, name it | - | `bootstrap-signer` |
| `certificatesigningrequest-approving-controller` | `csrapproving` | Yes | - | `certificate-controller` |
| `certificatesigningrequest-cleaner-controller` | `csrcleaner` | Yes | - | `certificate-controller` |
| `certificatesigningrequest-signing-controller` | `csrsigning` | Idle without a CA certificate and key | - | `certificate-controller` |
| `clusterrole-aggregation-controller` | `clusterrole-aggregation` | Yes | - | `clusterrole-aggregation-controller` |
| `cronjob-controller` | `cronjob` | Yes | - | `cronjob-controller` |
| `daemonset-controller` | `daemonset` | Yes | - | `daemon-set-controller` |
| `deployment-controller` | `deployment` | Yes | - | `deployment-controller` |
| `device-taint-eviction-controller` | - | Yes | `DRADeviceTaints` (stable, on) | `device-taint-eviction-controller` |
| `disruption-controller` | `disruption` | Yes | - | `disruption-controller` |
| `endpoints-controller` | `endpoint` | Yes | - | `endpoint-controller` |
| `endpointslice-controller` | `endpointslice` | Yes | - | `endpointslice-controller` |
| `endpointslice-mirroring-controller` | `endpointslicemirroring` | Yes | - | `endpointslicemirroring-controller` |
| `ephemeral-volume-controller` | `ephemeral-volume` | Yes | - | `ephemeral-volume-controller` |
| `evictionrequest-controller` | - | **No**, gate off | `EvictionRequestAPI` (alpha, off) | `evictionrequest-controller` |
| `garbage-collector-controller` | `garbagecollector` | Yes | - | `generic-garbage-collector` |
| `horizontal-pod-autoscaler-controller` | `horizontalpodautoscaling` | Yes | - | `horizontal-pod-autoscaler` |
| `imperative-eviction-responder-controller` | - | **No**, gate off | `EvictionRequestAPI` (alpha, off) | `imperative-eviction-responder-controller` |
| `job-controller` | `job` | Yes | - | `job-controller` |
| `kube-apiserver-serving-clustertrustbundle-publisher-controller` | - | Yes, if a root CA is known | `ClusterTrustBundle` (stable, on) | `kube-apiserver-serving-clustertrustbundle-publisher` |
| `legacy-serviceaccount-token-cleaner-controller` | `legacy-service-account-token-cleaner` | Yes | - | `legacy-service-account-token-cleaner` |
| `namespace-controller` | `namespace` | Yes | - | `namespace-controller` |
| `node-ipam-controller` | `nodeipam` | Idle without `--allocate-node-cidrs` | - | `node-controller` |
| `node-lifecycle-controller` | `nodelifecycle` | Yes | - | `node-controller` |
| `persistentvolume-attach-detach-controller` | `attachdetach` | Yes | - | `attachdetach-controller` |
| `persistentvolume-binder-controller` | `persistentvolume-binder` | Yes | - | `persistent-volume-binder` |
| `persistentvolume-expander-controller` | `persistentvolume-expander` | Yes | - | `expand-controller` |
| `persistentvolume-protection-controller` | `pv-protection` | Yes | - | `pv-protection-controller` |
| `persistentvolumeclaim-protection-controller` | `pvc-protection` | Yes | - | `pvc-protection-controller` |
| `pod-garbage-collector-controller` | `podgc` | Yes | - | `pod-garbage-collector` |
| `podcertificaterequest-cleaner-controller` | - | Yes | `PodCertificateRequest` (stable, on) | `podcertificaterequestcleaner` |
| `podgroup-protection-controller` | - | **No**, gate off | `GenericWorkload` (beta, off) | `podgroup-protection-controller` |
| `replicaset-controller` | `replicaset` | Yes | - | `replicaset-controller` |
| `replicationcontroller-controller` | `replicationcontroller` | Yes | - | `replication-controller` |
| `resourceclaim-controller` | `resource-claim-controller` | Yes | - | `resource-claim-controller` |
| `resourcepoolstatusrequest-controller` | - | **No**, gate off | `DRAResourcePoolStatus` (alpha, off) | `resourcepoolstatusrequest-controller` |
| `resourcequota-controller` | `resourcequota` | Yes | - | `resourcequota-controller` |
| `root-ca-certificate-publisher-controller` | `root-ca-cert-publisher` | Yes | - | `root-ca-cert-publisher` |
| `selinux-warning-controller` | - | **No**, name it | `SELinuxChangePolicy` (stable, on) | `selinux-warning-controller` |
| `service-cidr-controller` | - | Yes | - | `service-cidrs-controller` |
| `service-serving-signer-controller` | - | **No**, gate off | `KubeServingCertificatesSigner` (alpha, off) | `kube-service-serving-signer` |
| `serviceaccount-controller` | `serviceaccount` | Yes | - | `service-account-controller` |
| `serviceaccount-token-controller` | `serviceaccount-token` | Idle without `--service-account-private-key-file` | - | the process's own |
| `statefulset-controller` | `statefulset` | Yes | - | `statefulset-controller` |
| `storage-version-migrator-controller` | `svm` | Yes | In its constructor: `StorageVersionMigrator` (stable, on) | `storage-version-migrator-controller` |
| `storageversion-garbage-collector-controller` | `storage-version-gc` | **No**, gate off | `APIServerIdentity` (beta, on), `StorageVersionAPI` (alpha, off) | `storage-version-garbage-collector` |
| `taint-eviction-controller` | - | Yes | - | `node-controller` |
| `token-cleaner-controller` | `tokencleaner` | **No**, name it | - | `token-cleaner` |
| `ttl-after-finished-controller` | `ttl-after-finished` | Yes | - | `ttl-after-finished-controller` |
| `ttl-controller` | `ttl` | Yes | - | `ttl-controller` |
| `validatingadmissionpolicy-status-controller` | - | Yes | - | `validatingadmissionpolicy-status-controller` |
| `volumeattributesclass-protection-controller` | - | Yes | `VolumeAttributesClass` (stable, on) | `volumeattributesclass-protection-controller` |

Three controllers are off until you name them: `bootstrap-signer-controller`, `token-cleaner-controller` and `selinux-warning-controller`. kubeadm turns on the first two with `--controllers=*,bootstrapsigner,tokencleaner`. Six more wait for a gate that is off. `storage-version-migrator-controller` checks its gate inside its constructor, so the registry shows none.

### How `--controllers` is evaluated

The flag is a list. For each controller, `IsControllerEnabled` (`staging/src/k8s.io/controller-manager/app/helper.go`) reads it from the left:

1. If it meets the controller's name, the answer is "on". If it meets `-name`, the answer is "off". The first match wins.
2. If nothing matched and the list has no `*`, the answer is "off".
3. If nothing matched and the list has a `*`, the answer is the default.

Aliases are translated first. An unknown name is an error at start-up: `"foo" is not in the list of known controllers`. A feature gate is checked separately, so naming a controller does not turn on its gate.

> [!warning] `--controllers=-ttl-controller` turns off almost everything
> Without `*`, rule 2 applies to all other controllers. Write `--controllers=*,-ttl-controller`.

> [!question] Verify before you rely on switching off the token controller by name
> The start-up code handles `serviceaccount-token-controller` separately from the others. The configuration that certainly keeps it idle is to leave `--service-account-private-key-file` unset. If you exclude it by name, check in the log of the current version whether it still starts.

## The controllers in daily operation

How to read the tables:

- **Workers** is the number of objects that are processed at the same time, with the flag that changes it. "Fixed" means that there is no flag.
- **Timer** lists the periods that matter beyond events. All shared informers also have a very long resync, random between 12 and 24 hours (`--min-resync-period` and twice that value).
- Every controller also writes Events when it has something to report. The tables do not repeat that.

### Workloads

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| Deployment | Deployments, ReplicaSets, Pods | ReplicaSets, Deployment `status` | `--concurrent-deployment-syncs` 5 | It never creates a Pod. A key that fails 15 times is dropped until the next event. [[04 - ReplicaSets and Deployments]], [[05 - Reading the Source - The Deployment Controller Line by Line]] |
| ReplicaSet | ReplicaSets, Pods | Creates and deletes Pods, adopts orphans, `status` | `--concurrent-replicaset-syncs` 5 | Creates in batches of 1, 2, 4 and so on, at most 500 Pods per sync. If admission rejects the Pods, the evidence is on the ReplicaSet |
| ReplicationController | ReplicationControllers, Pods | The same | `--concurrent-rc-syncs` 5 | The ReplicaSet code behind an adapter. Legacy |
| StatefulSet | StatefulSets, Pods, PersistentVolumeClaims, ControllerRevisions | Pods, claims, revisions, `status` | `--concurrent-statefulset-syncs` 5 | Waits for a Pod that is stuck on a dead node. It does not force the deletion. [[05 - StatefulSets]] |
| DaemonSet | DaemonSets, Pods, Nodes, ControllerRevisions | Pods, revisions, `status` | `--concurrent-daemonset-syncs` **2** | At most 250 creations per sync. The scheduler still binds the Pods. [[06 - DaemonSets]] |
| Job | Jobs, Pods | Pods, Pod finalizers, `status` | `--concurrent-job-syncs` 5. Waits 10 s to 10 min after failed Pods | A finalizer on each Pod makes counting exact. Without a running controller, finished Pods of Jobs stay in `Terminating` when deleted. [[07 - Jobs and CronJobs]] |
| CronJob | CronJobs, Jobs | Creates and deletes Jobs, `status` | `--concurrent-cron-job-syncs` 5. Wakes at the next scheduled time | After a gap it starts the latest missed run only, if `startingDeadlineSeconds` still allows it |
| TTL after finished | Jobs | Deletes Jobs | `--concurrent-ttl-after-finished-syncs` 5. Wakes when the time is up | Acts only on Jobs with `ttlSecondsAfterFinished`. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] |
| HPA (Horizontal Pod Autoscaler) | HPAs, Pods, and it queries the metrics APIs | `spec.replicas` through the `scale` subresource, HPA `status` | `--concurrent-horizontal-pod-autoscaler-syncs` 5. Every 15 s (`--horizontal-pod-autoscaler-sync-period`) | The one controller here that works on a clock, because metrics send no events. [[05 - Autoscaling Pods - HPA, VPA and KEDA]] |
| Disruption | PodDisruptionBudgets, Pods, ReplicaSets, Deployments, StatefulSets, ReplicationControllers, `scale` of other owners | Budget `status`; clears stale `DisruptionTarget` conditions after 2 min | `--concurrent-disruption-syncs` **1** | On an error it sets `disruptionsAllowed` to 0, so a broken budget blocks evictions. [[10 - Disruptions, Eviction and Graceful Shutdown]] |

### Services and network

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| EndpointSlice | Services, Pods, Nodes, EndpointSlices | EndpointSlices of Services with a selector | `--concurrent-service-endpoint-syncs` 5. At most 100 endpoints per slice (`--max-endpoints-per-slice`) | After 15 failed retries it drops the Service until the next event. [[04 - Services and EndpointSlices]] |
| EndpointSlice mirroring | Endpoints, Services, EndpointSlices | EndpointSlices copied from Endpoints | `--mirroring-concurrent-service-endpoint-syncs` 5. At most 1,000 addresses per subset | Only for Services *without* a selector, whose Endpoints a person or tool wrote by hand |
| Endpoints | Services, Pods, Endpoints | Endpoints of Services with a selector | `--concurrent-endpoint-syncs` 5 | Still on, although the API is deprecated since v1.33. Truncates at 1,000 addresses |
| Service CIDR | ServiceCIDRs, IPAddresses | A finalizer and the `Ready` condition on ServiceCIDRs | 5, fixed | Holds back the deletion of a range while addresses from it are in use |
| Node IPAM (IP address management) | Nodes | `spec.podCIDRs` of each Node | 30, fixed | Works only with `--allocate-node-cidrs`. The mask is /24 for IPv4 and /64 for IPv6 unless you set it. Many network plugins ignore the result. [[01 - The Network Model and CNI]] |

### Nodes and leftover Pods

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| Node lifecycle | Nodes, node Leases, Pods, DaemonSets | Node conditions (`Unknown`), taints, Pod `Ready: False` | Checks all nodes every 5 s (`--node-monitor-period`). A node may be silent for 50 s (`--node-monitor-grace-period`) | It adds taints and deletes no Pods. It limits how fast it adds `NoExecute` taints: 0.1 nodes per second (`--node-eviction-rate`). [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| Taint eviction | Nodes, Pods | Deletes Pods, sets `DisruptionTarget` | 8, fixed. A timer for each Pod | A plain delete, so budgets do not apply. The timers live in memory. [[03 - Placement - Affinity, Taints and Topology Spread]] |
| Pod garbage collector | Pods, Nodes | Marks Pods as failed and force-deletes them | Every 20 s. Waits 40 s before it believes that a Node is gone | Four cases: Node object gone, `out-of-service` taint on a node that is not ready, terminating but never scheduled, more than 12,500 finished Pods (`--terminated-pod-gc-threshold`) |
| TTL | Nodes | Annotation `node.alpha.kubernetes.io/ttl` | 5, fixed | A cache hint for kubelets, 0 to 300 s by cluster size. Not used with the kubelet's default `Watch` strategy |

The node lifecycle controller has a safety check that is new since v1.37 (`NodeControllerLeaseCircuitBreaker`, beta, on). When a node's Lease in the cache looks expired, it reads the live Lease from the API server. If the live one is newer, then the *cache* is behind, not the node, and the controller marks no node as unhealthy until the cache has caught up.

### Deletion and API housekeeping

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| Garbage collector | The metadata of **every** deletable type except Events | Deletes objects without owners, edits owner references and finalizers | `--concurrent-gc-syncs` 20 for each of two queues. Looks for new types every 30 s | Holds the ownership graph of the whole cluster in memory. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] |
| Namespace | Namespaces, and it lists every namespaced type | Deletes the contents, then removes the finalizer | `--concurrent-namespace-syncs` 10. Starts 5 s after the deletion. `--namespace-sync-period` 5 min | One API group that cannot be discovered blocks all namespace deletions. [[07 - Namespaces, Labels, Annotations and Selectors]] |
| Resource quota | ResourceQuotas and every type that can be counted | `status.used` | `--concurrent-resource-quota-syncs` 5. Full recount every 5 min (`--resource-quota-sync-period`) | The API server's admission plugin adds usage. This controller is the only part that takes it away again. [[08 - Resource Requests, Limits and Quality of Service]] |
| Storage version migrator | StorageVersionMigrations | An empty patch to every stored object of a type | 5, fixed | Reuses the garbage collector's cache and cannot work without it. [[03 - Storage, Resource Versions and the Watch Cache]] |
| Validating admission policy status | ValidatingAdmissionPolicies | `status.typeChecking` | `--concurrent-validating-admission-policy-status-syncs` 5 | Only reports type errors in CEL expressions. Enforcement is in the API server. [[05 - Admission Control, Webhooks and CEL Policies]] |
| Cluster role aggregation | ClusterRoles | `rules` of ClusterRoles with an `aggregationRule` | 5, fixed | Overwrites rules that you add to an aggregated role by hand. [[03 - Authorization and RBAC]] |

> [!warning] Do not disable the garbage collector alone
> The storage version migrator is on by default since v1.37 and needs the garbage collector. With `--enable-garbage-collector=false`, its constructor returns the error `storage version migrator requires garbage collector`, and then the whole kube-controller-manager stops. If you really must turn garbage collection off, turn off both controllers. Doing so also ends every cascading deletion (derived from `cmd/kube-controller-manager/app/storageversionmigrator.go`).

### Storage

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| Persistent volume binder | PersistentVolumes, claims, StorageClasses, Pods, Nodes | Bindings on both sides, volume phases | One worker for claims and one for volumes. Resync every 15 s (`--pvclaimbinder-sync-period`) | For drivers of the CSI (Container Storage Interface) an external sidecar creates the volume, but only after this controller has marked the claim with the annotation `volume.kubernetes.io/storage-provisioner`. This controller also does the binding. [[02 - Persistent Volumes, Claims and Storage Classes]] |
| Attach-detach | Pods, Nodes, claims, volumes, CSINodes, CSIDrivers, VolumeAttachments | VolumeAttachments, `status.volumesAttached` of Nodes | Loop every 100 ms. Compares with reality every 1 min (`--attach-detach-reconcile-sync-period`) | Can force a detach after 6 min on an unhealthy node, but only once the Pod is gone or finished. [[03 - CSI and How Storage Drivers Work]] |
| Expander | Claims | Claim `status`, volume size | 10, fixed | In-tree volume types only. CSI drivers use external-resizer |
| Ephemeral volume | Pods, claims | Creates one claim for each generic ephemeral volume | `--concurrent-ephemeralvolume-syncs` 5 | Refuses a claim with the right name that belongs to something else. [[01 - Volumes and Ephemeral Storage]] |
| Claim protection, volume protection, VolumeAttributesClass protection | The protected type and its users | Adds and removes a finalizer | 1 each, fixed | The reason why a claim in use stays in `Terminating` |
| SELinux warning (off by default) | Pods, claims, volumes, CSIDrivers | Events only, and the metric `selinux_warning_controller_selinux_volume_conflict` | 1, fixed | Finds Pods that share a volume with conflicting SELinux settings. Turn it on before you change how volumes are labelled. Event reasons: `SELinuxLabelConflict`, `SELinuxChangePolicyConflict`, `MultipleSELinuxLabels`. [[07 - Sandboxing and Runtime Security]] |

### Identity and certificates

A CSR is a CertificateSigningRequest, the API object that asks a signer for an X.509 certificate.

| Controller | Watches | Writes | Workers and timer | Know this |
|---|---|---|---|---|
| Service account | Namespaces, ServiceAccounts | The ServiceAccount `default` in each active namespace | 1, fixed | Without it, Pods in a new namespace are rejected, because their identity does not exist. [[04 - Service Accounts and Workload Identity]] |
| Service account token | ServiceAccounts, Secrets | Fills and deletes Secrets of type `kubernetes.io/service-account-token` | `--concurrent-serviceaccount-token-syncs` 5 | Legacy tokens only. Tokens in Pods come from the API server's TokenRequest API and do not need it |
| Legacy token cleaner | Secrets, ServiceAccounts, Pods | The label `kubernetes.io/legacy-token-invalid-since`, then a deletion | Once every 24 h. `--legacy-service-account-token-clean-up-period` 1 year | Touches only auto-generated tokens that no Pod mounts: unused for one year, marked invalid, deleted after a second year |
| Root CA publisher | Namespaces, ConfigMaps | ConfigMap `kube-root-ca.crt` in each namespace | 1, fixed | Repairs edits. Reads the CA (certificate authority) file once at start, so a CA rotation needs a restart. [[03 - Cluster PKI and Certificates]] |
| ClusterTrustBundle publisher | ClusterTrustBundles | The bundle of the signer `kubernetes.io/kube-apiserver-serving` | 1, fixed | The same CA, as an API object. It also reads the CA once |
| CSR approving | CSRs | Approves CSRs | 5, fixed | Approves only **client** certificates of kubelets, after an access check. It never approves kubelet serving certificates |
| CSR signing | CSRs | `status.certificate` | 5 for each of 4 signers, fixed | Lifetime 1 year unless the request asks for less (`--cluster-signing-duration`), and never under 10 min. Needs the CA key on the control plane |
| CSR cleaner | CSRs | Deletes CSRs | Every hour | Approved, denied or failed CSRs go after 1 h, pending ones after 24 h |
| Pod certificate request cleaner | PodCertificateRequests | Deletes them | Every 5 min | Everything older than 15 min |
| Bootstrap signer (off by default) | ConfigMaps, bootstrap token Secrets | Signatures in ConfigMap `cluster-info` in `kube-public` | 1, fixed | Needed for `kubeadm join`. [[02 - Authentication]] |
| Token cleaner (off by default) | Bootstrap token Secrets in `kube-system` | Deletes expired ones | Wakes at each expiry | Not related to ServiceAccount tokens |

### Devices, evictions and gated features

| Controller | What it does | State |
|---|---|---|
| Resource claim | Creates ResourceClaims from templates for Pods, removes finished Pods from `status.reservedFor`, deletes unused claims. `--concurrent-resourceclaim-syncs` 50 | On. [[08 - Devices, GPUs and Dynamic Resource Allocation]] |
| Device taint eviction | Deletes Pods that use a device with a `NoExecute` taint they do not tolerate, and reports progress in the `status` of the DeviceTaintRule. `--concurrent-device-taint-eviction-syncs` 8 | On. Like node taint eviction, a plain delete |
| Resource pool status request | Answers a ResourcePoolStatusRequest with the free and used devices of a pool | Alpha, off |
| Eviction request and imperative eviction responder | The first coordinates EvictionRequest objects and the responders that may move a workload away gently. The second is the last resort: it calls the ordinary eviction API | Alpha, off. The pair must be on together, through one gate |
| Pod group protection | Finalizer on PodGroups that Pods still use | Its gate `GenericWorkload` is beta, off. [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] |
| Service serving signer | Signs serving certificates for Pods and Services (signer `kubernetes.io/service-serving`) and publishes the trust bundle. Needs three files: `--service-serving-signer-cert`, `--service-serving-signer-key`, `--service-serving-trust-bundle` | Its gate is **new in v1.38**: alpha, off |
| Storage version garbage collector | Removes StorageVersion records of API servers that are gone | One of its two gates is alpha, off |

## The kube-controller-manager process

### Why one process

The documentation says that each controller is logically a separate process, and that they are compiled into one binary to reduce complexity. There is a second gain, visible in the code: **shared informers**. An informer is a local cache that one watch keeps up to date. Ten controllers that need Pods share one Pod watch and one copy of all Pods. In ten processes it would be ten of each.

The price is a shared fate: one memory limit, one crash, one leader election.

### Start-up order

```mermaid
flowchart TD
  A["Parse and validate flags"] --> B["Start the HTTPS server on 10257: healthz, metrics, configz"]
  B --> C{"leader election on?"}
  C -- "yes" --> D["Wait until this copy holds the Lease"]
  C -- "no" --> E
  D --> E["Create informer factories and clients"]
  E --> F["Wait up to 10 s for the API server's /healthz"]
  F --> G["Build all controllers: the token controller first, then the rest in random order"]
  G -- "one constructor fails" --> X["The process stops with that error"]
  G --> H["Start the shared informers"]
  H --> I["Run every controller at the same time"]
  I --> J["Each controller waits for its own caches, then starts its workers"]
```

Four consequences (derived from `Run`, `BuildControllers` and `RunControllers` in `controllermanager.go`):

- **A standby is cheap.** Everything after the election happens only in the leader. A standby has no cache, so a new leader must first list every watched type. In a large cluster this adds to the failover time.
- **Constructors register, informers start later.** A constructor asks the factory for the informers it needs. The factory then starts each requested type once. Because the garbage collector and the quota controller watch nearly every type anyway, turning off one small controller saves almost no watch.
- **There is no order between running controllers.** None may assume that another has already done its work. Level-triggered loops make this safe.
- **Building is all or nothing.** A missing key file for one controller is a missing kube-controller-manager.

### Identities

With `--use-service-account-credentials` (off by default, on in kubeadm), the process first uses its own credential, normally the user `system:kube-controller-manager` from its kubeconfig. For every controller it then:

1. looks up the ServiceAccount named in the registry table in `kube-system`, and creates it if it is missing;
2. requests a token for it from the TokenRequest API with a lifetime of 1 hour;
3. requests a new token when about 20% of the lifetime is left.

RBAC (role-based access control) has a matching ClusterRole for each identity, `system:controller:<identity>`, with only the rights that this loop needs. In audit logs you see `system:serviceaccount:kube-system:replicaset-controller` instead of one user for everything.

Three details matter:

- **Reads and writes have different identities.** The shared informers use the process's own credential, so the lists and watches of all controllers appear under `system:kube-controller-manager`. That user may list and watch everything, including Secrets.
- **Without the flag**, every loop uses the process's own credential. The default role of that user is not sufficient for this. The documentation says that you must then grant it all the controller roles, which removes the separation.
- **Some identities are shared.** `node-controller` serves three controllers here and two in the CCM. `certificate-controller` serves three.

### Rate limits

`--kube-api-qps` (20 requests per second) and `--kube-api-burst` (30) apply to **each client**, not to the process. Every controller has its own client and so its own budget. Three get more, because their work is mostly API calls:

| Controller | Requests per second | Burst |
|---|---|---|
| All others | 20 | 30 |
| Garbage collector (its deleting client) | 40 (2 times) | 30 |
| Namespace, storage version migrator | 400 (20 times) | 3,000 (100 times) |

A low client limit looks like a slow controller. More workers do not help when the limit is the bottleneck. On the server side the requests also pass through [[04 - API Priority and Fairness]].

### Flags that matter

| Flag | Default | Why you would touch it |
|---|---|---|
| `--controllers` | `*` | To add an off-by-default controller, or to replace a built-in one |
| `--use-service-account-credentials` | `false` | Turn it on |
| `--leader-elect` | `true` | Leave it on, even with one copy |
| `--leader-elect-lease-duration`, `-renew-deadline`, `-retry-period` | 15s, 10s, 2s | [[02 - Leader Election and Leases]] |
| `--kube-api-qps`, `--kube-api-burst` | 20, 30 | Large clusters, together with worker counts |
| `--concurrent-*-syncs` | See the tables | Only when the queue of that controller grows |
| `--allocate-node-cidrs`, `--cluster-cidr` | `false`, empty | When your network plugin uses `spec.podCIDRs` |
| `--node-monitor-grace-period` | 50s | Rarely. It must allow several missed heartbeats |
| `--root-ca-file`, `--service-account-private-key-file`, `--cluster-signing-cert-file`, `--cluster-signing-key-file` | empty | They decide which identity controllers can work at all |
| `--bind-address`, `--secure-port` | 0.0.0.0, 10257 | Bind to localhost, as kubeadm does. [[12 - Cluster Hardening and Benchmarks]] |
| `--controller-shutdown-timeout` | 10s | How long controllers get to finish on a clean stop. By default SIGTERM ends the process at once, so this matters only with the gate `ControllerManagerReleaseLeaderElectionLockOnExit` |
| `--cloud-provider` | empty | Only empty and `external` are accepted. See the section on in-tree providers |

### Endpoints

All are served over HTTPS on port 10257. Only `/healthz` answers without authentication, because it is on the list `--authorization-always-allow-paths`.

| Path | Content |
|---|---|
| `/healthz` | One check named `leaderElection` and one for each controller. Add `?verbose` to see them |
| `/metrics` | Queues, informers, clients, and each controller's own metrics |
| `/metrics/slis` | The results of the health checks as metrics |
| `/configz` | The effective configuration as JSON |
| `/flagz`, `/statusz` | Flags in use, version and start time (beta, on since v1.36) |
| `/debug/pprof/` | Go profiles (`--profiling`, on by default) |
| `/debug/controllers/garbage-collector-controller/graph` | The ownership graph of the garbage collector |

> [!warning] A green `/healthz` does not mean that controllers work
> In v1.38.0 the check of every built-in controller is a constant "ok". It says only that the controller was built. The one real check is `leaderElection`: it fails when the leader has not renewed for the lease duration plus 20 s. A standby is always healthy, too. To see whether work is done, look at the `workqueue_*` metrics and at the Lease.

The metric `running_managed_controllers` sounds like the answer, but in kube-controller-manager only the node IPAM controller reports it. The CCM controllers do report it.

### Leader election in outline

The copies compete for the Lease `kube-controller-manager` in `kube-system`. The winner runs the controllers. If it cannot renew within 10 s, it **exits**, and its supervisor starts it again as a standby. Exiting is crude, but it guarantees that no loop continues to write without the Lease. The cost is a cold start after every short API outage, with all caches rebuilt.

Three features change this, all off by default: `ControllerManagerReleaseLeaderElectionLockOnExit` (alpha) hands the Lease over at a clean stop, `CoordinatedLeaderElection` (beta) lets the control plane choose the leader by version, and `LeaderElectionRecovery` (alpha, new in v1.38) keeps the process alive but blocks its writes until it has renewed. [[02 - Leader Election and Leases]] explains them, and why two leaders can still overlap for a moment.

### While nobody leads

Nothing is lost. State is in the API, and a new leader compares it from the beginning. But the cluster stops reacting:

| Area | Continues | Stops |
|---|---|---|
| Workloads | Running Pods. The kubelet restarts crashed containers | No replacement Pods, no rollouts, no new Jobs or CronJob runs, no autoscaling |
| Services | Traffic to the endpoints that are already listed | New Pods get no traffic. Dead Pods stay listed, so some connections fail |
| Nodes | Heartbeats | **A dead node keeps its last status, usually `Ready: True`.** It gets no taint, and the scheduler can still place Pods on it |
| New nodes | Nodes that have certificates | Bootstrap requests are not approved or signed, so new nodes cannot join. No new pod ranges |
| Storage | Mounted volumes | New claims are not handed to provisioners and not bound. No volume is attached or detached |
| Deletion | Objects without finalizers disappear, Pods stop | Dependents remain, namespaces hang in `Terminating`, protected claims do not go away |
| Quota | New objects are still counted by admission | Deleted objects are not subtracted, so a busy namespace slowly fills its quota |
| Evictions | The budget still allows what `status.disruptionsAllowed` says | Each eviction lowers that number and nothing raises it, so drains stop |
| New namespaces | The namespace itself | No ServiceAccount `default`, so Pods are rejected. No `kube-root-ca.crt` |

Two timers **start again** with a new leader, because they live in memory. The node lifecycle controller gives each node a fresh 50 s from the moment it first sees it. The taint eviction controller counts the full toleration again for Pods that were already waiting. A leader change during a node failure therefore makes recovery *slower* (the third worked example).

## The cloud-controller-manager

### Why it is a separate process

Kubernetes once contained the code for five cloud providers: Google Cloud, AWS, Azure, OpenStack and vSphere. A fix for one cloud had to wait for a Kubernetes release, and every cluster carried the libraries of all of them. KEP-2395 removed this code step by step, the last of it in May 2024, so that providers can release on their own schedule, and so that the core components become smaller and have fewer dependencies. A project blog post of 2024-05-20 puts the removal at about 1.5 million lines.

What remains in Kubernetes is a library, `k8s.io/cloud-provider`. It contains the common loops and one Go interface. A provider writes the code behind the interface, links both together, and ships the result as its own cloud-controller-manager. The loops are the same everywhere. The cloud calls, extra controllers and extra flags differ.

### The provider interface

`cloudprovider.Interface` in `cloud.go` is a list of optional capabilities. Each method returns an implementation and a boolean that says whether the provider supports it.

| Method | What the provider supplies | Used by |
|---|---|---|
| `Initialize` | Setup, and possibly the provider's own extra loops | Called once before the controllers start |
| `InstancesV2` | `InstanceExists`, `InstanceShutdown`, `InstanceMetadata` for one Node | Node and node lifecycle controllers |
| `Instances`, `Zones` | The older form of the same, with more calls per node | The same two, only if `InstancesV2` is missing. `Zones` is deprecated |
| `LoadBalancer` | Create, update, delete a load balancer for a Service | Service controller |
| `Routes` | List, create, delete routes | Route controller |
| `Clusters` | Names of clusters | None of the four common controllers |
| `ProviderName`, `HasClusterID` | A name, and whether the cluster is tagged in the cloud | Start-up. In the reference `main.go`, a missing cluster ID stops the process unless the deprecated `--allow-untagged-cloud` is set |

If a capability is missing, the matching controller is skipped with a log line. The other controllers run.

### The four controllers

| Name for `--controllers` (alias) | Watches | Writes | Timer and workers |
|---|---|---|---|
| `cloud-node-controller` (`cloud-node`) | Nodes | `spec.providerID`, labels, `status.addresses`, removes the taint | On events, 1 worker (`--concurrent-node-syncs`). Addresses every 5 min (`--node-status-update-frequency`) |
| `cloud-node-lifecycle-controller` (`cloud-node-lifecycle`) | Nodes | Deletes Nodes, adds and removes the taint `node.cloudprovider.kubernetes.io/shutdown` | Every 5 s (`--node-monitor-period`), 1 worker (`--concurrent-node-lifecycle-syncs`) |
| `node-route-controller` (`route`) | Nodes | Cloud routes, the Node condition `NetworkUnavailable` | Every 10 s (`--route-reconciliation-period`) |
| `service-lb-controller` (`service`) | Services, Nodes | Cloud load balancers, a finalizer and `status.loadBalancer` | On events, 1 worker (`--concurrent-service-syncs`) |

**Node lifecycle.** The loop calls the cloud only for Nodes that are **not** `Ready: True`. For each of them it asks two questions:

1. Does the machine still exist? If not, it deletes the Node object, with the event `DeletingNode`.
2. If it exists, is it shut down? If so, it adds the shutdown taint, with effect `NoSchedule`. Pods on the node are not evicted by this taint.

When the node is `Ready` again, the taint is removed. If the cloud API returns an error, nothing happens in this round. This matters: "I cannot tell" must never be read as "it is gone". A provider that answers `false` with no error for a machine it cannot find, for example because it looks in the wrong region or account, causes the Node to be deleted. The interface comment says so plainly.

**Routes.** The controller compares the cloud's routes with `spec.podCIDRs` of all Nodes. It creates missing routes, deletes those of removed Nodes, and touches only routes inside `--cluster-cidr`. It then sets the condition `NetworkUnavailable` to `False` with the reason `RouteCreated`, or to `True` with the reason `NoRouteCreated`. The node lifecycle controller in kube-controller-manager turns `True` into a taint. You need this controller only if the cloud network must carry pod addresses by route tables. Otherwise set `--configure-cloud-routes=false`. By default it lists all routes every 10 s even if nothing changed. The gate `CloudControllerManagerWatchBasedRoutesReconciliation` (beta since v1.38, off) makes it react to Node changes instead.

**Services.** [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] covers this controller in depth. In short: it ignores Services with a `loadBalancerClass`, adds its finalizer before it creates anything, and works on one Service at a time by default.

The CCM can also run `node-ipam-controller` for clouds that assign pod ranges themselves. The reference `main.go` in `cmd/cloud-controller-manager` shows how to add it.

### How a new cloud node is initialised

The kubelet cannot ask the cloud about its own machine any more. So it registers an incomplete Node and marks it as not yet usable. The mark is the taint `node.cloudprovider.kubernetes.io/uninitialized`.

```mermaid
sequenceDiagram
  participant K as kubelet
  participant A as API server
  participant C as cloud-node-controller
  participant P as Cloud API
  participant S as Scheduler
  K->>A: "POST Node with taint uninitialized:NoSchedule"
  A-->>C: "watch: new Node"
  A-->>S: "watch: new Node, not usable for most Pods"
  C->>P: "InstanceMetadata(node)"
  P-->>C: "providerID, instance type, zone, region, addresses"
  C->>A: "PUT Node: providerID and labels added, taint removed"
  C->>A: "PATCH Node status: addresses"
  C->>A: "event Synced"
  A-->>S: "watch: Node has no cloud taint"
```

1. **The kubelet starts with `--cloud-provider=external`.** This is a command-line flag. The kubelet configuration file has no field for it.
2. **It creates the Node.** `spec.taints` contains the taint with the value `"true"` and the effect `NoSchedule`. If `--node-ip` is set to a specific address, the kubelet also writes that address to `status.addresses` and to the annotation `alpha.kubernetes.io/provided-node-ip`. If it is not set, `status.addresses` contains only the host name.
3. **The scheduler avoids the node.** Only Pods that tolerate the taint can be placed there. The automatic tolerations of DaemonSet Pods do not include this one.
4. **The cloud node controller sees the taint** and calls `InstanceMetadata`. If the call fails, the Node goes back into the queue with growing delays, and the taint stays.
5. **It checks two things before it continues.** With `InstancesV2`, a provider ID must be known, from the cloud or from the kubelet's `--provider-id`. And an address given with `--node-ip` must be one of the addresses that the cloud reports. If either check fails, the taint stays.
6. **It sends one update of the Node**, which contains everything: `spec.providerID`, the labels, and the removal of the taint. The labels are `node.kubernetes.io/instance-type`, `topology.kubernetes.io/zone`, `topology.kubernetes.io/region`, their older beta names, and any extra labels of the provider. Extra labels in the `kubernetes.io` and `k8s.io` domains are dropped.
7. **It patches `status.addresses`**, and records the event `Synced` with the message `Node synced successfully`.

**Why a taint, and why one update?** Pods must not land on a node whose zone is unknown. KEP-2392 names the danger: without the mark, Pods would be placed on nodes in incompatible zones. The label and the removal of the taint are in the same write, so the scheduler can never see a usable node without its zone.

After that, the controller refreshes only the addresses. Three details surprise people:

- **Labels are not refreshed.** If the cloud later reports another instance type, the Node keeps the old label. The alpha gate `CloudNodeAdditionalLabelsReconciliation` (new in v1.38, off) refreshes the provider's extra labels, not the zone or type.
- **The old beta labels win.** If `failure-domain.beta.kubernetes.io/zone` and `topology.kubernetes.io/zone` differ, the controller overwrites the *new* one with the value of the old one.
- **The taint is set only at creation.** If the Node object already exists when you change the kubelet to `external`, the kubelet does not add the taint, and the cloud data is never filled in. Either the Node is deleted and registered again (derived from `tryRegisterWithAPIServer` in `pkg/kubelet/kubelet_node_status.go`), or you add the taint `node.cloudprovider.kubernetes.io/uninitialized` by hand, which [[03 - Writing a Cloud Controller Manager]] tests.

### The bootstrap problem

The CCM usually runs as a Pod. But on the first node of a new cluster, the taint that only the CCM can remove also keeps the CCM away. Such Pods must therefore tolerate it. Often the network plugin waits for the CCM too, so the CCM should not depend on the pod network. A minimal skeleton:

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: cloud-controller-manager
  namespace: kube-system
spec:
  selector:
    matchLabels:
      app: cloud-controller-manager
  template:
    metadata:
      labels:
        app: cloud-controller-manager
    spec:
      hostNetwork: true
      serviceAccountName: cloud-controller-manager
      nodeSelector:
        node-role.kubernetes.io/control-plane: ""
      tolerations:
        - key: node.cloudprovider.kubernetes.io/uninitialized
          value: "true"
          effect: NoSchedule
        - key: node-role.kubernetes.io/control-plane
          operator: Exists
          effect: NoSchedule
        - key: node.kubernetes.io/not-ready
          operator: Exists
          effect: NoSchedule
      containers:
        - name: cloud-controller-manager
          image: registry.example.com/cloud-controller-manager:1.0.0
          args:
            - --cloud-provider=example
            - --leader-elect=true
            - --use-service-account-credentials=true
```

The third toleration covers the time before the network plugin works, when the node is still `NotReady`. A DaemonSet Pod tolerates the `NoExecute` form of that taint automatically, but not the `NoSchedule` form.

### Settings on the other components

| Component | Setting with a CCM | What it changes in v1.38.0 |
|---|---|---|
| kubelet | `--cloud-provider=external` | The taint, the annotation, and that the cloud decides the addresses |
| kube-controller-manager | `--cloud-provider=external` (documented) | In the code nothing depends on it any more. Empty and `external` behave the same |
| cloud-controller-manager | `--cloud-provider=<name>` | Selects the provider that is linked into the binary |

### In-tree providers in v1.38

There are none. The gate `DisableCloudProviders` was beta and on from v1.29, stable from v1.31, and has since been removed from the code. The kubelet and kube-controller-manager accept only an empty value or `external`. Any other value stops them with this error:

```text
cloud provider "aws" was specified, but built-in cloud providers are disabled. Please set --cloud-provider=external and migrate to an external cloud provider
```

The binary in `cmd/cloud-controller-manager` still exists, but it contains no provider. It is a template for authors. Volumes were never part of the CCM: they moved to CSI drivers. Registry credentials moved to kubelet plugins ([[09 - Image and Supply Chain Security]]).

### Differences from kube-controller-manager

| | kube-controller-manager | cloud-controller-manager |
|---|---|---|
| Lease in `kube-system` | `kube-controller-manager` | `cloud-controller-manager` |
| Port | 10257 | 10258 |
| `/flagz`, `/statusz` | Yes | Not installed by the common code |
| Identities | See the registry | `node-controller` (both node loops), `service-controller`, `route-controller` |
| After losing the Lease | Exits, unless a gate changes it | Always exits, even with `LeaderElectionRecovery`, because calls to the cloud cannot be blocked by a write gate |
| Rate limits that hurt | The API server's | Often the cloud's own API limits |

**While no CCM works:** running nodes, routes and load balancers continue, because they exist outside it. New nodes keep the `uninitialized` taint. Nodes whose machines were deleted stay as `NotReady` objects. New Services of type `LoadBalancer` stay pending, and deleted ones hang on their finalizer.

> [!info] Leader Migration is history for most clusters
> `--enable-leader-migration` was made for one job: moving cloud loops from kube-controller-manager to a CCM during an upgrade, without both running them at once. In v1.38 kube-controller-manager has no cloud loops left to move. The names in the documented example do not match the current code either (see the differences table).

## Worked examples

> [!info] These examples are illustrative
> They are calculated from defaults and source code of v1.38.0. Nothing here was captured from a cluster.

### Example 1: what does this `--controllers` value start?

| Value | `deployment-controller` | `ttl-controller` | `token-cleaner-controller` | `podgroup-protection-controller` |
|---|---|---|---|---|
| `*` | on | on | off, by default | off, by its gate |
| `*,-ttl` | on | off, the alias is translated | off | off, by its gate |
| `*,tokencleaner` | on | on | on | off, by its gate |
| `-ttl-controller` | **off**, no `*` | off | off | off |
| `ttl,-ttl` | off, no `*` | on, the first match wins | off | off |
| `*,podgroup-protection-controller` | on | on | off | off, the name does not turn on the gate |

### Example 2: a cloud machine is deleted

Someone terminates the machine of a node in the cloud console. How long until its Pods are replaced? The kubelet renews its Lease every 10 s.

| Step | Who | Added time | Total |
|---|---|---|---|
| Node becomes `Ready: Unknown` | Node lifecycle controller. 50 s of silence, counted from when it saw the last renewal, checked every 5 s | 40 to 60 s | 40 to 60 s |
| Cloud says that the machine is gone, Node is deleted | Cloud node lifecycle controller, every 5 s | 0 to 5 s | 40 to 65 s |
| Pods of the missing node are noticed | Pod garbage collector, every 20 s | 0 to 20 s | |
| Quarantine ends | The same | 40 s | |
| Next round force-deletes the Pods | The same | 0 to 20 s | 80 to 145 s |

The owners then create replacements. Without a CCM, or with a machine that still exists but is broken, the Node is not deleted. Then the default toleration of 300 s applies, and the wait is about 340 to 360 s. For a StatefulSet the difference is larger: in the first case the Pod object disappears, so a replacement can start. In the second case it stays in `Terminating` until someone acts.

### Example 3: no leader while a node dies

A node loses power at time 0. At the same moment the last controller manager stops, and a new leader has its caches ready at 300 s. The Pods have the default toleration of 300 s.

| Event | With a leader all the time | With the gap |
|---|---|---|
| First 50 s of silence measured | From about 0 | From 300 s, when the new leader first sees the node |
| Node `Unknown`, Pods not ready, taint added | About 50 s | About 350 s |
| Toleration ends, Pod deleted | About 350 s | About 650 s |

For 350 s the dead node looks healthy: Services send traffic to its Pods, and the scheduler may choose it. The five minutes without a leader cost five minutes of recovery, and also five minutes in which the failure was invisible in `kubectl get nodes`.

### Example 4: is it the workers or the rate limit?

You scale one Deployment from 0 to 500 replicas. The ReplicaSet controller has 5 workers and may create up to 500 Pods in one sync. Each Pod is one POST request.

- One ReplicaSet is one key, so only one worker is busy. The other four have nothing to do.
- The client has a burst of 30 and then sends 20 requests per second. The minimum time for the POST requests is (500 - 30) / 20 = 23.5 s. Status updates and events use the same client and come on top.
- Raising `--concurrent-replicaset-syncs` to 50 changes nothing here. With `--kube-api-qps=100` and `--kube-api-burst=150`, the minimum becomes (500 - 150) / 100 = 3.5 s.

More workers help in the opposite case: many ReplicaSets, each with little to do, and an empty rate limiter.

## Good practice

- **Use `--use-service-account-credentials=true`.** Documented: it gives each controller its own ServiceAccount, with matching default roles. It limits what a bug in one loop can do, and it makes audit logs readable.
- **Run several copies with leader election on.** Documented for the CCM. Leader election is on by default in both. Rule of thumb: alert when the Lease has not been renewed for a minute. To test the alert, stop all copies in a scratch cluster.
- **Watch queues, not health checks.** Rule of thumb: `/healthz` cannot see a stuck loop. Alert on `workqueue_depth` and on the time that items wait. To test it, compare the metric with what users notice during a large rollout.
- **Raise the client rate before the worker count, and measure both.** Rule of thumb: see example 4. Test one change at a time and watch the API server's latency.
- **Keep the memory limit generous.** Rule of thumb: the process caches full objects of many types and the metadata of all types. An out-of-memory kill gives you a leaderless gap and then a new leader with the same problem. To choose a value, look at the peak after a restart, not at the average.
- **Write `*` first in `--controllers`**, and use the full names. Rule of thumb: aliases work, but the reference page lists only the full names.
- **Restart kube-controller-manager after a change of the CA files.** Derived from the code: two controllers read the root CA only at start.
- **Match the CCM version to the cluster.** Rule of thumb: the provider's release notes decide, because the common code is compiled into its binary. Test node creation and load balancer creation after each upgrade.
- **Alert on nodes with the `uninitialized` taint for more than a few minutes.** Rule of thumb: autoscaling turns a broken CCM into many useless, paid machines.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| kube-controller-manager restarts in a loop, with an error that names one controller | One constructor failed. Building is all or nothing | Read `Error initializing a controller` in the log. Correct that setting |
| `"foo" is not in the list of known controllers` | A typing error in `--controllers`, or a controller that this version does not have | Use a name from the registry |
| Nearly nothing reconciles after a change to `--controllers` | The list has no `*` | Add `*` |
| Log line `Warning: skipping controller` | The constructor found that something is missing, such as a key file, or the gate is off | Check the "idle" entries in the registry |
| Deployments change nothing, all health checks are green | No leader, or a stuck loop | Look at the Lease, then at the queue metrics |
| Leadership changes every few minutes | API server or etcd too slow for the 10 s renewal, or the process is killed for memory | Check etcd latency and restart reasons. Do not start with longer timeouts |
| 403 errors for many controllers | Own credentials are off and the shared user has no controller roles, or a role was edited | Turn on `--use-service-account-credentials`. Compare the roles `system:controller:*` with the defaults |
| `kubectl get csr` shows many `Pending` entries for `kubernetes.io/kubelet-serving` | No built-in controller approves this signer | Approve them by hand or with a dedicated approver |
| New cloud nodes stay empty | The `uninitialized` taint is still there. The CCM is down, cannot be scheduled, or its cloud call fails | Read the CCM log for `failed to get instance metadata for node` |
| CCM log: `failed to get node address from cloud provider that matches ip` | `--node-ip` is not an address that the cloud reports for this machine | Correct `--node-ip` |
| Healthy machines lose their Node object while not ready | The provider answered that the instance does not exist: wrong account, region or name | Check the CCM's credentials and scope, and `spec.providerID` |
| Node has the condition `NetworkUnavailable: True`, reason `NoRouteCreated` | The route was not created: limit of the route table, missing permission, or no pod range | Read the event `FailedToCreateRoute` on the Node |
| The CCM stops at start-up after you removed `--cluster-cidr` | The provider supports routes, so the route controller is built, and it needs the range | Set `--cluster-cidr`, or `--configure-cloud-routes=false` |
| Zone labels jump back after you edited them | The CCM copies the old beta label over the new one | Change the source, not the label |

## Debugging

### Questions in order

```mermaid
flowchart TD
  A{"Is the Lease being renewed?"} -- "no" --> A1["Process logs and restarts, API server latency"]
  A -- "yes" --> B{"Was the controller built in this process?"}
  B -- "no" --> B1["Flags, gates, missing files"]
  B -- "yes" --> C{"Is its queue empty?"}
  C -- "no, it grows" --> C1["Client rate limit, slow API, or too few workers"]
  C -- "no, a few keys retry" --> C2["Errors for one object: log and events"]
  C -- "yes" --> D["It sees nothing to do: check selector, owner, gate and spec"]
```

```bash
kubectl -n kube-system get lease kube-controller-manager cloud-controller-manager
kubectl -n kube-system logs -l component=kube-controller-manager --prefix | grep -E "skipping controller|is disabled|Error initializing"
kubectl get nodes -o custom-columns=NAME:.metadata.name,PROVIDER:.spec.providerID,TAINTS:.spec.taints[*].key
kubectl get events -A --field-selector source=node-controller
```

The label `component` is the one that kubeadm puts on its static Pods. Other installers may differ.

### Log lines worth knowing

| Line | Meaning |
|---|---|
| `Warning: controller is disabled` | Off because of `--controllers` or its default |
| `Controller is disabled by a feature gate` | The gate is off |
| `Warning: skipping controller` | The constructor returned nothing |
| `Error initializing a controller` | The process is about to stop |
| `leaderelection lost/stopped` | This copy lost the Lease and exits by default |
| `Still waiting for some controllers to terminate...` | Shows which loops block a clean stop (only with the gate for releasing the Lease on exit) |
| `Initializing node ... with cloud provider` | CCM: the taint was seen |

### Who made this change?

With separate identities, the audit log names the controller ([[03 - Events, Audit Logs and Tracing]]). Without an audit log, two hints remain. Events carry the component name in `source.component`. The field `metadata.managedFields` often shows only `kube-controller-manager`, because most built-in controllers do not set a field manager of their own.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Who deletes Nodes of missing machines | "Nodes": the node controller in general asks the cloud provider and deletes the node | Only `cloud-node-lifecycle-controller` in the CCM does this. kube-controller-manager has no cloud code | Without a CCM, nobody deletes the Node object |
| In-tree CCM | "Cloud Controller Manager Administration": providers in Kubernetes core can use the in-tree CCM as a DaemonSet | `cmd/cloud-controller-manager/providers.go` contains no provider | Use the provider's own image. The example manifest there also selects nodes by the old label `node-role.kubernetes.io/master` |
| Rights of the CCM | "Cloud Controller Manager": the route controller needs `get` on Nodes. The example ClusterRole has no rule for Leases | The route controller lists and watches Nodes and patches `nodes/status` (`route_controller.go`). Leader election is on by default and needs a Lease | Start from the provider's manifests. The default role `system:controller:route-controller` shows the real needs |
| Names for Leader Migration | "Migrate Replicated Control Plane To Use Cloud Controller Manager": `route`, `service`, `cloud-node-lifecycle` | Names are compared as written, without aliases (`leadermigration/migrator.go`). The controllers are now called `node-route-controller`, `service-lb-controller`, `cloud-node-lifecycle-controller` | With the documented names nothing is migrated: these loops run under the main Lease |
| Cloud flags of kube-controller-manager | The reference lists `--cloud-config`, `--configure-cloud-routes`, `--route-reconciliation-period`, `--external-cloud-volume-plugin` | The flags are parsed, but no code in this binary uses them | Remove them. Set the route flags on the CCM |
| Mirroring limit | The reference says "Defaults to 100" in the text of `--mirroring-max-endpoints-per-subset`, and 1000 as the default | 1,000 (`pkg/controller/endpointslicemirroring/config/v1alpha1/defaults.go`) | Larger subsets are cut at 1,000 |
| Health paths | `--authorization-always-allow-paths` defaults to `/healthz,/readyz,/livez` | Only `/healthz` is served (`staging/src/k8s.io/controller-manager/app/serve.go`) | Point probes at `/healthz` |
| Gate for `/metrics/slis` | "Kubernetes Component SLI Metrics" names the gate `ComponentSLIs`, on by default | The gate no longer exists. The endpoint is always on | Do not set the gate. An unknown gate stops the component |

> [!warning] Do not copy the Leader Migration example without checking the names
> The feature exists to prevent two managers from running the same cloud loop. With names that match nothing, it gives no such protection.

## Checklist

- [ ] I can find any controller's exact name, alias and identity in the registry.
- [ ] I know which controllers are off or idle in my cluster, and why.
- [ ] My `--controllers` value starts with `*`.
- [ ] `--use-service-account-credentials` is on.
- [ ] I alert on Lease age and queue depth, not only on `/healthz`.
- [ ] I can say what stops when no controller manager leads, and which timers start again afterwards.
- [ ] In a cloud, the CCM runs in several copies, tolerates the `uninitialized` taint, and does not need the pod network.
- [ ] I alert on nodes that keep the `uninitialized` taint.
- [ ] No component has a `--cloud-provider` value from the time of in-tree providers.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Live without controllers.** Goal: separate what the API server does from what controllers do. Stop all copies of kube-controller-manager. Then create a namespace and a Deployment, delete a running Pod, and delete an object with dependents. Observe which requests succeed and which effects are missing. Start it again and observe the order in which things catch up.
2. **Remove one loop.** Goal: see that the loops are independent. Exclude the EndpointSlice controller, and replace the Pods of a Service. Observe the EndpointSlices, the traffic and `/healthz`.
3. **Read the identities.** Goal: connect a write to its controller. With audit logging on, scale a Deployment and collect the user names of all writes that follow. Observe which user performs the watches.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Controllers: `/docs/concepts/architecture/controller/`
- Kubernetes Components: `/docs/concepts/overview/components/`
- Nodes: `/docs/concepts/architecture/nodes/`
- Leases: `/docs/concepts/architecture/leases/`
- Cloud Controller Manager: `/docs/concepts/architecture/cloud-controller/`
- Cloud Controller Manager Administration: `/docs/tasks/administer-cluster/running-cloud-controller/`
- Developing Cloud Controller Manager: `/docs/tasks/administer-cluster/developing-cloud-controller-manager/`
- Migrate Replicated Control Plane To Use Cloud Controller Manager: `/docs/tasks/administer-cluster/controller-manager-leader-migration/`
- Using RBAC Authorization (controller roles): `/docs/reference/access-authn-authz/rbac/`
- Kubernetes Component SLI Metrics: `/docs/reference/instrumentation/slis/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Feature gate descriptions of `DisableCloudProviders`, `LeaderElectionRecovery`, `KubeServingCertificatesSigner`: `/docs/reference/command-line-tools-reference/feature-gates/` and its page of removed gates
- Completing the largest migration in Kubernetes history (blog, 2024-05-20): `/blog/2024/05/20/completing-cloud-provider-migration/`

Enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-2392 Cloud Controller Manager; KEP-2395 Removing In-Tree Cloud Providers; KEP-2436 Controller Manager Leader Migration; KEP-5237 (watch-based route controller reconciliation); KEP-3902 (decoupled taint manager); KEP-6361 (leader election recovery)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kube-controller-manager/names/controller_names.go` and `cmd/kube-controller-manager/app/`: `controller_descriptor.go` (registry), `controllermanager.go` (process), and the files with the constructors (`apps.go`, `autoscaling.go`, `batch.go`, `bootstrap.go`, `certificates.go`, `core.go`, `discovery.go`, `lifecycle.go`, `networking.go`, `policy.go`, `rbac.go`, `resource.go`, `scheduling.go`, `service_accounts.go`, `storageversionmigrator.go`, `validatingadmissionpolicystatus.go`)
- `cmd/kube-controller-manager/app/options/` (flags), `pkg/controller/apis/config/v1alpha1/defaults.go` and `pkg/controller/*/config/v1alpha1/defaults.go` (defaults)
- `pkg/controller/` (the controllers; for timers above all `podgc/gc_controller.go`, `nodelifecycle/node_lifecycle_controller.go`, `tainteviction/taint_eviction.go`, `volume/attachdetach/attach_detach_controller.go`, `certificates/cleaner/`, `serviceaccount/legacy_serviceaccount_token_cleaner.go`)
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/controller_policy.go` and `policy.go` (what each identity may read and write)
- `staging/src/k8s.io/controller-manager/`: `app/helper.go`, `app/serve.go`, `options/generic.go`, `pkg/clientbuilder/client_builder_dynamic.go`, `pkg/features/kube_features.go`, `pkg/leadermigration/`
- `staging/src/k8s.io/cloud-provider/`: `cloud.go`, `plugins.go`, `app/controllermanager.go`, `app/core.go`, `names/`, `options/`, `controllers/node/node_controller.go`, `controllers/nodelifecycle/node_lifecycle_controller.go`, `controllers/route/route_controller.go`, `controllers/service/controller.go`
- `cmd/cloud-controller-manager/main.go` and `providers.go`
- `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/kubelet/kubelet.go` (kubelet side of `external`)
- `cmd/kubeadm/app/phases/controlplane/manifests.go` (kubeadm's flags)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A colleague sets `--controllers=-replicaset-controller` to disable one controller. What happens?
2. Which three kube-controller-manager controllers are off by default, and why does `kubeadm join` work anyway?
3. `/healthz` is green on all copies, but no Deployment makes progress. Give two explanations.
4. In the audit log, who lists Pods for the ReplicaSet controller, and who creates them?
5. Why does a leader change during a node failure make the recovery slower?
6. A quota says that a namespace is full, although many objects were just deleted. Which component is probably not working, and why does admission not correct it?
7. Why does the cloud node controller write the zone label and remove the taint in the same request?
8. A machine is shut down in the cloud, not deleted. What does the CCM do, and what happens to the Pods?

> [!success]- Answers
> 1. The list has no `*`, so every controller that is not named is off as well. Nearly all reconciliation stops. The correct value is `*,-replicaset-controller`.
> 2. `bootstrap-signer-controller`, `token-cleaner-controller` and `selinux-warning-controller`. kubeadm turns on the first two in the manifest that it writes, and joining needs the bootstrap signer.
> 3. No copy holds the Lease, and a standby always reports healthy. Or the leader's loop is stuck or limited by its client rate: the check of each controller is a constant "ok".
> 4. The shared informer lists and watches as the process's own user, normally `system:kube-controller-manager`. The creation comes from the ServiceAccount `replicaset-controller`, if separate credentials are on.
> 5. Two timers live in memory. The new leader gives each node a fresh grace period, and the taint eviction controller counts the full toleration again.
> 6. The resource quota controller. The admission plugin runs only on create and update, so it only adds usage. Subtracting after deletions is the work of the controller.
> 7. So that the scheduler never sees a node that is usable but has no known zone. Two separate writes would leave a moment in which a Pod could land in the wrong zone.
> 8. When the node is no longer ready, the cloud node lifecycle controller sees that the machine exists but is shut down, and adds `node.cloudprovider.kubernetes.io/shutdown:NoSchedule`. It does not delete the Node. The Pods are removed by the ordinary path: the unreachable taint and their toleration of 300 s.

**Next:** [[05 - Reading the Source - The Deployment Controller Line by Line]]
