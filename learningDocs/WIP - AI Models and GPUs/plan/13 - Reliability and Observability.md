#ai-infra
# Plan: Reliability and Observability

> [!abstract] In one paragraph
> GPU servers fail far more often than ordinary servers, and they fail in stranger ways: a card disappears from the bus, a memory row wears out, one slow card holds back thousands, or a chip quietly computes a wrong number. This subseries teaches how accelerators and their networks fail, how to see it (metrics, logs, traces, error codes), how to accept new hardware, how to repair a fleet automatically, and how to run a model service with clear promises and calm incidents. It comes after inference, networks, storage, training and Slurm because you can only watch and repair a system whose normal behaviour you already understand.

## After this you can
1. Read a kernel log with an Xid (NVIDIA driver error code), say whether the application, the driver or the hardware is the likely cause, and name the next action.
2. Explain correctable, uncorrectable, contained and uncontained memory errors, and decide between restart, reset, reboot and vendor return.
3. Build a GPU dashboard that shows real work done, and explain why "GPU utilisation" alone misleads.
4. Write an acceptance test plan for a new node, a new rack and a new cluster, with pass limits and the reason for each limit.
5. Design an automatic loop of detect, cordon, drain, repair, test and return, with safety limits that stop it from emptying the cluster.
6. Set service level objectives for a streaming model API and alert on error budget burn, not on raw thresholds.
7. Find the slow worker in a distributed job with evidence, and compute the useful share of training time.
8. Write an incident review for a case where nothing crashed but the answers became worse.

## What you need first
- Subseries: [[03 - GPU and Accelerator Hardware]], [[04 - The GPU Software Stack]], [[06 - Inference Engineering]], [[07 - GPUs on Kubernetes]], [[09 - Networks for AI]], [[11 - Training and Fine-Tuning]], [[12 - Slurm and HPC Clusters]].
- Kubernetes notes: [[02 - Metrics and Monitoring]], [[03 - Events, Audit Logs and Tracing]], [[05 - Node Lifecycle, Heartbeats and Failure Handling]], [[06 - Troubleshooting Clusters and Nodes]], [[08 - Devices, GPUs and Dynamic Resource Allocation]].
- Networking notes: [[43 - Datacenter Transports]], [[46 - Measuring and Debugging Networks]].
- Tools used for storage of signals: [[victoriametrics]], [[victorialogs]], [[fluentbit]].

## Topics

### A. How this hardware fails
Purpose: a mental model of failure before any tool.

1. **Failure as normal operation** **(core)**: failure rate, mean time between failures, how rates add up with fleet size, why one failure stops a whole synchronous job, the bathtub curve (many early failures, a quiet middle, wear at the end), blast radius of a GPU, tray, rack, switch and power feed.
2. **A map of GPU server failures** **(core)**: GPU core, on-package memory, PCIe (the bus to the CPU), NVLink and NVSwitch (links between GPUs), network cards, optics, fans, pumps, power supplies, host memory, local disks, firmware, driver; hard, intermittent, degraded and silent failures.
3. **GPU memory errors** **(core)**: ECC (error correcting code), single and double bit errors, SRAM versus DRAM, volatile and aggregate counters, page retirement on older cards, row remapping on newer ones, pending remaps, error containment, what a reset really does, GDDR cards without ECC.
4. **Heat, power and clocks** **(core)**: thermal and power throttling, reading clock limit reasons, hot memory, power spikes of synchronous training, power caps, how a cooling fault first shows up as slowness.
5. **Failures of links and fabrics** **(core)**: NVLink errors and replays, NVSwitch SXid codes, Fabric Manager state, InfiniBand symbol errors and link flaps, RoCE (RDMA over Ethernet) losses and pause storms, dirty optics, wrong cabling, PCIe links that trained at lower width or speed.
6. **Silent data corruption** **(deep)**: chips that compute wrong results without any error, why training may hide it, signs in loss and gradient norms, checks by repeated computation, replay to find the bad card, checksums, limits of all screening, the effect on inference answers.
7. **What the public studies say** **(deep)**: the Llama 3 interruption table, the Delta supercomputer study of A100 and H100, ByteDance work on robust training and on silent corruption; how to compare studies with different definitions, and why rates should not be copied to your fleet.

### B. Codes, tools and first diagnosis
Purpose: go from symptom to likely cause in minutes.

8. **Reading Xid errors** **(core)**: where they appear, the official catalog, grouping by meaning: application faults (13, 31), cleanup (45), memory (48, 63, 64, 94, 95), NVLink (74 and the 144 to 150 family), lost from the bus (79), GSP firmware (119, 120), recovery action summary (154); first error versus follow-up errors.
9. **nvidia-smi, NVML and the bug report** **(core)**: NVML is the management library under the tools; health fields, recovery action, clocks, retired pages and remaps, topology, link counters, persistence, process list, what to collect before a reboot destroys the evidence.
10. **DCGM in depth** **(core)**: Data Center GPU Manager: host engine, groups and fields, background health watches, policies, diagnostic levels from quick to extended, plugins, exit codes, safe use beside running work, embedded versus standalone mode.
11. **AMD and TPU equivalents** **(core)**: AMD SMI, RAS (reliability, availability, serviceability) counters and AFID fault codes, bad page handling, ROCm Validation Suite, AGFHC field health check and who may obtain it, device metrics exporter; what a cloud TPU user can and cannot see.
12. **Host side evidence** **(core)**: kernel log, PCIe Advanced Error Reporting, machine check events, BMC (board controller) logs, Redfish sensors, NUMA and IOMMU mistakes, driver and firmware version drift, out-of-memory kills that look like GPU faults.
13. **Decision trees for common symptoms** **(core)**: GPU missing, job hangs in a collective, CUDA out of memory, NaN loss, sudden slowdown, container sees no device, node ready but useless; each tree ends in an action and an owner.

### C. Metrics that mean something
Purpose: see useful work, waste and danger.

14. **What GPU utilisation really measures** **(core)**: time with any kernel active versus engine active, SM active, tensor pipe active, memory active, power as a cheap truth signal, FLOPs utilisation, examples of 100 percent busy and nearly idle.
15. **The DCGM exporter on Kubernetes** **(core)**: fields file, mapping devices to pods, labels under time slicing, MIG (hardware partitions) and DRA (Dynamic Resource Allocation), profiling counters and their conflicts with profilers, permissions, scrape interval, series count and cost.
16. **Metrics of an inference server** **(core)**: time to first token, time between tokens, end-to-end latency, queue time, running and waiting requests, KV cache (stored attention state) use and hit rate, preemptions, batch size, tokens in and out, speculative decoding acceptance, histogram buckets that suit tokens.
17. **Metrics of a training job** **(core)**: step time and its parts, tokens per second, loss and gradient norm, data wait, collective time, checkpoint time and age, goodput (share of time that made lasting progress), effective training time, per-rank values without exploding series count.
18. **Metrics of the fabric and storage** **(core)**: per-link throughput, retransmits, congestion marks, pause frames, link flaps, optics levels, collective benchmarks as probes, storage latency during checkpoints, correlation by job, not only by host.
19. **Rack, cooling and power telemetry** **(deep)**: BMC and rack controller data, coolant flow, temperature and leak sensors, power shelves, joining facility data with job data, who owns each alarm.
20. **Dashboards and data design** **(core)**: views for fleet, node, job, model and tenant; joining GPU, pod, job and owner; retention and downsampling; recording rules; Grafana layouts; what to delete.

### D. Logs, traces and profiles
Purpose: follow one request or one training step.

21. **Tracing a model request** **(core)**: OpenTelemetry (open standard for traces, metrics and logs), its conventions for generative AI, spans for gateway, queue, prefill, decode, retrieval, tool calls and agents; streaming; context propagation; sampling long or costly requests.
22. **Prompts and answers as sensitive telemetry** **(core)**: what may be recorded, redaction, opt-in content capture, access, retention, tenant separation, debugging when you are not allowed to read user data.
23. **Watching quality in production** **(deep)**: canary prompts with fixed answers, evaluation on samples, drift in length, refusal and language, user signals, comparison across hardware types and versions, why ordinary uptime metrics miss bad answers.
24. **Continuous profiling and flight recorders** **(deep)**: low overhead profiling, PyTorch flight recorder for stuck collectives, stack dumps of all ranks, eBPF views of GPU calls, when to switch to a full profiler.

### E. From new hardware to a healthy fleet
Purpose: trust hardware only after proof, and keep proving it.

25. **Burn-in and acceptance tests** **(core)**: bring-up order, firmware baseline, single GPU, single node, pair, rack and full cluster tests; DCGM diagnostics, memory and link bandwidth, collective benchmarks, High Performance Linpack, a real model; duration, pass limits, comparison with peers, signed records.
26. **Health checks before, during and after jobs** **(core)**: passive and active checks, light and heavy checks, Slurm prolog and epilog, Kubernetes node conditions, startup gates, node problem detector, checks that harm running jobs, false positives.
27. **Automatic repair** **(core)**: states of a node, quarantine, cordon and drain, GPU reset versus reboot versus reimage, retest before return, circuit breakers and budgets, NVSentinel as a study object, GPU Operator and AMD remediation, manual override, audit trail.
28. **What AWS and other clouds do for you** **(core)**: EKS node monitoring agent and automatic node repair, SageMaker HyperPod health agent, deep health checks and node replacement on EKS and Slurm, CloudWatch and managed Prometheus, metrics of the EFA network adapter, scheduled maintenance events, replacing a faulty node inside a reservation; then Google Kubernetes Engine and Azure equivalents compared; what stays your duty and how to prove a fault to the provider.
29. **Stragglers and slow nodes** **(core)**: why the slowest rank sets the speed, finding it from per-rank timings, causes from heat to one bad cable, relative tests against peers, eviction policy, hot spares, slow replicas in inference.
30. **Surviving failures by design** **(core)**: checkpoint interval from failure rate and save cost, elastic restart, spare nodes, replica spread, retries that do not double the load, hedged requests, draining a server with long streams, loss of a zone or provider.
31. **Firmware, driver and version change** **(core)**: compatibility matrices, canary nodes, rolling change under long jobs, rollback limits, one bad host update as a fleet-wide outage, configuration drift detection.
32. **Spares, vendor returns and repair flow** **(core)**: RMA (return merchandise authorisation), field diagnostic evidence, remap failure as a criterion, tracking by serial number, repeat offenders, spare ratio from failure and repair time, data on returned parts, provider tickets when you rent.

### F. Promises, alerts and incidents
Purpose: turn signals into decisions.

33. **Service level objectives for AI** **(core)**: indicators for availability, first token, token pace, correctness and batch deadlines; percentiles by prompt length; goodput under objective; objectives for a training platform (queue time, lost hours); dependencies and shared budgets.
34. **Alerts people can trust** **(core)**: burn rate alerts, symptom before cause, node faults as tickets not pages, grouping by rack and switch, inhibition, dead man's switch, runbook per alert, reviewing noise.
35. **Capacity as a reliability problem** **(core)**: overload and queue collapse, load shedding, priorities, slow model start, quota errors, fallback to smaller models, loss of N nodes, links to capacity planning.
36. **Incident practice for AI systems** **(core)**: roles, first ten minutes, preserving evidence, mitigation before cause, communication, hardware vendor in the loop, quality incidents, blameless review, tracking follow-ups.
37. **Outage case studies** **(core)**: OpenAI December 2024 (telemetry change overloads Kubernetes control planes), OpenAI June 2025 (host update removes network from GPU nodes), Anthropic August and September 2025 (routing, bad server configuration and compiler bug degrade answers); for each: signal, delay, trigger, spread, fix.
38. **Chaos and game days** **(deep)**: safe fault injection with DCGM field injection, killed ranks, removed devices, link loss, throttled clocks and full disks; hypotheses, stop conditions, scoring.

> [!tip] Sensible stopping points
> - **After the (core) chapters of sections A to C:** you can diagnose a single node and build useful dashboards. This is enough to run a small inference service.
> - **After all (core) chapters:** you can accept, watch and repair a fleet and lead incidents. The (deep) chapters on silent corruption, facility telemetry, profiling and chaos can wait for a real need. Each chapter stands on its own.

## Practice
Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

Rule for all rows: about 3.5 GB of a 4 GB card is safe to use after driver and context overhead. A 0.5B model at 16 bit needs about 1 GB for weights; a 1.5B model at 4 bit about 0.8 to 1 GB; both leave room for cache.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Trigger Xid 13 or 31 with a small faulty CUDA C++ kernel (out of bounds access) and route the log line to an alert | Error codes, log pipeline, application versus hardware | Yes, on a test node with no other GPU work |
| Install the DCGM exporter, find which fields the card really supports, write that list down | Field support, exporter configuration | Small version: GeForce cards report basic fields; profiling fields are generally not supported, full set needs a data centre card |
| Dashboard with utilisation, clocks, power, temperature and memory during idle, memory copy and matrix multiply | Why utilisation misleads | Yes |
| Cap power or clocks and show the effect on tokens per second | Throttling and diagnosis | Yes, if the laptop or board firmware allows limits; otherwise create heat with a long load |
| Serve a 0.5B model with vLLM, scrape its metrics, load until the queue grows | Inference metrics, saturation | Yes: 1 GB weights plus cache |
| Trace gateway, server and one tool call with OpenTelemetry | Spans, context, redaction | Yes, tracing uses host memory |
| Define two objectives and burn rate alerts, then break them on purpose | Objectives and alert quality | Yes |
| Write a small controller in Go that taints a node on a simulated fault, tests it and returns it with a budget | Automatic repair and safety | Yes, faults can be simulated; the GPU is only used in the retest |
| Write a small Prometheus exporter in Rust on top of NVML, compare it with the DCGM exporter | Driver interface, field meaning, metric design | Yes |
| Write a memory pattern test and a bandwidth test (Rust program, C++ kernels), then compare with official tools | What a burn-in test really does | Yes: allocate about 3 GB and leave the rest free |
| Two CPU workers with one slowed down, find the straggler from per-rank timing | Synchronous training behaviour | Yes with the CPU backend; real collectives need 2 or more GPUs |
| Read ECC, remap and NVLink counters, run extended diagnostics | Data centre health tools | No, needs a rented data centre GPU; NVLink needs a node with several |
| Turn on node monitoring and repair on a small EKS cluster and simulate a fault | Managed repair and its limits | No for a real GPU fault (needs an EC2 GPU node); the control flow can be studied on CPU nodes |
| Full acceptance run on a rented 8 GPU node, compare with published values | Acceptance practice | No, needs a multi-GPU node for some hours |
| Inject wrong values into gradients of a tiny model and test detectors | Silent corruption | Yes: a 10M to 60M parameter model needs well under 2 GB |

## Suggested format
Failure cards (symptom, meaning, evidence, action, owner), decision trees, labs and annotated outage studies. Reason: this skill is used under time pressure, so the notes must work as a reference during an incident as well as a course.

## What moves fast
State checked on 2026-12-31.
- Xid catalog: a release 620 document dated 2026-11-11 exists, while the "latest" PDF seemed older. Always read the catalog for your driver branch. Xid 154 now carries the recommended recovery action.
- DCGM: four diagnostic levels in current docs; support outside data centre products is limited. Exact field support per GeForce model: to verify on the card.
- NVSentinel: documentation at v1.36.0; the default install only monitors, repair must be switched on.
- OpenTelemetry conventions for generative AI: still "Development", moved to their own repository in 2026. Expect renamed attributes.
- AMD: metrics exporter exports structured fault codes; the full AGFHC image needs approval by AMD; one security bulletin (AMD-SB-6031) concerns the exporter's open port. Details of automatic remediation in the AMD GPU Operator: to verify.
- AWS: HyperPod's health agent works on Slurm since September 2025 and on-demand deep health checks were announced in April 2026; EKS documents automatic node repair. Supported error types per GPU family: to verify.
- vLLM metric names change between releases: list them from your own server.
- Silent corruption research is active (two production papers at OSDI 2026).

## Boundaries
- General Kubernetes monitoring, logging and node lifecycle stay in the existing Kubernetes notes; here only what GPUs and models add.
- How the KV cache, batching or collectives work: [[06 - Inference Engineering]], [[11 - Training and Fine-Tuning]], [[09 - Networks for AI]]. Here: how to observe them.
- Profiling to make code faster belongs to [[05 - GPU Programming with CUDA]] and [[06 - Inference Engineering]].
- Offline evaluation systems belong to [[15 - LLM Applications and Agents]] and prompt safety to [[16 - AI Security]]; here only production signals of quality.
- Capacity models, spare budgets in money and facility design belong to [[17 - Data Centres, Capacity and Cost]].

## Sources to start from
- NVIDIA, [Xid Errors: working with the catalog](https://docs.nvidia.com/deploy/xid-errors/latest/analyzing-xid-catalog.html)
- NVIDIA, [GPU Memory Error Management: row remapping](https://docs.nvidia.com/deploy/a100-gpu-mem-error-mgmt/row-remapping.html) and [RMA policy](https://docs.nvidia.com/deploy/a100-gpu-mem-error-mgmt/rma-policy-thresholds-for-row-remapping.html), [GPU Debug Guidelines](https://docs.nvidia.com/deploy/gpu-debug-guidelines/)
- NVIDIA, [DCGM Diagnostics](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/dcgm-diagnostics.html) and [DCGM exporter](https://github.com/NVIDIA/dcgm-exporter)
- NVIDIA, [NVSentinel documentation](https://docs.nvidia.com/nvsentinel) and [Validate GPU cluster readiness before AI workloads land](https://developer.nvidia.com/blog/validate-gpu-cluster-readiness-before-ai-workloads-land/)
- AMD, [Device Metrics Exporter](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/latest/) and [GPU health check reference](https://instinct.docs.amd.com/projects/advanced-micro-devices-k8s-reference-arch/en/latest/reference/gpu-health-check.html)
- AWS, [EKS node health and automatic repair](https://docs.aws.amazon.com/eks/latest/userguide/node-health.html) and [HyperPod cluster resiliency](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-hyperpod-resiliency-slurm.html)
- OpenTelemetry, [semantic conventions for generative AI](https://github.com/open-telemetry/semantic-conventions-genai)
- Meta, [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783) and [How Meta keeps its AI hardware reliable](https://engineering.fb.com/2025/07/22/data-infrastructure/how-meta-keeps-its-ai-hardware-reliable/)
- [Story of Two GPUs: resilience of H100 and A100](https://arxiv.org/abs/2503.11901v3) (numbers differ between versions of the paper)
- ByteDance, [Robust LLM Training Infrastructure](https://arxiv.org/abs/2509.16293)
- OSDI 2026, [Online SDC detection, 35 million GPU hours](https://www.usenix.org/conference/osdi26/presentation/lei) and [SDCs in the Wild](https://www.usenix.org/conference/osdi26/presentation/zheng)
- Google, [Cores that don't count](https://research.google/pubs/pub50337/) and [SRE Workbook: alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
- Outage reports: [OpenAI, December 2024](https://status.openai.com/incidents/ctrsv3lwd797/write-up), [OpenAI, June 2025](https://status.openai.com/incidents/01JXCAW3K3JAE0EP56AEZ7CBG3/write-up), [Anthropic, three recent issues](https://www.anthropic.com/engineering/a-postmortem-of-three-recent-issues)
