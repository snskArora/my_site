#ai-infra
# Plan: Putting It Together

> [!abstract] In one paragraph
> This last subseries teaches little that is new in isolation. It trains judgement: reading a requirement, choosing a design, sizing it, defending it, breaking it and repairing it. It starts with a map of all branches of the field, then gives reference designs from one small GPU to a very large training site, sizing exercises, case studies from public engineering reports, failure drills, review checklists, interview style questions, a capstone project that starts on a 4 GB GPU, a self-assessment map and an honest look at certifications. It comes last because most exercises cross several earlier subseries; the branch map and single drills can be used from the first day.

## After this you can
1. Explain the branches of AI infrastructure, how they meet, and which subseries each one needs.
2. Take an unclear request ("we need our own model") and turn it into requirements, a design, a size, a cost range and a list of risks.
3. Size an inference service and a training cluster on paper and say which input to measure first.
4. Compare two designs, one on AWS and one on own hardware, and explain what each gives up.
5. Read a public engineering report critically: what was measured, what is missing, what applies to you.
6. Run a failure drill, keep the evidence and write the review.
7. Show a working platform that can be rebuilt from Git, with measurements, objectives, threat model and cost sheet.
8. Name your weakest subseries from evidence, not from feeling.

## What you need first
- The branch map needs nothing. The exercises need at least the **(core)** chapters of the subseries they name; [[18 - Maths 2 - Reading Research Papers]] is needed only for the paper based ones.
- Existing notes for the platform base: [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]], [[01 - Writing a Scheduler Plugin]], [[02 - Writing Device Plugins and DRA Drivers]], [[42 - Datacenter Networks]], [[02 - Desired State and Reconciliation Loops]].

## Topics

### A. The map of the field
Purpose: see all branches and choose depth on purpose.

1. **Branches and how they meet** **(core)**: what each branch builds, its daily problems, its tools, its hand-over points to the others, typical proof of skill; the table below as the core of the chapter. All branches are covered in full depth in this series; the inference platform comes first.

| Branch | What it does | Main subseries | Supporting subseries |
|---|---|---|---|
| Inference platform | Serves models to many users with routing, autoscaling and objectives | 06, 08 | 01, 02, 07, 10, 13, 17 |
| GPU cluster engineering | Builds and runs GPU nodes, drivers, scheduling and sharing | 03, 04, 07 | 09, 10, 12, 13 |
| ML platform | Data, features, pipelines, registry, evaluation and delivery for model teams | 14 | 07, 08, 10, 11, 15 |
| Training infrastructure | Large distributed runs, checkpoints, recovery | 11, 12 | 04, 09, 10, 13 |
| Performance engineering | Kernels, compilers, engines, profiling, numerics | 05, 06 | 01, 02, 03, 04, 11, 18 |
| AI networking | Fabrics, RDMA, collectives | 09 | 03, 11, 12, 13 |
| AI storage and data | Datasets, checkpoints, model distribution, cache tiers | 10 | 06, 11, 14 |
| HPC and scheduling | Slurm, queues, fair share, topology aware placement | 12, 07 | 09, 11, 13 |
| AI reliability engineering | Health, repair, objectives, incidents | 13 | 03, 06, 09, 11 |
| Language model application and agent platform | Gateways, retrieval, agents, tools, sandboxes | 15 | 02, 06, 08, 16 |
| AI security | Model supply chain, injection, tenant isolation, confidential computing | 16 | 04, 07, 08, 14, 15 |
| Capacity and cost | Demand, purchase options, unit cost | 17 | 01, 06, 11, 14 |
| Data centre engineering | Power, cooling, racks, bring-up | 17 | 03, 09, 13 |
| Edge and on-device inference | Small models on phones, vehicles, shops and factories | No own subseries; one outline chapter here | 03, 06, 08 |
| Accelerator compilers and kernels for other chips | XLA, Neuron, ROCm, Triton | 04, 05 | 03, 11, 18 |

2. **Edge and on-device inference in outline** **(core)**: limits of memory, power and network, runtimes such as llama.cpp, ONNX Runtime and TensorRT, Jetson class devices, fleet updates, offline work, small Kubernetes at the edge, split between device and cloud; an outline because no other subseries owns the topic.
3. **Paths through the series** **(core)**: one reading order per branch with stopping points, shared core for all, how to go from one branch to the next, no dates.

### B. Method
Purpose: one way of working for every later exercise.

4. **From request to requirements** **(core)**: users, model quality, latency, volume, data rules, budget, team skill; questions to ask; what not to build; assumptions with owners.
5. **Estimation on one page** **(core)**: memory, bandwidth, tokens per second, network, storage, power, failures, money; order of magnitude first, bounds, sanity checks, then the one measurement that matters most.
6. **Writing and defending a design** **(core)**: decision records, options and trade-offs, diagrams of data, control and failure flow, rollout, exit plan, what would change the decision.

### C. Reference designs
Purpose: see how each larger size changes the problem. Each design has the same page: requirement, diagram, sizing, network, storage, scheduling, reliability, security, cost inputs, what breaks first, when to move to the next size.

7. **One small GPU in a cluster** **(core)**: a 4 GB card, small quantised models, time slicing, one user group, CPU fallback.
8. **One server with a few GPUs** **(core)**: internal assistant, 8B to 70B class models, no fast fabric, simple backups, single point of failure accepted on purpose.
9. **Production inference on AWS** **(core)**: EKS, GPU and Trainium node pools with Karpenter, reservations, model storage on S3 or FSx, prefix aware routing, gateway, canary, N+1, objectives, Bedrock as fallback.
10. **The same service on Google Cloud, Azure and own hardware** **(core)**: what changes in nodes, network, storage, identity and purchase; portable core and thin provider layer.
11. **ML platform for many teams** **(core)**: data and features, notebooks, pipelines, registry, evaluation, serving of small and large models, SageMaker or own parts.
12. **Shared cluster for research and fine-tuning** **(core)**: Kubernetes with queues or Slurm, 64 to 512 GPUs, HyperPod as managed variant, fair shares, storage tiers, quotas.
13. **Inference over several regions and providers** **(deep)**: global routing, data location, model distribution, mixed GPU types, fallback, capacity contracts.
14. **Large mixture of experts model on rack scale systems** **(deep)**: expert parallelism, prefill and decode separated, KV cache tiers, NVLink domain as unit of scheduling and failure.
15. **Large training cluster** **(deep)**: 1,000 to 16,000 GPUs, rail based fabric or EFA, checkpoints, spares, automatic repair, acceptance and operation.
16. **Very large sites** **(deep)**: 100,000 GPUs and more, several buildings, power swings, training across sites, organisation, how little is public and how to mark guesses.
17. **Regulated and air-gapped platform** **(deep)**: offline mirrors, signed models, confidential computing, audit, slow updates, evidence for auditors.
18. **AMD, TPU and Trainium variants** **(deep)**: rebuild two earlier designs with other accelerators; what stays, what changes, migration risk.

### D. Sizing exercises
Purpose: fast and correct arithmetic with full solutions.

19. **Inference sizing set** **(core)**: chat service, long documents, coding agent with high cache reuse, offline batch, embeddings and search, voice with tight latency; each with one trap.
20. **Training sizing set** **(core)**: LoRA on one GPU, full fine-tune of an 8B model, 70B on several nodes, a pretraining estimate; memory, time, checkpoint bandwidth, failure loss.
21. **Site and money set** **(core)**: rack power, cooling flow, network ports and optics count, storage throughput, break-even, choice of AWS purchase option.
22. **Estimate against reality** **(core)**: predict, measure, explain the gap; error log to train intuition.

### E. Case studies
Purpose: learn from systems that ran for real. Same questions for each: goal, constraint, choice, number, failure, missing information, lesson for a smaller platform.

23. **Meta: training Llama 3 and its networks** **(core)**: 16,384 GPU run, interruption causes, RoCE at scale, two 24,576 GPU clusters with different fabrics.
24. **DeepSeek: model, training and serving as one design** **(core)**: V3 report, expert parallel serving, separated prefill and decode, day and night capacity, reported throughput and theoretical margin.
25. **ByteDance: MegaScale, robust training and silent corruption** **(core)**: 10,000 GPU efficiency, diagnosis, recovery, replay to find faulty GPUs.
26. **Moonshot AI: Mooncake** **(core)**: KV cache as the centre of the serving design, storage traded for computation, overload policy.
27. **OpenAI: Kubernetes at 7,500 nodes and later outages** **(core)**: early scaling choices, health checks, control plane overload, DNS dependency, host update failure.
28. **Anthropic: three overlapping quality bugs** **(core)**: several hardware platforms, routing, compiler error, why evaluation missed it.
29. **Imbue: from bare metal to a 70B model** **(core)**: 4,088 GPUs in 511 machines, bring-up, InfiniBand, health scripts; the most reachable example for a small team.
30. **Uber Michelangelo and ML platform evolution** **(core)**: features, training and serving in one platform, what changed since the first report.
31. **Character.AI and other serving reports** **(optional)**: cache reduction, reuse between turns, quantisation; compare claims with the primary text.

### F. Failure drills
Purpose: practise before the real event. Each drill has a trigger, expected signals, hints, solution and review form.

32. **Drills for inference** **(core)**: queue collapse, bad model version, wrong chat template, cold start storm, cache loss, one slow replica, provider outage, leaked key and token cost explosion.
33. **Drills for training and clusters** **(core)**: hanging collective, straggler, corrupt checkpoint, full file system, driver mismatch, GPU lost, link flaps, quota deadlock, control plane overload, reserved capacity ending during a run.
34. **Drills for ML platform, security and cost** **(core)**: wrong feature join, silent drift, poisoned document, malicious model file, sandbox escape attempt, forgotten rented GPUs, unknown cost growth.

### G. Reviews and questions
Purpose: think aloud and be corrected.

35. **Design review checklists** **(core)**: one page each for inference service, training cluster, GPU node pool, ML platform, network, storage, security, cost, readiness for production; must, should and ask; evidence for each point.
36. **System design questions** **(core)**: serve a model to a million users, multi-tenant fine-tuning service, GPU scheduler, feature store, evaluation service, global gateway, KV cache store, agent sandbox service; requirements, solution outline, follow-up questions, scoring guide.
37. **Coding questions of the field** **(core)**: token bucket for tokens, batch scheduler, prefix cache index, health check controller in Go, memory copy and matrix kernels in CUDA C++, a small server in Rust, attention in Python; correctness, tests and performance.
38. **Short questions and debugging talks** **(core)**: explain at three depths, "what happens when", read a metric graph, read a log, estimate live, question bank per subseries and per branch, answers that admit limits.
39. **Explaining to others** **(core)**: one page for managers, one for engineers, design defence, contribution to open source projects, reading release notes and papers as a routine.

### H. Capstone
Purpose: one platform that grows in stages. Each stage is useful alone and ends with a test, a written review and a clean rebuild, so it is always safe to stop after one.

40. **Stage 0: baseline** **(core)**: a 4 GB GPU visible in Kubernetes, exporter, dashboard, memory and bandwidth measured with a self-written program (Rust with C++ kernels), plan and decision log.
41. **Stage 1: one good model service** **(core)**: small model, API, storage of weights, load test, objectives, cost per token.
42. **Stage 2: an inference platform** **(core)**: GitOps, gateway with identity and quotas, routing, autoscaling, canary, tracing, queue for batch jobs, one own controller in Go.
43. **Stage 3: an ML platform** **(core)**: dataset snapshot, features, pipeline, registry, evaluation gate, drift alert, retraining.
44. **Stage 4: training loop** **(core)**: small LoRA run with checkpoints, automatic evaluation, promotion, forced failure and restart.
45. **Stage 5: knowledge, tools and safety** **(core)**: retrieval, one agent, sandbox, threat model, prompt injection tests, restore test.
46. **Stage 6: the same platform on AWS** **(core)**: infrastructure as code for EKS with one GPU node pool, identity, storage, spend limit, one managed part compared (Bedrock or SageMaker), full removal after use.
47. **Stage 7: several GPUs** **(deep)**: a short rental: tensor parallel serving, NCCL tests, distributed fine-tuning, separated prefill and decode, acceptance test, everything scripted before the rental starts.
48. **Stage 8: own contribution** **(deep)**: a scheduler plugin, DRA experiment, repair controller, faster CUDA kernel, Rust data plane part, upstream fix or reproduced paper result.
49. **Final defence** **(core)**: design for 1,000 times the load, cost sheet, session with unknown faults, open review by another person if possible.

### I. Self-assessment and certifications
Purpose: know what is missing. Levels: 0 unknown, 1 can explain, 2 can do with notes, 3 can do and debug alone, 4 can design, defend and teach.

50. **The map over all subseries** **(core)**: evidence of level 3, checked after each subseries.

| Subseries | Evidence of level 3 |
|---|---|
| 01 Maths 1 | Estimate memory and speed of an unknown model, then explain the gap to the measurement |
| 02 How AI Models Work | Follow one token through a transformer and name each tensor shape |
| 03 Hardware | Predict which of memory size, bandwidth or compute limits a workload |
| 04 GPU Software Stack | Repair a broken driver, CUDA and container chain |
| 05 GPU Programming | Write, profile and speed up a kernel, and start it from Rust |
| 06 Inference Engineering | Tune an engine to a latency goal and explain each setting |
| 07 GPUs on Kubernetes | Build GPU nodes from zero, own cluster and EKS, and explain device plugin and DRA paths |
| 08 Inference Platform | Autoscale, route and update a service without failed requests |
| 09 Networks for AI | Find a bad link from a collective benchmark |
| 10 Storage and Data | Size checkpoint and loading bandwidth and prove it |
| 11 Training | Resume a distributed run after a failure with correct loss |
| 12 Slurm and HPC | Build a small cluster, submit, account and drain |
| 13 Reliability | Detect, quarantine, test and return a faulty node by automation |
| 14 ML Platform | Run one path from data to monitored model and block a bad release |
| 15 LLM Applications and Agents | Measure a retrieval system, and run an agent with limits |
| 16 AI Security | Show an injection, then make it harmless by design |
| 17 Capacity and Cost | Defend cost per token and the purchase option with sensitivity to three inputs |
| 18 Maths 2 | Read a systems paper, redo its main calculation and name its weak point |
| 19 Putting It Together | Pass the final defence |

51. **Certifications: which are worth it** **(optional)**: never a requirement for this series. Tests of credibility: known issuer, hands-on part, content that matches real work, public exam outline, renewal rule. A public project with measurements is usually the stronger evidence. No independent employer survey on the NVIDIA exams was found, so their market value is an open question. State found on 2026-12-31:

| Certification (all optional) | State | Worth it? | Subseries |
|---|---|---|---|
| NVIDIA-Certified Professional: AI Operations (NCP-AIO) | Offered; half of the score is a performance based lab | Yes, first choice for this field: hands-on and close to platform work | 07, 12, 13 |
| NVIDIA-Certified Professional: AI Infrastructure (NCP-AII) | Offered, question based | Yes if you work with physical GPU servers; needs hardware access to be more than memorising | 03, 04, 09, 13 |
| NVIDIA-Certified Professional: AI Networking (NCP-AIN) | Offered; NVIDIA announced lab exercises | Only for the networking branch | 09 |
| NVIDIA-Certified Associate: AI Infrastructure and Operations (NCA-AIIO) | Offered, entry level | Skip after this series, useful only as a first signal | 03, 07, 13, 17 |
| NVIDIA-Certified Professional: AI Rack and Interconnect (NCP-ARI) | Listed on the NVIDIA page | Too new to judge, to verify | 03, 09, 17 |
| CNCF: Certified Kubernetes Administrator and Security Specialist (CKA, CKS) | Established, performance based | Yes as a respected base if not already held; no AI content | 07, 16 |
| CNCF: Certified Kubernetes Inference Engineer (CKIE) | Planned for 2027, no month given | Most promising match for the inference platform; decide when the outline is public | 06, 07, 08 |
| CNCF: Kubernetes AI Associate (KAIA) | Planned for 2027 | Probably too basic after this series | 06, 07 |
| CNCF: Certified Kubernetes Network Engineer (CKNE) | Launched on 2026-11-10 | Good for networking depth, little GPU fabric content expected, to verify | 09 in part |
| AWS Certified Machine Learning Engineer, Associate | Old version ended in September 2026, new version (MLA-C02) due on 2027-01-14 | Useful for the ML platform branch on AWS; wait for the new version | 11, 14 |
| AWS Certified Generative AI Developer, Professional (AIP-C01) | Standard version open since March 2026, question based | Useful for Bedrock and agents, weak for GPU infrastructure | 14, 15 |
| AMD ROCm Certified Associate | Launched in July 2026; higher levels announced with conflicting dates | Only if AMD GPUs are part of the work | 04, 11 |

Vendor exams in data science, simulation and prompt use are left out because they do not test infrastructure. The CNCF Kubernetes AI Conformance programme certifies platforms, not people; its requirement list is still a useful checklist.

> [!tip] Sensible stopping points
> - **After section A:** you know the field and can pick a branch path. Read this at the very beginning.
> - **After stages 0 to 2 of the capstone and the inference exercises:** you have a complete inference platform to show.
> - **After all (core) chapters:** you can design, build and defend a platform on one GPU and on AWS. The (deep) designs and stages need rented hardware or a special interest.

## Practice
Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Ten sizing problems on paper, then check two by measurement | Estimation | Yes: check with 0.5B at 16 bit (about 1 GB) and 1.5B at 4 bit (about 1 GB) |
| Capstone stages 0 to 3 | Inference and ML platform | Yes: one small chat model (about 1 GB) and small extra models, rest on CPU |
| Capstone stage 4 | Training loop | Small version: LoRA on a 0.5B model, short sequences, batch 1 with gradient accumulation; 4 bit base weights if memory is short |
| Capstone stage 5 | Retrieval, agents, safety | Yes for the platform parts; a small model may choose tools badly, a hosted model can replace it |
| Capstone stage 6 | AWS version | No own GPU needed, but an AWS account with GPU quota; most of it can be tested on CPU nodes |
| Capstone stage 7 | Several GPUs | No, needs 2 to 8 GPUs with a fast link; practise the scripts first with CPU workers and a tiny model |
| CUDA C++ kernels for copy, reduction and matrix multiply, compared with library calls | Performance branch | Yes: matrices of 8,192 by 8,192 at 32 bit need about 0.27 GB each |
| One failure drill chosen at random | Diagnosis | Yes for most; link, NVLink and MIG drills only as recorded evidence |
| Rebuild the platform from Git on empty nodes | Reproducible work | Yes |
| Case study card for one public report | Critical reading | Yes, no GPU needed |
| Mock design review with the checklist, recorded | Communication | Yes, no GPU needed |
| Reproduce one figure of a systems paper at small scale | Link to research | Small version: choose papers on scheduling or caching, not on scale |
| 70B serving or multi-node training design | Large design | No for running, yes on paper: 70B at 4 bit needs about 35 GB for weights alone |

## Suggested format
Problem first: exercise, hints, full solution, variation; case cards on one page; drills with hidden solutions; project milestones with pass criteria. Reason: judgement grows by deciding and being corrected, not by reading another explanation.

## What moves fast
State checked on 2026-12-31.
- Branch names and borders change; check them against current public job descriptions and conference programmes.
- Reference designs: NVIDIA publishes SuperPOD designs for B300, GB200 and Vera Rubin NVL72; unit sizes differ (64 systems for B300, 8 for the rack scale systems).
- Certifications: names, prices, lab parts and versions change often. Check the issuer's page before planning an exam.
- Kubernetes AI Conformance started with self-assessment; state of automated tests to verify.
- MLPerf Inference v6.1 (September 2026) added an end-to-end RAG test and an edge agent test; MLPerf Endpoints is announced as successor for data centre systems.
- Case study numbers often differ between versions and summaries. Use the primary text; Character.AI figures in secondary sources conflict.

## Boundaries
- No new theory except the outline of edge inference: when an exercise needs an explanation, link to the subseries that owns it.
- Outage analysis as a monitoring lesson is in [[13 - Reliability and Observability]]; here the same reports are used for design decisions.
- Cost formulas and AWS purchase options are taught in [[17 - Data Centres, Capacity and Cost]]; here they are applied.
- SageMaker, Bedrock and the ML platform parts are taught in [[14 - The ML Platform]].
- Paper reading technique is in [[18 - Maths 2 - Reading Research Papers]].
- Kubernetes, networking and identity basics stay in their own notes. Job search is outside the scope.

## Sources to start from
- Meta, [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783), [RoCE networks for distributed AI training at scale](https://engineering.fb.com/2024/08/05/data-center-engineering/roce-network-distributed-ai-training-at-scale/) and [Building Meta's GenAI Infrastructure](https://engineering.fb.com/2024/03/12/data-center-engineering/building-metas-genai-infrastructure/)
- DeepSeek, [V3 Technical Report](https://arxiv.org/abs/2412.19437) and [inference system overview](https://github.com/deepseek-ai/open-infra-index/blob/main/202502OpenSourceWeek/day_6_one_more_thing_deepseekV3R1_inference_system_overview.md)
- ByteDance, [MegaScale](https://www.usenix.org/conference/nsdi24/presentation/jiang-ziheng) and [Robust LLM Training Infrastructure](https://arxiv.org/abs/2509.16293)
- Moonshot AI and Tsinghua University, [Mooncake](https://arxiv.org/abs/2407.00079)
- OpenAI, [Scaling Kubernetes to 7,500 nodes](https://openai.com/index/scaling-kubernetes-to-7500-nodes/) and [outage report, December 2024](https://status.openai.com/incidents/ctrsv3lwd797/write-up); Anthropic, [A postmortem of three recent issues](https://www.anthropic.com/engineering/a-postmortem-of-three-recent-issues)
- Imbue, [From bare metal to a 70B model](https://imbue.com/blog/70b-infrastructure) and [cluster health scripts](https://github.com/imbue-ai/cluster-health)
- Uber, [Michelangelo](https://www.uber.com/en-CH/blog/michelangelo-machine-learning-platform/); Character.AI, [Optimizing AI Inference](https://research.character.ai/optimizing-inference/)
- AWS, [reference architectures for distributed AI](https://github.com/awslabs/awsome-distributed-ai) and [EKS best practices for AI and ML](https://docs.aws.amazon.com/eks/latest/best-practices/aiml.html)
- NVIDIA, [NVL72 AI Factory reference architecture](https://docs.nvidia.com/reference-architectures/nvl72-ai-factory/overview) and [DGX SuperPOD with DGX B300](https://docs.nvidia.com/dgx-superpod/reference-architecture/scalable-infrastructure-b300/latest/dgx-superpod-architecture.html)
- CNCF, [Kubernetes AI Conformance](https://github.com/cncf/k8s-ai-conformance)
- Bekman, [Machine Learning Engineering Open Book](https://github.com/stas00/ml-engineering)
- NVIDIA and AMD exams: [NVIDIA overview](https://www.nvidia.com/en-us/learn/certification/), [AI Operations](https://www.nvidia.com/en-gb/learn/certification/ai-operations-professional), [AMD ROCm](https://www.amd.com/en/developer/resources/technical-articles/2026/announcing-the-rocm-certification-program.html)
- CNCF exams: [announcement of CKNE, KAIA and CKIE](https://www.cncf.io/announcements/2026/11/10/cncf-launches-certified-kubernetes-network-engineer-certification-ckne-to-advance-production-ready-networking-skills-for-ai-era/)
- AWS exams: [Machine Learning Engineer update](https://aws.amazon.com/blogs/training-and-certification/updates-to-aws-certified-machine-learning-engineer-associate-mla-c02/) and [Generative AI Developer](https://aws.amazon.com/certification/certified-generative-ai-developer-professional/)
