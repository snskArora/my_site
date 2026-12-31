#ai-infra

# Plan: Maths 2 - Reading Research Papers

> [!abstract] In one paragraph
> The maths and the working method needed to read new AI papers without waiting for somebody else's summary. The first half builds the tools: linear algebra, derivatives, probability, information, optimisation and the behaviour of real computer numbers. The middle applies them to the subjects that appear most in papers for infrastructure people: attention, quantisation, generative models and reinforcement learning, plus performance models of whole systems. The last part is the craft: reading, checking, reproducing and keeping up. It comes late because the earlier subseries give each formula a machine to belong to.

## After this you can

- Read the method section of a paper, name each symbol with its shape, and restate the main equation in plain words.
- Derive the gradient of a small network by hand and check it with a numerical test.
- Explain why a quantisation, attention or optimiser method works, and under which assumption it stops working.
- Follow the loss functions of DPO, PPO, GRPO and diffusion models from their definition to the version in code.
- Build a performance model for a system in a paper and check whether the claimed speed-up is plausible.
- Find weak points in an evaluation: old baselines, chosen workloads, missing error bars, hidden costs.
- Reproduce one main claim at a small scale and write an honest report, also when it fails.
- Keep a reading routine that finds the few papers that matter.

## What you need first

- [[01 - Maths 1 - Sizing and Debugging]] and [[02 - How AI Models Work]].
- The subseries on the GPU software stack, inference engineering, networks and training, for the systems papers. The parts on notation, algebra, calculus, probability and information can be read earlier.
- Assumes solid Python, basic Rust, and for a few exercises basic CUDA from GPU Programming with CUDA.
- Useful for distributed systems papers: [[47 - State Replication, Consensus and Storage Protocols]].

## Topics

Each chapter stands on its own and opens with one real equation from a paper.

### A. Reading mathematics

Remove the fear of notation first.

1. **Notation as a language (core)**: indices, sums, products, sets, functions, argmax, expectation, norms, hats, stars and tildes, the shape beside each symbol, overloaded symbols, a personal symbol table, translating an equation to code and back.
2. **How an argument is built (core)**: definition, assumption, lemma, theorem, proof sketch, bound, "without loss of generality", growth notation (big O), asymptotic against practical, a counterexample, empirical law against theorem.

### B. Linear algebra

The language of weights.

3. **Vectors, spaces and projections (core)**: linear combination, basis, rank, norms, angle, projection, orthogonality, vectors in many dimensions being almost perpendicular.
4. **Matrices as actions (core)**: composition, inverse, transpose, trace, determinant as volume change, block matrices, the outer product as a rank-one update, Einstein summation notation.
5. **Eigenvalues and singular values (core)**: symmetric matrices, positive definite, singular value decomposition, best low-rank approximation, spectral norm, condition number, power iteration; use: LoRA, latent attention, matrix optimisers.
6. **Special matrices that save work (deep)**: rotations (RoPE, rotated quantisation), Hadamard, Kronecker products, structured and sparse matrices, random projections, orthogonalising by iteration (Muon).

### C. Calculus and backpropagation

How a change in the output is traced back to each weight.

7. **Derivatives and gradients (core)**: slope, partial derivative, gradient, chain rule, directional change, Taylor approximation, integrals as areas and averages, a numerical gradient check.
8. **Matrix calculus (core)**: Jacobian and Hessian, layout conventions, gradient of a linear layer, of softmax with cross-entropy and of normalisation.
9. **Backpropagation as an algorithm (core)**: computation graph, reverse against forward mode, vector-Jacobian products, cost of a gradient compared with a forward pass, what must be stored, recomputation as a trade, a tiny autograd engine, gradients through a choice that is not smooth (straight-through estimator).
10. **Gradients in deep and distributed models (deep)**: vanishing and exploding gradients, residual paths, initialisation and width scaling, the backward pass of a split matrix product, why a gather becomes a reduce-scatter.

### D. Probability and statistics

Models are distributions, and results are samples.

11. **Random variables (core)**: discrete and continuous, expectation, variance, covariance, common distributions, joint and conditional, Bayes' rule, independence, law of large numbers and central limit theorem.
12. **Estimating from data (core)**: maximum likelihood, why cross-entropy is maximum likelihood, bias and variance, Monte Carlo, importance sampling, reducing variance, sampling from a distribution.
13. **Evidence in experiments (core)**: confidence intervals, tests, power, paired designs, many comparisons, clustered questions, seeds, error bars for model evaluations, fitting a power law and its traps.
14. **Random processes and queues (deep)**: Poisson arrivals, Markov chains, M/M/1 and M/G/1 queues (one server, with simple or with general service times), heavy tails, batch service, what changes when service time depends on batch size.

### E. Information theory

One idea connects loss, compression and distillation.

15. **Entropy, cross-entropy and divergence (core)**: surprise, entropy, cross-entropy, KL divergence (a distance-like measure between distributions) and its direction, mutual information, perplexity and bits per byte, temperature.
16. **Information used in AI systems (deep)**: loss as compression, distillation loss, rate and distortion as the frame for quantisation, entropy of weights and lossless compression, contrastive losses, tokenizers as compression, exactness proof of speculative sampling.

### F. Optimisation and numerics

Why training works, and why it sometimes breaks.

17. **Gradient descent and its noise (core)**: convex and non-convex, learning rate and curvature, stochastic gradients, batch size and gradient noise scale, momentum, schedules and warm-up, clipping.
18. **Adaptive and matrix optimisers (core)**: Adam and decoupled weight decay (AdamW), second-order ideas (natural gradient, K-FAC), Muon, state memory and communication of each, hyperparameter transfer between widths.
19. **Constraints and duality (deep)**: Lagrange multipliers, dual problems, linear and integer programs as used in scheduling and placement papers, relaxations, fairness as an optimisation goal.
20. **Numerics of low precision (core)**: rounding models, error growth, stable softmax and log-sum-exp, loss scaling, stochastic rounding, FP8 and 4-bit training, accumulation order, tests for equality, instability signals.

### G. The maths of attention and sequence models

Read architecture papers directly.

21. **Attention as mathematics (core)**: kernel view, why the scale is the square root of the head size, permutation symmetry and masks, softmax saturation, rank of attention, RoPE as rotation, context extension.
22. **Exact but faster (deep)**: blocked and tiled attention as an input and output cost problem (FlashAttention), associativity in linear attention, parallel prefix computation, ring attention across devices.
23. **Recurrence and state spaces (deep)**: linear recurrences, state space models, the link with attention (Mamba-2), delta rule and gates, capacity of a fixed state.
24. **Sparse, compressed and expert models (deep)**: top-k selection and its gradient, routing and load balance, latent compression as low rank, hyper-connections with constrained mixing matrices.
25. **Scaling laws (deep)**: power law fits, compute-optimal training and why the first law was corrected, data limits, laws for test-time compute, disputes about "emergent" abilities, how far a fit may be extended.

### H. The maths of quantisation and compression

The most useful research area for a small GPU.

26. **Quantisation error (core)**: uniform and non-uniform grids, scale choice, clipping against rounding, signal to noise ratio, granularity, outliers, block formats, weights against activations against cache.
27. **Methods as optimisation problems (deep)**: layer-wise least squares and second-order information (GPTQ), activation-aware scaling (AWQ), smoothing (SmoothQuant), rotations (QuaRot, SpinQuant), quantisation-aware training, cache quantisation (KIVI, TurboQuant).
28. **Low rank, pruning and distillation (deep)**: LoRA and QLoRA as constrained updates, pruning criteria, sparsity that hardware can use, distillation objectives, measuring what was lost.

### I. Generative models beyond next-token prediction

Image, video and part of the new text models.

29. **Diffusion (deep)**: forward noise process, reverse process, variational bound, noise prediction loss, score view, stochastic and ordinary differential equations as step-by-step recipes, guidance.
30. **Flow matching, fast samplers and discrete diffusion (deep)**: velocity fields, straight paths, solver steps, step distillation, autoencoder latents, masking processes for text.

### J. Reinforcement learning for language models

The maths behind reasoning models.

31. **Decisions and policy gradients (core)**: state, action, reward, return, value, Bellman equation, policy gradient theorem, baseline and advantage, variance.
32. **From PPO to GRPO and DPO (deep)**: trust region and clipping, KL penalty, reward models, DPO derived from the regularised objective, GRPO and its variants (DAPO, Dr. GRPO), reward hacking.
33. **When generator and trainer disagree (deep)**: stale weights and off-policy error, importance weights, different precision or kernels in the two engines, asynchronous training, how to measure the mismatch; the point where reinforcement learning becomes an infrastructure problem.

### K. Performance models of systems

The home ground of an infrastructure engineer.

34. **Analytical models of serving (core)**: prefill and decode cost models, batch and latency curves, goodput under limits, disaggregation and transfer cost, cache hit models, speculative decoding speed-up, validating a model with measurements.
35. **Analytical models of training (deep)**: data, tensor, pipeline, expert and context parallel costs, memory against recomputation, collective cost on real topologies, search for a good plan, goodput with failures.
36. **Simulation and queueing for clusters (deep)**: discrete event simulation, trace driven tests, synthetic against real traces, schedulers and fairness, sensitivity, when a simulator is evidence.
37. **Reading hardware and compiler papers (deep)**: area, energy and bandwidth as currencies, systolic arrays (grids of small multipliers), simulated against measured chips, polyhedral loops and tiling in outline, kernel search and autotuning.

### L. The craft

Maths alone does not make a reader.

38. **Three passes over a paper (core)**: quick decision, understanding, deep reconstruction; reading order (figures, claims, evaluation, method), notes template, one-sentence summary, finding the real contribution, reading related work.
39. **Checking a systems paper (core)**: claim, evidence and gap; baseline version and tuning, workload choice, hardware and software versions, ablations, average hiding the tail, normalised bars, costs moved elsewhere, scale tested against scale claimed, conflict of interest, preprint against reviewed.
40. **Checking a model paper (core)**: compute budget parity, data leakage, seeds, evaluation setup, judge models, selective benchmarks, missing negative results, technical report against research paper.
41. **Reproducing a result (core)**: choose the smallest claim that matters, artifact and licence, environment pinning, scale-down that keeps the ratio of interest, prediction before measuring, tolerance, talking to authors, writing up a failed reproduction, artifact badges, renting cloud GPUs for one experiment with a cost limit.
42. **Reading code beside the paper (deep)**: finding the core function, differences between paper and code, defaults that matter, tests against a small reference version.
43. **Staying current (core)**: venues (MLSys, OSDI, SOSP, NSDI, ASPLOS, ISCA, SC, NeurIPS, ICML, ICLR), arXiv categories, engine release notes and design proposals, citation graphs, filters and a fixed limit, a watch list with dates, using AI summaries safely, reading groups, an own index of papers read.
44. **From reader to contributor (deep)**: survey note, benchmark note, issue or patch from a paper, turning a paper into a design proposal for an engine, artifact reviewer, small workshop paper.

### M. Graded reading list

Titles and arXiv numbers were checked on 2026-12-31. Read in order inside a level; each paper gets a one-page note.

**Level 1: clear and important**

- [Attention Is All You Need](https://arxiv.org/abs/1706.03762): the base design.
- [Fast Transformer Decoding: One Write-Head is All You Need](https://arxiv.org/abs/1911.02150): short, and all about memory bandwidth.
- [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180): an operating system idea applied to the cache (vLLM).
- [LoRA: Low-Rank Adaptation of Large Language Models](https://arxiv.org/abs/2106.09685): one linear algebra idea, wide use.
- [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192): a short exactness proof.
- [Mixed Precision Training](https://arxiv.org/abs/1710.03740): numerics in practice.
- [Training Deep Nets with Sublinear Memory Cost](https://arxiv.org/abs/1604.06174): memory traded for compute.

**Level 2: core systems papers**

- [Orca: A Distributed Serving System for Transformer-Based Generative Models](https://www.usenix.org/conference/osdi22/presentation/yu): iteration-level batching.
- [Efficiently Scaling Transformer Inference](https://arxiv.org/abs/2211.05102): analytical model and measurements.
- [Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve](https://arxiv.org/abs/2403.02310): chunked prefill.
- [Splitwise: Efficient generative LLM inference using phase splitting](https://arxiv.org/abs/2311.18677) and [DistServe](https://arxiv.org/abs/2401.09670): two views on separate prefill and decode.
- [Mooncake: A KVCache-centric Disaggregated Architecture for LLM Serving](https://arxiv.org/abs/2407.00079) and [SGLang: Efficient Execution of Structured Language Model Programs](https://arxiv.org/abs/2312.07104): cache as the centre.
- [Megatron-LM](https://arxiv.org/abs/1909.08053), [Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM](https://arxiv.org/abs/2104.04473) and [Reducing Activation Recomputation in Large Transformer Models](https://arxiv.org/abs/2205.05198): splitting the model.
- [ZeRO: Memory Optimizations Toward Training Trillion Parameter Models](https://arxiv.org/abs/1910.02054) and [PyTorch FSDP](https://arxiv.org/abs/2304.11277): splitting the state.
- [GPipe](https://arxiv.org/abs/1811.06965): pipelines.
- [FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness](https://arxiv.org/abs/2205.14135): data movement as the cost.
- [MegaScale: Scaling Large Language Model Training to More Than 10,000 GPUs](https://arxiv.org/abs/2402.15627) and [Machine Learning Fleet Efficiency](https://arxiv.org/abs/2502.06982): operations at scale.

**Level 3: models and methods**

- [Scaling Laws for Neural Language Models](https://arxiv.org/abs/2001.08361), then [Training Compute-Optimal Large Language Models](https://arxiv.org/abs/2203.15556): how a later paper corrected an earlier one.
- [Outrageously Large Neural Networks: The Sparsely-Gated Mixture-of-Experts Layer](https://arxiv.org/abs/1701.06538) and [Switch Transformers](https://arxiv.org/abs/2101.03961): experts.
- [RoFormer: Enhanced Transformer with Rotary Position Embedding](https://arxiv.org/abs/2104.09864) and [YaRN](https://arxiv.org/abs/2309.00071): position.
- [LLM.int8()](https://arxiv.org/abs/2208.07339), [GPTQ](https://arxiv.org/abs/2210.17323), [SmoothQuant](https://arxiv.org/abs/2211.10438), [AWQ](https://arxiv.org/abs/2306.00978) and [QLoRA](https://arxiv.org/abs/2305.14314): quantisation.
- [Adam: A Method for Stochastic Optimization](https://arxiv.org/abs/1412.6980), [Decoupled Weight Decay Regularization](https://arxiv.org/abs/1711.05101) and [Muon is Scalable for LLM Training](https://arxiv.org/abs/2502.16982): optimisers.
- [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783): a full technical report, including training infrastructure.
- [Training language models to follow instructions with human feedback](https://arxiv.org/abs/2203.02155) and [Direct Preference Optimization](https://arxiv.org/abs/2305.18290): post-training.
- [Denoising Diffusion Probabilistic Models](https://arxiv.org/abs/2006.11239) and [Scalable Diffusion Models with Transformers](https://arxiv.org/abs/2212.09748): image generation.

**Level 4: dense or recent**

- [Mamba](https://arxiv.org/abs/2312.00752), [Transformers are SSMs](https://arxiv.org/abs/2405.21060), [Gated Delta Networks](https://arxiv.org/abs/2412.06464) and [Kimi Linear](https://arxiv.org/abs/2510.26692): fixed-state models.
- [Proximal Policy Optimization Algorithms](https://arxiv.org/abs/1707.06347), [DeepSeekMath](https://arxiv.org/abs/2402.03300) (introduces GRPO), [DeepSeek-R1](https://arxiv.org/abs/2501.12948), [DAPO](https://arxiv.org/abs/2503.14476) and [Understanding R1-Zero-Like Training: A Critical Perspective](https://arxiv.org/abs/2503.20783): reinforcement learning and its critique.
- [Insights into DeepSeek-V3: Scaling Challenges and Reflections on Hardware for AI Architectures](https://arxiv.org/abs/2505.09343): model and hardware designed together.
- [Native Sparse Attention](https://arxiv.org/abs/2502.11089), [mHC: Manifold-Constrained Hyper-Connections](https://arxiv.org/abs/2512.24880) and [DeepSeek-V4](https://arxiv.org/abs/2606.19348): one line of design followed over time.
- [Pretraining Large Language Models with NVFP4](https://arxiv.org/abs/2509.25149) and [TurboQuant](https://arxiv.org/abs/2504.19874): very low precision.
- [Flow Matching for Generative Modeling](https://arxiv.org/abs/2210.02747) and [Large Language Diffusion Models](https://arxiv.org/abs/2502.09992): other generators.
- [Are Emergent Abilities of Large Language Models a Mirage?](https://arxiv.org/abs/2304.15004) and [Adding Error Bars to Evals](https://arxiv.org/abs/2411.00640): critical reading of results.

> [!tip] Stopping point
> After the **(core)** chapters and Level 1 and 2 of the reading list you can read most inference and training systems papers and judge their evidence. The deep parts on attention, quantisation, generative models and reinforcement learning are independent branches: open each one when a paper needs it.

## Practice

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Symbol table and shape list for the attention and LoRA papers | Notation | Yes, no GPU needed |
| Tiny autograd engine in Python with numerical gradient checks, then the same in Rust | Backpropagation | Yes, CPU is enough |
| Singular values of real weight matrices, low-rank error curve | Rank and compression | Yes, one matrix at a time |
| Adam, AdamW and Muon written by hand for a 10 million parameter model | Optimisers, state memory, seeds | Yes, about 0.16 GB of state plus activations |
| Blocked attention in Rust, then as a small CUDA kernel, checked against the plain version | FlashAttention as a data movement idea | Yes, at small sizes |
| Quantise Qwen3-0.6B (1.2 GB in BF16) with simple rounding, then with a layer-wise method; compare perplexity | Quantisation error and its repair | Yes, one layer at a time with calibration data kept in host memory |
| LoRA from the paper on a 0.6 billion parameter model | Low-rank updates | Small version: 1.2 GB of weights, short sequences, batch of 1 to 4 |
| Speculative decoding: SmolLM2-135M drafts for SmolLM2-360M, and a statistical test that the output distribution is unchanged | Exactness proof against reality | Yes, about 1 GB of weights in BF16 |
| Scaling law from models of 0.1 to 10 million parameters | Fits, log-log charts, limits of extrapolation | Small version: the exponent will not match published values |
| Diffusion or flow matching on 2D points, then on small images | Noise schedules and solvers | Yes |
| Policy gradient, PPO and GRPO on a toy task, then on a 135 million parameter model with sums | Variance, clipping, reward hacking | Small version: training state about 2.2 GB in FP32 (16 bytes per parameter) plus activations; use LoRA or mixed precision |
| Event simulator in Go for a serving cluster with split prefill and decode, checked against a published trend | Performance models, traces | Yes, no GPU needed |
| Rebuild the chunked prefill result with a small model | Reproducing a systems claim | Small version: shape of the curve, not the absolute numbers |
| Reproduce disaggregated serving or tensor parallelism on real hardware | Transfer cost, collectives | No, needs at least 2 GPUs, for example one rented multi-GPU cloud instance; use the simulator first |
| Reproduce a very low precision training result | FP8 and 4-bit formats | No, native FP8 or NVFP4 needs a newer GPU generation; emulation on a tiny model is possible |
| Referee report on one recent systems paper | Critical reading | Yes, no GPU needed |

## Suggested format

Two formats. The maths parts: derivations with problem sets and short notebooks, each chapter opening with one real equation that is unreadable at the start and clear at the end. The craft and the reading list: annotated case studies, one paper each with the same one-page template, plus three larger reproductions. Reason: maths needs exercises, while judgement about papers comes from seeing many of them.

## What moves fast

Checked on 2026-12-31. The basic maths is stable. The list of papers is not.

- **Level 4 of the reading list** should be reviewed when the chapters are written, and regularly after that. Results from late 2026 are thin here on purpose.
- **Paper discovery:** Papers with Code closed in July 2025 and its address leads to [Trending Papers](https://huggingface.co/papers/trending) at Hugging Face; the leaderboards did not move there, according to secondary sources.
- **Venues:** search results give 21 to 25 June 2027 in Bellevue for MLSys and 7 to 9 July 2027 in Baltimore for OSDI. Artifact dates for OSDI 2027 were not found.
- **Reinforcement learning methods** for reasoning change quickly; teach the family and its variance problem, not one winner.
- **Optimisers:** Muon moved from a blog post to DeepSeek-V4 pretraining. Check which variants are in common use.
- **Quantisation:** a 2026 paper reports that MXFP4 is less accurate than NVFP4 and proposes ways to close most of the gap. Check hardware support again.

## Boundaries

- Sizing formulas, roofline, Little's law and simple failure arithmetic: [[01 - Maths 1 - Sizing and Debugging]]. Here they are extended, not repeated.
- What each model component does: [[02 - How AI Models Work]].
- Learning CUDA itself: GPU Programming with CUDA. Using quantisation tools and engines: Inference Engineering. Using training frameworks: Training and Fine-Tuning.
- Running evaluations as a service: LLM Applications and Agents. Here only the statistics.
- Network theory and congestion control: [[42 - Datacenter Networks]], [[43 - Datacenter Transports]] and [[25 - Congestion Control]].
- Not covered: measure theory, full learning theory, interpretability research and inventing new model architectures.

## Sources to start from

- [Mathematics for Machine Learning](https://mml-book.github.io/), Deisenroth, Faisal, Ong
- [The Matrix Calculus You Need For Deep Learning](https://arxiv.org/abs/1802.01528), Parr and Howard
- [Deep Learning](https://www.deeplearningbook.org/), Goodfellow, Bengio, Courville
- [micrograd](https://github.com/karpathy/micrograd), Karpathy
- [Information Theory, Inference, and Learning Algorithms](https://www.inference.org.uk/mackay/itila/book.html), MacKay
- [Convex Optimization](https://web.stanford.edu/~boyd/cvxbook/), Boyd and Vandenberghe
- [Reinforcement Learning: An Introduction](http://incompleteideas.net/book/the-book-2nd.html), Sutton and Barto
- [Spinning Up in Deep RL](https://spinningup.openai.com/), OpenAI, and [Reinforcement Learning from Human Feedback](https://rlhfbook.com/), Lambert
- [What are Diffusion Models?](https://lilianweng.github.io/posts/2021-07-11-diffusion-models/), Weng
- [How To Scale Your Model](https://jax-ml.github.io/scaling-book/)
- [Defeating Nondeterminism in LLM Inference](https://thinkingmachines.ai/blog/defeating-nondeterminism-in-llm-inference/), Thinking Machines Lab
- [Muon: An optimizer for hidden layers in neural networks](https://kellerjordan.github.io/posts/muon/), Jordan
- [How to Read a Paper](https://www.cs.princeton.edu/courses/archive/fall10/cos597B/papers/howtoread-keshav.pdf), Keshav
- [Annotated Research Paper Implementations](https://nn.labml.ai/), labml.ai
- [Systems Research Artifacts](https://sysartifacts.github.io/), the [OSDI 2026 call for artifacts](https://www.usenix.org/conference/osdi26/call-for-artifacts) and the [MLSys proceedings](https://proceedings.mlsys.org/)
