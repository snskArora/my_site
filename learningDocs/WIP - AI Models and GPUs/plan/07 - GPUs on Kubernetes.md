#ai-infra

# Plan: GPUs on Kubernetes

> [!abstract] In one paragraph
> A GPU server does not become useful by joining a cluster. It needs drivers, a container runtime that can hand over devices, health checks, a way to divide and share cards, a scheduler that understands groups and distances, and an upgrade plan that does not kill running work. This subseries follows the path **from the bare node to a pod that computes**, and then to a cluster that many teams use fairly. It comes after Inference Engineering, so that every choice can be judged by a real workload, and before The Inference Platform, which builds on such a cluster. The Kubernetes notes already explain the interfaces (device plugins, Dynamic Resource Allocation, Kueue, JobSet). This subseries is about operating real accelerators with them. Amazon EKS comes first in depth, Google GKE second, Azure AKS in comparison, and small self-built clusters throughout.

## After this you can

- Turn a machine with a GPU into a healthy cluster node by hand, and then the same with the GPU Operator, and explain every layer between kernel and container.
- Choose between device plugin and Dynamic Resource Allocation (DRA) for a given cluster and date, and migrate without giving one card to two pods.
- Choose a way to share a GPU, prove by measurement what it isolates, and say what it does not.
- Place a multi-GPU or multi-node workload so that its parts are close to each other, and show the speed difference.
- Design queues, quotas and priorities for several teams with too few GPUs.
- Build an EKS cluster that gets GPU capacity from reservations, Capacity Blocks and Spot, and scales from zero.
- Upgrade driver, operator and Kubernetes on GPU nodes with a tested rollback.
- Find the broken layer when a pod is pending, a GPU is missing, or a job is slow.

## What you need first

- From this series: GPU and Accelerator Hardware, The GPU Software Stack (driver and CUDA versions), and at least the core chapters of Inference Engineering.
- Existing notes, really needed: [[08 - Devices, GPUs and Dynamic Resource Allocation]], [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]], [[07 - Node Resource Managers - CPU, Memory and Topology]], [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].
- Helpful: [[04 - Node Operating System, Kernel and Runtime Setup]], [[06 - Upgrades, Version Skew and API Deprecations]], [[07 - Sandboxing and Runtime Security]], [[11 - Multi-Tenancy]], [[01 - EKS - What Differs]], [[02 - MicroK8s - What Differs]], [[03 - GKE and AKS - What Differs]].
- For the building exercises: [[01 - Writing a Scheduler Plugin]] and [[02 - Writing Device Plugins and DRA Drivers]]. Assumes solid Go.

## Topics

**First stopping point:** all (core) chapters. After them you can run a GPU cluster for one or a few teams. The (deep) chapters are for clusters with many nodes, many tenants or special hardware. Part F can be read right after part B by anyone who works in a cloud.

### A. The node
Everything below Kubernetes, because most "Kubernetes GPU problems" start here.

1. **From kernel to container, layer by layer** (core): firmware, kernel module (open and closed), device files, user-space libraries, container toolkit, Container Device Interface (CDI, a file that describes what a container gets), containerd, pod. What each layer checks and how it fails.
2. **A GPU node by hand** (core): driver installation, Secure Boot and signed modules, blocking the free nouveau driver, persistence, container toolkit, containerd configuration, runtime class against CDI, first `nvidia-smi` in a pod.
3. **Settings that decide performance** (deep): BIOS options, IOMMU and access control on PCIe, huge pages, CPU governor, NUMA place, power limits, large BAR, locked memory, kernel parameters, how to check them with a script.
4. **Node images and immutable systems** (deep): driver in the image against driver in a container, AL2023 and Bottlerocket on AWS, Container-Optimized OS, Ubuntu, Talos and OpenShift, build pipeline, kernel updates that break drivers.
5. **Special machines** (deep): Grace and other Arm hosts (64k pages, coherent memory), HGX boards with Fabric Manager, rack systems with IMEX (the service that lets GPUs in different machines share memory over NVLink), laptops and small workstations with their power and sleep problems.

### B. The software that manages GPUs
From components to the operator that installs them.

6. **The GPU Operator and its parts** (core): driver container, toolkit, device plugin, feature discovery, DCGM (NVIDIA's data centre GPU manager) and exporter, MIG manager, validator, node labels, order of start, ClusterPolicy and NVIDIADriver resources, when not to use the operator.
7. **Version compatibility** (core): driver, CUDA, toolkit, operator, Kubernetes and framework in one matrix, driver branches and their life, CUDA forward compatibility, how to pin, recipes tested by vendors (AICR).
8. **Device plugin or DRA today** (core): what is stable in Kubernetes against what is stable in each driver, GPUCluster in the operator, supported and experimental parts, decision table with a date, both on different nodes.
9. **Moving a live cluster to DRA** (deep): inventory, node pools side by side, extended resources served by DRA, user manifests, quota and monitoring that count the old resource, rollback, double allocation as the main danger.
10. **DRA patterns for AI** (deep): several GPUs with one common property, GPU together with its nearest network card, "this card or else that one", taints on sick devices, ComputeDomains for multi-node NVLink, device metadata, claims per pod group.
11. **AMD on Kubernetes** (core): AMD GPU Operator, device plugin, DRA driver, compute and memory partitions, metrics exporter, node recovery, what has no equivalent.
12. **TPU and Trainium on Kubernetes** (deep): slices and topologies as the unit of scheduling, all hosts or none, Neuron device plugin and DRA driver, scheduler extensions, TPU DRA driver, differences for the user of the cluster.

### C. Sharing and dividing a GPU
How several pods use one card, with evidence.

13. **Time slicing in practice** (core): context switches, no memory limit, latency of a neighbour, oversubscription factor, names and labels, good and bad uses.
14. **MPS in practice** (deep): one shared server process, thread percentage, memory limits, faults that spread, users, inference pairs that fit together.
15. **MIG in practice** (core): profiles as puzzle pieces, planning a layout, changing it on a live node, strategies single and mixed, what is lost between instances, monitoring per instance, dynamic MIG with DRA.
16. **Fractional GPUs from the ecosystem** (deep): HAMi, KAI Scheduler and commercial products, interception of CUDA calls against kernel-level methods, consumable capacity in DRA, what a "0.3 GPU" really promises.
17. **Virtual machines and passthrough** (deep): VFIO, vGPU, KubeVirt, licences, confidential computing on GPUs, when a VM boundary is required.
18. **Choosing and proving isolation** (core): decision table by trust, latency and cost, a test suite with a memory hog, a compute hog, a crash and a leak test, density calculation for inference.

### D. Placement
Where pods land decides how fast they talk.

19. **Inside one server** (core): PCIe tree, NUMA, NVLink groups, nearest network card, reading `nvidia-smi topo -m`, topology manager against DRA constraints, checking the result from inside the pod.
20. **Between servers** (deep): racks, blocks and spines as labels, discovery with Topograph or cloud APIs, Kueue topology-aware scheduling, in-tree topology placement, ranks in network order, fragmentation.
21. **Fast networks in pods** (deep): RDMA device access, SR-IOV and host devices, Multus against DRANET, Network Operator, EFA on AWS, GPUDirect settings, test with a collective benchmark. Fabric design belongs to Networks for AI.
22. **Schedulers compared** (core): default scheduler with groups, Kueue, KAI Scheduler, Volcano, YuniKorn, Slurm bridges, combinations that work, one scheduler per cluster as a rule, bin packing against spreading for GPUs.
23. **Fragmentation and defragmentation** (deep): 8-GPU nodes blocked by 1-GPU pods, packing, reserved nodes, moving pods, consolidation, measuring lost GPUs. Exercise: a scheduler plugin in Go that keeps whole nodes free.

### E. Sharing a cluster
Fairness when there are never enough GPUs.

24. **Quotas and queues as a policy** (core): what is a fair share, guaranteed and borrowed capacity, hierarchy of teams, different GPU types and exchange rates, development against production, notebooks that hold a GPU overnight.
25. **Priorities, preemption and checkpoints** (core): what a stopped job costs, grace time, notice before stopping, inference above training, filling gaps with batch work, elastic jobs.
26. **Inference and training on one cluster** (deep): day and night pattern, reclaim time, separate pools against one pool, warm spare nodes, risk for service levels.
27. **Usage, waste and showback** (core): allocated against used against useful, metrics per pod and team, idle rules, reports, fair cost per team. Prices belong to Data Centres, Capacity and Cost.
28. **Many clusters** (deep): MultiKueue and similar, job goes to the capacity, data and images follow, one identity, when one large cluster is better.

### F. Clouds and small clusters
The same ideas in real products. AWS in depth.

29. **GPU nodes on EKS** (core): instance families (G, P and UltraServers), accelerated images, managed node groups, self-managed Karpenter, Auto Mode and what it hides, device plugin and DRA support per option, IAM for nodes and pods, a full reference cluster.
30. **Getting capacity on AWS** (core): service quotas, On-Demand, Spot, capacity reservations, Capacity Blocks for ML and their end times, order of fallback, zones, scaling from zero, node start time, warm pools, what to do when there is no capacity.
31. **EFA, UltraServers and large EKS clusters** (deep): placement groups, EFA device plugin and DRA driver, security groups, multi-node NVLink, topology labels, address planning, large images and parallel pull.
32. **Trainium and Inferentia on EKS** (deep): Neuron device plugin, scheduler extension and DRA driver, instance types, limits of Auto Mode, monitoring, moving a service from GPU to Trainium.
33. **SageMaker HyperPod with EKS** (deep): managed node health and replacement, task governance, inference operator, what is given up, comparison with plain EKS, AWS Batch and ParallelCluster in one paragraph each.
34. **GKE** (core): Autopilot and Standard, compute classes, flex-start and calendar reservations, managed drivers, TPU node pools, DRA, managed RDMA networks, comparison table with EKS.
35. **AKS and the rest** (optional): managed GPU nodes, DRA preview and its limits, node auto provisioning, GPU-focused clouds, OpenShift, what AI conformance of the CNCF promises for all of them.
36. **Small clusters** (core): MicroK8s, k3s and kubeadm with one GPU: runtime paths that differ, host driver or container driver, consumer cards without MIG and with fewer metrics, one card for display and compute, sleeping laptops, external GPU, control plane next to a GPU, joining a rented cloud GPU node safely.

### G. Keep it running
Upgrades, health, security and repair.

37. **Upgrades of GPU nodes** (core): driver change means stopped workloads, drain and cordon with claims, rolling plan, reboot rules, operator upgrade, DCGM metric names that change, canary nodes, rollback, Kubernetes upgrade together with DRA versions.
38. **Health, detection and repair** (core): passive signals against active tests, node conditions, device taints, NVSentinel and cloud agents, automatic cordon with a circuit breaker, burn-in before a node takes work, return-to-service test. Error codes in detail belong to Reliability and Observability.
39. **Security of the GPU node** (core): privileged driver pods, container toolkit escapes as case studies, patch speed, device access without a request, data left in GPU memory, shared cards between tenants, sandboxed runtimes with GPUs, policies that forbid shortcuts.
40. **Images for GPU work** (core): base images, CUDA in the image but not the driver, size of 10 GB and more, lazy and parallel pull, preload on the node, reproducible builds, scanning, two architectures.
41. **Notebooks and developer access** (deep): workspaces, idle stop, small shared cards, SSH access, storage, queue instead of a personal GPU.
42. **Debugging from top to bottom** (core): decision trees: pod pending, claim not allocated, container without GPU, version mismatch, GPU vanished after an update, slow GPU, one bad node in a job, commands per layer.
43. **Reference designs** (core): one node at home, a small team on EKS, a shared research cluster, a multi-tenant cluster with strong isolation: parts list, trade-offs, what to change when it grows.

## Practice

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Prepare a node by hand, then repeat with the GPU Operator and compare the files | All layers | Yes |
| Break each layer once (wrong CDI file, stopped toolkit, driver mismatch) and find it | Debugging tree | Yes |
| Time slicing with two or three small model servers, measure the latency of a neighbour | Sharing without isolation | Yes. Each Qwen2.5-0.5B server needs 1 GB weights plus buffers and cache, about 1.6 to 1.8 GB. Two fit, a third is too tight |
| MPS with memory limits on the same pair, then crash one client | Limits and shared faults | Yes in principle. Support on consumer cards to verify |
| Isolation test suite: memory hog, compute hog, crash, leftover data | Evidence instead of belief | Yes |
| MIG layout, change on a live node | Hardware partitions | No, needs a data centre card such as an A100, for example one rented for a short time |
| NVIDIA DRA driver with a claim that selects by memory size | DRA with real hardware | Small version. One device only, and GPU allocation in the driver has to be switched on. Consumer cards to verify |
| Many nodes with fake GPUs (fake-gpu-operator, KWOK) for queues, gangs and topology | Scheduling at scale without hardware | Yes, needs no GPU |
| Scheduler plugin in Go that keeps full nodes free, tested on fake nodes | Fragmentation | Yes, needs no GPU |
| Controller in Go that cordons a node after a GPU error and returns it after a test | Health and repair | Yes, errors are injected |
| Quota design for three teams, replay a week of jobs | Fairness and borrowing | Yes, needs no GPU |
| Driver and operator upgrade with rollback | Operations | Yes. One node means real downtime |
| EKS with Karpenter: GPU node from zero, deadline, Spot loss, scale back to zero | Cloud capacity | No, needs a small rented instance, for example of the G family |
| EFA and multi-node test on EKS, wrong and right placement compared | Topology and network | No, needs at least two EFA-capable GPU instances. Expensive, do it once with a checklist |
| Same workload on GKE and on Trainium nodes | Portability | No, needs rented nodes |
| Join a rented GPU node to a small cluster over a private tunnel | Hybrid operation | No, the rented node is the point. The 4 GB card can be the second node |

## Suggested format

Runbook-style labs with a "build, break, repair" rhythm, plus decision tables and one reference repository of manifests. Reason: the reader already knows the Kubernetes concepts, so the missing part is contact with failing hardware and changing versions. Cloud chapters should be case studies with a bill of materials and a clean-up step.

## What moves fast

Versions were read from the project release feeds on 2026-12-31.

- **GPU Operator** v26.7.3 (2026-12-14). It can manage the DRA driver through a GPUCluster resource, which cannot be used together with ClusterPolicy. This release renames default DCGM metrics and changes some units.
- **NVIDIA DRA driver** v0.5.1 (2026-10-12), now in kubernetes-sigs. The README still calls GPU allocation "not yet officially supported" and ComputeDomains supported. Sharing gates are alpha. AWS nevertheless recommends the driver for new EKS clusters from version 1.34. This difference must be explained and checked again.
- **Kubernetes DRA**: stable since v1.34, partitionable devices stable since v1.38, compatibility groups alpha since v1.37.
- **EKS**: Auto Mode brings the DRA driver from Kubernetes 1.36, without GPU sharing and without ComputeDomains. Karpenter 1.15 supports DRA for dynamic nodes as alpha, off by default.
- **AKS**: managed DRA for GPUs is a preview and does not work with the cluster autoscaler at this date.
- **AMD GPU Operator** v1.5.1 (2026-07-21), DRA support since 1.5.0. A TPU DRA driver was donated by Google to the Kubernetes community.
- **Schedulers**: KAI Scheduler v0.19.4 (CNCF Sandbox since 2025-12-21), Kueue v0.21.2, Volcano v1.16.1, HAMi v2.11.1.
- **Security**: container toolkit escapes CVE-2025-23266 and CVE-2026-24260. Check the newest bulletin before writing.
- **MicroK8s**: the documentation says that the GPU add-on changed its defaults in 1.35 and 1.36. Check with the version used.
- **CNCF AI conformance**: requirements are versioned per Kubernetes release. The state for v1.36 and later is to verify.

## Boundaries

- The DRA API, the device plugin contract, Kueue objects and quota arithmetic, in-tree groups, JobSet, LeaderWorkerSet: in the Kubernetes notes named above. Here only their use with real accelerators.
- Writing a device plugin, a DRA driver or a scheduler plugin from scratch: Kubernetes notes, part Extending Kubernetes.
- CUDA, driver internals, MIG and MPS as mechanisms: The GPU Software Stack and GPU and Accelerator Hardware.
- Model servers, routing, request-based autoscaling: Inference Engineering and The Inference Platform.
- Fabrics, RoCE and InfiniBand: Networks for AI. Datasets, checkpoints and file systems: Storage and Data for AI.
- Slurm, also Slurm on Kubernetes: Slurm and HPC Clusters. Here only the comparison of schedulers.
- Error code catalogues, dashboards, incident practice: Reliability and Observability. Prices, contracts, buying: Data Centres, Capacity and Cost.

## Sources to start from

- NVIDIA GPU Operator: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/index.html and release notes: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/release-notes.html
- DRA Driver for NVIDIA GPUs: https://dra-driver-nvidia-gpu.sigs.k8s.io/
- Kubernetes DRA features: https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/dra-features/
- Kubernetes v1.37, Advancing Workload-Aware Scheduling: https://kubernetes.io/blog/2026/09/08/kubernetes-v1-37-advancing-workload-aware-scheduling/
- NVIDIA MIG user guide: https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/ and MPS: https://docs.nvidia.com/deploy/mps/latest/index.html
- Hardware devices on Amazon EKS: https://docs.aws.amazon.com/eks/latest/userguide/device-management.html
- EKS node groups with Capacity Blocks for ML: https://docs.aws.amazon.com/eks/latest/userguide/capacity-blocks-mng.html
- EKS best practices for AI performance: https://docs.aws.amazon.com/eks/latest/best-practices/aiml-performance.html
- GKE accelerator consumption options: https://docs.cloud.google.com/kubernetes-engine/docs/concepts/consumption-option
- AKS DRA for NVIDIA GPUs (preview): https://learn.microsoft.com/azure/aks/managed-dra-for-gpus
- AMD GPU Operator: https://instinct.docs.amd.com/projects/gpu-operator/en/latest/
- Kueue topology-aware scheduling: https://kueue.sigs.k8s.io/docs/concepts/topology_aware_scheduling/
- KAI Scheduler: https://github.com/kai-scheduler/KAI-Scheduler and fake GPUs for tests: https://github.com/run-ai/fake-gpu-operator
- CNCF Kubernetes AI conformance: https://github.com/cncf/k8s-ai-conformance
- MicroK8s GPU add-on: https://canonical.com/microk8s/docs/addon-gpu
