#ai-infra

# Plan: The ML Platform

> [!abstract] In one paragraph
> A trained model is not yet a product, and a team of data scientists is not helped by a cluster alone. This subseries covers the platform they work on: self-service, datasets and features, training as a service, pipelines, registries, delivery, serving of models that are not chat models, monitoring, the cloud platforms, and the rules and costs that belong to it. It comes after serving, training and reliability because it joins them for many teams.

## After this you can
1. Describe the users of an ML platform, their paths, and which parts to build, buy or leave out.
2. Build one repeatable path from data snapshot to monitored model, with retraining, on Kubernetes, and explain the same path on SageMaker.
3. Offer training as a service over Kubeflow Trainer, Ray or Slurm, with queue feedback and logs for the user.
4. Say exactly which weights, template, engine and data are behind a running model.
5. Detect that a model in use has become worse, and lead the alert to retraining or rollback.
6. Attribute GPU, token and shared costs to a team, and explain the part that cannot be attributed fairly.

## What you need first
- Subseries: [[02 - How AI Models Work]], [[07 - GPUs on Kubernetes]], [[08 - The Inference Platform]], [[10 - Storage and Data for AI]], [[11 - Training and Fine-Tuning]], [[13 - Reliability and Observability]].
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.

## Topics

### A. The platform as a product
Purpose: know whom you serve before choosing tools.

1. **Users and their paths** **(core)**: application developer, data scientist, model trainer, evaluator, security reviewer, finance; what each wants first; support load; platform measures such as time to first answer and time to first training run.
2. **The reference map** **(core)**: control plane and data plane, model, data, knowledge and tool planes; which systems hold truth; build, buy and open source options; a small platform for ten people versus one for thousands; hidden technical debt in machine learning systems.
3. **Self-service and golden paths** **(core)**: catalog and templates, quotas and approvals, safe defaults, portal versus GitOps, escape hatches, deprecation of models.
4. **Building the platform API** **(core)**: custom resources and controllers in Go as the product interface, a Python SDK (software development kit) on top, jobs, services and evaluations as objects, status and errors users understand, versioning, multi-cluster control, conformance tests.
5. **Tenancy of the platform** **(core)**: organisations, projects and roles, namespaces or clusters per team, quota trees, shared and dedicated nodes, data borders, onboarding by automation.

### B. Data, features and feedback
Purpose: the part of an ML platform that decides model quality.

6. **Datasets as versioned products** **(core)**: raw, cleaned and training sets, table formats and object storage, snapshots, schema and quality checks, lineage, access, deletion requests, train and test leaks.
7. **Feature stores** **(core)**: what a feature is, offline and online store, point-in-time correct joins, training and serving skew, freshness, streaming features from Kafka, Feast as study object, when a feature store is too much.
8. **Labels and human feedback** **(core)**: labelling tools, instructions and agreement between people, preference data, feedback from production, synthetic data and its risks.
9. **Data preparation at scale** **(deep)**: Spark, Ray Data and similar engines, text, image and audio preprocessing, deduplication, tokenisation jobs, CPU and GPU stages in one pipeline, backpressure.

### C. Development and training as a service
Purpose: from idea to repeatable run.

10. **Workspaces and notebooks** **(core)**: hosted notebooks and remote development, GPU per session versus shared, idle shutdown, images and package caches, data access, secrets, moving from notebook to job.
11. **Training jobs as a service** **(core)**: one interface over Kubeflow Trainer, Ray and Slurm, images, launch configuration, queue feedback, logs and metrics, restart rules, distributed debugging access for users.
12. **Ray on Kubernetes** **(core)**: tasks, actors, object store, KubeRay resources, Ray Train, Tune, Data and Serve, autoscaling, failure behaviour, one cluster per job or shared, when Ray adds more trouble than value.
13. **Hyperparameter search and experiment tracking** **(core)**: search methods, early stopping, budget; runs, parameters, metrics, artefacts, comparison, naming, retention; MLflow and hosted options; link to scheduler jobs and cost.
14. **Pipelines and orchestration** **(core)**: Kubeflow Pipelines, Argo Workflows, Airflow, Flyte, Metaflow; steps, caching, retries, large artefacts, GPU steps in queues, triggers; comparison by criteria; when a plain job is enough.

### D. Models as managed artefacts
Purpose: know exactly what runs and where it came from.

15. **What a model release contains** **(core)**: weights, configuration, tokenizer, chat template, generation settings, adapters, quantised variants, engine version, licence, model card; why a changed template is a new release.
16. **Registries and hubs** **(core)**: Hugging Face Hub, MLflow, Kubeflow Hub (earlier Model Registry), SageMaker registry, OCI registries (the container image standard) for models, ModelPack, mirrors and air-gapped sites, stages versus aliases, garbage collection.
17. **Lineage, provenance and licences** **(core)**: links between data, code, run, weights, evaluation and deployment; content hashes; model and data licences; adapters inherit limits; bill of materials for AI; reproducibility and where it ends.
18. **Continuous delivery for models and prompts** **(core)**: model, prompt, engine and index as versioned parts, promotion with evaluation gates, shadow traffic, canary by quality, rollback with large weights, GitOps limits, continuous training triggers.

### E. Models that are not chat models
Purpose: most company models are small and must still run well.

19. **Serving classical and deep models** **(core)**: tabular models, ranking, vision, speech, forecasts; ONNX Runtime, NVIDIA Triton, KServe; dynamic batching without tokens; CPU or GPU; many small models on one GPU.
20. **Batch, online and streaming prediction** **(core)**: scoring tables, request serving, scoring events from Kafka, consistency between paths, backfills, latency and cost.
21. **Recommendation and ranking systems** **(deep)**: candidate search and ranking, huge embedding tables, online learning, freshness, why their hardware needs differ from language models.
22. **Monitoring models in use** **(core)**: data drift, concept drift, late labels, slices, performance estimates without labels, alerts that lead to retraining or rollback, feedback loops.

### F. Cloud ML platforms
Purpose: know what can be bought, AWS first.

23. **Amazon SageMaker AI in depth** **(core)**: studio, training jobs, pipelines, registry, managed MLflow, endpoints and inference components, HyperPod on EKS and Slurm, training plans; network and identity set-up; what is hidden, what is locked in, how it joins your own EKS platform.
24. **Amazon Bedrock in depth** **(core)**: model access, service tiers (Reserved, Priority, Standard, Flex), quotas, cross-region use, batch, prompt caching, custom model import, Guardrails, knowledge bases, private endpoints, logging, cost records.
25. **Amazon Bedrock AgentCore** **(core)**: runtime with one micro virtual machine per session, gateway for tools, identity, memory, code interpreter, observability; which duties stay with you; comparison with the same parts on Kubernetes.
26. **Google Cloud and Azure compared** **(core)**: Google's Gemini Enterprise Agent Platform (earlier Vertex AI) with Google Kubernetes Engine and TPUs; Microsoft Foundry and Azure Machine Learning; a service by service table; portable and non-portable parts.
27. **Managed, own or mixed** **(core)**: decision criteria, exit cost, data location, one interface over several back ends, moving a workload from a managed service to EKS and back.

### G. Joining the ML platform
Purpose: one full path from data to monitored model.

28. **End-to-end walk** **(core)**: data snapshot, features, training, evaluation, registration, delivery, serving, monitoring and retraining as one traced flow; ownership at each border; what to automate first.
29. **ML platforms in public reports** **(deep)**: Uber Michelangelo and later platforms, Google's MLOps levels, the AWS Machine Learning Lens; what aged well, what language models changed.

### H. Rules and money
Purpose: make the platform answerable.

30. **Governance in outline** **(core)**: inventory of systems, risk classes, model and system cards, approvals, human oversight, incident reporting, NIST AI Risk Management Framework, ISO/IEC 42001, evidence produced by the platform.
31. **Regulation in outline** **(core)**: EU AI Act roles, risk classes and dates, general purpose model duties, privacy law and data location, copyright, export limits on accelerators; which engineering records help; where legal advice starts.
32. **Cost attribution** **(core)**: cost per GPU hour, token, request and task; allocated versus used; idle and shared cost; input, cached and output tokens; showback and chargeback; OpenCost, FOCUS billing format; gaming of metrics.
33. **Platform measures and operating model** **(core)**: adoption, lead time, reliability, spend, satisfaction; team shapes, support, on-call borders between platform, model and application teams, retirement of old models.

> [!tip] Sensible stopping points
> - **After the (core) chapters of sections A to D:** you can design and run an ML platform on Kubernetes.
> - **After sections E to G:** you can also run classic models and judge the cloud platforms.
> - The section on rules and money stands on its own and also serves [[15 - LLM Applications and Agents]].

## Practice
| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Registry with one model in three quantised versions, hashes, licence and evaluation link | Release content and lineage | Yes, storage work |
| Platform API: a `ModelService` or `TrainingJob` custom resource with a controller in Go and a small Python SDK | Platform as product | Yes, no GPU needed for the controller |
| Feature store with a Kafka stream, show a wrong join and the point-in-time correct one | Features and skew | Yes, CPU and disk work |
| Drift monitor for a small tabular model that triggers a retraining pipeline | Monitoring and continuous training | Yes, CPU or GPU |
| Ray cluster on Kubernetes with one data stage on CPU and one embedding stage on GPU | Mixed pipelines | Yes: embedding model under 0.1 GB |
| Serve ten small models on one GPU and measure interference | Dense serving | Yes: ten vision models of about 100 MB each need about 1 GB plus one shared process context |
| Same model through Bedrock custom import or SageMaker and on your own server, compare duties, latency and cost | Managed or own | No for the managed side (cloud account, no own GPU); own side fits with a small model. Supported model types: check first |
| Fine-tuning pipeline: data check, small LoRA run, evaluation, registration, deployment by GitOps | Whole life of a model | Small version: 0.5B model (1 GB at 16 bit) with small adapters and short sequences |
| Monthly cost report per team from metrics, with an idle line | Attribution | Yes |

## Suggested format
One growing example platform, with a design choice table and a lab per part. Reason: the tools change every few months, but the questions and interfaces stay.

## What moves fast
State checked on 2026-12-31.
- AWS: Bedrock has the tiers Reserved, Priority, Standard and Flex; AgentCore isolates sessions in micro virtual machines; SageMaker offers managed MLflow. Quotas, regions and model lists: to verify when writing.
- Google renamed Vertex AI to Gemini Enterprise Agent Platform (April 2026) and Microsoft renamed Azure AI Foundry to Microsoft Foundry. Expect old names in documents. State of Azure Machine Learning: to verify.
- Kubeflow Model Registry is now Kubeflow Hub and includes model and MCP catalogs; a stable v1 is announced, not confirmed.
- EU AI Act: the 2026 amendment (Regulation (EU) 2026/1744 according to search results) moved stand-alone high-risk duties to 2027-12-02 and product-embedded ones to 2028-08-02. Read the legal text again before writing.
- FOCUS 1.5, with token and model fields, was ratified in December 2026; provider support is still thin.

## Boundaries
- Evaluation, gateways, retrieval and agents: [[15 - LLM Applications and Agents]]. Security of all of it: [[16 - AI Security]].
- Data formats, caches and distribution of weights: [[10 - Storage and Data for AI]].
- Serving engines and language model endpoints on EKS: [[06 - Inference Engineering]] and [[08 - The Inference Platform]]. Cloud GPU purchase options: [[17 - Data Centres, Capacity and Cost]].
- Training methods: [[11 - Training and Fine-Tuning]]. Here only the pipeline around them.
- OAuth, OIDC and workload identity basics: the existing identity notes. Kubernetes policy, sandbox and tenancy basics: the existing Kubernetes security notes.
- Hardware prices, depreciation and break-even: [[17 - Data Centres, Capacity and Cost]].

## Sources to start from
- Sculley and others, [Hidden Technical Debt in Machine Learning Systems](https://papers.nips.cc/paper/2015/hash/86df7dcfd896fcaf2674f757a2463eba-Abstract.html) and Uber, [Michelangelo](https://www.uber.com/en-CH/blog/michelangelo-machine-learning-platform/)
- [Kubeflow Hub](https://www.kubeflow.org/docs/components/hub/overview/), [Kubeflow Trainer](https://www.kubeflow.org/docs/components/trainer/overview/), [KubeRay](https://docs.ray.io/en/latest/cluster/kubernetes/index.html), [Feast](https://docs.feast.dev), [MLflow](https://www.mlflow.org/docs/latest/genai.md), [ModelPack](https://github.com/modelpack/model-spec)
- AWS, [Machine Learning Lens](https://docs.aws.amazon.com/wellarchitected/latest/machine-learning-lens/machine-learning-lens.html), [SageMaker HyperPod](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-hyperpod.html), [Bedrock service tiers](https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html), [AgentCore](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html)
- NIST, [AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) and [Generative AI Profile](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf)
- European Parliament, [Digital Omnibus on AI](https://www.europarl.europa.eu/legislative-train/package-digital-package/file-digital-omnibus-on-ai)
- FinOps Foundation, [FOCUS for AI](https://focus.finops.org/technology-categories/focus-for-ai/) and [OpenCost inference cost tracking](https://www.cncf.io/blog/2026/08/05/opencost-1-121-0-first-of-a-kind-kubernetes-inference-cost-tracking/)
