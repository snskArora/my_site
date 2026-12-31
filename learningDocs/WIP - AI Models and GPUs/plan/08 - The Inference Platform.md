#ai-infra

# Plan: The Inference Platform

> [!abstract] In one paragraph
> One model server is a program. An inference platform is a service: many servers, many models and many users behind one address, with promises about speed, availability and cost. This subseries covers what appears only at that size: routing that knows what each server has in its cache, prefill and decode on different machines, scaling on the right signal, starting new servers in seconds instead of minutes, fair limits for tenants, safe model rollouts, several regions, and the price of a token. It follows Inference Engineering (one server) and GPUs on Kubernetes (one cluster), because it combines both. It is the centre of the whole series. Networks, storage and reliability come later and go deeper into parts that are only used here. AWS and EKS come first for cloud depth, GKE second, Azure in comparison.

## After this you can

- Draw the path of a request through gateway, router, prefill server and decode server, and say what each part knows and decides.
- Choose between plain Kubernetes, KServe, llm-d, NVIDIA Dynamo, Ray Serve and a managed service, with reasons and with a way back.
- Write an endpoint picker that beats round robin, and prove it with a repeatable load test.
- Decide with numbers whether splitting prefill and decode pays for a given model, traffic and network.
- Set up autoscaling that reacts to the real limit, and bring the cold start of a model server down step by step.
- Give tenants limits, priorities and isolation that also hold for tokens, cache and adapters.
- Define service level objectives for token streams, plan capacity against them, and calculate cost per million tokens.
- Roll out a new model, engine or quantisation with a stop rule, and survive the loss of a node, a zone or a region.

## What you need first

- From this series: the (core) and (deep) chapters of Inference Engineering up to KV cache offloading, and the (core) chapters of GPUs on Kubernetes.
- Existing notes: [[09 - The Gateway API]], [[05 - Autoscaling Pods - HPA, VPA and KEDA]], [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] (its short part on serving models), [[41 - Load Balancing and Proxies]], [[03 - GitOps and Progressive Delivery]], [[10 - Disruptions, Eviction and Graceful Shutdown]].
- Helpful: [[37 - RPC, Messaging and Real-Time Protocols]], [[05 - Multi-Cluster Kubernetes]], [[11 - Multi-Tenancy]]. Assumes solid Python and Go.

## Topics

**First stopping point:** all (core) chapters. After them you can run a production service for a few models in one region. **Second stopping point:** parts C and D complete, which is where most current engineering work happens. Parts F to I can be read by need.

### A. From one server to a service
Sets the problem before any product is named.

1. **Why a normal load balancer fails here** (core): requests that differ a thousandfold, state in GPU memory, long streams, slow starts, expensive idle time, metrics that lie. A small experiment with round robin.
2. **The parts of a platform** (core): client, API gateway, inference router, endpoint picker, model servers, cache store, model registry, autoscaler, control plane, batch path. Data path against control path, who owns which part.
3. **The simplest thing that works** (core): vLLM in a Deployment with probes, Service, metrics, autoscaler and drain. How far this goes, and the signs that it is no longer enough.
4. **Service levels for token streams** (core): objectives for time to first token and time between tokens per class of request, input length in the objective, goodput, error budgets, objective for quality, what to promise to users.
5. **Know your traffic** (core): lengths, shared prefixes, sessions, agents, bursts, time of day, growth, collecting traces without private content, building the test load used in all later chapters.

### B. The frameworks
What exists, what each one is good at, and how they fit together.

6. **The landscape and how it fits together** (core): layers (engine, single deployment, router, orchestration, gateway), which project covers which layer, overlap, governance, criteria for a choice, exit costs.
7. **Gateway API Inference Extension** (core): InferencePool, endpoint picker protocol, failure modes, where the reference picker went, gateways that support it, conformance, what the AI Gateway working group of Kubernetes prepares.
8. **llm-d** (core): router and scheduling plugins, tested paths, precise prefix cache routing, flow control, tiered cache, variant autoscaling, batch gateway, stable configuration since 1.0, installation in stages.
9. **KServe** (core): InferenceService for classic models, LLMInferenceService for language models on top of llm-d, runtimes, model cache, storage, canary, with and without Knative.
10. **NVIDIA Dynamo** (deep): front end, router, planner and profiler, KV block manager, NIXL, Grove and KAI Scheduler, ModelExpress, snapshots, simulation, use of single parts without the whole.
11. **Ray Serve** (deep): applications of several models in Python, deployments and replicas, LLM support, KubeRay, prefix-aware routing, when the programming model is worth a second cluster manager.
12. **Smaller and special stacks** (optional): vLLM Production Stack, AIBrix, Kthena (Volcano), OME (SGLang), KAITO, BentoML, Seldon: one page each, with maintenance state and one good idea to learn from.
13. **Managed services and buy or build** (core): Amazon Bedrock with imported models, SageMaker endpoints, HyperPod inference operator, Vertex AI, Azure, GPU clouds and token providers, break-even calculation, data and contract questions, hybrid with overflow to a provider.

### C. Routing
The cheapest large gain in a fleet.

14. **Signals and scores** (core): queue length, KV cache use, running tokens, loaded adapters, cached prefix, session, age of the data, scraping against pushed events, filter, score and pick, tie-breaking, herd behaviour.
15. **KV-aware routing** (core): approximate (remember what was sent where) against precise (events from the engines), global index, hash compatibility, size of the index, hit rate against balance, hot prefixes, replicating a popular prefix.
16. **Predicting latency** (deep): simple models for time to first token and between tokens, online learning, headroom against the objective, errors and fallback.
17. **Build an endpoint picker in Go** (deep): Envoy external processing protocol, minimal picker, metrics, prefix index, load shedding, tests with simulated model servers, comparison with round robin and with llm-d.
18. **The router as a critical service** (deep): state, several copies, restart with an empty index, overhead per request, large bodies, long streams, timeouts, retries of generations that already started, connection drain.
19. **Choosing the model, not only the server** (deep): names and aliases, small model first and large model on demand, semantic routing, cascades, fallback chains, quality risk.

### D. Splitting the work
Uses different machines for different phases.

20. **When to split prefill and decode** (core): interference, separate scaling, different hardware for each phase, cost of the transfer, short prompts and low load as counterexamples, decision by calculation and test.
21. **Running a split deployment** (deep): routing of a pair, ratio of prefill to decode, dynamic roles, transfer over RDMA or EFA, timeouts, lost cache, matching versions, updates in step, placement close together.
22. **A shared KV cache for the fleet** (deep): local, peer and central tiers, Mooncake, LMCache, managed tiered cache of SageMaker HyperPod, network load, eviction, keys and versions, tenant separation, value per gigabyte.
23. **Large mixture-of-experts models at fleet level** (deep): wide expert parallelism as one unit, LeaderWorkerSet, DisaggregatedSet and Grove, gang start, failure of one rank, rack-scale units, how to scale in such large steps.
24. **Separate encoders and pipelines** (deep): image encoder pool, speech chains, several models per request, passing tensors, where the time goes.
25. **Different hardware in one pool** (deep): old and new GPUs, AMD, Trainium and TPU beside NVIDIA, weighted routing, one model with several variants, same answer quality on all of them.

### E. Scaling and starting
Capacity in time, without paying for idle cards.

26. **The right signal** (core): why GPU use misleads, queue, cache use, concurrency, token rate, latency, saturation point from a load test, leading and lagging signals, targets with headroom.
27. **Autoscaling control** (core): HPA and KEDA with model metrics, delay of the whole loop, scale-down with long streams, stability, minimum replicas, schedules, prediction, scaling prefill and decode separately, planners that use the objective.
28. **Anatomy of a cold start** (core): node, image, weights, initialisation, compile, warm-up, first request. Measuring each part, what to fix first.
29. **Loading weights fast** (core): safetensors, streaming from object storage (Run:ai Model Streamer), Amazon S3 and FSx for Lustre, local NVMe, node cache, image volumes, peer-to-peer from running servers (ModelExpress), bandwidth calculation.
30. **Skipping initialisation** (deep): compile caches, sleep mode, warm standby, snapshots of process and GPU memory (CRIU and cuda-checkpoint), limits, security of snapshots, same driver and card as a condition.
31. **Scale to zero and many rare models** (deep): holding the first request, swapping models on one GPU, sharing cards, long tail of models, honest waiting time, when a small always-on model is better.
32. **Capacity tiers** (deep): reserved, Capacity Blocks, On-Demand and Spot for one service, interruption during a stream, overflow to another region or a provider, spare capacity for failure.

### F. Many models and many tenants
One platform, several customers.

33. **A catalogue of models as a product** (core): model as an API object, templates by size, GitOps, self-service, ownership, life cycle and retirement, support matrix.
34. **Adapters at scale** (deep): thousands of LoRA adapters, placement, loading on demand, routing by adapter, base model upgrades that break them.
35. **Limits in tokens** (core): requests against tokens, estimate at entry and correct at the end, input, cached and output tokens, distributed counters, burst, clear errors and retry hints. AI gateways such as Agent Router (formerly Envoy AI Gateway).
36. **Priorities, fairness and overload** (core): classes, queue at the router against queue in the engine, fair share by tokens, shedding low classes first, long requests, deadlines, protection from one noisy tenant.
37. **Isolation between tenants** (core): shared against own servers, cache salt and timing leaks, adapters, logs with prompts, network policy, keys, encryption, confidential serving.
38. **Metering and billing** (deep): exact token counts, interrupted streams, cached tokens, event pipeline, reconciliation, showback, tamper resistance.
39. **Batch and background work** (core): batch API, asynchronous queue, filling idle capacity, deadlines, restart, lower price, no harm for interactive users.

### G. Change without harm
Models change more often than services.

40. **Rollouts of models** (core): what counts as a version (weights, tokenizer, template, engine, flags, quantisation), shadow traffic, canary with quality and speed gates, sessions during a change, double capacity problem, rollback.
41. **Engine and platform upgrades** (deep): several versions at once, cache formats, prefill and decode in step, drain of long streams, CRD versions, test fleet with simulated servers.
42. **Continuous quality checks** (core): golden prompts, comparison between replicas, drift after changes, canary replica, detection of wrong output, case studies from public incident reports.

### H. Reliability and reach
What happens when parts fail.

43. **Failure modes of a fleet** (core): lost GPU, stuck rank, slow replica, full cache, router loss, retry storm, poison request that kills servers, bad model file. For each: signal, blast radius, answer.
44. **Resilient streams** (deep): retry before and after the first token, resume by sending the generated text again, hedged requests, timeouts per phase, circuit breakers, client contract.
45. **Zones and regions** (deep): cost of a spare region with GPUs, active-active, model distribution, session and cache affinity, data residency, capacity in unequal regions, multi-cluster InferencePools, failover test.
46. **Observing the platform** (core): one trace from gateway to GPU, metrics per layer, per-tenant views, cardinality, token-level traces, prompts and privacy, OpenTelemetry conventions for generative AI, dashboards by question.
47. **Incidents and game days** (core): runbooks, decision trees from symptom to layer, planned failures, degraded modes (shorter answers, smaller model), communication.
48. **Security of the platform** (core): threat model, model supply chain, internal APIs, denial of wallet, prompt data, egress, admin interfaces of engines. Guardrails belong to AI Security.

### I. Capacity and money
Connects engineering with the bill.

49. **Load tests of a whole platform** (core): traces, open loop, ramp and soak, cache state, client limits, finding the knee, failure under load, cost of the test itself, simulators as a cheap first step.
50. **Capacity planning** (core): from users to tokens to GPUs, peak against average, spare for failures and rollouts, growth, lead time for hardware, simulation of configurations.
51. **Cost per token** (core): GPU hour, use, throughput at the objective, cached tokens, overhead, sensitivity table, self-hosted against API, levers in order of effect.
52. **Making it cheaper** (deep): cache hit rate, smaller models, quantisation, speculation, better packing, batch filling, older GPUs, Trainium, commitments. Every lever with its risk.

### J. Reference designs
Complete examples that use everything above.

53. **Design 1: one model for one company on EKS** (core): private access, one region, small team, plain parts first, growth path.
54. **Design 2: many models and adapters for many teams** (core): catalogue, quotas, scale to zero, chargeback.
55. **Design 3: agent and coding traffic** (deep): long shared prefixes, tiered cache, KV-aware routing, split phases.
56. **Design 4: a very large mixture-of-experts model** (deep): multi-node units, fast fabric, on EKS and on GKE with GPUs or TPUs.
57. **Design 5: voice in real time** (optional): short deadlines, several models in a chain, regions near the user.
58. **Design 6: air-gapped or edge** (optional): no internet, few cards, updates by package, small models.
59. **Design interviews and reviews** (optional): a method for answering "design a serving platform for X", checklists for reviews of existing platforms.

## Practice

Most platform topics do not need large GPUs. A simulated model server (llm-d-inference-sim) answers like vLLM and shows the same metrics without a GPU, so routing, scaling and limits can be tested with hundreds of fake servers.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Plain vLLM service with probes, drain, metrics and dashboards | The baseline | Yes, with a 0.5B or 0.6B model |
| Two real replicas on one shared card behind a gateway with an InferencePool | Inference extension end to end | Yes. Two Qwen2.5-0.5B servers at about 1.6 to 1.8 GB each |
| Endpoint picker in Go, then prefix index, against simulated servers | Routing, Envoy protocol | Yes, needs no GPU |
| Round robin against load-aware against KV-aware routing with the same trace | Evidence for routing gains | Small version. Simulator for the fleet, two real 0.5B replicas as a check |
| Install llm-d and KServe with a tiny model, trace one request through all parts | Real stacks | Small version. The control parts need CPU and memory, the default models do not fit and must be replaced |
| Autoscaling on queue length with KEDA, measure the whole delay | Control loop | Small version. A single card caps the real replicas, simulator for more |
| Cold start: measure every phase, then improve one by one | Start-up anatomy | Yes. Weights are only 1 GB, so the shares differ from a large model |
| Snapshot and restore of a small server | Skipping initialisation | Small version. Support for consumer cards to verify |
| Token rate limiter with estimate and correction, in Rust | Limits in tokens | Yes, needs no GPU |
| Fair queue for tenants with overload test | Priorities and shedding | Yes, needs no GPU |
| Canary of a quantised model with quality gate and automatic rollback | Safe change | Yes, both variants of a 0.5B model fit |
| Game day: kill router, freeze a server, fill the cache, send a poison request | Failure modes | Yes |
| Split prefill and decode with KV transfer over a real network | When splitting pays | No, needs two GPU machines with a fast network (EFA-capable for the AWS case). On one card only the function can be shown |
| Load a 70B-class model from S3, FSx and local NVMe and compare | Weight loading | No, needs rented GPUs: about 140 GB of weights at 16 bit, about 40 GB at 4 bit |
| Reference design 1 on EKS from zero with cost report and teardown | Everything together | No, needs rented GPU nodes, one or two small ones are enough |
| Wide expert parallelism over several nodes | Multi-node serving | No, needs 8 or more data centre GPUs. Reading and simulation are a fair substitute |
| Spreadsheet or small tool for cost per token and capacity | Planning | Yes, needs no GPU |

## Suggested format

A long case study: one fictional service grows from a single server to several regions, and every part adds what the growth demands. Reason: most platform features look useless until the pain appears, and the story supplies the pain. Add design documents with alternatives for part J, comparison tables with dates for part B, and code projects (picker, limiter) that later chapters reuse.

## What moves fast

Versions were read from the project release feeds on 2026-12-31.

- **llm-d** v1.1.0 (2026-12-07). Version 1.0 in October 2026 brought a stable configuration API. CNCF Sandbox. Predicted-latency routing is described as experimental in the README, but as generally available in other project material: to verify.
- **NVIDIA Dynamo** v1.8.0 (2026-12-19). Grove is still a 0.2 beta (v0.2.2-beta1), NIXL v1.6.0, ModelExpress v0.9.0.
- **KServe** v0.21.0 is the last release, v0.22.0-rc1 (2026-12-09) the newest candidate. CNCF incubating project. LLMInferenceService builds on llm-d.
- **Gateway API Inference Extension** v1.6.2 (2026-09-17). Endpoint picker, objectives and body-based routing moved to llm-d repositories. The InferencePool API is moving to the main Gateway API project.
- **Ray** 2.61.0 (2026-12-05), AIBrix v0.8.0, vLLM Production Stack 0.1.14, Kthena v1.1.0, OME v1.3.0, KAITO v0.13.1.
- **Seldon Core** and **BentoML** show their last releases in January and October 2026. Licence and state to verify before use.
- **Envoy AI Gateway** is now called Agent Router and moved to the Agentic AI Foundation in September 2026.
- **Kubernetes WG Serving** ended in February 2026, and an AI Gateway working group started in March 2026.
- **Snapshots**: NVIDIA Snapshot is open source and reports restores in 3.6 to 42.7 seconds on data centre hardware. The Dynamo documentation calls its integration a preview. vLLM documents snapshots of its own.
- **SageMaker HyperPod** has a managed tiered KV cache and routing (November 2025), for vLLM-based containers. State at the end of 2026 to verify.
- **Not checked in detail**: managed offers of Azure and the current limits of Bedrock model import.

## Boundaries

- What happens inside one engine (batching, cache blocks, quantisation, speculation, engine flags): Inference Engineering. Here only the effect on the fleet.
- Drivers, GPU sharing, node scaling, queues for jobs: GPUs on Kubernetes. Gateway API and HPA basics: Kubernetes notes.
- RDMA, EFA and fabric tuning: Networks for AI. File systems and caches as products: Storage and Data for AI.
- General monitoring stack, error codes, on-call practice: Reliability and Observability.
- Model registry: The ML Platform. Evaluation methods, retrieval, agents and multi-provider gateways for application teams: LLM Applications and Agents. Guardrails: AI Security. Token limits for self-hosted models stay here.
- Hardware purchase, contracts, power, FinOps in general: Data Centres, Capacity and Cost. Cost per token stays here.

## Sources to start from

- llm-d: https://llm-d.ai/docs and https://github.com/llm-d/llm-d, simulator: https://github.com/llm-d/llm-d-inference-sim
- Gateway API Inference Extension: https://gateway-api-inference-extension.sigs.k8s.io/
- AI Gateway working group announcement: https://www.kubernetes.io/blog/2026/03/09/announcing-ai-gateway-wg/
- KServe: https://kserve.github.io/website/
- NVIDIA Dynamo: https://docs.nvidia.com/dynamo/latest
- Ray Serve LLM: https://docs.ray.io/en/latest/serve/llm/index.html
- EKS cluster guide for real-time inference: https://docs.aws.amazon.com/eks/latest/userguide/ml-realtime-inference-cluster.html and fast model loading: https://docs.aws.amazon.com/eks/latest/userguide/ml-inference-fast-model-loading.html
- SageMaker HyperPod KV caching and routing: https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-hyperpod-model-deployment-caching-routing.html
- GKE Inference Gateway: https://docs.cloud.google.com/kubernetes-engine/docs/concepts/about-gke-inference-gateway
- DistServe (goodput, split phases): https://arxiv.org/abs/2401.09670, Splitwise: https://arxiv.org/abs/2311.18677
- Mooncake: A KVCache-centric Disaggregated Architecture for LLM Serving: https://arxiv.org/abs/2407.00079
- Prefill-Decode Aggregation or Disaggregation? (the counter view): https://arxiv.org/abs/2508.01989
- The Early Bird Catches the Leak (timing leaks through shared caches): https://arxiv.org/abs/2409.20002
- GPU workload snapshots: https://developer.nvidia.com/blog/start-and-restore-gpu-workloads-in-seconds-with-nvidia-snapshot
- Load tools: https://github.com/kubernetes-sigs/inference-perf, https://github.com/ai-dynamo/aiperf, https://github.com/vllm-project/guidellm
