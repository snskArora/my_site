#ai-infra

# Plan: Networks for AI

> [!abstract] In one paragraph
> When a model needs more than one GPU, the network becomes part of the computer. This subseries covers that network from the links inside a rack to the fabric across a hall: who talks to whom and why, how the communication libraries choose a path, how data moves between GPUs without the CPU touching it, how fabrics are built, tuned and broken, and how a pod or a cloud instance gets access to all of it. It assumes a reader who already knows packets, queues and datacenter fabrics, so it starts where the Networking notes stop. It comes after the inference platform, because serving large models already needs fast links, and before storage and training, because both send their traffic over the same fabrics.

## After this you can

- Calculate the time of an all-reduce or a KV cache transfer from message size, link speed and latency, and say whether a measured result is good.
- Read an `NCCL INFO` log and say which transport, which network cards, which rings or trees and which GPUDirect path were chosen, and why.
- Write a small RDMA program with verbs, measure it against the standard tools, and explain every object in it.
- Design a rail-optimised fabric for a given number of GPUs: switches, ports, cables, oversubscription and failure effect.
- Configure and prove a lossless or lossy RoCE setup from host to switch, and find the wrong setting when throughput collapses.
- Run a multi-node GPU job with EFA on EC2 and on Kubernetes, with the network cards next to the right GPUs, and prove that RDMA is used.
- Diagnose a hanging or slow collective down to one rank, one card, one cable or one switch.
- Judge a new announcement (Ultra Ethernet, UALink, ESUN, a cloud transport) by layer, status and real products.

## What you need first

- [[42 - Datacenter Networks]] and [[43 - Datacenter Transports]]: fabrics, ECMP, incast, priority flow control, DCQCN, SRD, Ultra Ethernet Transport in outline.
- [[20 - Kernel Bypass and Programmable Data Planes]]: the RoCEv2 packet, kernel bypass and offload.
- [[25 - Congestion Control]], [[21 - Queues, Scheduling and QoS]] and [[46 - Measuring and Debugging Networks]].
- The subseries [[03 - GPU and Accelerator Hardware]] and [[04 - The GPU Software Stack]], plus Maths 1.
- [[08 - Devices, GPUs and Dynamic Resource Allocation]] and [[07 - Node Resource Managers - CPU, Memory and Topology]] for the Kubernetes part.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. The traffic

Purpose: know what is sent, how much and when, before choosing any hardware.

1. **Why AI traffic is different** **(core)**: few very large flows, synchronous bursts, all ranks waiting for the slowest, low entropy for hashing, tail time as the only time that matters; training, inference, storage and management as four traffic classes; front-end and back-end networks.
2. **Scale-up, scale-out, scale-across** **(core)**: memory-like links inside one domain, message networks between domains, links between buildings; bandwidth per GPU at each level, latency, reach, cost and power; why the boundary between them decides how a model is split.
3. **The cost model of a message** **(core)**: latency plus size divided by bandwidth, small against large messages, bits and bytes, one direction and both, protocol overhead, effective against advertised bandwidth, overlap with computation.
4. **Which parallelism makes which traffic** **(core)**: gradients, tensor parallel activations, pipeline boundaries, expert routing (all-to-all), sharded optimiser state, weight broadcast in reinforcement learning, KV cache transfer; a table of pattern, size and level.

### B. Collectives and their libraries

Purpose: understand the software that creates almost all traffic.

5. **The collective operations** **(core)**: broadcast, reduce, all-reduce, all-gather, reduce-scatter, all-to-all, barrier, send and receive; what each rank has before and after; identities between them; lower bounds on time.
6. **Algorithms for collectives** **(core)**: ring, tree, double binary tree, recursive doubling, hierarchical, multi-rail; step count against bandwidth use, crossover points, behaviour with one slow link.
7. **NCCL from the inside** **(core)**: NCCL is NVIDIA's collective library; ranks, communicators, bootstrap network, topology detection, channels, graph search, tuning tables, eager and rendezvous protocols, proxy threads, transports (shared memory, peer-to-peer, network).
8. **NCCL settings and logs** **(core)**: reading `NCCL_DEBUG` output, interface and card selection, GPUDirect level, cross-rail behaviour, buffer sizes, per-collective configuration, topology files, which variables are debug tools and must not become permanent settings.
9. **Plugins and tuning** **(deep)**: network, tuner and profiler plugin interfaces, `aws-ofi-nccl` on libfabric, vendor plugins, writing a minimal tuner, matching versions between plugin, library and framework.
10. **Communicators in PyTorch** **(core)**: process groups, rendezvous store, watchdog and timeouts, flight recorder, asynchronous operations, Gloo for CPUs, functional collectives, encrypted rendezvous and sockets, process group splitting.
11. **Other libraries** **(deep)**: RCCL (AMD), MPI (the classic message passing interface), UCX and UCC, libfabric, NCCLX, MSCCL++, XLA collectives on TPU, Neuron collectives on Trainium; what is an API, what is a transport.
12. **Computing in the network** **(deep)**: SHARP (switches that add numbers on the way), aggregation trees, limits by data type and job count, NVLink switch variant, in-network collectives in newer specifications, when it helps.

### C. Scale-up links

Purpose: treat the rack as one machine, and know where that picture ends.

13. **NVLink and NVSwitch as a network** **(core)**: addressing and load and store semantics, bandwidth per generation, all-to-all inside a domain, fabric manager and subnet manager for NVLink, partitions, what a lost link or switch does to a job.
14. **Memory across nodes in one rack** **(core)**: IMEX (NVIDIA's service for sharing GPU memory between nodes over NVLink), domains and channels, isolation between tenants, ComputeDomain objects on Kubernetes in outline, failures at start.
15. **Open scale-up: UALink, ESUN and others** **(deep)**: UALink as its own protocol, ESUN as an Ethernet header and link-layer effort, UALink over Ethernet, Broadcom SUE, NVLink Fusion, link-level retry, credit flow control, in-order delivery; specification date against silicon date.
16. **TPU and Trainium interconnects** **(deep)**: torus with optical circuit switches, slices and wrap-around links, twisted torus, NeuronLink and UltraServers; how topology shapes the collectives.

### D. RDMA in depth

Purpose: read and write RDMA, not only switch it on. RDMA lets a network card read and write the memory of another machine without its CPU.

17. **The verbs model** **(core)**: context, protection domain, memory region and keys, queue pair, completion queue, work request, shared receive queue; states of a queue pair; send and receive against one-sided read and write, atomics, immediate data.
18. **A first verbs program** **(core)**: connection exchange by hand, connection manager, registering memory, posting, polling, events against busy polling, inline data, error completions and what each status means.
19. **Making RDMA fast** **(deep)**: doorbells and batching, signalling every n-th request, cost of registration and caching, on-demand paging, huge pages, message rate against bandwidth, queue pair scaling, NUMA (which CPU socket is near), PCIe ordering and relaxed ordering.
20. **Transport types** **(deep)**: reliable connected, unreliable datagram, extended and dynamically connected, SRD on EFA, message ordering guarantees, retry and timeout counters, go-back-N against selective repeat.
21. **GPUDirect RDMA** **(core)**: peer-to-peer PCIe, `nvidia-peermem` against DMA-BUF (the kernel's way to share buffers), BAR space, IOMMU and access control services, PCIe switch placement, flush and ordering rules, checking that it is really active, which cards support it.
22. **GPU-initiated communication** **(deep)**: GPUDirect Async, DOCA GPUNetIO, device-side NCCL API, why small messages for expert models push control to the GPU.
23. **RDMA security and isolation** **(deep)**: keys, partition keys, plain-text traffic, encryption at link or packet level, what a malicious neighbour can do, namespaces, tenant separation in shared fabrics.

### E. InfiniBand

Purpose: operate the fabric that many large clusters still use.

24. **InfiniBand architecture** **(core)**: link generations and lane counts, local and global identifiers, subnet manager, linear forwarding tables, virtual lanes, service levels, credit-based flow control, why it is lossless by design.
25. **Running an InfiniBand fabric** **(core)**: OpenSM and UFM (fabric manager products), routing engines, partitions, adaptive routing, congestion control, failover of the subnet manager, firmware order, adding a rack.
26. **InfiniBand diagnostics** **(core)**: `ibstat`, `ibdiagnet`, `iblinkinfo`, `perfquery`, error counters and their thresholds, topology check against the cable plan, bit error rate, flapping optics.

### F. RoCE and Ethernet fabrics for AI

Purpose: make Ethernet carry RDMA at full rate, with settings that you can defend.

27. **RoCE end to end configuration** **(core)**: DSCP to priority to queue on host and switch, trust mode, traffic class in NCCL, PFC and ECN thresholds as one system, MTU, GID index choice, persistence after reboot, one mismatched host as a fleet problem.
28. **Tuning and proving it** **(core)**: mark threshold experiments, incast tests, pause propagation, watchdogs for PFC deadlock, buffer profiles, counters to watch, acceptance criteria, lossy RoCE with selective retransmission.
29. **Load balancing for few large flows** **(core)**: why ECMP fails here, more queue pairs, flowlets, adaptive routing, packet spraying with reordering at the card, scheduled fabrics with cells, path selection from the host, comparison by where the reordering happens.
30. **Multipath transports now deployed** **(deep)**: SRD, Spectrum-X, MRC (Multipath Reliable Connection, an extension of RoCE published through the Open Compute Project), Falcon; entropy values, trimming, fast failover, static source routing.
31. **Ultra Ethernet beyond the outline** **(deep)**: profiles, libfabric as the API, ephemeral connections, sender and receiver congestion control, trimming, link-level retry, security, what version 1.1 adds (scale-up, telemetry, programmable congestion control, in-network collectives), self-declared compliance.
32. **Switches and network operating systems** **(deep)**: shared buffer and deep buffer silicon, port counts and radix, SONiC and vendor systems, telemetry export, automation of configuration, upgrades with running jobs.

### G. Topologies and physical design

Purpose: turn a GPU count into a drawing and a parts list.

33. **Rail-optimised and rail-only designs** **(core)**: one leaf per card position, traffic inside a rail, cross-rail through NVLink, comparison with top-of-rack, effect on NCCL, scalable units.
34. **Fat tree arithmetic** **(core)**: two and three tiers, radix, non-blocking and oversubscribed, switch, cable and optic counts, power, partial builds and growth, a worked design for several sizes.
35. **Other topologies** **(deep)**: dragonfly, torus, multi-plane networks with split ports, optical circuit switching, rail-only without a spine, failure behaviour of each.
36. **Cables and optics** **(core)**: copper, active copper, active optical, transceivers, linear and co-packaged optics, reach, breakout, error correction and its latency, dirt, failure rates, labels and spare parts.
37. **Connecting halls and regions** **(deep)**: long links, buffer against distance, which training phases tolerate latency, asynchronous outer loops, bandwidth pricing.
38. **Published fabrics as case studies** **(deep)**: Meta RoCE training clusters, the Llama 3 network, the OpenAI and partner MRC fabric, one large cloud; same questions for each: topology, load balancing, failures, lesson.

### H. Cloud fabrics

Purpose: know what the cloud hides, what it exposes and what you still have to configure. AWS in depth, Google second, Azure compared.

39. **EFA in depth** **(core)**: Elastic Fabric Adapter: device types (with and without IP), SRD, OS bypass, libfabric provider, generations and per-instance bandwidth, security group rule to itself, subnet and address use with many cards, placement groups, UltraClusters, GPUDirect on EFA, EFA for storage.
40. **Building a GPU cluster network on AWS** **(core)**: many network cards in a launch template, instance topology API, UltraServers with NVLink inside and EFA outside, AMIs and driver sets, health and bandwidth tests, reading EFA counters, typical failures.
41. **EFA on EKS** **(core)**: DRA driver based on DRANET against the device plugin, pairing by PCIe root, sharing, Karpenter and Auto Mode differences, huge pages, security groups for pods, a full two-node NCCL test.
42. **Google Cloud** **(deep)**: RDMA network profiles, RoCE on ConnectX based machine types, NCCL/gIB, older TCPX generations, compact placement, managed DRANET, Falcon and which machines really use it.
43. **Azure and specialist clouds** **(deep)**: InfiniBand on ND machine types, scale sets and placement, Slurm and Kubernetes images, managed InfiniBand at GPU clouds, questions to ask a provider, moving a job between clouds.

### I. Networks for inference

Purpose: apply everything to serving.

44. **Traffic inside a serving system** **(core)**: tensor parallel inside a node, multi-node serving for large expert models, small messages and latency, front-end traffic of tokens, when TCP is enough.
45. **Moving the KV cache** **(core)**: size from model and prompt length, prefill to decode transfer, layer by layer streaming, time budget against time to first token, memory registration, heterogeneous layouts.
46. **NIXL, Mooncake and UCX in practice** **(core)**: NIXL (NVIDIA's transfer library for inference) agents, metadata exchange, backends, notifications, benchmarks, libfabric backend for EFA, fallback paths that hide a slow setup, Mooncake transfer engine compared.

### J. RDMA on Kubernetes

Purpose: get a pod the right network cards, next to the right GPUs.

47. **Ways to give a pod an RDMA device** **(core)**: host network, shared device plugin, SR-IOV (one card split into virtual ones), macvlan and IPAM for secondary networks, Multus, RDMA namespace modes, locked memory limits, capabilities.
48. **Network Operator and DRA network drivers** **(core)**: components, driver container, NIC configuration, DRA driver for SR-IOV against device plugin, DRANET, claims with matching PCIe root for GPU and card, interaction with the scheduler.
49. **Topology-aware placement of network-heavy jobs** **(core)**: node labels for block, rack and rail, discovery with topology tools, use by Kueue and other schedulers, rank order, fragmentation; short, because the scheduling itself is taught elsewhere.

### K. Testing and debugging

Purpose: a method that ends at one component.

50. **A test ladder** **(core)**: link state, `perftest` host to host, GPU memory to GPU memory, NCCL tests on pairs, one rail, one rack, everything; expected values, baselines, all-pairs matrix, one variable at a time.
51. **Debugging hangs and slowness** **(core)**: rank never joined, mismatched collectives, wrong interface, firewall, MTU, GID, IOMMU, timeout chain, NCCL RAS (its built-in status service) and `ncclras`, diagnostics mode, flight recorder, a slow rank that looks like a slow network.
52. **Finding the bad link** **(core)**: bisection by groups, per-rail comparison, counters over time, packet capture limits with RDMA, switch mirroring, correlation with jobs, when to remove and when to repair.
53. **Fabric telemetry as a service** **(deep)**: always-on collective timing, per-job network views, in-band signals, alerts that are worth waking for; handed over to the reliability subseries.
54. **Capstone: a fabric design document** **(core)**: requirements from three workloads, two designs, parts list, addressing, configuration, test plan, failure analysis and cost drivers.

> [!tip] Stopping point
> After all (core) chapters you can operate, test and debug existing fabrics and design a normal two-tier one. The (deep) chapters are for fabric design, protocol work and reading new specifications. Parts D, F and G are the ones to deepen first for cluster engineering, part I for inference.

## Practice

A 4 GB consumer GPU has no NVLink and no supported GPUDirect RDMA, so the real transport must be rented. The software and the method can be learned at home.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Implement ring and tree all-reduce over TCP in Go, plot time against message size, fit latency and bandwidth | Collective algorithms and the cost model | Yes, no GPU needed |
| Soft-RoCE (`rdma_rxe`, RDMA emulated by the Linux kernel) between two virtual machines, then `ib_write_bw` and a capture of the packets | Objects, tools and packets of RDMA | Yes, no GPU needed. Speeds mean nothing |
| Verbs ping-pong in Rust on the bindings to `rdma-core` (which binding is best is to verify), read beside the C examples; add one-sided writes and signalling every n-th request | Verbs API, errors, polling | Yes, no GPU needed |
| Multi-rank PyTorch job with Gloo on CPUs, kill one rank, delay another, read the flight recorder | Hangs, timeouts, stragglers | Yes, on CPUs |
| Read NCCL source for one collective and annotate a saved multi-node log | Inside of NCCL | Yes, reading only |
| Two NCCL ranks on one GPU with `NCCL_MULTI_RANK_GPU_ENABLE=1`, read the log and trace one collective | Start-up, logs, communicators | Small version: buffers of a few MB. Documented by NVIDIA, behaviour on a consumer card to verify; the speed says nothing about a network |
| Build and run NCCL tests with several GPUs in one node, change algorithm and transport settings | Transports, tuning | No, needs one rented node with 2 or more GPUs |
| Two-node NCCL test over EFA, with and without GPUDirect, then the same in EKS pods with DRA | EFA, topology match, Kubernetes path | No, needs two EFA-capable GPU instances that support GPUDirect RDMA |
| RoCE lab on virtual switches (SONiC or a containerised switch): queue mapping, ECN marks | Configuration logic | Yes for configuration, no for performance or PFC behaviour |
| Calculate KV cache size for a small model, move it between two hosts with NIXL over UCX and TCP | Transfer API and time budget | Small version: 0.5B model in 16 bit is about 1 GB and leaves room; TCP only |
| Write a tiny NCCL tuner or profiler plugin in C++, because the plugin headers and examples are C and C++; a Rust version behind the same C interface is an extra | Plugin interface | Small version: builds and loads with one rank, useful results need several GPUs |
| Design exercise: 256, 2,048 and 16,384 GPUs with given switch radix, as a Python script that prints the parts list | Fat tree and rail arithmetic | Yes, no GPU needed |

## Suggested format

Mixed: short derivations with problem sets for parts A, B and G, labs with real output for D, F and J, runbooks for K, and case studies for published fabrics. Reason: the arithmetic must be practised by hand, while debugging is learned only from real logs and counters. The labs that need rented machines should be grouped, so that one rental covers several chapters.

NVIDIA has a professional certification for AI networking. It can serve as a check list of vendor topics, not as a goal of this subseries.

## What moves fast

State checked on 2026-12-31.

- Ultra Ethernet: the consortium's page lists 1.0 (2025-06-11), 1.0.3 (2026-07-16) and 1.1 (2026-10-12). Compliance is reported as self-declared.
- UALink: 1.0 and a 2.0 set of documents published in April 2026. Reports say the first AMD Helios racks use UALink over Ethernet. Shipping native UALink switches: to verify.
- ESUN: OCP announced the 1.0 base specification on 2026-03-10. Products: to verify.
- MRC: described in a paper of June 2026 and published through OCP, with AMD, Broadcom, Intel, Microsoft, NVIDIA and OpenAI named as partners. Specification text not read yet.
- NCCL: release 2.32.7 on 2026-11-24; the RAS service has runtime diagnostics since 2.31.
- PyTorch 2.16: the old NCCL backend is removed, functional collectives are public, sockets can be encrypted. The separate torchcomms project is deprecated and merged into `torch.distributed`.
- NIXL: release 1.6.0. Backends and defaults change often.
- EFA: AWS introduced EFAv5 in December 2026 with Rubin based P7 instances; all figures are from AWS. The DRA driver for EFA was announced in May 2026; Karpenter support for it is described differently on different pages: to verify.
- DRANET 1.6.0 and Network Operator 26.10.1. In the 26.4 documentation the SR-IOV DRA driver could not run beside the SR-IOV device plugin: check again.
- Falcon on Google Cloud: documentation ties it to H4D machines (preview in one table), while the GPU machines use RoCE. Check again.
- InfiniBand: Quantum-X800 (800 Gb/s per port) with ConnectX-8 and ConnectX-9 is the current NVIDIA line. Next generation: to verify.
- Soft-RoCE: deprecated in Red Hat Enterprise Linux, still built in Debian's kernel. Check your distribution.

## Boundaries

- Clos fabrics, ECMP basics, BGP, EVPN, PFC and DCQCN principles, SRD and transport research: in the Networking notes. Here only what AI adds, and settings in practice.
- NVLink and PCIe electrics, bandwidth tables and rack hardware: GPU and Accelerator Hardware.
- Drivers, CUDA and container setup: The GPU Software Stack.
- How prefill and decode are separated and when it pays: Inference Engineering and The Inference Platform. Here only the transfer.
- Gang scheduling, Kueue and topology-aware scheduling, ComputeDomains as Kubernetes objects: GPUs on Kubernetes and the existing Kubernetes notes.
- Storage traffic and GPUDirect Storage: Storage and Data for AI. How parallelism is chosen: Training and Fine-Tuning.
- Fleet health, alerting and repair loops: Reliability and Observability. Prices, power and buying: Data Centres, Capacity and Cost.

## Sources to start from

- [NCCL documentation](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/index.html), with [environment variables](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html) and [RAS](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/ras.html)
- [Demystifying NCCL: An In-depth Analysis of GPU Communication Protocols and Algorithms](https://arxiv.org/abs/2507.04786)
- [rdma-core](https://github.com/linux-rdma/rdma-core) and [perftest](https://github.com/linux-rdma/perftest)
- [Ultra Ethernet specification history](https://ultraethernet.org/specification)
- [UALink specifications](https://ualinkconsortium.org/specification/)
- [OCP: ESUN 1.0 released](https://www.opencompute.org/news/the-ocp-esun-10-specification-has-been-released/)
- [The Multipath Reliable Connection (MRC) Transport](https://arxiv.org/abs/2606.18170)
- [RoCE networks for distributed AI training at scale (Meta)](https://engineering.fb.com/2024/08/05/data-center-engineering/roce-network-distributed-ai-training-at-scale/)
- [NVIDIA Quantum-X800 (XDR) Clusters](https://docs.nvidia.com/networking/nvidia-quantum-x800-xdr-clusters/index.html)
- [Elastic Fabric Adapter, EC2 guide](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/efa.html), [EFA devices on EKS](https://docs.aws.amazon.com/eks/latest/userguide/device-management-efa.html) and [Introducing EFAv5](https://aws.amazon.com/blogs/machine-learning/introducing-efav5-nearly-a-decade-of-engineering-in-the-making/)
- [aws-ofi-nccl](https://github.com/aws/aws-ofi-nccl) and [libfabric](https://github.com/ofiwg/libfabric)
- [Google AI Hypercomputer networking overview](https://docs.cloud.google.com/ai-hypercomputer/docs/networking-overview) and [Azure InfiniBand setup](https://learn.microsoft.com/en-us/azure/virtual-machines/setup-infiniband)
- [NVIDIA Network Operator](https://docs.nvidia.com/networking/network-operator) and [DRANET](https://dranet.sigs.k8s.io/)
- [NIXL overview](https://docs.nvidia.com/nixl/getting-started/overview)
- [How To Scale Your Model](https://jax-ml.github.io/scaling-book/)
