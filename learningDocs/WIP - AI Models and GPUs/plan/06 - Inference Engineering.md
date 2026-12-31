#ai-infra

# Plan: Inference Engineering

> [!abstract] In one paragraph
> Inference means running a trained model to answer requests. This subseries looks at **one model server**: a single program on one GPU, on several GPUs of one machine, or on a few machines that act as one server. It explains what happens between the arrival of a prompt and the last token, why memory and not arithmetic is often the limit, how engines such as vLLM and SGLang decide who runs next, and how to measure, size, tune and repair such a server. It comes after the subseries on models, hardware and GPU software, because every trick here is an answer to a limit explained there. It comes before the Kubernetes and platform subseries, because a fleet can only be as good as the understanding of one server in it.

## After this you can

- Follow one request through a model server and say at each step which resource it uses and what it waits for.
- Calculate, before renting anything, whether a model fits on a given GPU, how many tokens of context fit beside it, and a rough upper limit for its speed.
- Choose an engine, a quantisation format and a parallelism layout for a given model and workload, and defend the choice with measurements.
- Run a benchmark that another engineer can repeat, and find the mistakes in a benchmark that somebody else published.
- Read the metrics of a server and tell apart: too little KV cache, too much queueing, a slow CPU side, a slow GPU side, a bad cache hit rate.
- Write a small engine with continuous batching and paged memory, and then change the scheduler of a real one.
- Explain when speculative decoding, offloading, or splitting prefill from decode helps, and when it makes things worse.
- Debug the four classic failures: out of memory, slow answers, wrong answers, and a server that hangs.

## What you need first

- From this series: How AI Models Work (tokens, attention, sampling, mixture of experts), Maths 1 - Sizing and Debugging, GPU and Accelerator Hardware (memory bandwidth, NVLink), The GPU Software Stack (CUDA, kernels, PyTorch, profilers).
- Existing notes: [[19 - Sockets and IO Models]] for the server side, [[21 - Queues, Scheduling and QoS]] for queueing, [[35 - HTTP Semantics and HTTP 1.1]] for streaming answers.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so. No earlier contact with model servers is needed.

## Topics

**First stopping point:** all (core) chapters. After them you can run, size, measure and debug a single server for a normal language model. **Second stopping point:** the (deep) chapters of parts B to E and H to I, which are needed before the subseries on the inference platform is fully clear. The rest can be read in any order when a workload asks for it. Each chapter should stand on its own.

### A. One request, one server
Builds the picture that all later chapters refine.

1. **The life of a request** (core): HTTP front end, chat template, tokenizer, queue, scheduler, forward pass, sampler, detokenizer, stream of tokens back, cancel and disconnect, stop conditions, which part runs on CPU and which on GPU.
2. **Prefill and decode: two workloads in one** (core): reading the prompt in parallel against writing one token at a time, compute-bound against memory-bandwidth-bound, how each phase uses the roofline model (the chart that shows whether arithmetic or memory limits a program), why output tokens cost more than input tokens.
3. **The words for latency and throughput** (core): time to first token (TTFT), time between tokens (ITL), time per output token (TPOT) and why it is not the same as ITL, end-to-end time, tokens per second per user and per GPU, goodput (requests that also met their latency target), percentiles, Little's law, the throughput against latency curve.

### B. The KV cache
The KV cache stores the intermediate results (keys and values) of tokens already read. It is the central resource of a server.

4. **How big is the KV cache?** (core): the formula per token, effect of grouped-query attention, multi-head latent attention, sliding window and sparse attention, data type, why two models with similar weights can differ by a factor of ten per token.
5. **Paged memory for attention** (core): fragmentation with one big block per request, fixed-size blocks and a block table, reference counts, copy on write, comparison with virtual memory in an operating system, block size trade-off, the alternative of using the GPU's own virtual memory (vAttention).
6. **Prefix caching** (core): hash chains of blocks against a radix tree, least-recently-used eviction, hit rate, what breaks a prefix (timestamps, tool order, templates), multi-turn chats, effect on TTFT, what must be part of the hash (adapter, image, tenant salt).
7. **Models that do not fit the simple picture** (deep): hybrid models that mix attention with state-space layers, sliding windows, sparse attention, one cache manager for several cache kinds, which features are lost with such models.
8. **Making the cache smaller** (deep): KV cache in 8 or fewer bits, dropping tokens, attention sinks, compression, sharing across layers, effect on quality and on long prompts.

### C. Batching and scheduling
Decides which requests share the GPU at each step.

9. **From static to continuous batching** (core): why waiting for a full batch wastes the GPU, iteration-level scheduling, the token budget per step, maximum number of sequences, effect of mixed output lengths.
10. **Chunked prefill** (core): how one long prompt freezes all running answers, splitting it into pieces, priority of decode, the budget as the main dial between TTFT and ITL.
11. **Queueing, admission and preemption** (core): what happens when the cache is full, recompute against swap, priorities, first come first served against shortest job first, fairness, starvation, backpressure, when to refuse a request.
12. **The CPU side** (deep): scheduler and tokenizer as bottlenecks, process layout, messages between processes, asynchronous scheduling, detokenizing, Python's global lock, CPU cores and memory place (NUMA) per GPU, how to see that the GPU waits.
13. **Build a small engine** (deep): step by step in Python: naive loop, KV cache, static batch, continuous batch, paged blocks, chunked prefill, prefix cache, a simple HTTP front end, with a measurement after each step. The scheduler is also written once in Go as a pure simulation, without a GPU, to test policies with recorded traffic.

### D. The engines
Compares real programs with the model from parts A to C.

14. **The map of engines and how to choose** (core): vLLM, SGLang, TensorRT-LLM, llama.cpp and Ollama, LMDeploy, MLC-LLM, OpenVINO, MLX, NVIDIA NIM as a packaged product, engines that are finished or no longer maintained, criteria: models, hardware, features, stability, community, licence.
15. **vLLM from the inside** (core): engine core, scheduler, KV cache manager, executor and workers, model runner, plugin system, configuration that matters, how a release changes behaviour, a guided walk through the source code.
16. **SGLang from the inside** (deep): radix cache, front-end language, low CPU overhead, hierarchical cache, the Rust serving parts, differences to vLLM that matter in practice.
17. **TensorRT-LLM and the NVIDIA path** (deep): PyTorch as the only backend since the 1.3 line, optimised kernels, how it relates to NIM and Dynamo, when the extra effort pays.
18. **llama.cpp, Ollama and small machines** (core): GGUF files, splitting layers between CPU and GPU, slots, unified memory, which features of a data centre engine are missing, when a CPU alone is enough.
19. **Engines on other accelerators** (deep): vLLM and SGLang on AMD (ROCm), Google TPU and AWS Trainium (Neuron), static shapes, buckets and compile time, features that lag behind, how to test a port.
20. **The API around the engine** (core): OpenAI-style chat, completions and responses, Anthropic-style messages, streaming with server-sent events, chat templates as a source of errors, token counting, log probabilities, health and readiness, draining, rolling differences between engines.
21. **Change an engine** (deep): add a metric, a scheduling policy, a KV connector or a custom logits processor to vLLM, plugin against patch, tests, keeping a fork alive, contributing the change.

### E. Faster steps on one GPU
What happens inside one forward pass.

22. **Kernels and graphs** (deep): attention kernels (FlashAttention family), kernels for mixture of experts, CUDA graphs, compile with `torch.compile`, warm-up, padding and buckets, memory cost of graphs. An exercise writes a tiny matrix kernel in CUDA C++, started from Rust, and compares it with a tuned one.
23. **Reading a step in a profiler** (deep): timeline of one step, gaps between steps, GPU utilisation against real use, memory bandwidth, finding the CPU stall, markers in the engine.
24. **Sampling and determinism** (deep): temperature, top-k, top-p and min-p, penalties, cost of sampling, why the same request can give different answers in a different batch, batch-invariant kernels and their price.

### F. Quantisation
Quantisation stores numbers with fewer bits. It buys memory and bandwidth and may cost quality.

25. **What can be quantised, and what it buys** (core): weights, activations, KV cache, number formats (BF16, FP8, INT8, INT4, FP4, group and block scales), effect on fit, prefill and decode, why a 4-bit model is not automatically four times faster.
26. **The methods** (deep): simple rounding, GPTQ, AWQ, SmoothQuant, rotation-based methods, formats of GGUF, mixed precision per layer, training with quantisation in mind, calibration data.
27. **From checkpoint to production** (core): ready-made checkpoints against your own, LLM Compressor and NVIDIA ModelOpt, which hardware generation runs which format, kernels, layers to leave alone, mixture-of-experts models.
28. **Did quality survive?** (core): task tests against perplexity, long context, tool calls, languages, comparing the same engine with and without quantisation, acceptance rules before a rollout.

### G. Speculative decoding
A cheap method guesses several tokens, and the large model checks them in one step.

29. **The principle and its arithmetic** (core): draft and verify, why the output distribution stays correct, acceptance rate, expected speed-up, why it helps at low load and can hurt at high load.
30. **The families of drafters** (deep): n-gram and suffix lookup, small draft model, Medusa and EAGLE heads, multi-token prediction built into the model, block-diffusion drafters such as DFlash, trees of guesses, variable length.
31. **Speculation in production** (deep): training a drafter for your own traffic, memory cost, interaction with batching, structured output and quantisation, metrics to watch, switching it off under load.

### H. More than one GPU
Splits a model, or copies it, over several devices.

32. **Tensor, pipeline and data parallelism for serving** (core): what is split, what is sent, cost of all-reduce, why NVLink matters for tensor parallelism, replicas against bigger groups, number of heads and divisibility.
33. **Serving mixture-of-experts models** (deep): active against total parameters, expert parallelism, wide expert parallelism over many GPUs, uneven experts and rebalancing, redundant experts, two overlapping batches to hide communication, all-to-all traffic.
34. **Experts and layers outside the GPU** (optional): experts in CPU memory or on SSD, when it is usable, memory bandwidth of the host as the limit.
35. **One server over several machines** (deep): leader and workers, starting order, Ray or no Ray, networks (InfiniBand, RoCE, AWS EFA), what happens when one worker dies, elastic expert parallelism, rack-scale systems.

### I. KV cache beyond one GPU
Treats the cache as data that can be stored and moved.

36. **Offloading: CPU memory, local disk, remote store** (deep): when loading beats recomputing (with the break-even formula), LMCache, SGLang's hierarchical cache, Mooncake Store, write policies, hit rate per tier, wear and bandwidth of disks.
37. **Moving KV between servers** (deep): NIXL and Mooncake transfer engines, push against pull, layer by layer, layouts that do not match, leases and lost blocks, bandwidth needed per request.
38. **Prefill and decode in separate engines, as a mechanism** (deep): what the two engines exchange, ratio of the two, comparison with chunked prefill, separate encoder for images. The fleet view belongs to The Inference Platform.
39. **Long context** (deep): cost of prefill and of the cache, position scaling, context parallelism, sparse attention, one long request beside many short ones, quality at the far end of the window, limits to set.

### J. Kinds of workload
Each chapter asks: what changes compared with a plain chat model?

40. **Adapters (LoRA)** (core): small add-ons on one base model, many adapters in one batch, loading and unloading at run time, memory per adapter, effect on prefix cache and speculation, merge or not.
41. **Structured output** (core): forcing valid JSON or a grammar, automata and token masks, XGrammar and others, compile time and caching, first-request delay, effect on quality.
42. **Tool calls and reasoning models** (core): parsers per model family, streaming of partial calls, hidden reasoning tokens, token budgets, typical parser bugs.
43. **Agent traffic** (deep): many turns, shared prefixes, pauses while a tool runs, keeping or dropping the cache in the pause, sessions, very high ratio of input to output, server-side state.
44. **Images, audio and video as input** (deep): encoder plus language model, tokens per image, preprocessing on the CPU, encoder cache, separate encoder, denial of service through large files.
45. **Embedding, reranking and classification** (core): no decode phase, batching by length, pooling, truncated vectors, Text Embeddings Inference against vLLM, CPU serving, throughput as the main target.
46. **Speech** (deep): speech to text (Whisper family) and streaming recognition, text to speech, real-time factor, voice activity detection, small chunks and jitter, WebSocket and WebRTC, speech-to-speech models.
47. **Image and video generation** (deep): diffusion steps instead of tokens, latency by resolution and steps, batching, step caching, parallelism, memory of the decoder part, vLLM-Omni and SGLang Diffusion.
48. **Offline batch and reinforcement-learning rollouts** (deep): throughput without a latency target, queues and restarts, sorting for cache hits, loading new weights into a running engine, why training loops contain an inference engine.
49. **Classic models beside language models** (optional): trees, vision and recommendation models, ONNX Runtime, NVIDIA Triton, dynamic batching, sharing one platform.
50. **Diffusion language models and other new shapes** (optional): text produced in blocks, what this changes for the cache and the scheduler. To be decided when the chapter is written.

### K. Measure, size and tune
Turns knowledge into numbers.

51. **Benchmarking honestly** (core): open loop (requests arrive by a clock) against closed loop (fixed number of users), warm-up, length distributions, cache hits by accident, client as bottleneck, ignoring stop tokens, percentiles, report template, repeatability. Tools: vLLM bench, AIPerf, GuideLLM, inference-perf.
52. **Describing a workload** (core): input and output lengths, prefix sharing, turns, burstiness, building a trace from logs without private data, replay, synthetic against real.
53. **Sizing by calculation** (core): fit, KV budget, concurrency, prefill and decode limits from the hardware data sheet, efficiency factors, from requests per second to number of GPUs, checking the estimate by experiment.
54. **Tuning in the right order** (core): choose the target, find the limit, change one thing, order of dials (memory share, token budget, sequences, quantisation, parallelism, speculation), Pareto curve, stop rule, auto-tuners.
55. **Reading public benchmarks** (deep): MLPerf Inference, InferenceX (formerly InferenceMAX), vendor charts, per GPU against per user, cached tokens counted as throughput, price per token claims.
56. **Power and efficiency** (optional): tokens per joule, power caps, clocks, effect on prefill and decode.

### L. Run and repair
For the day something is wrong.

57. **Metrics and traces of a server** (core): queue length, running requests, cache use, hit rate, preemptions, TTFT and ITL histograms, acceptance rate, request traces, first dashboard.
58. **What happens at start-up** (core): download, load weights, allocate, compile, capture graphs, warm up, where the minutes go, sleep mode, loading from another server, snapshots. Fleet-wide use belongs to The Inference Platform.
59. **Out of memory** (core): at start against under load, memory share setting, fragmentation, other processes, graphs, multimodal peaks, a decision tree.
60. **Slow** (core): one user against all users, TTFT against ITL, lost cache hits, preemption loops, thermal and power limits, CPU stall, network, a decision tree with the command for each step.
61. **Wrong answers** (core): template, tokenizer, sampling defaults, quantisation, kernel bugs, precision, adapters mixed up, comparing against a reference implementation, public incident reports as case studies.
62. **Hangs and crashes** (deep): stuck collectives, dead workers, watchdogs, GPU error codes (Xid), core dumps, stack traces of running Python, minimal reproduction, a useful bug report.
63. **Security of one server** (core): unsafe model files (pickle) and remote code, open internal ports between workers, media URLs that reach internal systems, request limits, API keys, timing leaks through a shared prefix cache.
64. **Upgrading an engine** (core): version pins (driver, CUDA, engine, model), regression set for speed and quality, flags that disappeared, canary on one replica, rollback.

## Practice

Memory notes for "a 4 GB GPU": about 3.6 GiB is usable at a memory share of 0.9. Start-up buffers and graphs take some hundred MiB (to be measured). KV size per token, calculated from the published configurations at 16 bit: Qwen2.5-0.5B 12 KiB, Granite-3.1-1B-A400M 48 KiB, Qwen3-0.6B and 1.7B 112 KiB, Qwen3-4B 144 KiB. Weights at 16 bit: 0.99 GB, 2.67 GB, about 1.2 to 1.5 GB, about 3.4 to 4.1 GB, 8.0 GB.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Serve Qwen3-0.6B with vLLM and predict the number of KV blocks before starting | Memory arithmetic, start-up log | Yes. About 1.5 to 2 GiB remain, which is 14,000 to 18,000 tokens in total |
| Same with Qwen2.5-0.5B, compare the token capacity | Effect of the attention design on the cache | Yes. 2 GiB hold about 170,000 tokens |
| Write the small engine from part C, measure after each step | Batching, paging, prefix cache | Yes, with Qwen2.5-0.5B |
| Batching scheduler as a simulator in Go, compare policies on a recorded trace | Scheduling, fairness, starvation | Yes, needs no GPU |
| Read the vLLM scheduler, then add a policy and a metric to it | Real code, plugins, tests | Yes, with a 0.5B model |
| Draw the throughput against latency curve with open-loop load | Benchmark method | Yes. Absolute numbers say nothing about large models |
| Force preemption by shrinking the KV cache, watch the metrics | Admission and preemption | Yes |
| Prefix cache on and off, then break the prefix with a timestamp | Hit rate and TTFT | Yes |
| Quantise a 0.5B to 1.7B model to INT8 and INT4, compare speed and answers | Quantisation pipeline and quality check | Yes. FP8 does not run in vLLM on Ampere-generation cards |
| Qwen3-4B in 4 bit with llama.cpp | A real assistant on a small card | Yes, tight. About 2.5 GB weights plus 0.6 GB cache for 4,096 tokens |
| Speculation with n-grams, then Qwen3-1.7B with a 0.6B draft model, both in 8 bit (llama.cpp) | Acceptance rate and break-even | Yes. About 2.5 GB weights together. EAGLE or DFlash for large models: No, needs 24 GB or more |
| Three LoRA adapters on one 0.5B base model | Multi-adapter batches | Yes. Each adapter is a few MB |
| JSON schema output and tool calls, find parser errors | Structured output | Yes |
| KV offload to CPU memory with LMCache, find the break-even prompt length | Tiers, loading against recomputing | Small version. The effect is visible, the gain may be small with tiny models |
| Prefill and decode in two engine processes | KV transfer | Small version. Two 0.5B servers share one GPU (about 1 GB of weights each) without real network. Real version needs two GPUs |
| Tensor parallelism over 2 or more GPUs | Communication cost | No, needs a machine with 2 GPUs, better with NVLink (rent) |
| Granite-3.1-1B-A400M as a tiny mixture-of-experts model | Active against total parameters | Small version. 2.7 GB weights leave roughly 0.5 GiB for the cache. Wide expert parallelism: No, needs 8 or more GPUs |
| Offload experts of a larger model to CPU memory with llama.cpp | Host bandwidth as a limit | Small version, depends on the RAM of the machine |
| Embedding model (0.6B), Whisper small, SmolVLM-256M, one after the other | Other workload types | Yes. About 1.2 GB, 0.5 GB and 0.5 GB at 16 bit |
| Image generation with SD-Turbo in 16 bit at 512 pixels | Diffusion serving | Small version. About 1.7 GB weights, decoder peak to be measured |
| Small CUDA C++ kernel, started from Rust, compared with a tuned library | Why kernels matter | Yes |
| Serve a small Qwen model on AWS Trainium with the vLLM Neuron plugin | Static shapes, buckets, porting | No, needs a rented Trainium instance |
| Break-it lab: wrong template, full cache, killed worker, slow client | Debugging | Yes, except the multi-GPU parts |

## Suggested format

Three layers: a build-your-own engine that runs through parts A to C, then source-code walks and measured labs for the real engines, then decision trees for part L. Reason: people remember a scheduler that they wrote, and all later features are changes to that scheduler. Sizing chapters need problem sets with solutions. Engine comparisons should be short tables with a date.

## What moves fast

Release dates below were read from the project release feeds on 2026-12-31.

- **vLLM** v0.36.0 (2026-12-25). Several releases per quarter, flags and defaults change. Its docs now have pages for disaggregated prefill and encoder, KV offloading, fast start and snapshots.
- **SGLang** v1.0.1, with v1.0.0 announced on 2026-12-04. It has compatibility rules for 1.x, a Rust serving stack marked experimental, and a new router.
- **TensorRT-LLM** 1.4 is in release candidates (v1.4.0rc9 on 2026-12-27). The TensorRT backend was removed in 1.3.
- **llama.cpp** now uses version tags (v1.3.0) beside build numbers. Ollama v0.40.26.
- **Hugging Face TGI** is in maintenance mode, and the repository is archived (last push 2026-03-21). Mention as history only. **DeepSpeed-MII** and **JetStream** show no release since early 2025 and late 2024.
- **Speculative decoding**: DFlash, DSpark and trained drafters are recent. Most published speed-ups come from vendors.
- **Quantisation hardware table** in the vLLM docs: FP8 needs the Ada or Hopper generation or AMD. The table has no Blackwell column yet, so check the kernels.
- **Trainium**: the vLLM Neuron plugin is called beta in its docs. SGLang-Neuron v0.1.0 appeared in November 2026.
- **MLPerf Inference** v6.1 added retrieval and agent tests. Exact latency limits: to verify in the rules.
- To verify: which engine features exclude each other in the version used, because this matrix changes with every release.

## Boundaries

- How attention, mixture of experts and sampling work as ideas: How AI Models Work. Formulas in general form: Maths 1. Proofs, for example for speculative sampling and GPTQ: Maths 2.
- GPU architecture and NVLink: GPU and Accelerator Hardware. CUDA, ROCm, collectives and profilers as tools: The GPU Software Stack.
- Pods, drivers, sharing and scheduling of GPUs: GPUs on Kubernetes.
- Many servers, routing, autoscaling, cold starts across a fleet, tenants, cost: The Inference Platform.
- RDMA, EFA and fabrics: Networks for AI. File systems and object stores: Storage and Data for AI.
- Training of adapters, drafters and quantisation-aware training: Training and Fine-Tuning.
- Evaluation as a discipline, retrieval and agents: LLM Applications and Agents. Guardrails: AI Security.

## Sources to start from

- vLLM documentation: https://docs.vllm.ai/en/latest/ and its page on tuning: https://docs.vllm.ai/en/latest/configuration/optimization/
- SGLang documentation: https://docs.sglang.io/ and the 1.0 announcement: https://www.lmsys.org/blog/2026-12-04-sglang-v1
- TensorRT-LLM release notes: https://nvidia.github.io/TensorRT-LLM/release-notes.html
- llama.cpp server: https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
- Orca, iteration-level scheduling (OSDI 2022): https://www.usenix.org/conference/osdi22/presentation/yu
- Efficient Memory Management for Large Language Model Serving with PagedAttention: https://arxiv.org/abs/2309.06180
- Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve: https://arxiv.org/abs/2403.02310
- SGLang: Efficient Execution of Structured Language Model Programs: https://arxiv.org/abs/2312.07104
- Fast Inference from Transformers via Speculative Decoding: https://arxiv.org/abs/2211.17192, EAGLE-3: https://arxiv.org/abs/2503.01840, DFlash: https://arxiv.org/abs/2602.06036
- GPTQ: https://arxiv.org/abs/2210.17323, AWQ: https://arxiv.org/abs/2306.00978, SmoothQuant: https://arxiv.org/abs/2211.10438
- DeepSeek-V3 Technical Report (mixture of experts, latent attention): https://arxiv.org/abs/2412.19437
- vLLM on agent workloads: https://vllm.ai/blog/2026-09-08-vllm-agentx
- Revisiting Service Level Objectives and System Level Metrics in Large Language Model Serving: https://arxiv.org/abs/2410.14257
- A postmortem of three recent issues (wrong answers caused by infrastructure): https://www.anthropic.com/engineering/a-postmortem-of-three-recent-issues
- vLLM Neuron plugin for AWS Trainium: https://awsdocs-neuron.readthedocs-hosted.com/en/latest/vllm-neuron/docs/index.html
