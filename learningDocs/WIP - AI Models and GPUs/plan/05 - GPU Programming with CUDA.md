#ai-infra

# Plan: GPU Programming with CUDA

> [!abstract] In one paragraph
> This subseries is a coding course for the GPU: kernels, memory, streams, profiling and several GPUs, ending with a small inference engine that runs on the card. It follows the software stack, because a working driver and toolkit are needed. It is a branch of its own: nothing in Inference Engineering or GPUs on Kubernetes depends on it, so it can be done later or in parallel. It is the way into performance engineering.

## After this you can

- Write, test and profile CUDA kernels, and explain why one version is faster than another.
- Use streams, events and pinned memory so that copies and computation overlap.
- Build a program with a Rust host side and C++ kernels, and call the same kernels from Python.
- Say for a given job whether Rust, C++, Python or Go is the right tool, with reasons.
- Follow the attention kernel of an open inference engine and review a small change to it.
- Split a computation over two GPUs and measure what the communication costs.

## What you need first

- [[03 - GPU and Accelerator Hardware]] and [[04 - The GPU Software Stack]] (core chapters), and the attention and KV cache parts of [[02 - How AI Models Work]].
- Assumes solid Python, basic Rust and the will to read C++. The C++ that is needed is taught here.

## Which language for what

| Job | Language | Reason |
|---|---|---|
| Host programs, engines, tools, servers | Rust | Safe ownership of memory and threads, one toolchain |
| GPU kernels | C++ first, Rust as a second version | The programming guide, the tuned kernel libraries (CUTLASS, CCCL) and the kernels of the open engines are C++. NVIDIA's Rust tools for kernels were not called production-ready when this was checked |
| Extensions of PyTorch or of an engine | C++ | Their extension interfaces are C++ |
| Experiments and glue | Python | The whole field works in it |
| Kubernetes controllers and node agents | Go | The libraries of that world are Go |

This is checked again when the chapters are written, because the Rust side moves quickly.

## Topics

### A. Start

Purpose: a working project before any theory.

1. **A project in two languages** (core). Cargo project with a C++ kernel compiled by `nvcc`, a Rust host program that loads and starts it, error checks, a test, a first measurement.
2. **The C++ you need, and the build** (core). Refresher on ownership and RAII (cleanup tied to object lifetime), templates, lambdas, move; `nvcc` and Clang as CUDA compilers, separate compilation, `sm_` targets, CMake, warnings, project layout with tests.

### B. Kernels

Purpose: write and read kernels, from the first one to the fast one.

3. **First kernels, line by line** (core). Vector addition, launch, index calculation, copies, error checking, launch configuration, host and device functions, image filter as a second example.
4. **The programming model in full** (core). Grid, block, warp and thread, block size choices, barriers, warp-level functions, cooperative groups, forward progress, divergence, dynamic input sizes.
5. **Memory in code** (core). Global, shared, local, constant and register space, access order and coalescing, structure of arrays, pinned and unified memory, stream-ordered allocation, spills, alignment.
6. **Atomics, ordering and races** (deep). Atomic operations and their scope, the CUDA memory model, fences, locks and why to avoid them, finding a race with Compute Sanitizer.
7. **Making matrix multiplication fast** (core). Naive, reordered, tiled in shared memory, unrolled; occupancy; comparison with cuBLAS and the humbling factor between them.
8. **Parallel patterns and CCCL** (core). Map, reduce, scan, histogram, compaction, sort, stencil; Thrust, CUB and libcu++ (together CCCL, NVIDIA's core C++ libraries), when to write your own and when never.
9. **Tensor cores and low precision from code** (deep). CUTLASS and CuTe, mixed precision, INT8 and INT4 products, block scales, batched operations, tile-based programming (CUDA Tile), checking numerical error.

### C. Whole programs

Purpose: keep the card busy, find mistakes, and use more than one card.

10. **Streams, events and graphs in code** (core). Overlapping copy and compute, a double-buffer pipeline, events for timing and order, CUDA graphs, callbacks, a small asynchronous server loop.
11. **Testing and debugging kernels** (core). Return codes, assertions on the device, `cuda-gdb`, core dumps, Compute Sanitizer, comparison with a CPU reference, tolerances, GPU tests in CI.
12. **Profiling and reading a kernel** (core). Nsight Compute section by section, stall reasons, memory tables, roofline view, source with PTX and machine code beside it, recognising a tensor core instruction, a spill or a hidden conversion, a loop of measure, change, measure.
13. **Several GPUs** (core). Device selection, one process per GPU or one for all, peer access, halo exchange, NCCL all-reduce from C++, CUDA-aware MPI, NVSHMEM (shared memory style communication between GPUs), scaling loss and overlap of communication with compute.
14. **Reading kernels written by others** (deep). A route through an open inference engine: find the launch, the data layout, the attention kernel, the quantised matrix product; how to review a kernel change; how to send a useful bug report or small fix.

### D. Rust, Python and Go around the kernels

Purpose: use the right language for the job, and know which bindings really exist.

15. **Rust as the host language** (core). Loading a compiled C++ kernel from Rust, driver API bindings (`cudarc`) and `cust`, building both languages in one Cargo project, ownership of device memory and streams, errors as results, where `unsafe` is needed and how to keep it small, asynchronous work.
16. **Kernels in Rust** (core). NVIDIA's CUDA Rust with `cuda-oxide` (thread style) and `cutile-rs` (tile style), the community Rust-CUDA project, what each supports and lacks, the same kernel in Rust and in C++ compared in speed, tools and effort, where the AI field uses Rust today.
17. **Python to CUDA** (core). CUDA Python (`cuda.core`, `cuda.bindings`), CuPy, Numba kernels, zero-copy exchange with DLPack, runtime compilation, nvmath-python, wrapping C++ with pybind11 or nanobind, a PyTorch custom operator, global interpreter lock and streams.
18. **Go and the GPU** (core). NVIDIA's `go-nvml` and `go-dcgm` for management and monitoring, the language of the Kubernetes side of the stack; no official compute binding from NVIDIA was found, so compute goes through a C wrapper with cgo; the danger of contexts bound to operating system threads, cgo cost, error handling, building images with driver libraries loaded at runtime.

### E. Projects

Purpose: put everything into one program that can be shown.

19. **Project: one attention step** (deep). Quantised matrix product, softmax and cache update as C++ kernels, started from Rust and from Python, tested against a framework, profiled and documented.
20. **Project: the tiny engine on the GPU** (deep). The tiny inference engine from [[02 - How AI Models Work]] is a Rust program on the CPU. Move its matrix products and its KV cache (stored attention results of earlier tokens) to the GPU, layer by layer, and compare the output with the CPU version after each step. The program stays in Rust, the kernels are C++.
21. **Project: one kernel in both languages** (optional). Rewrite one kernel of the engine in Rust for the GPU, and write down what was gained and lost.

> [!tip] Sensible stopping points
> - **After sections A and B, (core):** you can write kernels and understand talks and articles about them.
> - **After all (core) chapters:** you can profile and repair kernels and build GPU tools in Rust.
> - The projects are the proof for the performance branch.

## Practice

The practice card has 4 GB, the Ampere generation and a compute capability of 8.6 (expected, to verify). Fast FP8 needs 8.9 or newer.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Vector addition and naive matrix multiplication, then the library version | Execution model | Yes, three 4096 x 4096 FP32 matrices are 201 MB |
| Tiled version, measure occupancy and memory access in Nsight Compute | Shared memory, profiling a kernel | Yes |
| Scan, histogram and sort by hand, then with CUB, compare | Parallel patterns | Yes, 100 million 4-byte keys are 400 MB plus the same for output |
| Double-buffer pipeline that overlaps copies and compute, seen in Nsight Systems | Streams | Yes |
| INT8 matrix product with tensor cores through CUTLASS or CuTe | Low precision kernels | Yes, INT8 only. FP8 needs Ada or newer |
| Plant a race and an out-of-bounds write, find both | Sanitizer, debugger | Yes |
| Halo exchange and all-reduce on two GPUs | Multi-GPU code | No, needs two GPUs. Without peer links a G-family instance with four GPUs teaches the code, an NVLink server is needed for real numbers |
| Attention step as C++ kernels, started from Rust and from PyTorch, checked against PyTorch | Whole path | Yes, one layer with 2048 tokens; a full 2048 x 2048 FP16 score matrix for 16 heads is 134 MB |
| GPU version of the tiny inference engine, checked against its CPU version | A complete engine, memory planning, where time goes | Yes with a small model: 0.5 billion parameters are 1 GB in BF16 and 0.5 GB in INT8, plus cache |
| The same kernel from Python with CuPy, Numba and `cuda.core` | Bindings | Yes |
| Rust program, then a Go program, that starts a C++ kernel through a C interface | Foreign functions, thread-bound contexts | Yes |
| Small kernel with `cuda-oxide` or `cutile-rs` | Rust on the GPU | Yes, both ask for compute capability 8.0 or newer; alpha software |
| Port the small kernel to HIP and run it on AMD | Portability | No, needs a ROCm-supported AMD GPU. The source translation itself needs no GPU |

## Suggested format

A coding course: each chapter has one program, a prediction, a measurement and a short problem set with solutions. The projects have milestones and tests. Reason: kernels are learned by writing slow ones and making them fast.

## What moves fast

Checked on 2026-12-31:

- **CUDA Python:** `cuda.core` 1.0.0 (2026-05-11) is the first stable release, part of CUDA Python 1.0.
- **CUDA Rust:** announced by NVIDIA on 2026-09-08. `cuda-oxide` is early alpha, `cutile-rs` is further along, neither is called production-ready. The state of the community projects in late 2026 is to verify.
- **Rust bindings:** the present state of `cudarc`, `cust` and the community Rust-CUDA project is to verify before the first chapter.

## Boundaries

- How the hardware works: [[03 - GPU and Accelerator Hardware]]. Drivers, versions, containers and error messages: [[04 - The GPU Software Stack]].
- Which kernels an engine needs and how it uses them: [[06 - Inference Engineering]].
- Communication between many servers: [[09 - Networks for AI]]. Distributed training: [[11 - Training and Fine-Tuning]].
- The maths of attention and quantisation: [[18 - Maths 2 - Reading Research Papers]].

## Sources to start from

- NVIDIA, CUDA Programming Guide: https://docs.nvidia.com/cuda/cuda-programming-guide/
- NVIDIA, CUDA Python, `cuda.core` release notes: https://nvidia.github.io/cuda-python/cuda-core/1.0.1/release/1.0.0-notes.html
- NVIDIA, Introducing CUDA Rust: https://developer.nvidia.com/blog/introducing-cuda-rust-two-tracks-for-writing-gpu-kernels/
- NVIDIA, go-nvml: https://github.com/NVIDIA/go-nvml and go-dcgm: https://github.com/NVIDIA/go-dcgm
- Book, Programming Massively Parallel Processors, 5th edition (Hwu, Kirk, El Hajj): https://shop.elsevier.com/books/programming-massively-parallel-processors/hwu/978-0-443-43900-1
