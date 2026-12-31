#ai-infra

# Plan: The GPU Software Stack

> [!abstract] In one paragraph
> Between a Python line and a busy GPU there are about ten layers: framework, compiler, libraries, runtime, driver library, kernel module, firmware, and a container boundary in the middle. Each has its own version and its own way to fail. This subseries takes the stack apart from the bottom up, with one goal: when something does not start, is slow, or runs out of memory, you know which layer to look at and with which tool. It comes after the hardware, because the software mostly exposes hardware ideas (streams, warps, memory levels), and before inference and Kubernetes, because both assume a node where the driver works, the image is right and the metrics are understood.

## After this you can

- Draw the full stack for one running process and name the version of every layer from the command line.
- Decide from the compatibility rules whether an image will run on a host, before you start it.
- Explain exactly how a GPU enters a container, with and without CDI, and repair it when it does not.
- Build a GPU image that is reproducible, as small as reasonable, and pinned at every layer.
- Plan and roll back a driver upgrade on a group of hosts.
- Explain why "100% GPU utilisation" can mean an almost idle GPU, and choose better metrics.
- Take a profile, find the main bottleneck, and tell a real out-of-memory problem from fragmentation, a leak or another process.

## What you need first

- The subseries [[03 - GPU and Accelerator Hardware]] and How AI Models Work.
- [[02 - Containers from First Principles]] and [[04 - Container Runtimes - CRI, containerd and runc]].
- [[09 - Image and Supply Chain Security]] for signing, scanning and base image policy.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. The map

Purpose: see the whole stack once before going into any layer.

1. **One request through every layer** (core). From a PyTorch call to library, CUDA runtime, driver library, `ioctl`, kernel module, firmware and card, and back; which parts live on the host and which in the image; open and closed parts; the same map for AMD.
2. **Finding out what is installed** (core). `nvidia-smi` and what its "CUDA Version" field really says, `/proc/driver/nvidia`, `nvcc`, `ldd`, `ldconfig`, `torch.version.cuda`, package manager against pip against conda copies, several toolkits on one host, a repeatable inventory script.

### B. Driver and firmware

Purpose: own the layer that only the platform team can change.

3. **The kernel driver** (core). `nvidia`, `nvidia-uvm`, `nvidia-modeset`, `nvidia-drm`, `nvidia-peermem` modules, device files under `/dev`, major and minor numbers, module options, nouveau and Nova (the drivers inside the Linux kernel) and blacklisting, persistence daemon, compute without a display.
4. **Open and proprietary kernel modules** (core). Which generations need which, what is open and what stays closed in user space, the role of the GPU System Processor and its firmware, matching versions, how to switch.
5. **Installing a driver properly** (core). Distribution packages, vendor repository, run file, DKMS (rebuilding a module for each kernel) against precompiled modules, kernel headers, Secure Boot and module signing, initramfs, immutable operating systems, driver containers, laptop graphics switching.
6. **Firmware around the GPU** (deep). VBIOS, InfoROM, baseboard and NVSwitch firmware, fabric manager version match, update tools, order of updates, risk and rollback, inventory.
7. **Driver branches and their life** (core). New feature, production and long-term branches, support length, security bulletins, how to choose a branch for a fleet, reading release notes, known-issue lists.

### C. CUDA: runtime, versions and rules

Purpose: end version confusion for good.

8. **What CUDA is made of** (core). Toolkit, compiler `nvcc`, runtime library, driver library `libcuda`, headers, intermediate PTX code and final machine code, fat binaries, compute capability and `sm_` targets, just-in-time compilation and its cache.
9. **The compatibility rules** (core). Backward compatibility, minor version compatibility and its limits (PTX, new features), forward compatibility packages and who may use them, new cards needing new toolkits, dropped generations, a decision table for image and host.
10. **Contexts, streams and events** (core). Context cost in memory and time, asynchronous launch, streams as ordered queues, events, synchronisation points, graphs, callbacks, why timing without synchronising is wrong, the default stream.
11. **Memory management** (core). `cudaMalloc`, pooled allocation, pinned host memory, unified memory and page migration, oversubscription, virtual memory API, sharing between processes, peer access, reserved memory that never shows up in your tensor count.
12. **Several processes on one GPU** (core). Default time slicing, compute modes, exclusive process, MPS (multi-process service) architecture, limits and failure sharing, environment variables such as `CUDA_VISIBLE_DEVICES`, device ordering, UUIDs.

### D. The libraries

Purpose: know who really does the work, because errors carry their names.

13. **Maths libraries** (core). cuBLAS, cuDNN, cuBLASLt, cuFFT, cuSPARSE, CUTLASS and CuTe, how frameworks choose between them, autotuning at first run, determinism settings, workspace memory, their sizes in an image.
14. **Communication libraries, first contact** (core). NCCL (NVIDIA's library for exchanging data between GPUs), its place in the stack, version matching across nodes, log settings, UCX and NIXL named; details left to the networking subseries.
15. **Inference and data libraries** (deep). TensorRT and TensorRT-LLM, ONNX Runtime providers, DALI and video decode, RAPIDS, nvCOMP; what each brings into an image.

### E. ROCm and portable alternatives

Purpose: be able to run and judge a stack that is not CUDA.

16. **The ROCm stack** (core). `amdgpu` kernel driver, KFD, HSA runtime, HIP, compiler, ROCm libraries against CUDA names, `amd-smi`, supported cards, version scheme and release streams, user-space and driver version rules.
17. **Porting from CUDA** (deep). HIP source translation, what breaks (inline machine code, warp size, library gaps), PyTorch on ROCm keeping the `cuda` device name, testing for equal results.
18. **Portable layers** (deep). SYCL and oneAPI, OpenCL, Vulkan compute, Metal, WebGPU, Triton language, Mojo, OpenXLA; what "portable" covers (source, binary, performance).
19. **AWS Neuron, the Trainium and Inferentia path** (core). Driver, runtime, compiler, native PyTorch support and JAX, NKI (Neuron Kernel Interface, for writing kernels), vLLM on Neuron, `neuron-ls`, `neuron-top` and `neuron-monitor`, container images, versions tied together, ahead-of-time compilation and its cache, supported chips per release, porting checklist.
20. **The TPU software path** (deep). `libtpu`, JAX and XLA, PyTorch on TPU (TorchTPU replacing PyTorch/XLA), compile time, static shapes, what an operator monitors instead of `nvidia-smi`.

### F. Frameworks and compilers for operators

Purpose: read a framework as someone who runs it, not as a researcher.

21. **PyTorch from below** (core). Tensors, storage, dispatcher, eager execution, autograd in one page, wheel variants and their CUDA builds, `torch.backends`, attention kernels, deterministic mode, environment variables that matter, data loader workers and shared memory.
22. **The PyTorch memory allocator** (core). Allocated, reserved and used, blocks and segments, fragmentation, expandable segments, `empty_cache`, memory snapshots and their viewer, inference mode, comparison with JAX preallocation.
23. **torch.compile** (core). Graph capture, graph breaks, code generation, recompilation, dynamic shapes, warm-up time, cache on disk, effect on autoscaling and rollout, CUDA graphs and their memory cost.
24. **JAX and XLA** (deep). Tracing, `jit`, static shapes, sharding in one page, preallocation, compilation cache, versions and plugins.
25. **Kernel languages and exchange formats** (deep). Triton, `torch.export`, ONNX, custom operators and binary extensions, ABI (binary compatibility) breaks when PyTorch changes, building from source.

### G. Containers with GPUs

Purpose: make the container boundary boring.

26. **How a GPU enters a container** (core). Device files, driver libraries mounted from the host, why the driver is never in the image, the old hook, runtime wrapper, capabilities such as `compute` and `utility`, `NVIDIA_VISIBLE_DEVICES`, cgroup device rules.
27. **NVIDIA Container Toolkit in practice** (core). Parts, configuration for containerd, CRI-O, Docker and Podman, modes, just-in-time CDI, rootless use, user namespaces, SELinux, logs, a debugging order.
28. **CDI, the Container Device Interface** (core). A vendor-neutral JSON or YAML file that describes devices, mounts and hooks; naming, where files live, generation and refresh after a driver update, schema versions, AMD's use of the same standard, link to Kubernetes devices.
29. **Security of the GPU container path** (core). Privileged hooks, past escapes in the toolkit, volume-mount and environment selection of devices, driver attack surface, what isolation a shared GPU gives, patch policy.
30. **Building images** (core). Base image choices (NVIDIA, framework, plain distribution with wheels), one CUDA copy instead of three, multi-stage builds, runtime against development packages, cache mounts, layer order, compression, architecture variants (x86 and Arm), licence terms for redistribution.
31. **Reproducible images** (core). Pinning by digest, lock files with hashes, private wheel mirror, CUDA index URLs, build information, bill of materials, rebuild test, a small GPU smoke test in CI and what can be tested without a GPU.
32. **Ready-made images and machine images on AWS** (core). Deep Learning AMIs, EKS accelerated AMIs for Amazon Linux and Bottlerocket, Deep Learning Containers; what they pin, who updates the driver, building your own with Packer or an image pipeline, comparison with Google Cloud images.
33. **Large images and slow starts** (deep). Where the gigabytes are, pull time arithmetic, lazy pulling, pre-pulling, sharing layers, weights outside the image, first-run compile caches.

### H. Life of a GPU host

Purpose: change drivers without fear.

34. **Driver lifecycle on hosts** (core). Version policy, matrix of card, driver, toolkit and framework, canary host, drain, unload, upgrade, reboot or not, processes that block unloading, kernel update coupling, unattended upgrades, "Driver/library version mismatch", CDI refresh, rollback, records.
35. **Resetting, recovering and checking a GPU** (core). `nvidia-smi` reset and its limits, function-level reset, stuck processes, zombie contexts, fallen off the bus, diagnostics levels, health check script for a node.

### I. Measuring

Purpose: replace the most misunderstood metric in the field with useful ones.

36. **What "GPU utilisation" really measures** (core). The definition in NVML (NVIDIA's management library): share of time in which at least one kernel was running; a one-thread kernel giving 100%; memory utilisation as time, not as amount; sampling windows; averages that hide gaps.
37. **Better metrics** (core). SM activity, SM occupancy, tensor activity, memory activity, link traffic, clocks, throttle reasons, power as an honest signal, DCGM (Data Center GPU Manager) and its profiling fields, GPM (sampling metrics for Hopper and newer), limits on consumer cards, a small decision table from metric to cause.
38. **Profiling in layers** (core). Timers with synchronisation, PyTorch profiler and trace view, Nsight Systems for the timeline, Nsight Compute for one kernel, range markers, overhead, permissions in containers, conflict between profilers and DCGM.
39. **Reading a profile** (core). Gaps on the GPU row, CPU-bound launch, data loading, small kernels, copies, synchronisation, compile time, idle at startup; five annotated example traces.
40. **Benchmarking honestly** (deep). Warm-up, steady state, clocks, repeats, variance, fixed inputs, comparing versions, a regression test for an upgrade.

### J. When it breaks

Purpose: a method and a catalogue.

41. **Out of memory** (core). Reading the message field by field, weights, cache, activations, workspace, contexts, fragmentation, leaks, another process, host out-of-memory against GPU out-of-memory, a fixed order of remedies.
42. **CUDA errors and their meaning** (core). No device found, initialisation error, no kernel image for this device, illegal memory access, device-side assert, unspecified launch failure, system not yet initialised, library not found, forked process error, why the reported line is often wrong and how to make launches synchronous.
43. **Xid messages** (core). What an Xid (a numbered driver message in the kernel log) is, application against driver against hardware causes, the common numbers, first actions, what to collect before reboot, the vendor bug report script.
44. **A debugging method for the whole stack** (core). Bottom-up check in ten steps, one variable at a time, minimal reproduction, host against container, known-good image, writing the incident note; three worked cases.

> [!tip] Sensible stopping points
> - **After the (core) chapters:** you can own GPU hosts, images and first-line debugging. This is enough to continue with Inference Engineering and GPUs on Kubernetes.
> - The (deep) chapters are for the day you need them. Each chapter stands on its own.
> - [[05 - GPU Programming with CUDA]] follows for everybody who wants to write kernels. Nothing in the next two subseries depends on it.

## Practice

The practice card is a GeForce RTX 2050 laptop GPU with 4 GB: Ampere generation, compute capability 8.6 expected (confirm with `nvidia-smi --query-gpu=compute_cap --format=csv`), a 64-bit memory bus with 112 GB/s. Its generation is supported by CUDA 13. Memory plan: a CUDA context and libraries often take several hundred MB per process (measure it, it is an exercise), and a desktop session takes more, so plan with about 3 to 3.5 GB.

What cannot be done on it:

| Not possible | Why | What you need instead |
|---|---|---|
| MIG | No GeForce card is in NVIDIA's supported list | A30, A100, H100, B200, RTX PRO 6000 Blackwell or similar |
| Fast FP8 or NVFP4 kernels | FP8 needs compute capability 8.9 or newer, NVFP4 needs Blackwell | An Ada card for FP8, a Blackwell card for NVFP4 |
| DCGM profiling fields (SM activity, tensor activity, occupancy) | NVIDIA documents them for data centre products only | A data centre card. On this card use Nsight Systems and Nsight Compute, which support the GA10x chips |
| DCGM diagnostics above level 1, policy notification | Limited to data centre cards in NVIDIA's feature table | A data centre card |
| GPM metrics through NVML | Hopper or newer | H100 or newer |
| NVLink, NVSwitch, fabric manager | The card has no NVLink | An eight-GPU server, rented |
| GPUDirect RDMA | Offered on data centre and professional cards | Such a card and a suitable network card |
| ECC counters, row remapping | No ECC expected on this card, to verify | A data centre card |
| Forward compatibility packages | NVIDIA lists data centre GPUs, selected server-ready RTX cards and Jetson boards | A data centre card |

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Inventory script that prints all layer versions on host and in container | The map, version origins | Yes |
| Install a driver from packages, switch between open and proprietary modules, roll back | Driver ownership | Yes, the generation supports both |
| Break the stack on purpose: wrong toolkit, missing library, mismatched user space, then repair | Error messages by layer | Yes |
| Run images with older and newer CUDA than the driver, predict each result first | Compatibility rules | Yes |
| Go exporter with `go-nvml` that shows memory, clocks, power and throttle reasons | Tools in Go | Yes, some fields may be unsupported on this card |
| Compile and serve a small model with Neuron | A stack without CUDA | No, needs a Trainium instance |
| Time an operation with and without synchronising | Asynchronous launch | Yes |
| Kernel with one thread that shows 100% utilisation | What the metric measures | Yes, a few MB |
| Trace a small model with the PyTorch profiler and Nsight Systems, find the gaps | Reading a profile | Yes, 0.5 billion parameters in BF16 are 1 GB |
| Provoke out of memory in four ways: size, fragmentation, leak, second process | Diagnosis | Yes, small memory makes this easy |
| Record and read a memory snapshot | Allocator behaviour | Yes |
| Compare eager and compiled mode: warm-up, speed, memory | torch.compile, start time | Yes, small model |
| Two processes with time slicing, then with MPS | Sharing | Yes, each must stay near 1.2 GB plus context |
| Pass the GPU with the old mode and with CDI, read the generated file, remove one mount and observe | Container path | Yes |
| Build one inference image three ways and compare size, pull time and content | Image building | Yes, mostly disk: plan tens of GB |
| CI smoke test: import, small matrix multiplication, version check | Reproducibility | Yes |
| Write and rehearse a driver upgrade plan with rollback for a Kubernetes node | Lifecycle | Yes, without other GPU nodes the service is down during the test |
| DCGM exporter: list which fields the card returns and which are missing | Limits of telemetry | Small version: basic fields only |
| Run a small JAX program on TPU | A different stack | No, needs a TPU. JAX itself runs on the 4 GB card with preallocation limited |
| Upgrade with fabric manager and eight GPUs | Data centre host lifecycle | No, needs a rented eight-GPU server with host access, many offers give only a container |

## Suggested format

Labs first: each chapter starts from a command or a failure, then explains the layer behind it. The last section is a reference catalogue with symptom, layer, check and repair. Reason: this knowledge is used under pressure at a terminal, and people remember stacks they have broken themselves. All commands and outputs should be produced on the real card and pinned to versions.

## What moves fast

Checked on 2026-12-31:

- **CUDA:** the current release notes are for 13.5 Update 1. Driver branches: 13.0 with R580, 13.2 with R595, 13.4 with R615, 13.5 with R620. Any 13.x application can run on R580 or newer through minor version compatibility, without the newest features.
- **Packaging change:** NVIDIA reports that since 13.4 the Linux toolkit no longer bundles the driver. Old install guides are wrong here.
- **Driver branches:** R580 long-term until June 2028, R595 production until March 2027, R620 long-term until September 2029 (NVIDIA page updated 2026-11-04). An older snapshot gave August 2028 for R580. R535 ended in June 2026.
- **Kernel modules:** Blackwell and newer work only with the open modules, generations before Turing only with the proprietary ones, those between with both.
- **Dropped cards:** the last PyTorch with CUDA 12 wheels is 2.14, so Maxwell, Pascal and Volta need older versions.
- **PyTorch:** 2.15 (2026-10-28) uses CUDA 13.2 by default, also offers CUDA 13.4 with experimental Rubin support, and requires Python 3.11 or newer. A rewritten NCCL backend is the default. The allocator setting is now `PYTORCH_ALLOC_CONF`; the older `PYTORCH_CUDA_ALLOC_CONF` stays as an alias.
- **NVIDIA Container Toolkit:** latest is 1.20.3. Since 1.18 the default is a CDI specification generated at start, the legacy mode is deprecated. 1.20.2 and 1.20.3 fixed cases where volume mounts could add extra GPUs.
- **ROCm:** 10.2.0 is dated 2026-11-18. The numbering went from 7.2 (production) and 7.9 to 7.14 to 10.0, so read AMD's notes before comparing versions.
- **AWS Neuron:** 2.32.0 (2026-08-17) was the newest release found. NKI became stable with 2.29. PyTorch support is moving to a native backend. NxD Inference dropped Trn1 and Inf2 in 2.29.
- **TPU:** TorchTPU was released as open source in October 2026 and PyTorch/XLA is deprecated.
- **Profilers:** Nsight Compute 2026.3 Update 1 was the newest found; Volta support is gone. Confirm GA10x support in the release used.
- **DCGM field names** changed in the current documentation (for example names ending in `_UTIL_RATIO`). Check dashboards and exporters against the version in use.

## Boundaries

- Writing, testing and tuning kernels, and calling them from Python, Rust or Go: [[05 - GPU Programming with CUDA]]. Here CUDA is only installed, matched and debugged.
- Warps, caches, formats and links as hardware: [[03 - GPU and Accelerator Hardware]]. Here they are used, not explained again.
- Serving engines, batching, quantisation methods and tuning for tokens per second: Inference Engineering.
- GPU Operator, device plugins, DRA (dynamic resource allocation), sharing in a cluster, node pools: GPUs on Kubernetes, [[08 - Devices, GPUs and Dynamic Resource Allocation]] and [[02 - Writing Device Plugins and DRA Drivers]]. This subseries stops at one host with a container runtime.
- NCCL algorithms and tuning, RDMA, GPUDirect over a network: Networks for AI and [[43 - Datacenter Transports]].
- Distributed training frameworks: Training and Fine-Tuning.
- Fleet dashboards, alerts, Xid handling at scale: Reliability and Observability. Here only one host and the meaning of each signal.
- General image security and runtimes: [[09 - Image and Supply Chain Security]] and [[04 - Container Runtimes - CRI, containerd and runc]].
- NRI and OCI hooks in general: [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]].

## Sources to start from

- NVIDIA, go-nvml: https://github.com/NVIDIA/go-nvml and go-dcgm: https://github.com/NVIDIA/go-dcgm
- AWS, Neuron releases: https://github.com/aws-neuron/aws-neuron-sdk/releases
- NVIDIA, CUDA Toolkit release notes: https://docs.nvidia.com/cuda/cuda-toolkit-release-notes/index.html
- NVIDIA, CUDA Compatibility: https://docs.nvidia.com/deploy/cuda-compatibility/latest/
- NVIDIA, supported drivers and CUDA versions: https://docs.nvidia.com/datacenter/tesla/drivers/supported-drivers-and-cuda-toolkit-versions.html
- NVIDIA, Driver Installation Guide: https://docs.nvidia.com/datacenter/tesla/driver-installation-guide/latest/
- NVIDIA, open GPU kernel modules, source: https://github.com/NVIDIA/open-gpu-kernel-modules
- NVIDIA, Container Toolkit release notes: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/release-notes.html
- Container Device Interface, specification: https://github.com/cncf-tags/container-device-interface
- NVIDIA, NVML definition of utilisation: https://docs.nvidia.com/deploy/nvml-api/latest/api/structnvmlUtilization__t.html
- NVIDIA, DCGM profiling metrics: https://docs.nvidia.com/datacenter/dcgm/latest/learn/modules/profiling.html
- NVIDIA, Multi-Process Service: https://docs.nvidia.com/deploy/mps/latest/index.html
- NVIDIA, Xid catalogue: https://docs.nvidia.com/deploy/xid-errors/latest/analyzing-xid-catalog.html
- PyTorch, CUDA semantics: https://docs.pytorch.org/docs/stable/notes/cuda.html and memory snapshots: https://docs.pytorch.org/docs/2.15/torch_cuda_memory.html
- AMD, ROCm compatibility matrix: https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html and AMD Container Toolkit: https://instinct.docs.amd.com/projects/container-toolkit/en/latest/
