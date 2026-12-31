#ai-infra

# Plan: AI Models and GPUs

> [!abstract] What this is
> - The plan for a large series on AI infrastructure for engineers who already know Linux, Kubernetes and networks, and are new to AI.
> - It covers all branches of the field in depth: serving models, GPU clusters, training, the tools around the models, networks, storage, reliability, security, data centres and cost.
> - Maths 1 is written, the other subseries are only planned. The order and the lists can still change.

This folder is temporary. When a subseries is written, its plan file is removed.

## Order

| No. | Subseries | Why it is there | Topics | Core |
|---|---|---|---|---|
| 01 | [[01 - Maths 1 - Sizing and Debugging]] | Everything later is an argument about size, speed and waiting. This gives the numbers. | 33 | 27 |
| 02 | [[02 - How AI Models Work]] | You cannot run a workload well without knowing why it needs memory and bandwidth. | 48 | 39 |
| 03 | [[03 - GPU and Accelerator Hardware]] | Explains the limits that software cannot remove. | 46 | 38 |
| 04 | [[04 - The GPU Software Stack]] | Drivers, CUDA versions, frameworks, containers and profiling. | 44 | 35 |
| 05 | [[05 - GPU Programming with CUDA]] | Writing kernels, with Rust around them. Can be done later or in parallel. | 21 | 15 |
| 06 | [[06 - Inference Engineering]] | One server, understood and tuned to the end. The heart of the series. | 64 | 33 |
| 07 | [[07 - GPUs on Kubernetes]] | From one server to a shared cluster. | 43 | 24 |
| 08 | [[08 - The Inference Platform]] | From a cluster to a service: routing, scaling, many models and teams. | 59 | 33 |
| 09 | [[09 - Networks for AI]] | The link between GPUs decides what many GPUs are worth. | 54 | 36 |
| 10 | [[10 - Storage and Data for AI]] | Weights, datasets, checkpoints and caches: the data has to arrive in time. | 46 | 36 |
| 11 | [[11 - Training and Fine-Tuning]] | Needs the network and storage parts, and shows where the models come from. | 57 | 40 |
| 12 | [[12 - Slurm and HPC Clusters]] | How many large GPU clusters are run, and how that meets Kubernetes. | 49 | 41 |
| 13 | [[13 - Reliability and Observability]] | What fails, how to see it early, and how to repair it. | 38 | 32 |
| 14 | [[14 - The ML Platform]] | From data to monitored model, for teams that build models. | 33 | 30 |
| 15 | [[15 - LLM Applications and Agents]] | Evaluation, gateways, retrieval, agents and sandboxes. | 21 | 17 |
| 16 | [[16 - AI Security]] | What can be attacked, what holds, and what does not. | 24 | 18 |
| 17 | [[17 - Data Centres, Capacity and Cost]] | What it costs, how to plan it, and what the building must provide. | 41 | 39 |
| 18 | [[18 - Maths 2 - Reading Research Papers]] | Opens the research papers. Its first parts can be read any time after How AI Models Work. | 44 | 24 |
| 19 | [[19 - Putting It Together]] | Designs, case studies, drills and a capstone project. Its branch map can be read first. | 51 | 41 |
| | **Total** | | **816** | **598** |

The numbers count topics, not notes. When a subseries is written, two to four related topics usually become one note.

## Two tracks

Theory and practice run side by side, so that something can be tried from the beginning and each piece of theory is soon used. Inside a track the order matters. Between the tracks you can switch at any time, except where an arrow says that one part needs the other.

```mermaid
flowchart LR
  subgraph U["Track 1: understand"]
    M1[01 Maths 1] --> MO[02 Models] --> HW[03 Hardware] --> SW[04 Software stack] --> CU[05 GPU programming]
    NW[09 Networks] --> TR[11 Training] --> SL[12 Slurm]
    ST[10 Storage] --> TR
    M2[18 Maths 2]
  end
  subgraph B["Track 2: build"]
    IE[06 Inference engineering] --> GK[07 GPUs on Kubernetes] --> IP[08 Inference platform]
    RE[13 Reliability] --> ML[14 ML platform] --> AP[15 Applications and agents] --> SE[16 AI security] --> DC[17 Data centres and cost] --> CA[19 Putting it together]
  end
  MO --> IE
  SW --> GK
  HW --> NW
  IP --> RE
  IP --> AP
  MO --> M2
  TR --> ML
  SL --> CA
```

A first loop for the impatient: Maths 1, then the core topics of How AI Models Work, then the first part of Inference Engineering with one small model on one small card.

## Branches of the field

[[19 - Putting It Together]] opens with a map of the branches: inference platform, GPU cluster engineering, ML platform, training infrastructure, performance engineering, AI networking, AI storage, HPC scheduling, reliability, applications and agents, security, capacity and cost, data centre engineering, edge inference and accelerator compilers. For each it names the subseries that matter most. The inference platform comes first in the order. No branch is shortened for it.

## Practice in three stages

| Stage | What you need | What it covers |
|---|---|---|
| 1. One small card | One GPU with 4 GB | Small language models, quantisation, engines, CUDA code, profiling, sharing by time slicing, GPUs on Kubernetes, routing with several small or simulated servers |
| 2. Short rentals | A data centre card or a multi-GPU server for a few hours at a time | Splitting a model over GPUs, MIG (dividing one GPU into isolated parts), NVLink, FP8, detailed GPU metrics, fast networks between servers, AWS Trainium |
| 3. More memory at home | A larger card, if stage 1 has shown a need | Larger models all day, longer contexts, fine-tuning of small models |

Every plan file has a Practice table that says for each exercise whether it fits 4 GB. The exercises for stage 2 should be collected, prepared on the small card and then done in one session. Whether to buy is best decided after Inference Engineering, with measured limits. [[17 - Data Centres, Capacity and Cost]] has the method for the comparison.

## Rules for the later chapters

- NVIDIA in depth, AMD and Google TPU in comparison. AWS first among the clouds, Google Cloud second, Azure in comparison.
- Every topic can be read on its own, and every subseries names a sensible stopping point.
- Facts that change fast (products, versions, prices) are checked again on the day a chapter is written. Many of them come from search results so far, and each plan file lists what has to be verified.
- The format differs between subseries. Each plan file proposes one, and it is agreed before writing starts.
- Existing notes on Kubernetes and Networking are linked, not repeated.

## Decided

| Question | Decision |
|---|---|
| GPU programming | Its own subseries |
| The platform around the models | Three subseries: ML platform, applications and agents, security. Rules and cost attribution belong to the ML platform |
| Inference Engineering | Stays one subseries, with a stopping point before the special workloads |
| Reinforcement learning infrastructure | Stays inside training for now |
| Edge inference | One outline chapter |
| Research papers | One short note for each paper that was read |
| Rented GPUs | Used for a few prepared sessions |

## Languages

- **Rust** is the first choice for compiled code: engines, servers, routers, tools and host programs for the GPU.
- **C++** is used where Rust is not possible or where C++ is clearly the better tool: GPU kernels, extensions of PyTorch and of engines, plugins whose interface is C++.
- **Python** for models, experiments and glue. **Go** for Kubernetes controllers and plugins, because the libraries of that world are Go.
