#ai-infra

# Plan: GPU and Accelerator Hardware

> [!abstract] In one paragraph
> This subseries explains the machine itself: how a GPU (graphics processing unit, a chip that runs thousands of small calculations at once) executes work, why its memory usually limits it before its arithmetic does, how several GPUs become one server or one rack, and how to compare products without believing the marketing. It comes after the subseries on models, because you need to know what the work looks like (large matrix multiplications, and a growing cache of past tokens) before you can judge a chip. It comes before the software stack, because drivers, libraries and error messages only make sense when you know the parts they control. NVIDIA is taught in depth, AMD and Google TPU are compared, and the hardware rented from AWS gets its own section, because a cloud instance is where most teams meet these chips.

## After this you can

- Draw a GPU from the whole chip down to one execution lane, and say where a given matrix multiplication spends its time.
- Take a datasheet and calculate a ceiling for tokens per second, then say whether compute, memory bandwidth, memory size or a link is the limit.
- Explain which number formats a card accelerates in hardware, which it can only store, and what that means for a model you want to run.
- Read `nvidia-smi topo -m`, `lspci` and `numactl` output of a GPU server and find a badly placed GPU, network card or process.
- Explain what NVLink, NVSwitch and a rack-scale system change for scheduling, failure domains and maintenance.
- Compare an NVIDIA, an AMD and a TPU option for one workload in a single honest table, with peak, usable and measured numbers kept apart.
- Calculate the power and heat of one server and recognise thermal or power throttling.
- Translate an EC2 instance name into chip, memory, links and limits, and choose between GPU families, Trainium and Inferentia.
- Choose hardware for a stated workload, defend the choice, and name what would change your mind.

## What you need first

- The subseries Maths 1 - Sizing and Debugging (units, bytes per parameter, bandwidth arithmetic, simple latency estimates).
- The subseries How AI Models Work (tensors, matrix multiplication, attention, prefill and decode, the key-value cache).
- [[07 - Node Resource Managers - CPU, Memory and Topology]] for NUMA (non-uniform memory access: memory that is nearer to some processor cores than to others) as Kubernetes sees it.
- Helpful: [[20 - Kernel Bypass and Programmable Data Planes]] for DMA (direct memory access, a device reading memory without the processor copying it).

## Topics

### A. How a GPU executes work

Purpose: build one correct mental model of execution that every later number can hang on.

1. **Why GPUs exist: throughput against latency** (core). CPU and GPU design goals, where the transistors go, data parallelism, Amdahl's law, offload cost, what a GPU is bad at (branches, pointer chasing, small batches), integrated and discrete GPUs.
2. **From chip to lane** (core). Graphics processing cluster, texture processing cluster, SM (streaming multiprocessor, the repeated building block), sub-cores, warp schedulers, CUDA cores, register file, special function units, ray tracing and video units that take area but do not help models, disabled units and why product counts differ from full-chip counts.
3. **Threads, warps and blocks** (core). SIMT (single instruction, multiple threads), warps of 32, blocks and grids, divergence, context switching without cost, latency hiding, occupancy, why more threads than units is normal.
4. **Tensor cores and matrix engines** (core). What one tensor core instruction does, dense against sparse claims, matrix size and alignment effects, generations of tensor cores, why FLOPS (floating point operations per second) for tensor and normal cores are listed separately.
5. **The front end: how work arrives** (deep). Host interface, command queues and channels, doorbells, the GPU System Processor (a small control processor on the card), copy engines, compute engines, time slices between processes, preemption, why two processes on one GPU take turns by default.

### B. Memory

Purpose: explain why most inference problems are memory problems.

6. **The memory hierarchy, level by level** (core). Registers, shared memory and L1, L2, device memory, host memory; size, latency and bandwidth at each level; cache lines, coalesced access, atomics, memory partitions, page size and the TLB (translation lookaside buffer, a cache of address translations).
7. **HBM, GDDR and LPDDR** (core). HBM (high bandwidth memory, stacked chips beside the processor), GDDR (graphics memory on the board) and LPDDR (low-power memory); bus width times data rate as the bandwidth formula, stacks, capacity per stack, energy per bit, cost, why HBM cannot be upgraded or replaced in the field.
8. **Memory errors and protection** (core). ECC (error correcting code), on-die and inline ECC, capacity and bandwidth cost, correctable and uncorrectable errors, row remapping, page retirement, error containment, which cards lack it and what silent corruption means for results.
9. **Compute-bound or memory-bound: the roofline model** (core). Operational intensity, the two roofs, placing prefill and decode on the chart, batch size as a way to move along it, why measured results stay below the roof.

### C. Number formats in hardware

Purpose: connect the formats a model uses to what the silicon really accelerates.

10. **Floating point formats on a chip** (core). FP64, FP32, TF32, FP16, BF16 (16 bits with the range of FP32), sign, exponent and mantissa, range against precision, rounding, accumulation in higher precision, which generation introduced what.
11. **Eight bits and fewer** (core). INT8, INT4, FP8 in its E4M3 and E5M2 forms, block formats with a shared scale (MXFP8, MXFP4, NVFP4), scale overhead in bytes, storage format against compute format, why "FP4 exaflops" cannot be compared with FP16 numbers.
12. **What sparsity, "effective" and "with compression" claims mean** (deep). Structured sparsity, adaptive compression, dense against marketing figures, how to normalise two datasheets to the same format.

### D. The server around the GPU

Purpose: see the whole box, because half of the performance bugs live outside the GPU.

13. **PCIe for GPU people** (core). Lanes, generations 3 to 6, encoding overhead, real against theoretical bandwidth, negotiated link speed and width, power saving states that lower the link, root complexes, switches, retimers, bifurcation, BAR (the window through which the CPU sees device memory) and Resizable BAR, AER (advanced error reporting).
14. **NUMA and server topology** (core). Sockets, root ports, local and remote memory, `nvidia-smi topo -m` codes, CPU and interrupt affinity, GPU with its nearest network card and drive, sub-NUMA clustering, IOMMU and ACS (access control services, which can force peer traffic through the CPU).
15. **Moving data between devices** (core). Pinned memory, peer-to-peer transfers, GPUDirect RDMA (a network card reading GPU memory directly) and GPUDirect Storage as hardware paths, where each copy happens, data path drawings for good and bad layouts.
16. **Server designs** (core). Workstation, PCIe server with four to ten cards, HGX and DGX baseboards (eight GPUs on one board), SXM modules against PCIe cards, OAM (an open module standard), MGX, superchips with a coherent CPU link (Grace Hopper, Grace Blackwell, Vera Rubin), host CPU and memory sizing, BMC (baseboard management controller) and Redfish.

### E. From many GPUs to one machine

Purpose: understand scale-up, the very fast network inside a server or rack.

17. **NVLink** (core). Links, lanes, bandwidth per generation, both-direction against one-direction numbers, direct bridges, NVLink-C2C (chip to chip), compared with PCIe on the same server, error counters and link states.
18. **NVSwitch and the eight-GPU server** (core). All-to-all switching, full bandwidth between any pair, in-network reduction, the fabric manager service, partitions, what happens when a switch or link fails.
19. **Rack-scale systems** (core). GB200 and GB300 NVL72, Vera Rubin NVL72, compute trays, switch trays, copper backplane, NVLink domains, IMEX (the service that lets nodes share GPU memory safely), the rack as failure domain and scheduling unit, service procedures, why the software sees eighteen or more nodes and one memory fabric.
20. **Open scale-up alternatives** (deep). UALink (an open GPU-to-GPU link standard), UALink carried over Ethernet, Infinity Fabric, NVLink Fusion, scale-up Ethernet, TPU chip-to-chip links; topology comparison (all-to-all, mesh, torus) and what each does to large all-to-all traffic.

### F. NVIDIA generations and product lines

Purpose: know what you are holding, renting or being sold.

21. **Generations that an operator still meets** (core). Volta, Turing, Ampere, Ada Lovelace, Hopper, Blackwell, Rubin; compute capability numbers, new formats, memory, links, partitioning, confidential computing, required driver branch and kernel module type, when support ends.
22. **Decoding product names** (core). A, L, H, B, T and RTX PRO lines, SXM, PCIe, NVL, Ultra, Max-Q, server and workstation editions, export-limited variants, laptop chips with desktop names, the same name on different chips, checking the chip by PCI device ID.
23. **Consumer against data centre cards** (core). Memory size and type, ECC, cooling direction, form factor, NVLink, MIG (multi-instance GPU, splitting one card into isolated parts), virtual GPU, peer-to-peer support, telemetry, driver licence terms, warranty, price per gigabyte and per unit of bandwidth, when a consumer card is the right answer.
24. **Dividing one GPU: hardware view** (core). MIG slices and memory slices, what is isolated and what is still shared, media engines, valid layouts, time slicing and MPS (multi-process service, several processes sharing the GPU at once) at the hardware level, virtual functions.
25. **Hardware for security** (deep). Confidential computing on GPUs, attestation, encrypted links, secure boot of firmware, memory clearing between tenants, cost of protection.

### G. Other accelerators

Purpose: compare fairly, and see which ideas are universal and which are one vendor's choice.

26. **AMD Instinct** (core). Compute units, workgroup processors, wavefronts, chiplets, MI300X, MI325X, MI350 series and MI400 series, memory capacity advantage, partition modes (compute and memory), Infinity Fabric, the Helios rack, mapping of AMD terms to NVIDIA terms.
27. **Google TPU** (core). Systolic arrays (data flowing through a grid of multipliers), matrix, vector and scalar units, SparseCore for embeddings, static scheduling by the compiler, inter-chip links in a torus, optical circuit switching, slices and pods, Trillium, Ironwood, the eighth generation split into a training and an inference chip.
28. **Other chips and new designs** (deep). Microsoft Maia, Meta MTIA, Intel Gaudi and Crescent Island, Groq LPU and its use beside NVIDIA GPUs, Cerebras wafer-scale, SambaNova, Tenstorrent, NPUs in laptops, Apple unified memory; memory-in-SRAM designs, who can buy and who can only rent.
29. **A method for comparing accelerators** (core). Same format, same batch, same latency target; memory size, bandwidth, link, software maturity, supply, price; MLPerf results and their rules; the cost of moving software; lock-in.

### H. Hardware you rent: AWS first

Purpose: map cloud instance names to the hardware taught above, with AWS in depth, Google Cloud second and Azure in comparison.

30. **Reading an EC2 accelerated instance** (core). Family letter, generation, suffixes, size; GPU count and memory, vCPU, host memory, local NVMe, network cards, Nitro cards; what the specification page states and what must be measured; bare metal against virtual; whole server, single GPU and fraction of a GPU.
31. **EC2 GPU families for inference and small work** (core). G4dn (T4), G5 (A10G), G6 (L4), G6f (part of an L4), G6e (L40S), G7 (RTX PRO 4500), G7e (RTX PRO 6000), the single-H100 P5 size; memory per GPU, bandwidth and formats of each, no NVLink in the G families, which one fits which model size.
32. **EC2 GPU families for large models and training** (core). P4d and P4de (A100), P5, P5e and P5en (H100, H200), P6-B200, P6-B300, P6e UltraServers (GB200, GB300), P7 (Rubin and Vera Rubin); NVLink domain against instance boundary, what an UltraServer is, network cards per GPU, choosing between generations.
33. **Trainium and Inferentia as hardware** (core). NeuronCore, systolic and vector engines, on-chip SRAM, HBM, NeuronLink and NeuronSwitch, Inf2, Trn1, Trn2, Trn3 and their UltraServers, supported formats, static compilation, differences from a GPU for the operator, which models run well, narrowing support for older chips, exit cost.
34. **Google Cloud and Azure in comparison** (core). Google A and G machine families and TPU slices, Azure ND and NC families and Maia; the same GPU with a different host, network and topology; a translation table between clouds; specialised GPU clouds and what to ask them.
35. **Choosing on AWS** (core). Decision path from model and latency target to instance family, GPU against Trainium against a hosted model service, regional and zonal availability as a hard limit, quotas, checking a rented server on arrival (link width, clocks, ECC state, topology), portable design.

### I. Power, heat and one server

Purpose: treat electricity and temperature as performance limits.

36. **Power of one GPU and one server** (core). TDP (thermal design power), board, module and server power, idle power, spikes, power capping, performance per watt curves, power supplies and redundancy, N+N feeds, worked budget for one server.
37. **Heat and cooling of one server** (core). Junction, hotspot and memory temperature, passive cards that depend on server airflow, blower and open coolers, air, rear-door, direct liquid cooling, leaks, throttle reasons, dust, noise, laptop cooling limits.
38. **Clocks, throttling and variation between cards** (deep). Boost behaviour, application clocks, voltage and frequency, clock locking for benchmarks, slow GPUs in a group (stragglers), binning, ageing.

### J. Reading and choosing

Purpose: turn everything above into decisions.

39. **Reading a datasheet critically** (core). Line by line through one real datasheet: peak against sustained, format of each FLOPS number, both-direction bandwidth, GB against GiB, usable memory after ECC and reserved areas, footnotes, preliminary specifications, missing numbers.
40. **From specification to expected performance** (core). Upper bound for decode from memory bandwidth, for prefill from compute, efficiency factors, multi-GPU loss, checking with a public benchmark, writing the estimate with an error range.
41. **Choosing hardware** (core). Decision path from workload (model size, context, users, latency), memory first, then bandwidth, then links; one large or several small cards; used cards; renting against buying; support life; worked cases for a lab, a small team, and a company platform.
42. **Accepting and testing new hardware** (deep). Inventory, firmware levels, link width check, burn-in, bandwidth tests, matrix multiplication tests, diagnostics, baseline records, return criteria.

### K. How chips are made and what comes next

Purpose: explain prices, waiting times and roadmaps without hype.

43. **From wafer to package** (core). Design, foundry, lithography, process node names, die size and the reticle limit, yield, harvesting of partly bad chips, chiplets, interposers, CoWoS (TSMC's packaging that puts logic and HBM side by side), HBM stacking, substrates, testing.
44. **Why supply is limited** (core). The chain of bottlenecks (leading-edge wafers, HBM, packaging, substrates, optics, racks, power), few suppliers at each step, long-term commitments, allocation, export controls, effect on ordinary memory prices, lead time as a planning input.
45. **Roadmaps and how to read them** (core). Announced, sampling, in production, shipping, available to rent, available to you: six different things; yearly cadence, cancelled and delayed products as case studies, depreciation, planning a platform that survives two generations.
46. **Where hardware is going** (optional). Co-packaged optics, custom HBM base dies, stacked logic, processing in or near memory, separate chips for prefill and decode, lower precision, reversible bets for an infrastructure team.

> [!tip] Sensible stopping points
> - **After the (core) chapters of sections A to E:** you can explain and debug any single GPU server. This is enough to start The GPU Software Stack and Inference Engineering.
> - **After all (core) chapters:** you can compare vendors, choose an instance and defend a purchase. Come back for the (deep) chapters when a real question needs them. Each chapter stands on its own.

## Practice

The practice card is a GeForce RTX 2050 laptop GPU. State on 2026-12-31:

| Property | RTX 2050 (4 GB) | How sure |
|---|---|---|
| Chip | GA107, Ampere generation, in spite of the "20" in the name | Reported consistently by hardware press, some early articles wrongly said Turing. PCI IDs 25A7, 25A9, 25AD and 25ED in NVIDIA's list |
| Compute | 2048 CUDA cores, which is 16 SMs of 128; third-generation tensor cores; compute capability should be 8.6 | Cores: press. NVIDIA's table does not list this card, so read `compute_cap` from `nvidia-smi` |
| Memory | 4 GB GDDR6, 64-bit bus, 112 GB/s (14 Gbit/s x 64 / 8) | Press and databases |
| Power | about 30 to 45 W by design, some laptops allow more; depends on the laptop | Press, read the limit on the machine |
| PCIe | sources disagree on generation and lanes | To verify with `lspci -vv` under load |
| Fast formats | FP16, BF16, TF32, INT8 and INT4 on tensor cores (GA10x class) | NVIDIA GA102 whitepaper; INT4 to verify on the card |
| FP8, MXFP8, NVFP4 | not accelerated. FP8 needs compute capability 8.9 (Ada) or newer; NVFP4 needs Blackwell. Such weights can be stored and converted, without the speed gain | NVIDIA Transformer Engine support matrix |
| NVLink | none. In this chip family only GA102 has it | NVIDIA whitepaper states this for GA102 and GA104; GA107 follows from the same family, no product offers it |
| MIG | none. No GeForce card is in the supported list | NVIDIA MIG guide |
| ECC | none expected (`nvidia-smi` should show N/A) | To verify on the card |
| GPUDirect RDMA | not offered. NVIDIA documents it for data centre and professional cards | NVIDIA documentation |

Useful ceilings: 112 GB/s means that a model with 2 GB of weights cannot produce more than about 56 tokens per second for one user, because each token reads all weights once. Peak FP32 is about 2048 x 2 x 1.477 GHz = 6 TFLOPS at the highest official boost clock.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Identify the card fully: chip, SMs, compute capability, link speed idle and under load, power limits, supported clocks | Names are not specifications | Yes |
| Measure device memory bandwidth with a copy or triad test and compare with 112 GB/s | Peak against measured | Yes, three arrays of 512 MB are 1.5 GB |
| Measure host to device copies with pageable and pinned memory at several sizes | PCIe limits, cost of small transfers | Yes, 1 GB buffers |
| Matrix multiplication in FP32, TF32, FP16 and BF16 for growing sizes | Tensor cores, alignment, format speed | Yes, three 8192 x 8192 FP32 matrices are 805 MB |
| Build a roofline chart from the two measurements and place three operations on it | Compute-bound or memory-bound | Yes |
| Predict, then measure, decode speed of a small quantised model | Bandwidth ceiling and efficiency factor | Yes, 3 billion parameters at 4 bits are about 1.5 GB plus overhead, cache and runtime |
| Convert FP8 weights to a supported format and measure time and memory | Storage format is not compute format | Small version: only emulation, real FP8 speed needs Ada or newer |
| Lower the power limit or lock clocks in steps and plot performance per watt | Power as a knob | Small version: many laptop GPUs refuse a power limit change, clock locking usually works, to verify |
| Heat soak for 30 minutes, record throttle reasons | Sustained against burst | Yes |
| Stride and pointer-chase test to find cache sizes | Memory hierarchy | Yes |
| Read a server topology and find the wrong placement | NUMA, PCIe switches, network cards | Small version: use published `topo -m` outputs; real runs need a rented multi-GPU server |
| NVLink bandwidth between two GPUs | Scale-up links | No, needs two linked data centre GPUs, rented by the hour |
| Create MIG slices and test the isolation | Hardware partitioning | No, needs A30, A100, H100, B200, RTX PRO 6000 Blackwell or similar. On AWS the single-H100 `p5.4xlarge` is a candidate |
| Fill an EC2 table: bandwidth, memory, formats, links for ten instance types, then pick one for three workloads | Reading cloud hardware | Yes, needs no GPU |
| Acceptance check of a rented GPU instance: topology, link width, clocks, bandwidth, compared with the datasheet | Trust but measure | No, needs any rented GPU instance |
| Run one small model on Trainium and on a GPU, compare speed, compile time and effort | Different accelerator model | No, needs a small Trn2 instance (`trn2.3xlarge`, one chip) |
| Inject or inspect ECC errors and row remapping | Memory reliability | No, needs a data centre card, error injection may be restricted |
| Compare one job on a GPU and on a small TPU slice | Different execution model | No, needs a rented TPU |
| Datasheet duel: normalise three accelerators to one format and rank them for three workloads | Critical reading | Yes, needs no GPU |
| Write a purchase proposal with a power and cost budget | Choosing | Yes, needs no GPU |

## Suggested format

Illustrated explanation with one diagram per chapter, a short measured lab wherever a number can be measured on a small card, and a permanent reference table of chips that is updated in one place. Reason: hardware is understood by pictures and by checking claims, and specifications age quickly, so they should not be spread through the text. Sections J and K work better as case studies.

## What moves fast

Checked on 2026-12-31:

- **NVIDIA Rubin has shipped.** NVIDIA's quarter ended 2026-10-25 included about 20 billion dollars from Vera Rubin, reported as its first quarter of production shipments. NVIDIA lists 288 GB HBM4, 22 TB/s and 3.6 TB/s NVLink 6 per GPU, 72 GPUs per rack. The rack was called NVL144 in older material. NVIDIA power figures not found, press figures up to 2,300 W are unconfirmed.
- **Rubin Ultra and the Kyber rack are not shipped.** Planned for the second half of 2027; a July 2026 analyst report said Kyber slips to 2028, NVIDIA said the roadmap is intact. Feynman is planned for 2028.
- **Rubin CPX was taken off the 2026 roadmap** at GTC 2026 in favour of the Groq-based LPX rack for decode. Good case study for the roadmap chapter.
- **AMD MI455X has shipped.** AMD reported volume shipments in the third quarter of 2026 and first Helios racks at large customers; systems from server makers were expected to follow in the fourth quarter (not confirmed here). AMD lists 432 GB HBM4 and 23.3 TB/s; older articles say 19.6 TB/s. The architecture is called CDNA 5.
- **TPU:** Ironwood is generally available (release notes: 2026-03-31). The eighth generation (8t for training, 8i for inference) was announced in April 2026. Google's product page gave conflicting signals about 8t on the same day, and the TPU release notes do not mention 8t or 8i, so general availability is to verify. The page also names 8tx and 8i Max as coming.
- **AWS instances:** the EC2 specification page lists G7 (RTX PRO 4500), G7e (RTX PRO 6000), P6-B200, P6-B300, P6e-GB200, P7-Rubin, P7-VeraRubin, Trn2, Trn3 and still Inf1 and Inf2. P7 became generally available on 2026-12-01 in few regions. P6e-GB300 has been available since December 2025 through AWS sales.
- **Trainium and Inferentia:** Trn3 UltraServers have been available since December 2025: 144 GB HBM3e and 4.9 TB/s per chip, up to 144 chips. From Neuron 2.29 the NxD Inference library no longer supports Trn1 and Inf2, so treat Inferentia as an older option. No end date for Inf2 instances was found.
- **Others:** an SRAM-based Trainium3SR was announced by AWS on 2026-12-01; Trainium4 is reported for 2027. Microsoft Maia 200 is deployed. Intel Crescent Island was planned to sample in the second half of 2026, start of sampling to verify.
- **Formats:** revision 1.1 documents exist for the open FP8 and microscaling (MX) specifications. Check what changed.
- **MIG list:** the supported GPU page showed no Rubin entry. Check again.
- **Supply:** advanced packaging and HBM remained tight in 2026 reports. Numbers differ by source, so quote ranges and dates.
- **Fifth edition** of the textbook by Hwu, Kirk and El Hajj was listed for 2026.

## Boundaries

- Drivers, CUDA, containers, profilers and error messages: the subseries [[04 - The GPU Software Stack]]. Here only the hardware they expose.
- How to choose quantisation for quality, batching and serving engines: Inference Engineering. Here only which formats are fast.
- MIG, time slicing and MPS configured in a cluster: GPUs on Kubernetes and [[08 - Devices, GPUs and Dynamic Resource Allocation]].
- InfiniBand, Ethernet fabrics, RDMA and collectives between servers: Networks for AI, with [[42 - Datacenter Networks]] and [[43 - Datacenter Transports]]. Here scale-up links stop at the edge of the rack.
- GPUDirect Storage in use, file systems: Storage and Data for AI.
- Error rates in a fleet, telemetry and repair processes: Reliability and Observability. Here only what an error physically is.
- Capacity Blocks, reservations, spot, prices: Data Centres, Capacity and Cost. EFA (the AWS network interface for clusters): Networks for AI. EKS node groups: GPUs on Kubernetes. Neuron SDK: The GPU Software Stack.
- Rack power, liquid cooling plants, site design, cost models and depreciation: Data Centres, Capacity and Cost. Here one server only.
- General NUMA and CPU pinning in Kubernetes: [[07 - Node Resource Managers - CPU, Memory and Topology]].

## Sources to start from

- NVIDIA, Ampere GA102 architecture whitepaper (the family of the practice card): https://images.nvidia.com/aem-dam/en-zz/Solutions/geforce/ampere/pdf/NVIDIA-ampere-GA102-GPU-Architecture-Whitepaper-V1.pdf
- NVIDIA, A100 and Ampere data centre whitepaper: https://images.nvidia.com/aem-dam/en-zz/Solutions/data-center/nvidia-ampere-architecture-whitepaper.pdf
- NVIDIA, Vera Rubin NVL72 product page: https://www.nvidia.com/en-us/data-center/vera-rubin-nvl72
- NVIDIA, NVLink and NVLink Switch: https://www.nvidia.com/en-us/data-center/nvlink/
- NVIDIA, MIG user guide, supported GPUs: https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html
- NVIDIA, Transformer Engine format and hardware support matrix: https://nvidia.github.io/TransformerEngine/support_matrix.html
- AMD, Instinct MI455X product page: https://www.amd.com/en/products/accelerators/instinct/mi400/mi455x.html
- AMD, Helios rack: https://www.amd.com/en/products/rackscale-solutions/helios.html
- Google, TPU 8t and TPU 8i technical deep dive: https://cloud.google.com/blog/products/compute/tpu-8t-and-tpu-8i-technical-deep-dive?hl=en
- AWS, EC2 accelerated computing specifications: https://docs.aws.amazon.com/ec2/latest/instancetypes/ac.html
- AWS, Trn3 UltraServers announcement: https://aws.amazon.com/about-aws/whats-new/2025/12/amazon-ec2-trn3-ultraservers
- Paper, In-Datacenter Performance Analysis of a Tensor Processing Unit: https://arxiv.org/abs/1704.04760
- Paper, TPU v4: An Optically Reconfigurable Supercomputer for Machine Learning with Hardware Support for Embeddings: https://arxiv.org/abs/2304.01433
- Paper, Dissecting the NVIDIA Volta GPU Architecture via Microbenchmarking: https://arxiv.org/abs/1804.06826
- Book, How to Scale Your Model, chapter on GPUs: https://jax-ml.github.io/scaling-book/gpus/
- Book, Programming Massively Parallel Processors, 5th edition (Hwu, Kirk, El Hajj): https://shop.elsevier.com/books/programming-massively-parallel-processors/hwu/978-0-443-43900-1
- Open Compute Project, 8-bit floating point specification, revision 1.1: https://www.opencompute.org/documents/ocp-8-bit-floating-point-specification-ofp8-revision-1-1-final-pdf/
