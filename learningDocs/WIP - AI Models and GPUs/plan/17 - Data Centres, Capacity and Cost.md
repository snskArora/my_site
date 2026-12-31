#ai-infra
# Plan: Data Centres, Capacity and Cost

> [!abstract] In one paragraph
> A GPU cluster is limited by power, cooling, floor strength, delivery times and money long before it is limited by software. This subseries teaches the physical site, the ways to get capacity (cloud with AWS first, specialised GPU clouds, colocation, own hardware), how to plan how much is needed, and how to calculate an honest cost per GPU hour and per token. It comes late because every number depends on earlier subjects: speed of inference and training, network and storage design, failure rates and the overhead of a platform.

## After this you can
1. Estimate power, heat, cooling and rack count for a given GPU cluster and list what the building must provide.
2. Explain air, rear door, direct to chip and immersion cooling, and the point where each stops being enough.
3. Turn a demand forecast into a number of GPUs with headroom for peaks, failures and maintenance.
4. Choose between on-demand, spot, reservations, Capacity Blocks, training plans and commitments on AWS for a given workload, and name the closest option on Google Cloud and Azure.
5. Calculate cost per GPU hour for owned hardware and cost per million tokens for a service, and show which input matters most.
6. Compare an API, cloud, a GPU cloud, colocation and ownership for one workload with the same assumptions, including the contract terms.
7. Find idle or wasted GPU time and put a value on each cause.
8. Decide between buying and renting for a small learning cluster with written criteria instead of a feeling.

## What you need first
- Subseries: [[01 - Maths 1 - Sizing and Debugging]], [[03 - GPU and Accelerator Hardware]], [[06 - Inference Engineering]], [[08 - The Inference Platform]], [[09 - Networks for AI]], [[10 - Storage and Data for AI]], [[11 - Training and Fine-Tuning]], [[13 - Reliability and Observability]], [[14 - The ML Platform]].
- Existing notes: [[42 - Datacenter Networks]], [[09 - Cost and Efficiency]] (Kubernetes), [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

## Topics

### A. The physical site
Purpose: understand what stands between a purchase order and a working cluster.

1. **From grid to chip** **(core)**: substation, transformers, switchgear, UPS (battery backup), generators, busways, power shelves, on-board conversion; losses at each step; single and three phase; kW versus kVA; breaker limits and derating; redundancy names N, N+1, 2N.
2. **Power of an AI rack** **(core)**: thermal design power of GPU, node, rack and scalable unit; nameplate versus measured; fast load swings of synchronous training and ways to smooth them; power capping; oversubscription of power; the move from 54 V to 800 V direct current racks.
3. **Heat and air cooling** **(core)**: watts in equals heat out, airflow and temperature rise, hot and cold aisles, containment, computer room units, rear door heat exchangers, noise, density limits of air.
4. **Liquid cooling** **(core)**: cold plates, coolant distribution unit, primary and secondary loops, flow rate formula, coolant temperature classes W and S, water quality, leaks, filters, remaining air cooled parts, immersion, service procedures, warm water and free cooling.
5. **Efficiency measures** **(core)**: PUE (total site energy divided by IT energy), its tricks and limits, WUE (water use), carbon per kWh by place and hour, heat reuse, energy per token as a better question.
6. **Rack, floor and cable limits** **(core)**: weight and floor load, rack depth, door and lift sizes, cable lengths for copper and optics, placement of switches, spare space, labels, service access, delivery and installation sequence.
7. **Site choice and lead time** **(core)**: grid connection queues, permits, transformers and generators, climate, water, fibre routes, latency to users, law and data location, noise and neighbours, phased building.
8. **Bring-up project of a cluster** **(core)**: order of work from room to first job, bill of materials, cable plan, burn-in on site, acceptance gates, roles of builder, vendor and operator, documents to hand over.
9. **Facility monitoring and facility failures** **(deep)**: building management systems, sensor chain to the scheduler, cooling loss and time to shutdown, controlled load reduction, maintenance windows, safety roles.

### B. Ways to get capacity
Purpose: know the market forms and their hidden terms.

10. **The options on one page** **(core)**: model API, serverless GPU, cloud virtual machines, managed clusters, GPU clouds, marketplaces of private hosts, bare metal, colocation, own building; who carries which risk.
11. **AWS accelerator instances as a buyer sees them** **(core)**: P and G families, Trainium and Inferentia, UltraServers and UltraClusters, regions, zones and Local Zones, service quotas, which types carry EFA (AWS network adapter for clusters), local disks, how to compare by memory, bandwidth and measured tokens rather than by name.
12. **AWS purchase options** **(core)**: on-demand, spot and interruption handling, On-Demand Capacity Reservations with present and future start, Capacity Blocks for ML, SageMaker training plans, Savings Plans; reserving capacity versus reserving a price; which option covers which family; charges for unused capacity; sharing over accounts.
13. **Using reserved capacity from EKS, Slurm and SageMaker** **(core)**: launch templates and Karpenter with reservations, end of a block and draining, queues matched to blocks, HyperPod, AWS Parallel Computing Service, fallback order over zones and types, tests that prove the reservation is really used.
14. **Bedrock as capacity** **(core)**: tokens per minute quotas, service tiers and reserved throughput, batch, cross-region use, cached tokens, throttling, comparison of a tier with own GPUs at the same load.
15. **Google Cloud, second in depth** **(core)**: accelerator machine families and TPUs, Dynamic Workload Scheduler with flexible start and calendar mode, reservations, spot, committed use, GKE compute classes; what is easier or harder than on AWS.
16. **Azure and other large clouds compared** **(core)**: ND and NC families, quotas, capacity reservations, InfiniBand based clusters, Oracle Cloud; one comparison table against AWS; costs of moving data between clouds.
17. **Specialised GPU clouds** **(core)**: what they do better and worse, bare metal or virtual, Kubernetes or Slurm offers, storage and network quality, security review, financial health, rating reports such as ClusterMAX and how to read them.
18. **Colocation and remote hands** **(core)**: space, power and cross connects, high density and liquid offers, billing by reserved or used power, service by staff on site, shipping spares, remote management network.
19. **Owning hardware** **(core)**: server makers, reference designs, quotations, support levels, warranties, software licences, delivery dates, import duties, staffing, installation, resale, disposal of disks and cards.
20. **Contracts and reservations** **(core)**: term, take-or-pay, start date and acceptance test, uptime definition, replacement time, credits, price protection, technology refresh, sublease, exit, data return, provider failure.
21. **Older, smaller and other accelerators** **(core)**: used data centre cards, consumer cards and licence terms, AMD, TPU and Trainium options, CPU inference, porting cost, when an old GPU is the cheapest per token.

### C. Capacity planning
Purpose: turn demand into machines, with uncertainty shown.

22. **Describing demand** **(core)**: requests, input and output tokens, cache hit share, concurrency, peaks, growth, objectives, batch versus interactive; public traces; why averages fail; scenarios instead of one forecast.
23. **From demand to inference GPUs** **(core)**: measured goodput per replica at the target latency, separate prefill and decode needs, KV memory limit, GPUs = peak tokens per second divided by (goodput per GPU times target load), rounding to nodes, headroom, replicas for failure.
24. **From plans to training GPUs** **(core)**: total operations divided by sustained speed, efficiency of scaling, failed and repeated work, experiments beside the main run, GPU hours versus calendar time, queues and fair shares.
25. **Testing the plan** **(core)**: load tests with realistic lengths, simulation with tools such as Vidur, queueing basics, sensitivity, N+1 and zone loss, bottlenecks in network, storage, gateway and provider quota.
26. **Supply planning** **(core)**: base load on commitments and peaks on demand, lead times, ramp plans, mixed generations, new model sizes that break the plan, review rhythm, stop rules.
27. **Raising utilisation** **(core)**: allocated, busy and useful time; causes of waste (data wait, debugging sessions, fragmentation, idle replicas, oversized requests); sharing, queues, preemption, batch work at night, scale to zero, right-sizing; limits set by latency.

### D. Cost models
Purpose: calculate, compare and doubt.

28. **Total cost of ownership** **(core)**: servers, network, storage, installation, space, power, staff, support, software, spares, finance cost, tax, residual value; fixed versus variable; hidden costs of each option in section B, on AWS also data transfer, NAT, storage, logs and idle volumes.
29. **Cost per GPU hour** **(core)**: worked formula: hourly cost = (purchase cost minus residual value) divided by life hours, plus power in kW times PUE times price per kWh, plus yearly running cost divided by 8,760; divide the sum by the useful share of time; shown for one GPU and one cluster; sensitivity table.
30. **Cost per token** **(core)**: worked formula: cost per million output tokens = GPUs times cost per GPU hour times 1,000,000, divided by (total tokens per second times 3,600 times load factor); splitting input, cached and output tokens; reasoning tokens; speed per user versus throughput; cost per finished task.
31. **Cost of training and fine-tuning** **(core)**: GPU hours, storage, failed runs, data work, evaluation, people; final run versus whole project; how to read published training costs.
32. **Depreciation and economic life** **(deep)**: accounting life versus useful life, faster new generations, power as the reason to retire, second life for old GPUs, resale risk, the public debate about schedule length, leases and debt.
33. **Energy as a cost** **(core)**: joules per token, best power cap, tariff types, demand charges, time shifting, carbon accounting, flexible load agreements with the grid.
34. **API or self-hosting** **(core)**: break-even volume = fixed monthly cost divided by (API price minus own variable cost) per token; quality gap, privacy, latency, customisation, staff, idle risk; Bedrock against EKS as worked case; hybrid designs; moving between them.
35. **Reading benchmarks and price claims** **(core)**: MLPerf, InferenceX, vendor claims; same model, precision, latency point and date; list versus negotiated price; cost of ownership versus rental basis; building your own small benchmark.
36. **Budgets and FinOps for AI** **(core)**: FinOps means shared financial responsibility for cloud use; AWS Cost and Usage data and FOCUS format, unit cost targets, forecasts, anomaly alerts, commitment coverage, showback, decisions to stop projects, reporting to managers.
37. **Building cost and capacity tools** **(core)**: a small service in Go or Python that joins price data, reservations, GPU metrics and owners; idle finder, automatic shutdown, cost check in pull requests, forecast report.

### E. Buying or renting for one learner
Purpose: a sober decision method for a small cluster.

38. **Learning goals decide the hardware** **(core)**: table of topics against need: CUDA basics, serving, Kubernetes integration (small card is enough), MIG, NVLink, NCCL over RDMA, large models (rent), always-on services (own); the most useful missing feature first.
39. **Criteria for a small own GPU** **(core)**: memory size and bandwidth, architecture and data types, driver support life, power supply, connectors, slot, size, airflow, noise, idle power, virtual machine passthrough, warranty of used cards, features that consumer cards lack.
40. **Criteria for renting** **(core)**: billing unit, storage while stopped, start time, root and driver access, real multi-GPU fabric, cloud quota for new accounts, privacy, spending limits, automatic shutdown, scripts that rebuild everything, prepared lab sessions; AWS for cloud skills, cheaper GPU clouds for raw GPU practice.
41. **A decision sheet** **(core)**: break-even hours = (purchase cost minus resale value) divided by (rent per hour minus own power cost per hour); expected use as low, middle and high case because use varies; try before buying; triggers for a new review; "do not buy yet" as a valid result.

> [!tip] Sensible stopping points
> - **After the (core) chapters of sections B and C:** you can plan and obtain cloud capacity. This is enough for most platform work.
> - **After the (core) chapters of section D too:** you can defend cost numbers. Section A is needed when own hardware or colocation becomes real, section E can be read at any moment.
> - The (deep) chapters on facility failures and depreciation can wait. Each chapter stands on its own.

## Practice
Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so. Prices in the exercises are inputs that the reader looks up on the day and writes down with date and source.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Measure idle and loaded power, compute joules per token at several power limits | Energy cost | Yes, if the card reports power and allows limits; a wall meter is better |
| Cost per million tokens of a 0.5B or 1.5B model on the small card at batch 1, 4 and 8 | Token cost, load factor | Yes: about 1 GB of weights (16 bit 0.5B, or 4 bit 1.5B) plus cache |
| Check the formula by hand: 2 units of money per hour, 1,000 tokens per second, half loaded gives 1.11 per million tokens | Arithmetic and units | Yes, no GPU needed |
| Model for total cost of ownership in Python with sensitivity to life, load and power price | Ownership model | Yes, no GPU needed |
| Replay a public request trace at small scale and predict the replica count for ten times the load | Capacity planning | Small version: short requests and a small model; the method is the same |
| Idle GPU finder and shutdown tool in Go for EC2 or Kubernetes, with dry run mode | Waste control | Yes, test with fake price and metric data |
| Decision table: five workloads mapped to AWS purchase options, then to Google Cloud | Purchase options | Yes, paper exercise |
| Karpenter with a small reservation, prove use of the reservation and test fallback | Reservations in practice | No own GPU needed: do it with cheap CPU instances first; the same with GPUs needs an AWS quota |
| Facility sheet for 1 node, 1 rack and 8 racks: power, heat, flow, weight, cables | Site limits | Yes, paper exercise from official data sheets |
| Compare three offers with the same acceptance test and contract checklist | Buying process | Yes, paper exercise |
| Rent one data centre GPU, automate creation and removal, measure real cost per useful hour | Renting discipline | No, needs 1 rented GPU with 24 GB or more |
| Repeat the token cost test on the rented GPU with an 8B model | How memory and bandwidth change cost | No: 8B at 16 bit needs about 16 GB for weights alone |
| Fill the decision sheet for a small own cluster and define what would change the answer | Decision method | Yes |

## Suggested format
Calculation notebooks with units, case comparisons, decision tables and checklists; every formula is derived once and then used on three sizes. Reason: prices age quickly, while the method and the habit of testing assumptions stay useful.

## What moves fast
State checked on 2026-12-31.
- AWS Capacity Blocks: start up to 8 weeks ahead, no cancellation, paid up front. The product page lists sizes of 1 to 64 instances, up to 6 months, and families up to P6 and first Rubin based P7 types; the user guide was behind it, also on sharing across accounts. Read both.
- Future dated On-Demand Capacity Reservations: the API reference names C, M, R, I, T and G families, not P.
- Bedrock has Reserved, Priority, Standard and Flex tiers.
- Google calendar mode for GPUs was a preview in 2025; present state to verify. Azure capacity offers: to verify.
- Racks: NVIDIA announced full production of Vera Rubin NVL72 in 2026 with cloud deployments starting. Its SuperPOD reference design uses units of 8 racks with about 2 MW design power per unit.
- The Kyber rack with 800 V supply is reported by press as delayed to 2028; NVIDIA said its roadmap is intact. To verify.
- Average PUE in the Uptime Institute survey of 2026: 1.52; most respondents still report common racks under 10 kW.
- Coolant classes and vendor limits: read the newest ASHRAE and Open Compute documents. Current numbers: to verify.
- No price is quoted in this plan. Press reports in 2026 speak of rising rental prices and scarce capacity.
- Useful life of GPU servers is disputed; public claims range between about two and six years. Company filings: to verify.
- ClusterMAX 3.0 is dated September 2026 in the newsletter, while its site showed 2.1. To verify. FOCUS 1.5 was ratified in December 2026.

## Boundaries
- Chip design, memory types and why a GPU draws power: [[03 - GPU and Accelerator Hardware]].
- Network topology, EFA and optics in depth: [[09 - Networks for AI]] and [[42 - Datacenter Networks]]; here only cost, space, power and cable limits.
- How to make inference faster: [[06 - Inference Engineering]]; here the measured result is an input.
- Autoscaling mechanisms and EKS node set-up: [[07 - GPUs on Kubernetes]], [[08 - The Inference Platform]] and the Kubernetes notes; here only their use of reserved capacity.
- Failure rates, acceptance tests and vendor returns: [[13 - Reliability and Observability]]; here their price and contract side.
- SageMaker and Bedrock as platforms, and splitting cost between tenants: [[14 - The ML Platform]].
- Full reference designs: [[19 - Putting It Together]].

## Sources to start from
- Barroso, Hölzle, Ranganathan, [The Data Center as a Computer, 4th edition](https://link.springer.com/book/9783031994883) (open access)
- NVIDIA, [DGX SuperPOD with DGX Vera Rubin NVL72](https://docs.nvidia.com/dgx-superpod-reference-architecture-with-dgx-vera-rubin-nvl72.pdf) and [800 V architecture for AI factories](https://developer.nvidia.com/blog/nvidia-800-v-hvdc-architecture-will-power-the-next-Generation-of-ai-factories)
- ASHRAE, [Emergence and Expansion of Liquid Cooling in Mainstream Data Centers](https://www.ashrae.org/File%20Library/Technical%20Resources/Bookstore/Emergence-and-Expansion-of-Liquid-Cooling-in-Mainstream-Data-Centers_WP.pdf)
- [Uptime Institute Global Data Center Survey 2026](https://intelligence.uptimeinstitute.com/resource/uptime-institute-global-data-center-survey-2026)
- US Department of Energy, [Data Center Energy Usage Report, 2025 update](https://www.energy.gov/documents/united-states-data-center-energy-usage-report-2025-update); International Energy Agency, [Energy and AI](https://www.iea.org/reports/energy-and-ai)
- AWS, [Capacity Blocks for ML](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-capacity-blocks.html) and its [product page](https://aws.amazon.com/ec2/capacityblocks/), [On-Demand Capacity Reservations](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-capacity-reservations.html), [SageMaker training plans](https://docs.aws.amazon.com/sagemaker/latest/dg/reserve-capacity-with-training-plans.html)
- AWS, [Bedrock service tiers](https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html) and [EKS best practices for AI and ML](https://docs.aws.amazon.com/eks/latest/best-practices/aiml.html)
- Google Cloud, [calendar mode reservations](https://docs.cloud.google.com/compute/docs/instances/future-reservations-calendar-mode-overview)
- SemiAnalysis, [InferenceX](https://github.com/SemiAnalysisAI/InferenceX) and [ClusterMAX 3.0](https://newsletter.semianalysis.com/p/clustermax-30-the-industry-standard)
- DeepSeek, [inference system overview with cost figures](https://github.com/deepseek-ai/open-infra-index/blob/main/202502OpenSourceWeek/day_6_one_more_thing_deepseekV3R1_inference_system_overview.md) (income is theoretical, as the authors say)
- Microsoft, [An Empirical Study on Low GPU Utilization of Deep Learning Jobs](https://www.microsoft.com/en-us/research/uploads/prodnew/2024/01/gpu-util-icse2024.pdf)
- [Vidur: simulation of LLM inference](https://arxiv.org/abs/2405.05465), [BurstGPT traces](https://github.com/hpmll/burstgpt), [Azure public traces](https://github.com/Azure/AzurePublicDataset)
- FinOps Foundation, [FOCUS specification](https://focus.finops.org/what-is-focus/)
