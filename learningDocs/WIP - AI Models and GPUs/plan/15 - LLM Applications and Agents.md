#ai-infra

# Plan: LLM Applications and Agents

> [!abstract] In one paragraph
> Language models (LLMs, large language models) become useful when they get documents, tools and limits. This subseries covers the platform under such applications: evaluation, the gateway in front of many models, retrieval, agents, tool protocols and sandboxes for code that a model wrote. It can be read right after the core of The Inference Platform, before the ML platform.

## After this you can
1. Build an evaluation gate that blocks a worse model, prompt or engine version, and explain its error bars.
2. Run an AI gateway with identity, token limits, routing, fallback and cost records per team.
3. Build a retrieval system, measure retrieval and answer quality separately, and size its index in memory.
4. Explain why an agent loads a model server differently from a chat user.
5. Host tools for agents with scoped identity, limits and an audit trail.
6. Run agents and model-written code in a sandbox with limited network, secrets, time and money.

## What you need first
- Subseries: [[02 - How AI Models Work]], [[06 - Inference Engineering]] and [[08 - The Inference Platform]] (core chapters).
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. Evaluation systems
Purpose: replace "it feels better" with evidence.

1. **What to evaluate** **(core)**: capability, task quality, safety, robustness, latency and cost; public benchmarks and their contamination; golden sets from real use; tests for engine changes and quantisation.
2. **Graders** **(core)**: exact and code based checks, human review, a model as judge, rubric design, judge bias, agreement measures, calibration against people.
3. **Statistics for evaluations** **(deep)**: sample size, confidence intervals, paired comparison, repeated runs, random sampling, many comparisons, minimum detectable change, A/B tests in production.
4. **Running evaluations as a platform service** **(core)**: harnesses, batch inference on spare GPUs, dataset versions, secret test sets, result store, gates in delivery, cost control.
5. **Evaluating retrieval and agents** **(deep)**: retrieval metrics apart from answer metrics, faithfulness to sources, whole task success versus steps, simulated environments, cost per solved task.

### B. The AI gateway
Purpose: one controlled door to many models.

6. **What an AI gateway adds** **(core)**: difference from an API gateway and from the inference scheduler behind it, common API shapes, streaming, translation between providers and its losses, where it sits, its own failure and latency.
7. **Identity, keys and quotas** **(core)**: user, team and workload identity, virtual keys, provider key custody, token based limits with unknown output length, budgets, fairness, priority.
8. **Routing, fallback and caching** **(core)**: by model, cost, region, data class and health; retries and mid-stream failure; semantic caching and its danger; prompt cache awareness; behaviour differences between fallback models.
9. **Gateway products and standards** **(core)**: Gateway API and its Inference Extension, Agent Router (earlier Envoy AI Gateway), agentgateway, kgateway, LiteLLM, managed options; comparison by criteria, not by popularity.

### C. Retrieval and knowledge
Purpose: give models facts they were not trained on.

10. **Embeddings and similarity** **(core)**: vectors as meaning, embedding models and their limits, dimensions, normalisation, distance measures, multilingual and image vectors, serving embeddings on CPU or GPU, reindex when the model changes.
11. **From documents to chunks** **(core)**: parsing, tables and scans, chunk size and overlap, metadata, deduplication, permissions, freshness, deletes, ingestion pipelines through queues such as Kafka.
12. **Vector indexes from the inside** **(deep)**: exact search, HNSW (graph index), inverted lists, product and binary quantisation, disk based indexes, recall versus latency versus memory, filters, updates; size formula: vectors times dimensions times bytes plus graph links.
13. **Vector databases in operation** **(core)**: pgvector, Qdrant, Milvus, OpenSearch and others; when Postgres is enough; sharding, replicas, backups, tenant separation, upgrades, GPU index building.
14. **The full retrieval chain** **(core)**: retrieval augmented generation (RAG), keyword and vector search together, reranking, query rewriting, context assembly, citations, long context as an alternative, latency budget, failure modes.
15. **Beyond simple retrieval** **(optional)**: agentic search, knowledge graphs, structured data and SQL generation, memory stores, multimodal documents.
16. **Permissions in retrieval** **(core)**: filter before search, not after the answer; copying access rules; deleted and revoked documents; leaks through vectors, caches and logs.

### D. Agents and tools
Purpose: run software in which a model chooses the next step.

17. **What an agent is to a platform** **(core)**: loop of model, tool and result; state; long tasks; workflow versus agent; token growth with each step; load patterns, many short bursts, prefix reuse; stop conditions.
18. **Tool protocols: MCP and others** **(core)**: Model Context Protocol, servers, tools, resources, transports, the stateless design of the 2026-07-28 revision, authorization with OAuth, agent to agent protocols, registries of servers, versioning.
19. **Operating tool servers** **(core)**: hosting, gateway for tools, identity on behalf of a user, scoped tokens, timeouts, idempotent actions, output size limits, audit, approval for dangerous actions.
20. **Agent runtimes and state** **(core)**: durable execution, checkpoints, queues, human approval, cancellation, memory, concurrency, cost and step budgets, tracing whole tasks.
21. **Sandboxes for model-written code** **(core)**: containers and why they may not suffice, gVisor, Kata Containers, Firecracker micro virtual machines, WebAssembly; warm pools, snapshots, egress rules, secrets kept outside, file handling; the Kubernetes Agent Sandbox project; GPU inside a sandbox.

> [!tip] Sensible stopping points
> - **After each section, (core) chapters only:** the four sections are independent branches. Evaluation is the best first one, because it gives the others a measure.
> - **After all (core) chapters:** you can run a platform for language model applications. Continue with [[16 - AI Security]] before opening it to many users.

## Practice
Memory plan for a 4 GB card: a 1.5B chat model at 4 bit takes about 1 GB, 8,000 tokens of 16 bit cache for a model with 28 layers and 2 key-value heads of size 128 take about 0.23 GB, a small embedding model (about 33M parameters at 16 bit) under 0.1 GB. All fit together with engine overhead if each server's memory share is capped.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Evaluation gate comparing 16 bit and 4 bit versions with confidence intervals | Evaluation and statistics | Yes, run one after the other |
| Gateway with two teams, token budgets, a local model and a mock provider that fails | Identity, limits, fallback | Yes |
| RAG over your own public notes with Postgres and pgvector, retrieval metrics first | Retrieval chain | Yes: index in host memory. 100,000 vectors of 384 dimensions at 32 bit are about 154 MB plus index |
| Compare exact search and HNSW for recall and latency | Index behaviour | Yes, CPU only |
| Write an MCP server in Go or Python with one read tool and one action that needs approval | Tools and identity | Yes; small models choose tools badly, a hosted model may be needed for good behaviour |
| Agent that runs code in gVisor or Kata with no network by default | Sandboxing | Yes, sandbox runs on CPU |
| Small tool gateway in Rust with identity, limits and audit | Gateway design | Yes, no GPU needed |
| Vector search in Rust: exact search first, then a small HNSW index, compared with pgvector | How an index trades recall for speed | Yes, CPU only |

## Suggested format
One growing example application, with a design choice table and a lab per part. Reason: products in this area change every few months, but the interfaces and questions stay.

## What moves fast
State checked on 2026-12-31.
- MCP: latest dated specification 2026-07-28; it removed protocol sessions and the start handshake and deprecated some features. A tracking page names 2027-03-30 as the next target (to verify).
- Envoy AI Gateway became Agent Router and moved to the Agentic AI Foundation in September 2026; kgateway moved its AI functions towards agentgateway.
- Kubernetes Agent Sandbox: `v1beta1` API and a 1.x example in the docs; exact current release to verify.
- AWS: Bedrock has the tiers Reserved, Priority, Standard and Flex; AgentCore isolates sessions in micro virtual machines; SageMaker offers managed MLflow. Quotas, regions and model lists: to verify when writing.

## Boundaries
- Scheduling of requests, model loading and autoscaling: [[08 - The Inference Platform]]. The gateway here deals with identity, policy and choice of provider.
- OAuth, OIDC and workload identity basics: the existing identity notes. Kubernetes policy, sandbox and tenancy basics: the existing Kubernetes security notes.
- Alignment research and model safety training are only named, not taught.
- Registries, pipelines, SageMaker and Bedrock as platforms, and splitting cost: [[14 - The ML Platform]].
- Prompt injection, guardrails and the strength of a sandbox as a boundary: [[16 - AI Security]]. Here sandboxes are built and run.

## Sources to start from
- [Gateway API Inference Extension: gateway implementations](https://gateway-api-inference-extension.sigs.k8s.io/implementations/gateways/) and [Agent Router joins AAIF](https://aaif.io/blog/agent-router-joins-aaif)
- [Model Context Protocol, changes in 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and [Kubernetes Agent Sandbox](https://github.com/kubernetes-sigs/agent-sandbox)
- Lewis and others, [Retrieval-Augmented Generation](https://arxiv.org/abs/2005.11401); Malkov and Yashunin, [HNSW](https://arxiv.org/abs/1603.09320); [pgvector](https://github.com/pgvector/pgvector)
- Anthropic, [How we contain Claude across products](https://www.anthropic.com/engineering/how-we-contain-claude)
