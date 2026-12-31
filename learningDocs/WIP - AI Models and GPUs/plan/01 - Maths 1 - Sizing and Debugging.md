#ai-infra

# Plan: Maths 1 - Sizing and Debugging

> [!abstract] In one paragraph
> The small amount of maths that lets an engineer say "this model fits", "this GPU is waiting for memory" or "this benchmark proves nothing" before touching a machine. It is mostly multiplication, division and careful units, with a little probability at the end. It comes first because every later subseries uses these numbers: bytes per parameter, tokens per second, time on the wire, chance of failure. There is no calculus here and no training theory; the maths for reading research papers has its own subseries much later.

## After this you can

- Estimate the memory of a model's weights and conversation cache from a few published numbers, to within about 10 to 20 percent, and say what the estimate leaves out.
- Predict the best possible token speed of a GPU from its memory bandwidth, and explain why the real speed is lower.
- Decide from two numbers whether a workload is limited by arithmetic, by memory bandwidth or by the network.
- Turn a traffic forecast into a number of requests in flight, a number of GPUs and a cost per million tokens.
- Estimate how long it takes to move a model, a cache or a gradient over PCIe, NVLink or Ethernet.
- Read a benchmark report and list what is missing: load, percentiles, warm-up, input and output lengths, number of runs.
- Calculate how often a job on many nodes will be interrupted and how often it should save its state.
- Explain what temperature, top-k and top-p do to a probability distribution, using a table of five tokens.

## What you need first

- School arithmetic, powers and simple equations. Logarithms are explained when they appear.
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so.
- Helpful, not required: [[21 - Queues, Scheduling and QoS]] for queues, [[46 - Measuring and Debugging Networks]] for measuring, and the sizing method in [[05 - Hardware and Sizing on AWS]] (Kafka).
- No knowledge of AI. The first chapter gives a black-box picture of a model that is enough for this subseries; [[02 - How AI Models Work]] opens the box.

## Topics

Each chapter stands on its own and ends with a problem set. The line **Answers** names the later question that the chapter makes answerable.

### A. Numbers you can trust

Estimate quickly and never be wrong by a factor of eight.

1. **The machine as a black box (core)**: a model is a big file of numbers; tokens go in, one token comes out, and the loop repeats; the two phases of a request (prefill, reading the prompt, and decode, writing the answer); the five resources that can run out (arithmetic, memory size, memory bandwidth, network, time). Only a picture, no mechanism. **Answers:** which resource should I ask about first?
2. **Units without mistakes (core)**: bits and bytes, GB against GiB and why "a 24 GB card" shows another number, Gb/s against GB/s, FLOP (one arithmetic operation on fractional numbers), FLOPs as a count against FLOP/s as a speed, MAC (multiply and add) counted as one or two, tokens per second per user against per GPU, watts and joules, per direction against both directions in link speeds, checking a formula by its units. **Answers:** does this data sheet number mean what I think it means?
3. **Estimation and powers of ten (core)**: rounding on purpose, upper and lower bounds, orders of magnitude, sanity checks from two directions, error that multiplies, sensitivity (which input changes the answer most), a small table of numbers worth memorising (memory, PCIe, NVLink, Ethernet, disk, human reading speed). **Answers:** is the claim I just read even possible?
4. **Logarithms and exponentials (core)**: doubling and halving, log scale charts, why log2 appears in tree algorithms, compound growth, reading a straight line on a log-log chart, e as a growth rate only. **Answers:** what does this scaling chart really show?

### B. How numbers are stored

The choice of number format decides memory, speed and sometimes correctness.

5. **Integers and floating point (core)**: sign, exponent and fraction, range against precision, FP32, FP16, BF16 and FP8 (floating point with 32, 16, 16 and 8 bits), overflow, underflow, NaN and infinity, why `0.1 + 0.2` is not `0.3`, why adding a small number to a large one can do nothing. **Answers:** why does my model print garbage or NaN in FP16 but not in BF16?
6. **Small formats and shared scales (core)**: INT8 and INT4, scale and zero point, one scale per tensor, channel, group or block, block formats such as MXFP4 and NVFP4, the real bits per weight after adding the scales, rounding error with a worked example of eight numbers. **Answers:** how much memory does a "4-bit" model really use?
7. **Order of addition and repeatability (deep)**: floating point addition is not associative, reductions in a different order, batch size changing the result, bitwise equal against close enough, choosing a tolerance for a comparison. **Answers:** why do two runs at temperature zero differ, and is that a bug?

### C. Shapes and the cost of a matrix product

Almost all work in a model is one operation. Know its price.

8. **Vectors, matrices, tensors and shapes (core)**: a tensor as an array with named dimensions, dot product as a measure of agreement, rows and columns, transposing, reshaping, broadcasting, batch dimension, strides and layout in memory, reading a shape error. **Answers:** what does `[32, 16, 4096, 128]` in this log mean?
9. **Matrix multiplication and its price (core)**: the shape rule, the count of about 2 x m x n x k operations, parameters of a linear layer, matrix times vector against matrix times matrix, bytes touched against operations done, why batching gives more work per byte read, loop order and blocking as the reason a naive version is slow. **Answers:** why is a batch of 32 almost as fast as a batch of 1?
10. **Counting a whole model (core)**: parameters from layers, width and vocabulary (formulas given, reasons later), about 2 FLOPs per parameter per token for a forward pass and when that rule breaks (long context, mixture of experts), activations, linear against quadratic growth with context length. **Answers:** how much arithmetic is one request?

### D. What limits the speed

Find the narrow place before buying anything.

11. **Compute bound against memory bound: the roofline (core)**: operational intensity (operations per byte read), peak arithmetic against peak bandwidth, the break-even point, drawing the roof for a real card, placing prefill and decode on it, the token speed ceiling as bandwidth divided by bytes read per token, more than one roof (cache, high-bandwidth memory, PCIe). **Answers:** will a GPU with more FLOP/s make this workload faster?
12. **Utilisation and what it hides (core)**: percentage of time busy against percentage of peak reached, why `nvidia-smi` can show 100 percent for a badly used GPU, model FLOPs utilisation (useful operations divided by peak), effective bandwidth, overlap of work and waiting, the maximum rule against the sum rule. **Answers:** the GPU shows 100 percent, so why is it slow?
13. **Memory hierarchy arithmetic (deep)**: registers, cache, high-bandwidth memory (stacked memory beside the GPU), host memory, disk; hit rate and average access cost, when moving a cache block is cheaper than calculating it again, break-even formulas. **Answers:** should I offload this cache or recompute it?

### E. Latency, throughput and queues

A server is a queue with an expensive worker.

14. **Latency and throughput of token streams (core)**: time to first token (TTFT), time per output token (TPOT) and inter-token latency, end-to-end latency as a formula, tokens per second per user against per GPU, the trade-off curve, goodput (work that met its target). **Answers:** which of the two is a user complaining about?
15. **Little's law (core)**: requests in the system = arrival rate x time in the system, what "stable" means, using it for concurrency, for cache memory and for connection pools, applying it to one stage only, checking a benchmark with it. **Answers:** how many conversations must fit in GPU memory at 20 requests per second?
16. **Queues near full load (core)**: utilisation, why waiting explodes near 100 percent, variable arrivals and variable work, the simple single-server result with its assumptions, long requests blocking short ones, batching as a server that gets faster with load, head room, open against closed load. **Answers:** why did latency jump when traffic grew by only 10 percent?
17. **Pipelines and bottlenecks (core)**: the slowest stage sets the throughput, matching stage capacities, data loading before a GPU, prefill and decode pools as two stages, cold start as a pipeline (node, image, weights, warm-up), buffers hide a problem for a while only. **Answers:** how many prefill workers per decode worker, and why is a new replica so slow to appear?

### F. Many workers

Ten GPUs are rarely ten times faster.

18. **Laws of parallel work (core)**: speed-up and efficiency, Amdahl's law (fixed problem), Gustafson's law (problem grows with the machine), strong against weak scaling, the serial part, slowest worker effect, reading a scaling chart honestly. **Answers:** is 70 percent efficiency at 512 GPUs good or bad?
19. **The cost of sending a message (core)**: time = start-up delay + size / bandwidth, the message size where bandwidth begins to matter, many small messages against one big one, compute to communication ratio, overlap of both. **Answers:** will a faster link help, or a shorter one?
20. **The cost of collective operations (deep)**: broadcast, reduce, all-gather, reduce-scatter, all-reduce and all-to-all as pictures; ring against tree costs, bytes sent per worker, bisection bandwidth (capacity across the middle of the network), oversubscription, why an all-to-all is hard. **Answers:** how long is one gradient exchange on this network?
21. **Splitting a model: first estimates (deep)**: what each kind of split sends and how often, the surface against volume idea, when a split across nodes costs more than it gives, inference and training examples. **Answers:** can this model be split over two nodes with ordinary Ethernet?

### G. Measuring honestly

A number without its conditions is an advertisement.

22. **Averages, percentiles and tails (core)**: mean, median, p95 and p99, histograms and bucket error, why percentiles cannot be averaged, the tail when one request touches many workers, minimum number of samples for a p99. **Answers:** why is every node fine but the service slow?
23. **Honest benchmarks (core)**: question first, warm-up, steady state, fixed against realistic input and output lengths, prefix cache hits that flatter the result, coordinated omission (a slow server that delays its own test load), open loop load, saturation sweep, changing one thing, pinning versions, clocks and heat, reporting rules. **Answers:** can I trust "3x faster than the other engine"?
24. **Noise and confidence (core)**: variance, standard deviation, repeated runs, confidence intervals by resampling (bootstrap), comparing A and B in pairs, effect size, errors on an accuracy score of 100 questions, the danger of picking the best of many runs. **Answers:** is a 2 percent gain real?

### H. Chance and failure

At a large scale the rare event happens every day.

25. **Just enough probability (core)**: independent events, "at least one", expected value, conditional probability, binomial counts, the memoryless waiting time, where independence is false (one switch, one power feed, one bad batch). **Answers:** how likely is it that none of 1,000 GPUs fails today?
26. **Failure arithmetic for many nodes (core)**: MTBF (mean time between failures) and MTTR (mean time to repair), availability, serial and redundant systems, interruption rate of a job on N nodes, spare nodes, correlated failures, spot capacity as a planned failure rate. **Answers:** how many spare nodes does this cluster need?
27. **How often to save (deep)**: cost of a checkpoint against cost of lost work, the Young and Daly approximation with its assumptions, restart time, share of useful time (goodput of a training job), asynchronous checkpoints. **Answers:** should the job save often or rarely?
28. **From scores to the next token (core)**: scores (logits), softmax with five tokens, temperature, top-k, top-p and min-p, greedy choice, seeds, log probabilities, perplexity as an average surprise, expected number of accepted guesses in speculative decoding (a small model drafts, the large one checks). **Answers:** which sampling setting changed, and can it change the speed?

### I. Sizing from start to end

Everything together, on paper, with real model configs.

29. **Memory sizing (core)**: weights + KV cache (the stored state of a conversation) + working buffers + runtime overhead; cache bytes = 2 x layers x KV heads x head size x tokens x bytes; where the formula is wrong (sliding window, latent, compressed or hybrid attention); concurrency from what is left; fragmentation and safety margin. **Answers:** does this model fit, and for how many users?
30. **Speed and fleet sizing (core)**: prefill time from arithmetic, decode ceiling from bandwidth, batch effect, targets to replicas, peak to average ratio, redundancy, start-up time in the scaling plan; worked first on AWS GPU instances and once on AWS Trainium, then the same load on GCP. **Answers:** how many instances of which type for this traffic at this target?
31. **Token cost (core)**: hourly price to price per million tokens, input, cached input and output tokens priced apart, utilisation as the strongest factor, on demand, reserved and spot as three prices of the same hour, energy per token, break-even of renting, buying and calling an API as a method. **Answers:** at which daily volume is our own GPU cheaper?
32. **First estimate for training (deep)**: weights + gradients + optimiser state + activations, bytes per parameter for full and adapter training, total operations of about 6 x parameters x tokens, run length from GPUs and utilisation. **Answers:** is this training job small, large or impossible?
33. **Debugging by numbers (core)**: predict, measure, explain the gap; five short cases (out of memory at long context, slow first token, low utilisation, uneven nodes, a benchmark that is too good); a one-page sizing sheet. **Answers:** where do I start when "it is slow"?

> [!tip] Stopping point
> After all **(core)** chapters you can size and debug a single-server inference setup, and [[02 - How AI Models Work]] can begin. Of the deep chapters, take memory hierarchy arithmetic before Inference Engineering, collectives and splitting before Networks for AI, and checkpoint intervals and the training estimate before Training and Fine-Tuning.

## Practice

Memory figures use 112 GB/s of memory bandwidth, the value reported for the RTX 2050 laptop GPU. Leave about 0.5 GB of a 4 GB card for the driver, the runtime and working buffers.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Sizing sheet for five models from their `config.json`, checked against file sizes; then a small Go command line tool that does it | Parameters, bytes, tied embeddings, KV cache per token | Yes, no GPU needed |
| Predict and measure Qwen3-0.6B in BF16: about 0.6 billion parameters x 2 bytes = 1.2 GB in memory (the file is 1.5 GB, because it stores one shared table twice), 112 KiB of cache per token, about 0.9 GB for 8,192 tokens | Memory formula, and the gap between plan and reality | Yes, about 2.1 GB plus overhead |
| Decode ceiling: 112 GB/s / 1.2 GB = about 94 tokens per second for one user; measure, then raise the batch | Bandwidth limit, batching | Yes |
| Matrix product in Rust: naive, reordered, blocked, multi-threaded, then a tuned library | Operations against bytes, cache effects | Yes, CPU only |
| Draw the roofline of the card with a matrix product of growing size and a memory copy test in Python | Compute bound and memory bound | Yes, matrices of 8,192 x 8,192 in FP32 need 0.27 GB each |
| Floating point explorer in Python or Rust: print the bits, force an overflow in FP16, change a sum by changing its order | Limits of formats | Yes, or CPU only |
| Same model in BF16, INT8 and 4-bit: file size, memory, speed and rounding error | Number formats, real bits per weight | Yes |
| Queue simulator in Python, then compare with a small inference server | Little's law, queues near full load | Yes |
| Open loop load generator in Go with TTFT and TPOT histograms, and a deliberately wrong closed loop version | Coordinated omission, percentiles | Yes |
| Benchmark review: find the missing conditions in three published results | Honest measuring | Yes, no GPU needed |
| Ring and tree all-reduce in Go between processes on two or more machines | Start-up delay and bandwidth | Small version: shows the method, not the speed of NVLink or of EFA (the AWS network adapter for clusters) |
| Monte Carlo of node failures, spot interruptions and checkpoint intervals | Failure arithmetic | Yes, no GPU needed |
| Sizing on paper for a 70 billion parameter model: 140 GB of weights in BF16, 35 GB at exactly 4 bits; choose AWS instances and calculate cost per million tokens | Splitting, fleet and cost | No to running it: needs about 48 GB or more even at 4 bits; the paper exercise needs nothing |

## Suggested format

Short derivations with numbers first and symbols second: one picture, one worked example, the formula, its assumptions, then 5 to 10 problems with full solutions in a folded block and, where it helps, one small program. Add one reference sheet with all formulas and the sizing tool. Reason: sizing is a skill that comes from doing many small calculations, not from reading them.

## What moves fast

Checked on 2026-12-31. The formulas are stable; the numbers put into them are not.

- **Number formats:** FP8 and 4-bit block formats are in real use. DeepSeek-V4-Pro publishes a config with `expert_dtype: fp4` and FP8 quantisation. A microscaling specification 1.1.0 from OCP (Open Compute Project), dated October 2026, appears in search results, but as two PDFs with different author lists. To verify which one is final.
- **The simple KV cache formula covers fewer new models:** compressed, sparse and hybrid attention are now common in open models. Choose the worked examples again when writing.
- **Benchmarks:** the MLPerf Inference 6.1 results came out on 2026-09-16. The rules give TTFT and TPOT limits for several models, which make good examples. Read the limits again from the rules file.
- **Prices, instance types and hardware numbers:** none are fixed in this plan. Use placeholders in the text and one dated table.
- **Practice card:** the 112 GB/s value comes from press and database pages, not from an official NVIDIA table. Measure it.

## Boundaries

- Why a transformer has these shapes, and what the KV cache holds: [[02 - How AI Models Work]].
- How a GPU reaches its FLOP/s and bandwidth: GPU and Accelerator Hardware. Writing CUDA kernels: GPU Programming with CUDA.
- Quantisation methods, batching policies, speculative decoding as a technique: Inference Engineering.
- Real networks and collective libraries: Networks for AI. General network theory is in [[42 - Datacenter Networks]] and [[43 - Datacenter Transports]].
- Checkpoint systems and parallel training strategies: Training and Fine-Tuning. Failure handling in practice: Reliability and Observability.
- Full cost models, cloud capacity contracts, power: Data Centres, Capacity and Cost. Only the method is here.
- Derivatives, proofs, information theory and queueing theory beyond one server: [[18 - Maths 2 - Reading Research Papers]].

## Sources to start from

- [How To Scale Your Model](https://jax-ml.github.io/scaling-book/), with the chapters [All About Rooflines](https://jax-ml.github.io/scaling-book/roofline), [All the Transformer Math You Need to Know](https://jax-ml.github.io/scaling-book/transformers) and [How to Think About GPUs](https://jax-ml.github.io/scaling-book/gpus)
- [Roofline: An Insightful Visual Performance Model for Floating-Point Programs and Multicore Architectures](https://www2.eecs.berkeley.edu/Pubs/TechRpts/2008/EECS-2008-134.pdf), Williams, Waterman, Patterson
- [Transformer Inference Arithmetic](https://kipp.ly/transformer-inference-arithmetic/)
- [Transformer Math 101](https://blog.eleuther.ai/transformer-math/), EleutherAI
- [Making Deep Learning Go Brrrr From First Principles](https://horace.io/brrr_intro.html)
- [What Every Computer Scientist Should Know About Floating-Point Arithmetic](https://docs.oracle.com/cd/E19957-01/806-3568/ncg_goldberg.html), Goldberg
- [Microscaling Data Formats for Deep Learning](https://arxiv.org/abs/2310.10537)
- [Little's Law as Viewed on Its 50th Anniversary](https://people.cs.umass.edu/~emery/classes/cmpsci691st/readings/OS/Littles-Law-50-Years-Later.pdf), Little
- [The Tail at Scale](https://research.google/pubs/pub40801/), Dean and Barroso
- [Scientific Benchmarking of Parallel Computing Systems](https://htor.inf.ethz.ch/publications/img/hoefler-scientific-benchmarking.pdf), Hoefler and Belli
- [Optimization of Collective Communication Operations in MPICH](https://www.cs.umd.edu/class/fall2019/cmsc714/readings/Thakur-MPICH.pdf), Thakur, Rabenseifner, Gropp
- [A higher order estimate of the optimum checkpoint interval for restart dumps](https://laro.lanl.gov/esploro/outputs/journalArticle/A-higher-order-estimate-of-the/9916364420003761), Daly
- [Revisiting Reliability in Large-Scale Machine Learning Research Clusters](https://arxiv.org/abs/2410.21680)
- [MLPerf Inference rules](https://github.com/mlcommons/inference_policies/blob/master/inference_rules.adoc)
- [Embracing Risk](https://sre.google/sre-book/embracing-risk/), Google SRE book
