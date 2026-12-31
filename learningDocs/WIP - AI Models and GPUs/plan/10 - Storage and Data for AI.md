#ai-infra

# Plan: Storage and Data for AI

> [!abstract] In one paragraph
> A GPU that waits for data costs as much as a GPU that computes. This subseries follows the bytes: model weights from a registry into GPU memory, training samples from a bucket into a batch, checkpoints from thousands of GPUs back to disk, and the KV cache (the stored attention state of a conversation) between memory levels. It gives the arithmetic to size each path, the systems that serve it, and the tests that prove it. It follows the networking subseries because nearly every fast path is a network path, and comes before training because checkpoints and data loading decide how much of a training cluster is really used.

## After this you can

- Draw the data path for a cold model start, a training step and a checkpoint, and name the slowest link with numbers.
- Calculate checkpoint size, needed write bandwidth and a sensible interval for a given model and failure rate.
- Cut the load time of a large model by measuring each stage, instead of guessing.
- Choose between object storage, a parallel file system, local NVMe and a cache, and defend the choice with access patterns and cost.
- Size and configure FSx for Lustre and S3 for a training cluster, and check the result with `fio` and a real loader.
- Design a KV cache tier and say from which hit rate and prompt length it pays.
- Roll out a 100 GB model to hundreds of nodes without overloading the registry or the network.
- Find the cause when GPUs are idle and "storage is slow" is the only report.

## What you need first

- The subseries Maths 1, How AI Models Work, [[04 - The GPU Software Stack]] and [[09 - Networks for AI]].
- [[03 - CSI and How Storage Drivers Work]], [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] and [[01 - Volumes and Ephemeral Storage]].
- [[08 - Object Storage, File Formats and Caching]] for object storage and columnar files.
- [[49 - Durable State - Write-Ahead Logs and Crash Recovery]] for what "written" really means.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. The paths and the arithmetic

Purpose: one picture and a few formulas for everything that follows.

1. **The data paths of AI systems** **(core)**: dataset to batch, weights to GPU memory, checkpoint out and in, KV cache down and up, logs and results; size, direction, frequency, block size, who waits.
2. **Performance words with exact meaning** **(core)**: throughput, operations per second, latency, queue depth, concurrency, Little's law (requests in flight equal rate times time), read-ahead, burst against sustained, per client against total.
3. **The Linux I/O path for large reads** **(core)**: page cache, buffered and direct I/O, `mmap`, `io_uring`, asynchronous I/O, NUMA, CPU copies, compression cost, how to see each stage.
4. **Balancing GPUs, network and storage** **(core)**: samples per second times sample size, bytes per token, needed bandwidth per GPU for text, images and video, a first sizing sheet, why text training reads little and writes a lot.

### B. Loading models fast

Purpose: shorten the most visible delay in inference: the cold start.

5. **Anatomy of a cold start** **(core)**: node, image pull, weight download, read from disk, copy to GPU, kernel compilation, warm-up; a time budget per stage; what is storage and what is not.
6. **Weight file formats** **(core)**: safetensors layout and why it is safe, pickle risk, GGUF, sharded files and index, tensor alignment, quantised weights, conversion at load, checksums.
7. **Loaders** **(core)**: plain safetensors, streaming with many parallel range reads, Run:ai Model Streamer, fastsafetensors, CoreWeave Tensorizer, engine-specific sharded states, tensor parallel ranks reading only their part; how to compare them fairly.
8. **Warm paths** **(deep)**: page cache and `/dev/shm`, pinned host memory, sleep modes, GPU to GPU copies from a running replica, process and GPU snapshots, hot spares; cost of each second saved.

### C. Distributing models to many nodes

Purpose: treat weights as a supply chain at scale.

9. **Where weights live** **(core)**: public hubs, private registries, buckets, content-addressed chunks (Xet), versions and immutability, access tokens, licences, mirrors for closed networks.
10. **Models as OCI artifacts** **(core)**: OCI is the container image standard; images with weights, image volumes in Kubernetes, ModelPack specification, layer size and compression choices, garbage collection on the node, signing.
11. **Fan-out to hundreds of nodes** **(core)**: arithmetic of N nodes times size, registry limits, peer-to-peer with Dragonfly, lazy pulling, pre-pull jobs, local caches, multi-attach read-only disks, staged rollout, thundering herd.
12. **Weights on EKS in practice** **(core)**: Mountpoint for S3, S3 Files, FSx for Lustre, EFS, instance store, EBS snapshots with fast restore, image caches; decision table by size, node count and change rate; equivalents on Google Cloud and Azure.

### D. Datasets and loaders

Purpose: keep batches ready without wasting CPUs.

13. **Dataset formats** **(core)**: many small files and why they hurt, tar shards (WebDataset), Parquet, Arrow, JSON lines, token binaries with index, Mosaic streaming shards, Lance, video and image containers; random access against sequential reading.
14. **From raw text to tokens** **(core)**: collection, filtering, deduplication, tokenisation, packing, shuffling, mixing with weights, data versioning and lineage, personal data and licences; batch engines (Spark, Ray Data, others) as platform workloads.
15. **PyTorch data loading** **(core)**: dataset and sampler, worker processes, prefetch, pinned memory, collate, shared memory limits in containers, memory growth in workers, fork problems, seeds.
16. **Loading for many ranks** **(core)**: shard assignment, global shuffle against buffer shuffle, equal steps per rank, deterministic resume after failure and after changing the number of ranks, node-local caching.
17. **Preprocessing on GPU and elsewhere** **(deep)**: DALI, hardware decoders, separate CPU pools for preprocessing, tf.data service and Ray Data as patterns, multimodal data costs.

### E. Checkpoints

Purpose: the largest writes in the system, with a deadline.

18. **What is in a checkpoint** **(core)**: weights, optimiser state, step, random state, data position, scheduler; bytes per parameter for common setups; full, sharded and consolidated; inference export.
19. **Checkpoint arithmetic** **(core)**: worked sizes from 1B to 1T parameters, write bandwidth for a target pause, interval from failure rate and save time (Young and Daly approximation), lost work, retention cost.
20. **Writing without stopping the GPUs** **(core)**: copy to host memory and write in the background, asynchronous distributed checkpointing in PyTorch, per-rank files, single-file tricks, metadata storms, collective commit, atomic rename against object storage.
21. **Multi-level checkpointing** **(deep)**: memory of a peer, local NVMe, shared storage, bucket; managed tiered checkpointing on HyperPod; what each level survives; incremental and compressed checkpoints and their traps.
22. **Restoring** **(core)**: read storm at restart, resharding to another number of GPUs, partial load, verification, corrupt checkpoint policy, restore test as routine, time to first useful step.

### F. Shared file systems

Purpose: understand the large systems well enough to choose, run and debug one.

23. **Parallel file system ideas** **(core)**: separate metadata and data servers, striping, client-side locks, POSIX semantics and their price, close-to-open consistency, failure domains, erasure coding.
24. **Lustre in depth** **(core)**: management, metadata and object servers, targets, stripe layouts and progressive layouts, LNet, client tuning, quotas, `lfs` and `lctl`, HSM link to object storage, release lines, typical failures.
25. **FSx for Lustre** **(core)**: deployment types, throughput per capacity, metadata operations, EFA and GPUDirect Storage clients, per-client limits, linked buckets and import and export, tiering option, CSI driver, maintenance, cost traps.
26. **Commercial systems** **(deep)**: WEKA, VAST, IBM Storage Scale (GPFS), DDN EXAScaler and Infinia, BeeGFS, Everpure (formerly Pure Storage), managed file services; architecture sketch, client type, protocols, questions for a vendor, reading vendor numbers.
27. **CephFS and open alternatives** **(deep)**: metadata server scaling, erasure coded pools, small cluster reality, JuiceFS, DAOS, 3FS (chain replication, built for AI), parallel NFS; who runs these in production.
28. **Choosing a shared file system** **(core)**: requirement sheet, home directories against scratch against datasets, one system or several, test before purchase, exit path.

### G. Object storage and caches

Purpose: use cheap, large storage without making GPUs wait.

29. **Object storage for GPUs** **(core)**: request rate per prefix, range reads, multipart upload, consistency, first byte latency, connection counts, CRT based clients, retries and tail latency, network endpoints and transfer cost.
30. **S3 for AI on AWS** **(core)**: storage classes including the single-zone low-latency class, Mountpoint, PyTorch connector, S3 Files, table and vector features in one line each, access points, encryption key cost, checkpoint patterns.
31. **Google Cloud and Azure storage** **(deep)**: Cloud Storage with Rapid Bucket and Rapid Cache, FUSE client, Managed Lustre, Hyperdisk ML; Azure Blob, Managed Lustre; same task compared on three clouds.
32. **Self-hosted object storage** **(deep)**: Ceph RGW, MinIO AIStor and its licence change, NVIDIA AIStore, SeaweedFS and others; S3 API gaps that break loaders; S3 over RDMA.
33. **Local NVMe and distributed caches** **(core)**: instance store, RAID 0, file system choice, wear and drive writes per day, cache fill on first epoch, Alluxio, Fluid, node-local cache design, eviction, what happens when a node goes away.

### H. Direct paths to the GPU

Purpose: remove the CPU copy, and know when it matters.

34. **GPUDirect Storage** **(core)**: cuFile API, NVMe and remote file systems, compatibility mode, alignment, driver parts, support matrix, checking the real path, when buffered reads are faster.
35. **Object storage over RDMA** **(deep)**: control over HTTP, data over RDMA, cuObject client and server parts, vendor support, failure and fallback, security of memory access.
36. **GPU-initiated storage** **(deep)**: NVIDIA SCADA idea, very high rates of small reads for vector search and graphs, SSD generation, research papers to read.

### I. KV cache as a storage system

Purpose: the newest storage workload, and one that decides inference cost.

37. **Why store a KV cache** **(core)**: recomputation cost against read cost, bytes per token from model shape, break-even bandwidth, multi-turn chats, agents, shared system prompts.
38. **Tiers and policies** **(core)**: GPU memory, host memory, local NVMe, shared store; block hashing, eviction, write-through or write-back, admission, compression, data lifetime, no durability needed.
39. **Systems** **(core)**: LMCache, Mooncake store, engine built-in offload, Dynamo block manager, HyperPod tiered cache, NVIDIA CMX with BlueField-4 as a pod-level tier; NIXL as the mover.
40. **Correctness and privacy of a shared cache** **(core)**: cache keys with model version and adapter, tenant separation, timing side channels, encryption, invalidation at rollout.

### J. Measuring, failures and cost

Purpose: prove it, keep it alive, pay for the right thing.

41. **Benchmarks** **(core)**: `fio` job files for each AI pattern, metadata tests, IOR and mdtest, elbencho, DLIO, MLPerf Storage (training, checkpoint, vector database and KV cache tests), warm cache mistakes, reading published results.
42. **Finding the bottleneck** **(core)**: GPU idle because of input, loader profiles, client counters, network against server, noisy neighbour, a decision tree from symptom to layer, eBPF tools.
43. **Failure and data loss** **(core)**: full file system in the middle of a run, metadata server failover, stale mounts, hanging kernel clients, corrupted shards, silent errors and checksums, deletion by mistake, backup of what cannot be recreated.
44. **Security and tenants** **(deep)**: weights as valuable data, encryption, IAM roles for pods, POSIX identities across clusters, quotas, audit, deletion duties.
45. **Cost and lifecycle** **(core)**: capacity against throughput pricing, scratch cleanup, checkpoint retention rules, cross-zone and egress cost, idle GPU time as the hidden storage cost, tier decision sheet.
46. **Capstone: storage design for two platforms** **(core)**: one inference fleet and one training cluster on AWS; paths, sizes, products, tests, failure plan, cost, and a small variant for a few self-hosted nodes.

> [!tip] Stopping point
> For inference work, parts A, B, C, I and chapter 42 are enough as a first stop. For cluster and training work, continue through all (core) chapters. The (deep) chapters are for storage selection and for reading new storage papers.

## Practice

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Load a 1.5B model in 16 bit (about 3 GB) with four loaders, cold and warm page cache, and plot each stage | Cold start anatomy | Yes for the load itself. Leave the KV cache tiny, or use a 0.5B model (about 1 GB) |
| Write a parallel range-read downloader for safetensors in Rust, tune concurrency against a bucket | Object storage throughput | Yes, no GPU needed |
| `fio` profiles for weight load, shuffled samples and checkpoint write on local NVMe, network block storage and a shared file system | Patterns and limits | Yes, no GPU needed |
| Train a tiny model from small files, then from tar shards, then from a token binary; watch data wait time | Formats and loaders | Yes, a model of 10M to 100M parameters |
| Save and restore a sharded checkpoint with PyTorch, change the number of ranks (CPU ranks), kill the job in the middle of a save | Atomicity, resharding | Small version: 100M parameters with AdamW is about 1.2 GB per checkpoint at 12 bytes per parameter |
| Checkpoint calculator in Python for size, bandwidth, interval and lost work | Arithmetic | Yes, no GPU needed |
| Image volume with model weights, then peer-to-peer distribution with Dragonfly on a small cluster | Distribution | Yes, the registry and network do the work |
| LMCache or engine offload to host memory and disk with a 0.5B model and long repeated prompts | KV cache tiers and break-even | Small version: works, but a small model recomputes fast, so the gain is modest. Record the break-even point |
| Small Lustre or CephFS cluster in virtual machines: stripes, one failed server, full target | Operations | Yes, no GPU needed. Performance is not realistic |
| cuFile program in Rust on the C interface, in compatibility mode, then on a data centre GPU with the direct path | GPUDirect Storage | Small version: consumer cards are limited to compatibility mode (to verify in the support matrix). Direct path needs a rented card |
| FSx for Lustre with an EFA client against S3 for the same training set | Managed storage on AWS | No, needs an EFA-capable instance. The version without EFA needs no GPU |

## Suggested format

Each part opens with a sizing problem, then a lab with measurements, then a decision table. Reason: storage choices are arguments with numbers, and the numbers are only believed after measuring them once. Part F fits short system profiles with the same questions for each product.

## What moves fast

State checked on 2026-12-31.

- MLPerf Storage 3.0 results were published on 2026-09-01 with new KV cache and vector database tests. The simulated accelerator changed, so results cannot be compared with 2.0.
- Lustre: lustre.org lists 2.17.0 (2025-12-29) and 2.15.8 (long-term line); the 2.18.0 changelog is marked as an early draft. Minutes from June 2026 favour 2.18 as the next long-term release. Check whether it is out.
- FSx for Lustre documentation gives per-client maximums of 100 Gbps without EFA, 700 Gbps with EFA and 1,200 Gbps with GPUDirect Storage. Check instance types and tiering limits again.
- S3 Files (S3 buckets as a shared file system, built on EFS) was announced on 2026-04-07. Fit for weights and checkpoints: to verify by test.
- Google Cloud uses the names Rapid Bucket and Rapid Cache in its current guide. State of Hyperdisk ML and older names: to verify.
- Kubernetes image volumes are reported stable since 1.36; confirm runtime versions. ModelPack is an open specification for models as OCI artifacts.
- The Run:ai Model Streamer repository now lives under a new organisation (release 0.18.1). LMCache 0.6.0, Mooncake 0.3.14, NIXL 1.6.0.
- cuObject (S3 over RDMA) has version 1.0.0 documentation for client and server. Vendor support is a list of announcements: verify each.
- NVIDIA CMX (KV cache tier with BlueField-4) is announced with partners. General availability: to verify.
- HyperPod: checkpointless training was documented as incompatible with managed tiered checkpointing and elastic training. Check again.
- Ceph lists Umbrella (21.2), Tentacle (20.2) and Squid (19.2). 3FS is still receiving commits; production use outside its authors: to verify.
- MinIO licence and product split, and the Pure Storage name change to Everpure: confirm before writing.

## Boundaries

- Volumes, claims, CSI, snapshots and block storage comparison: existing Kubernetes storage notes.
- Parquet, table formats and query engines: the Trino notes. Streaming ingestion: the Kafka notes.
- RDMA, NCCL and fabric design: Networks for AI.
- How attention creates a KV cache, prefix caching inside an engine, and routing by cache hit: Inference Engineering and The Inference Platform. Here only the tiers and the bytes.
- What the optimiser state means and how sharding works: Training and Fine-Tuning. This subseries owns checkpoint size, bandwidth and interval arithmetic; reliability applies it.
- Model registries as a product, data governance: The ML Platform. Vector databases and retrieval: LLM Applications and Agents.
- Prices and purchasing: Data Centres, Capacity and Cost.

## Sources to start from

- [GPUDirect Storage documentation](https://docs.nvidia.com/gpudirect-storage/) and [overview guide](https://docs.nvidia.com/gpudirect-storage/overview-guide/index.html)
- [NVIDIA cuObject](https://docs.nvidia.com/gpudirect-storage/cuobject)
- [Safetensors](https://huggingface.co/docs/safetensors/index)
- [vLLM: Run:ai Model Streamer](https://docs.vllm.ai/en/latest/models/extensions/runai_model_streamer.html)
- [PyTorch data loading](https://docs.pytorch.org/docs/stable/data.html) and [distributed checkpoint](https://docs.pytorch.org/docs/stable/distributed.checkpoint.html)
- [Mosaic Streaming](https://docs.mosaicml.com/projects/streaming/en/stable/)
- [FSx for Lustre performance](https://docs.aws.amazon.com/fsx/latest/LustreGuide/performance.html) and [EFA-enabled file systems](https://docs.aws.amazon.com/fsx/latest/LustreGuide/efa-file-systems.html)
- [Announcing Amazon S3 Files](https://aws.amazon.com/about-aws/whats-new/2026/04/amazon-s3-files)
- [Google Cloud: storage services for AI and ML](https://docs.cloud.google.com/ai-hypercomputer/docs/storage)
- [Lustre wiki](https://wiki.lustre.org/Main_Page) and [CephFS documentation](https://docs.ceph.com/en/latest/cephfs/)
- [3FS](https://github.com/deepseek-ai/3FS)
- [MLPerf Storage benchmark suite](https://github.com/mlcommons/storage) and [fio documentation](https://fio.readthedocs.io/en/latest/fio_doc.html)
- [LMCache](https://docs.lmcache.ai/) and [Mooncake paper](https://arxiv.org/abs/2407.00079)
- [ModelPack specification](https://github.com/modelpack/model-spec) and [Dragonfly documentation](https://d7y.io/docs/)
- [HyperPod managed tiered checkpointing](https://docs.aws.amazon.com/en_us/sagemaker/latest/dg/managed-tier-checkpointing.html)
