#ai-infra

# Plan: Training and Fine-Tuning

> [!abstract] In one paragraph
> Training is a program that must keep many expensive machines in step for a long time. This subseries explains it from the side of the engineer who runs it: what the loop does, where the memory goes, how a model is split over many GPUs, what fails, what it costs, and how the same machinery fine-tunes a small adapter or runs reinforcement learning. It goes deep enough to build and operate training infrastructure and to talk with researchers as an equal, without turning into a course on inventing models. It stands after networks and storage because it is the hardest user of both, and before Slurm because the jobs should be understood before the system that schedules them.

## After this you can

- Write a training loop, name every tensor that takes memory, and predict peak memory before you start the job.
- Choose a parallelism plan for a given model and cluster, and calculate its memory, traffic and expected step time.
- Launch the same job with `torchrun`, on Kubernetes and on a managed AWS cluster, and explain what each layer adds.
- Resume a broken run at the right step, with the right data, on a different number of GPUs.
- Decide whether a bad curve is a data, a numerics, a settings or a hardware problem, and collect the evidence.
- Fine-tune a model with LoRA or QLoRA inside a small memory budget and serve the result.
- Draw the architecture of a reinforcement learning system for language models and size its trainer and generator parts.
- Estimate the time and cost of a run, with goodput (the share of time that makes lasting progress) included.

## What you need first

- The subseries Maths 1, How AI Models Work, [[04 - The GPU Software Stack]], [[09 - Networks for AI]] and [[10 - Storage and Data for AI]].
- [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] for queues, gangs, JobSet and the Trainer in outline.
- [[07 - Jobs and CronJobs]] and [[10 - Disruptions, Eviction and Graceful Shutdown]].
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. One GPU

Purpose: a complete and measured picture on one device before anything is distributed.

1. **What training is** **(core)**: pre-training, continued pre-training, supervised fine-tuning, preference tuning, reinforcement learning, distillation; size, duration and infrastructure of each; who decides what.
2. **The training loop line by line** **(core)**: batch, forward, loss, backward, gradient clipping, optimiser step, schedule, logging, evaluation; the small set of settings an operator must recognise.
3. **Where the memory goes** **(core)**: weights, gradients, optimiser state, activations, temporary buffers, fragmentation; bytes per parameter for each setup; peak within one step; a calculator checked against a memory snapshot.
4. **Number formats and mixed precision** **(core)**: fp32, fp16 with loss scaling, bf16, tf32, FP8 and four-bit training formats, what stays in high precision, overflow signs, hardware support.
5. **Spending time to save memory** **(core)**: gradient accumulation, activation checkpointing (recompute instead of store), offload to host memory, memory-efficient attention, chunked loss; price of each in step time.
6. **Optimisers as an infrastructure topic** **(core)**: SGD, AdamW, eight-bit variants, Adafactor, Muon and other matrix optimisers; state size, communication they add, effect on checkpoints.
7. **Making one GPU fast** **(core)**: profile of a step, input wait, compile, fused optimiser, batch size, packing, tokens per second, model FLOPs utilisation, comparison with the hardware limit.
8. **Reproducibility** **(deep)**: seeds, nondeterministic kernels, data order, versions, what can and cannot be repeated on other hardware, cost of deterministic mode.

### B. Splitting the work

Purpose: every way to use more GPUs, first by hand, then by library.

9. **Data parallelism** **(core)**: replicas, gradient all-reduce, bucketing, overlap, global batch size and learning rate, weak and strong scaling, small implementation from scratch.
10. **Sharded data parallelism** **(core)**: ZeRO stages, parameters gathered just in time, memory and traffic per stage, prefetch, hybrid sharding by node, uneven shards, offload.
11. **Tensor parallelism** **(core)**: column and row splits, attention heads, vocabulary, all-reduce per layer, why it stays inside the scale-up domain, two and more dimensions.
12. **Pipeline parallelism** **(core)**: stages, micro-batches, bubbles, one forward one backward schedules, zero-bubble ideas, balance, interaction with checkpointing.
13. **Sequence and context parallelism** **(deep)**: splitting long inputs, ring attention, Ulysses style all-to-all, sequence parallel norm layers, when long context forces it.
14. **Expert parallelism** **(core)**: mixture of experts, routing, all-to-all traffic, load balance between experts, shared experts, combining with other splits, failure and hot spots.
15. **Combining them** **(core)**: device mesh, order of ranks, mapping to NVLink, rail and rack, a search over plans with a cost model, worked plans for 8, 64, 1,024 and more GPUs.
16. **Scaling limits** **(deep)**: Amdahl style limits, batch size limits, network share of a step, communication hiding, low-communication training (local steps, DiLoCo), training across sites.

### C. The frameworks

Purpose: know the present tools, their strengths, and which are fading.

17. **PyTorch distributed building blocks** **(core)**: process groups, DTensor (a tensor that knows how it is spread), FSDP2, tensor and pipeline APIs, compile with distribution, migration from the first FSDP.
18. **TorchTitan** **(core)**: structure, configuration, supported splits, checkpoints, as a readable reference; change policy.
19. **Megatron Core and Megatron Bridge** **(core)**: model parallel layers, FP8 through Transformer Engine, expert models, Megatron-FSDP, checkpoint conversion, NeMo tools around it.
20. **DeepSpeed** **(deep)**: ZeRO, offload, configuration file, Ulysses, where it is still chosen, hand-over between frameworks.
21. **JAX and Trainium paths** **(deep)**: sharding annotations, MaxText, XLA compile time, Neuron SDK, NeuronLink and UltraServers, porting cost, what an operator monitors.
22. **High-level trainers** **(core)**: Transformers Trainer, Accelerate, TRL, Axolotl, Unsloth, LlamaFactory; what they hide; version pinning; torchtune and torchforge as examples of tools that stopped.
23. **Reading a framework's source** **(deep)**: follow one step through a small teaching code base and then a large one; where to add metrics; how to file a useful bug.

### D. Running jobs

Purpose: from a command to a platform.

24. **Launchers and rendezvous** **(core)**: ranks, world size, `torchrun`, stores, environment variables, one process per GPU, CPU binding, start-up time at scale, clean exit and exit codes.
25. **Training on Kubernetes** **(core)**: TrainJob and runtimes in the Kubeflow Trainer, JobSet underneath, KubeRay, MPI Operator, shared memory, host network or RDMA devices, topology requests, logs of many ranks, service accounts for data.
26. **Queues, quotas and fairness for training teams** **(core)**: gang admission, preemption with checkpoint signal, backfill with small jobs, reservations, fair use; decisions on top of Kueue and Workload API notes.
27. **SageMaker HyperPod in depth** **(core)**: EKS and Slurm variants, health checks and node replacement, task governance, recipes, checkpointless and elastic training, observability, limits, when plain EKS or EC2 is better.
28. **Other managed training** **(deep)**: SageMaker training jobs, AWS PCS and ParallelCluster in one page, Vertex AI and GKE, Azure Machine Learning, specialist providers and managed fine-tuning APIs.
29. **Experiment and artefact tracking** **(core)**: run identity, configuration capture, MLflow, Weights and Biases, code and data versions, link from a served model to its run.
30. **Developer experience** **(deep)**: notebooks and small slices, fast image iteration, debug queue, templates, dry-run on CPU, cost shown before submission.

### E. Keeping a run alive

Purpose: long runs as an operations problem.

31. **Checkpoint and resume in practice** **(core)**: what to save, when, asynchronous save, exact resume, data position, signals from the scheduler, tests for resume; sizes and intervals come from the storage subseries.
32. **Failures and stragglers in a run** **(core)**: crash, hang, slow rank, NaN, lost node; detection inside the job, timeouts, restart policy, hot spares, exclusion of bad nodes.
33. **Elastic and fault-tolerant training** **(deep)**: torch elastic, torchft with replica groups, NVIDIA resiliency extension with in-process restart, peer recovery without checkpoint, changing size, effect on the result.
34. **Goodput** **(core)**: definition, loss tree from start-up, data wait, checkpoint, failure and rework, measuring it, which fix pays first.
35. **Reading training curves** **(core)**: loss, gradient norm, learning rate, throughput; spikes, plateaus, divergence, overfitting, data repeats, precision faults, silent corruption; decision tree of who acts.
36. **The run logbook** **(core)**: on-call for a run, change control, public logbooks as study material, handover, stopping rules, post-run review.

### F. Pre-training at scale

Purpose: understand big runs even if you never start one.

37. **Scaling laws and choosing a size** **(core)**: parameters, tokens and compute, Chinchilla result, training longer for cheaper inference, reading a scaling plot.
38. **Data for pre-training** **(core)**: sources, filtering, mixtures, tokeniser, curriculum, contamination, legal limits, as requirements on the platform.
39. **Stability at scale** **(deep)**: initialisation, normalisation, warm-up, small proxy runs, hyperparameter transfer, FP8 stability, when to roll back.
40. **Reading a large run report** **(core)**: Llama 3, DeepSeek-V3, OLMo and similar reports with one question list: hardware, splits, failures, data, evaluation, cost claims and what they leave out.
41. **Multimodal and other models** **(deep)**: vision encoders, diffusion and video training, speech, embedding models, recommenders; how load on data, memory and network differs.

### G. Fine-tuning

Purpose: the training work most companies really do.

42. **When to fine-tune** **(core)**: prompt, retrieval, fine-tune or distil; cost over the life of the model, data needed, maintenance when the base model changes.
43. **Supervised fine-tuning** **(core)**: chat templates, loss masks, packing, dataset size, forgetting, typical data errors, licence of base models.
44. **LoRA and QLoRA** **(core)**: low-rank adapters, rank and targets, memory calculation, four-bit base weights, quality compared with full tuning, merging, adapter files; other adapter methods in brief.
45. **Serving what you trained** **(core)**: many adapters on one base, merge or not, quantise after training, format conversion, checks that training and serving give equal output.
46. **Distillation and quantisation-aware training** **(deep)**: teacher outputs, logits storage, synthetic data pipelines, pruning, speculative draft model training.
47. **A fine-tuning service for many teams** **(core)**: API, queue, templates, data isolation, multi-adapter training on shared GPUs, evaluation gate, promotion to the registry, chargeback.

### H. Preference tuning and reinforcement learning

Purpose: the area where training and inference infrastructure meet.

48. **From preferences to policies** **(core)**: reward models, direct preference optimisation, PPO and GRPO in plain words, verifiable rewards, what each method needs to run.
49. **Anatomy of a reinforcement learning system** **(core)**: generator, trainer, reward and environment workers, buffer, controller; why generation dominates; colocated and separate GPUs; sizing the ratio.
50. **Weight synchronisation and staleness** **(deep)**: disk, collective, RDMA and in-place transfer, LoRA-only sync, resharding between layouts, synchronous and asynchronous designs, in-flight updates.
51. **Environments and sandboxes** **(deep)**: code execution, tools, browsers, thousands of short isolated containers, latency, security, determinism, flaky rewards.
52. **Frameworks for it** **(deep)**: verl, OpenRLHF, NeMo RL, SkyRL, slime, TRL, the new TorchTitan based work; orchestration with Ray or others; comparison by architecture.
53. **Operating it** **(deep)**: mixed failure modes, reward hacking seen in metrics, numeric mismatch between engine and trainer, idle GPUs, scheduling several roles as one job.

### I. Evaluation and cost

Purpose: know whether the run was worth it.

54. **Evaluation in the loop** **(core)**: validation loss, benchmark jobs beside training, held-out sets, contamination, evaluation from checkpoints on separate GPUs, regression gates.
55. **Cost of a run** **(core)**: FLOPs to GPU hours to money, utilisation and goodput factors, failed experiments, storage and network, on-demand, reserved, Capacity Blocks and spot with checkpoints, a calculator with ranges.
56. **Benchmarks for training systems** **(deep)**: MLPerf Training rules, what a result proves, building an internal benchmark for hardware choice and upgrades.
57. **Capstone: a training platform design** **(core)**: three teams, one shared cluster; job types, queues, storage, network, checkpoints, fine-tuning service, reinforcement learning workload, operations and cost.

> [!tip] Stopping point
> Parts A and G with chapters 9, 10, 24, 25, 31 and 35 make you useful for fine-tuning platforms. All (core) chapters together are the stopping point for training infrastructure. Part H and the (deep) chapters are the way to frontier-scale work.

## Practice

Rule for a 4 GB card: plan with about 3.5 GB. Full training with AdamW in fp32 needs 16 bytes per parameter (weights 4, gradients 4, optimiser 8) before activations.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Train a 10M to 50M parameter language model from scratch, then break it: high learning rate, bad data, fp16 without scaling | Loop, curves, numerics | Yes: 50M parameters need 0.8 GB plus activations |
| Memory calculator against a real snapshot, with and without activation checkpointing | Memory model | Yes |
| Full fine-tune of a 135M model | Real fine-tuning, limits | Yes: about 2.2 GB plus activations, with short sequences and small batches |
| LoRA on a 0.5B model in bf16, sequence length 512 | Adapters | Yes: about 1 GB weights plus adapters and activations |
| QLoRA on a 1.5B model, then try 3B | Four-bit training and its limit | 1.5B yes (about 1 GB weights). 3B is a small version only: about 2 GB weights, batch 1, short sequences, may fail |
| Write data, tensor and pipeline parallelism from scratch with several CPU ranks (Gloo) | Splitting logic, correctness | Yes, on CPUs with a tiny model |
| FSDP2 with TorchTitan on several GPUs, compare plan and measured memory | Real sharding | No, needs one rented node with 2 to 8 GPUs |
| Kill, pause and slow down ranks in a running job, then resume with fewer ranks | Failure handling | Yes, on CPU ranks. Real speed effects need several GPUs |
| TrainJob on Kubernetes with queue, preemption signal, checkpoint and resume | Platform path | Yes with a tiny model on one GPU or CPUs |
| Small operator or sidecar in Go that reads step metrics and reports goodput and stuck jobs | Platform building | Yes |
| GRPO with a 0.5B model and a simple verifiable reward | Shape of a reinforcement learning system | Small version: a trainer and an engine copy at about 1 GB each plus caches is tight. LoRA, short outputs, take turns on the GPU. Separate roles need 2 GPUs |
| Two nodes with EFA: measured scaling from 1 to 2 nodes, then a written explanation of the loss | Scaling | No, needs two multi-GPU instances |
| Custom PyTorch operator in C++ or CUDA (the extension interface is C++) with a backward function, checked against autograd | Link between kernels and training | Yes |

## Suggested format

Build-it-yourself chapters for parts A and B (small code, prediction first, measurement after), operations labs for D and E, case studies for F, and architecture comparisons for H. Reason: people trust their memory and scaling estimates only after predicting a number and seeing it confirmed or refuted.

## What moves fast

State checked on 2026-12-31.

- PyTorch 2.16.0 is the current release. It removes the old NCCL backend, deprecates `torch.distributed.rpc`, and changes several distributed APIs. Whether the first FSDP is formally deprecated: to verify in the current documentation.
- TorchTitan 0.5.0 (2026-12-22). PyTorch consolidates language model training there; torchforge says its development is paused, and torchtune is no longer actively maintained.
- Megatron Core 0.21.0 (2026-12-17) with Megatron-FSDP; Megatron Bridge 0.8.0.
- DeepSpeed is active: 0.20.4 (2026-12-22).
- Kubeflow Trainer 2.4.0; workload-aware scheduling integration is reported for this version. In Kubernetes 1.38 the related core APIs are beta and need feature gates.
- HyperPod: 2026 brought gang scheduling, automatic Slurm topology, better Ray support and image auto-patching. Checkpointless and elastic training exist but were documented as not combinable: check again.
- Trainium3 UltraServers are generally available. Trainium4 (Trn4) is named by AWS in its EFAv5 post; public availability: to verify.
- Reinforcement learning frameworks change monthly: verl 0.10.0, OpenRLHF 0.13.0, NeMo RL 0.8.0, SkyRL 0.5.0, slime 0.4.0, TRL 1.21.0. Compare again at writing time.
- torchft 0.3.1 and NVIDIA resiliency extension 0.7.1: maturity and users to verify.
- Matrix optimisers such as Muon now influence sharding and checkpoint design. Common practice: to verify.

## Boundaries

- Transformer structure, tokens, attention and the idea of backpropagation: How AI Models Work and Maths 1. Derivations of optimisers and policy gradients: Maths 2.
- NCCL, RDMA and fabrics: Networks for AI. File systems, loaders and checkpoint arithmetic: Storage and Data for AI.
- GPU devices, Kueue and gang scheduling mechanics: GPUs on Kubernetes and the existing Kubernetes notes.
- Slurm, MPI and containers on HPC clusters: Slurm and HPC Clusters.
- Hardware faults, health checks and fleet metrics: Reliability and Observability. Here only what the job itself sees.
- Quantisation and batching for serving: Inference Engineering. Registries, pipelines, model delivery: The ML Platform. Evaluation as a product: LLM Applications and Agents.
- Buying capacity and unit prices: Data Centres, Capacity and Cost.

## Sources to start from

- [The Ultra-Scale Playbook](https://huggingface.co/spaces/nanotron/ultrascale-playbook) and [The Smol Training Playbook](https://huggingface.co/spaces/HuggingFaceTB/smol-training-playbook)
- [How To Scale Your Model](https://jax-ml.github.io/scaling-book/)
- [Machine Learning Engineering Open Book](https://github.com/stas00/ml-engineering)
- [PyTorch FSDP2 (fully_shard)](https://docs.pytorch.org/docs/stable/distributed.fsdp.fully_shard.html) and [torchrun](https://docs.pytorch.org/docs/stable/elastic/run.html)
- [TorchTitan](https://github.com/pytorch/torchtitan), [Megatron Core guide](https://docs.nvidia.com/megatron-core/developer-guide/latest/index.html), [DeepSpeed](https://www.deepspeed.ai/)
- [ZeRO](https://arxiv.org/abs/1910.02054) and [Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM](https://arxiv.org/abs/2104.04473)
- [Training Compute-Optimal Large Language Models](https://arxiv.org/abs/2203.15556)
- [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783)
- [LoRA](https://arxiv.org/abs/2106.09685), [QLoRA](https://arxiv.org/abs/2305.14314) and [LoRA Without Regret](https://thinkingmachines.ai/blog/lora/)
- [Direct Preference Optimization](https://arxiv.org/abs/2305.18290) and [DeepSeekMath (introduces GRPO)](https://arxiv.org/abs/2402.03300)
- [Keep the Tokens Flowing: Lessons from 16 Open-Source RL Libraries](https://huggingface.co/blog/async-rl-training-landscape)
- [OPT training logbook](https://github.com/facebookresearch/metaseq/blob/main/projects/OPT/chronicles/README.md)
- [Kubeflow Trainer](https://trainer.kubeflow.org/en/latest/)
- [SageMaker HyperPod](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-hyperpod.html) and [AWS distributed training samples](https://github.com/aws-samples/awsome-distributed-training)
