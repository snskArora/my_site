#ai-infra

# Plan: AI Security

> [!abstract] In one paragraph
> AI systems keep all the old security problems and add new ones: text can act as an instruction, a model file can run code, an agent acts with somebody's rights, and one expensive card is shared by strangers. This subseries treats the security of AI systems as a branch of its own, for the engineer who builds and runs the platform. It comes after the platforms because it needs to know every part that is to be protected.

## After this you can
1. Write a threat model for a shared GPU platform and for an agent, and say which risks remain.
2. Explain why prompt injection is not solved by filters, and change a design so that a successful injection does little harm.
3. Build a path on which only known and signed models reach production.
4. Choose an isolation level for tenants on GPUs and defend it.
5. Explain what confidential computing proves and what it does not.
6. Detect and handle an incident with a hijacked agent, a leaked key or a stolen model.

## What you need first
- Subseries: [[07 - GPUs on Kubernetes]], [[08 - The Inference Platform]], [[14 - The ML Platform]] and [[15 - LLM Applications and Agents]] (core chapters).
- The existing Kubernetes security notes and the identity notes.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. Foundations
Purpose: separate what is new from ordinary security.

1. **Threat model of an AI platform** **(core)**: assets, actors, trust boundaries, OWASP lists for language model and agent applications, MITRE ATLAS, what is new and what is ordinary cloud security.
2. **Trust boundaries in an AI system** **(core)**: following one request through gateway, prompt, retrieval, model, tool and log; where data turns into instruction; who acts with whose rights; data classes; a drawing method that is reused in every later chapter.
3. **Secure design of AI services on AWS** **(core)**: account layout, IAM roles for pods and for agents, private endpoints, key management, EC2 instance attestation and Nitro, isolation of GPU nodes in EKS, audit trail; Google Cloud and Azure equivalents compared.

### B. Supply chain
Purpose: know that what runs is what was meant to run.

4. **Supply chain of models** **(core)**: code execution through pickle files, safetensors, remote code flags, chat templates, poisoned weights and data, look-alike names, scanning limits, signing with OpenSSF Model Signing, admission checks, vulnerable engines and drivers.
5. **Software around the model** **(core)**: Python packages and wheels, engine and driver advisories, container images with CUDA, custom operators, notebooks as a way in, patching when an engine changes every few weeks.
6. **Training data and pipelines as targets** **(deep)**: who may write to a dataset, poisoned sources, tampered checkpoints, protection of labels and evaluation sets, provenance records from data to weights.
7. **A trusted path to production** **(core)**: mirror, scan, sign, evaluate, admit; policy checks in the cluster, exceptions, emergency replacement of a model.

### C. Applications and agents
Purpose: build so that a deceived model cannot do much.

8. **Prompt injection and data theft** **(core)**: direct and indirect attacks, the mix of private data, untrusted text and a way out, why filters are not a boundary, design patterns, privilege separation, tool approval, egress control, tests by red teams.
9. **Rights of an agent** **(core)**: acting for a user against acting as a service, short-lived and narrow tokens, approval of dangerous steps, limits on money and time, separation of reading and acting, chains of agents.
10. **Security of tools and tool servers** **(core)**: hostile tool descriptions and results, servers from strangers, confused deputy, command and request injection in tools, output that the next system trusts, inventory of tool servers.
11. **Retrieval as an attack path** **(core)**: planted documents, leaks across permissions, vectors that reveal text, caches shared between users, deletion that is really complete.
12. **Guardrails** **(core)**: input and output classifiers, policy models, structured output, personal data detection, streaming checks, latency and cost, false positives, fail open or closed, what guardrails cannot promise.

### D. Isolation
Purpose: share hardware without sharing secrets.

13. **Isolation of tenants on GPUs** **(core)**: whole GPU, MIG, time slicing and process sharing compared as security boundaries, memory cleanup, side channels through shared caches and prefix cache timing, container toolkit escapes (CVE-2025-23266), Rowhammer on GDDR6, bare metal reuse and firmware, network and storage separation of GPU nodes.
14. **Sandboxes as a boundary** **(core)**: what containers, gVisor, Kata and micro virtual machines each protect against, kernel and driver surface when a GPU is passed in, network and metadata access, how escapes were found in the past, how to test a sandbox.
15. **Network and storage of GPU clusters** **(deep)**: RDMA networks and their weak access control, partition keys, shared file systems, management network and board controllers, node reuse between tenants.
16. **Confidential computing on GPUs** **(deep)**: trusted execution environments, encrypted path between CPU and GPU, attestation (proof of what runs), key release, Confidential Containers, multi-GPU limits, performance cost, what the operator can still see.

### E. Models and data as targets
Purpose: protect what is worth stealing.

17. **Attacks on models and data** **(deep)**: poisoning and backdoors, membership inference, inversion, adversarial inputs, model theft through the API, denial of service by expensive prompts, defences and their real strength.
18. **Protecting weights and prompts** **(core)**: encryption, key custody, limited egress, insider access, model extraction, logs and crash dumps, retention, customer data in fine-tuning.
19. **Personal data in AI systems** **(core)**: prompts and logs, fine-tuning on customer data, memorised data, retention and deletion, redaction and its errors, regional limits, what to promise and what not.

### F. Operations
Purpose: find out, react, improve.

20. **Security operations for AI** **(core)**: red team exercises, detection rules for gateways, agents and GPU nodes, abuse handling, engine and driver patching, incident response with leaked weights or a hijacked agent, evidence.
21. **Red teaming as a practice** **(deep)**: goals and rules of a test, attack libraries and automated attackers, measuring success rates honestly, tests in delivery, handling of findings, only against systems that you own or may test.
22. **Detection and logging** **(core)**: which events of gateway, agent, sandbox and node to keep, signals of abuse and key theft, privacy of the logs themselves, alerts that somebody can act on.
23. **Exercises** **(core)**: a hijacked agent, a leaked provider key, a poisoned model from a public hub, a container escape on a GPU node; first hour, evidence, communication, repair.
24. **Known incidents and research, read critically** **(deep)**: public cases with source, what really happened, what was only shown in a laboratory, what changed since.

> [!tip] Sensible stopping points
> - **After sections A to C, (core):** you can review an application or an agent platform.
> - **After all (core) chapters:** you can own the security of a shared AI platform. The (deep) chapters lead into research and testing.

## Practice
| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Attack your own RAG with a hidden instruction in a document, then change the design | Prompt injection | Yes |
| Unsafe pickle demo in a throwaway virtual machine, then admission rule for signed safetensors | Model supply chain | Yes, no GPU needed |
| Compare MIG and time slicing as isolation | GPU tenant borders | Small version: time slicing only. MIG needs a supported data centre card |
| Confidential container with GPU attestation | Confidential computing | No, needs supported CPU and data centre GPU |
| Threat model of your own small platform, one page, then a review after one month | Method | Yes, paper work |
| Agent with one dangerous tool: injection through a tool result, then approval, narrow token and egress rule | Rights of an agent | Yes, a small model is enough to show the flow |
| Policy that admits only signed models from an own registry | Trusted path | Yes, no GPU needed |
| Small egress filter or audit proxy for agents in Rust | Control outside the model | Yes, no GPU needed |

## Suggested format
Threat model, attack in a laboratory of your own, defence, test of the defence. Reason: a defence is only believed after the attack was seen to work without it. Every attack stays inside systems that belong to the reader.

## What moves fast
State checked on 2026-12-31.
- GPU confidential computing on EC2: instance attestation covers GPU instances, use of NVIDIA's own GPU attestation there is to verify.
- NVIDIA Confidential Containers reference architecture is generally available; all GPUs of a host must be in confidential mode. Supported platforms change per release.
- OWASP: Top 10 for Agentic Applications 2026 published in December 2025. A newer language model list than 2025 is reported by press: to verify.
- GDDR6 Rowhammer: reports from August 2026 claim that ECC can be bypassed. Read the paper before giving advice.

## Boundaries
- Building sandboxes, gateways and retrieval: [[15 - LLM Applications and Agents]]. Here only their strength and their attacks.
- GPU sharing mechanics: [[07 - GPUs on Kubernetes]]. Regulation, governance and records: [[14 - The ML Platform]].
- Kubernetes hardening, pod security, secrets, image signing and break-glass access: the existing Kubernetes security notes. OAuth and OIDC: the existing identity notes.
- Alignment research and model safety training are only named, not taught.

## Sources to start from
- OWASP, [LLM risks](https://genai.owasp.org/llm-top-10/) and [Top 10 for Agentic Applications 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/)
- [Design Patterns for Securing LLM Agents against Prompt Injections](https://arxiv.org/abs/2506.08837) and [Defeating Prompt Injections by Design](https://arxiv.org/abs/2503.18813)
- [OpenSSF Model Signing specification](https://github.com/ossf/model-signing-spec) and [safetensors](https://github.com/safetensors/safetensors)
- NVIDIA, [Confidential Containers reference architecture](https://docs.nvidia.com/confidential-computing/containers/reference-architecture); Wiz, [NVIDIAScape, CVE-2025-23266](https://wiz.io/blog/nvidia-ai-vulnerability-cve-2025-23266-nvidiascape); [GPUHammer](https://www.arxiv.org/abs/2507.08166)
- Anthropic, [How we contain Claude across products](https://www.anthropic.com/engineering/how-we-contain-claude)
- NIST, [AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) and [Generative AI Profile](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf)
- MITRE ATLAS, knowledge base of attacks on AI systems: link to verify when writing
