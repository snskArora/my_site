#ai-infra

# Plan: How AI Models Work

> [!abstract] In one paragraph
> What happens inside a model, told for the person who has to run it. The path goes from one artificial neuron to a complete transformer (the design behind most language models), then to the two phases of answering, the memory that grows with each conversation, the many designs that try to shrink that memory, how a model is made, models for images and sound, and finally the files, licences and scores that arrive with a download. It comes after Maths 1 because it uses shapes, bytes and bandwidth all the time, and before the hardware because a GPU makes sense only when you know the work it is given.

## After this you can

- Follow one prompt through a transformer on paper and give the shape of the data at each step.
- Write a small inference loop with a KV cache that loads real weights and matches a reference library.
- Open the `config.json` of an unknown model and name its attention type, its expert layout, its cache size per token and the features an inference engine must support.
- Explain why prefill is usually limited by arithmetic and decode by memory bandwidth, and what follows for batching.
- Compare full, grouped, latent, sliding window, sparse, linear and hybrid attention by memory, speed and what they can lose.
- Describe the way from raw text to a reasoning model, and say what each stage needs from the infrastructure.
- Explain how an image, video, speech, embedding or reranking model loads a server differently from a chat model.
- Decide from a licence, a model card and a small own test whether a model may and should be used, and what is still unknown.

## What you need first

- [[01 - Maths 1 - Sizing and Debugging]]: shapes, matrix products, number formats, softmax, compute bound and memory bound.
- Assumes solid Python and basic Rust. No machine learning knowledge.

## Topics

Each chapter stands on its own and closes with what it means for the server.

### A. From numbers to learning

The smallest set of ideas needed before language appears.

1. **What a model is (core)**: a function with many adjustable numbers, parameters against settings (hyperparameters), training against inference, architecture against weights, the words AI, machine learning, deep learning, foundation model, open weights.
2. **Neurons, layers and networks (core)**: weighted sum, bias, activation functions (ReLU, GELU, SiLU), linear layers as matrix products, depth and width, why a network without activations collapses into one layer.
3. **How a network learns, without calculus (core)**: loss (a number for "how wrong"), gradient as a direction, learning rate, batches and epochs, forward and backward pass, why training needs more memory than inference, overfitting and held-out data.
4. **What makes deep networks work (core)**: residual connections (a bypass around each layer), normalisation (LayerNorm, RMSNorm), initialisation, dropout; earlier families in one page each: convolutional networks, recurrent networks and why they were hard to run in parallel.

### B. Text becomes numbers

The input side, and the source of many strange bugs.

5. **Tokens and tokenizers (core)**: bytes, characters and pieces of words, byte pair encoding, vocabulary, special tokens, tokens per word in different languages and in code, tokenizer mismatch, effect on cost and limits, streaming half a character, byte-level models as an alternative.
6. **Embeddings and the output head (core)**: a table from token to vector, meaning as direction, the output head that scores each vocabulary entry, tied weights, the size of these tables in small models.

### C. The transformer, step by step

One block, taken apart and put together again.

7. **The language model task (core)**: predict the next token, repeat, decoder-only against encoder-only against encoder-decoder models, what each family is used for, why one simple task gives broad abilities.
8. **Attention by hand (core)**: query, key and value, score, scale, softmax, weighted sum; three tokens calculated on paper; the causal mask (no looking ahead); cost that grows with the square of the length.
9. **Many heads and projections (core)**: splitting the width into heads, output projection, shapes at each step, what heads seem to learn and the limits of such stories.
10. **Position (core)**: why attention alone ignores order, learned positions, rotary position embedding (RoPE), its base value, position variants for images and video.
11. **The feed-forward part and the full block (core)**: expansion, gated variants (SwiGLU), normalisation before or after, the residual stream, stacking blocks, final normalisation, parameter count by component, newer changes such as query-key normalisation, gated attention and hyper-connections (more than one residual stream).
12. **A complete small transformer in Python (core)**: about 200 lines, loading real weights, comparing each step with a reference library, finding a deliberately added bug.

### D. Answering a request

The part that an inference engineer lives in.

13. **Prefill and decode (core)**: reading the whole prompt in parallel, writing token by token, different limits, time to first token and time per token, how one long prompt disturbs others, why the phases can live on different machines.
14. **The KV cache (core)**: what is stored and why it is correct to reuse it, growth per token and per user, layout, reading it back at each step, sharing equal beginnings (prefix caching), what makes a prefix unequal, cache lifetime, privacy risk of shared caches as a pointer.
15. **Choosing the next token (core)**: greedy choice, temperature and filters, repetition penalties, stop conditions, several answers at once, beam search and why chat models rarely use it, output forced into a format by masking tokens, log probabilities.
16. **Predicting several tokens (deep)**: draft and verify, extra prediction heads, multi-token prediction built into the model, blocks filled in parallel; what the model must provide. The engine side belongs to Inference Engineering.

### E. Smaller caches and cheaper attention

Most design changes of recent years attack the same cost.

17. **Sharing keys and values (core)**: multi-query attention, grouped-query attention, latent attention (MLA, a compressed cache), sharing across layers, cache size compared for the same model width.
18. **Looking at less (core)**: sliding window, local and global layers mixed, attention sinks (tokens that must stay), sparse attention with learned selection, compressed attention, effect on cache management and prefix reuse.
19. **Long context (core)**: extending rotary positions, training for length, advertised length against useful length, "lost in the middle", tests such as needle search and RULER, memory and first-token time at one million tokens, long context against retrieval.
20. **Linear attention and state space models (deep)**: a fixed-size state in place of a growing cache, Mamba and its relatives, gated linear attention (Gated DeltaNet, Kimi Delta Attention), what a fixed state forgets, why prefix caching and rollback of guesses become harder.
21. **Hybrids (deep)**: mixing a few full attention layers with cheap layers, how to read the layer pattern in a config, two kinds of cache in one server, memory lookup modules as a research direction.

### F. Mixture of experts

Large models that use a small part of themselves for each token.

22. **Experts and routing (core)**: many feed-forward parts, a router picks a few per token, total against active parameters, shared experts, fine-grained experts, why memory follows the total and arithmetic follows the active part.
23. **What experts mean for a cluster (core)**: load balance, hot experts, all-to-all traffic, small batches per expert, wide expert parallelism, keeping experts in host memory, effect on quantisation.

### G. How a model is made

Each stage is a different workload on the same cluster.

24. **Data and pretraining (core)**: collecting, filtering, removing duplicates, mixing, synthetic data, token budgets, curves to watch, compute against data (scaling laws in words), base models and how to use one.
25. **Post-training (core)**: supervised fine-tuning, human or model preferences, reward models, RLHF (reinforcement learning from human feedback) and DPO (learning directly from preferred pairs), safety training, tool use training, the chat model as a product of this stage.
26. **Reasoning models (core)**: chain of thought, reinforcement learning with answers that can be checked, thinking tokens and budgets, effort settings, test-time compute, several attempts and voting, what long hidden outputs do to capacity and latency.
27. **Agent workloads from the model's side (core)**: tool calls as text, many short turns with a growing prompt, waiting for tools while the cache is held, sub-agents that share a prefix, computer use with screenshots, why such traffic changes cache and routing needs.
28. **Distillation, merging and small models (core)**: teacher and student, distilling from outputs or from scores, pruning, merging, small drafts for speculative decoding, terms of use of the teacher, model families and version names.
29. **Adapting a finished model (core)**: prompt, retrieval, adapter (LoRA, a small set of added weights) and full fine-tuning compared as a decision; quantised variants and who made them. Methods belong to Training and Fine-Tuning.
30. **What models cannot do (core)**: invented facts, knowledge cut-off, uneven ability, sensitivity to wording, hidden instructions in the input (prompt injection), memorised training data, why "temperature zero" is not a guarantee.

### H. Beyond text

Different models, different load.

31. **Models that see (core)**: image as patches, vision transformer, CLIP-style shared space, projector into a language model, native mixing of text and image tokens, image tokens per resolution, tiling, video frames, documents, the encoder as an own scaling unit.
32. **Image and video generation (core)**: adding and removing noise, latent space and autoencoder, U-Net against diffusion transformer, text encoders, steps and guidance, few-step models, memory peaks at decoding, latency without token streaming.
33. **Speech and sound (core)**: spectrograms, recognition (Whisper style), streaming recognition, voice activity detection, text to speech, audio codecs as tokens, speech-to-speech models, real-time factor and turn delay, voice consent.
34. **Embeddings and rerankers (core)**: one vector per text, pooling, cosine similarity, bi-encoder against cross-encoder, late interaction (many vectors per text), shortened vectors, size limits, batch heavy and cache free serving, why vectors of two models cannot be mixed.
35. **Text diffusion and omni models (deep)**: filling masked blocks, number of steps against quality, how a server changes, current open models; omni models with several inputs and outputs as a chain of stages.
36. **Recommendation and classic models (deep)**: huge embedding tables, sparse features, small models with very strict latency, tree models, classifiers and guard models, why many companies run more of these than language models.
37. **The wider zoo (optional)**: time series, robot models (vision, language, action), world models, protein and weather models; only their load profile.

### I. The files you download

Model delivery seen as software delivery.

38. **Weight files (core)**: safetensors and its header, shards and index, GGUF (one file with metadata for llama.cpp), older pickle files and why they can run code, ONNX, tensor names, data types inside a file, packed 4-bit storage that hides the parameter count, checksums and pinned revisions.
39. **Reading `config.json` (core)**: a field-by-field tour (width, heads, KV heads, head size, layers, vocabulary, position settings, experts, layer pattern, quantisation), fields that mislead, generation defaults, custom code in a repository and its risk, checking engine support before a download.
40. **Chat templates and tool formats (core)**: roles, template language, special tokens, system prompt, tool calls, thinking sections, parsers in the server, wrong template as a silent quality bug, template changes that break prefix caching.
41. **Licences (core)**: open source against open weights, Apache 2.0 and MIT, custom community licences, use limits, naming and user-count rules, licences of data, adapters and outputs, the Open Source AI Definition, regulation as a pointer, a record for each approved model. Not legal advice.
42. **Reading a model card and a technical report (core)**: intended use, training facts, evaluation settings, missing facts, memory needs, hash of the reviewed version, a one-page intake form.

### J. Is it good?

Scores are measurements with conditions.

43. **What benchmarks measure (core)**: knowledge, maths, code, agents, long context, vision, safety; multiple choice against free answer, tests against judges, human preference arenas, price and speed next to quality.
44. **What benchmarks do not say (core)**: contamination, saturation, broken tasks, prompt and tool setup, thinking budget, best-of-many, error bars, judge bias, quantised or differently served versions of the same model.
45. **A small test of your own (core)**: 50 to 200 real tasks, fixed settings, blind comparison, regression test after an engine, template or quantisation change; the platform for it belongs to LLM Applications and Agents.

### K. Put it together

Build the smallest real thing, then read the largest one.

46. **A tiny inference engine in a compiled language (deep)**: written in Rust, memory-mapped weights, tokenizer, forward pass, KV cache, sampling, threads and vector instructions, 8-bit weights, checking logits against the Python version, a profile that shows matrix products as the main cost. The GPU version follows in GPU Programming with CUDA.
47. **Adding a model to an engine (deep)**: how engines register an architecture, mapping tensor names, a new attention or cache type, numerical comparison tests, reading a real pull request that adds a model.
48. **Case study: three generations of models (deep)**: compare one classic dense model, one mixture of experts model and one hybrid long context model from config to cache size to serving plan.

> [!tip] Stopping point
> After the **(core)** chapters you can read any model page and explain its load, which is enough to begin GPU and Accelerator Hardware. The tiny inference engine is the best single deep chapter to do before Inference Engineering. Linear attention and hybrids can wait until a model that uses them must be served.

## Practice

A 4 GB card leaves roughly 3.5 GB for weights, cache and buffers. Sizes below are parameters x bytes per parameter.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Attention with three tokens on paper, then in plain Python | The mechanism without a library | Yes, no GPU needed |
| Byte pair encoding trainer in Python, tokenizer comparison across languages and code | Cost and limits per language | Yes, no GPU needed |
| Write a small transformer in PyTorch and load SmolLM2-135M (0.27 GB in BF16) | Block structure, shapes, weight names | Yes |
| Train a character model with about 10 million parameters | Loss curves, overfitting, training memory | Yes, about 0.16 GB for weights, gradients and Adam state in FP32, plus activations |
| Add a KV cache to that code and measure with and without it | Why the cache exists | Yes |
| Tiny inference engine in Rust for SmolLM2-135M (0.54 GB in FP32, 0.14 GB in 8-bit) | Everything between a file and a token | Yes, CPU only; GPU port later |
| Safetensors header reader in Rust that lists tensors, types and sizes without loading them | File formats, safe parsing | Yes, no GPU needed |
| Qwen3-0.6B: measure prefill and decode for growing prompts (1.2 GB weights, 112 KiB per token) | Two phases, cache growth | Yes, up to about 16,000 tokens in theory (1.9 GB cache) |
| Compare cache per token of six configs, one with experts and one hybrid | Reading configs | Yes, no GPU needed |
| Mamba 130M beside a small transformer at growing length (0.52 GB in FP32) | Fixed state against growing cache | Yes |
| Small mixture of experts: Granite 3.1 1B A400M (1.33 billion parameters, 2.7 GB in BF16); record which experts are chosen | Routing and balance | Small version: short context only, or 4-bit |
| Break and repair a chat template, compare answers | Silent quality bugs | Yes |
| Whisper small (0.24 billion parameters, about 0.5 GB in FP16) | Real-time factor, encoder and decoder | Yes |
| Embedding and reranker pair: BGE small (0.13 GB in FP32) and BGE reranker v2 m3 (0.57 billion, 1.1 GB in FP16) | Bi-encoder and cross-encoder load | Yes |
| SmolVLM 256M with images of several sizes | Image tokens and first-token time | Yes, about 0.5 GB plus image buffers |
| Stable Diffusion 1.5 at 512 x 512 (image network alone 1.7 GB in FP16) | Steps, guidance, memory peak at decoding | Small version: one image, memory saving options on |
| Modern diffusion transformer or video model | Current image and video serving | No, plan for 16 GB or more, depending on the model |
| Sparse or compressed attention in a real large model | Long context designs | No, needs a multi-GPU server; read config and code only |

## Suggested format

Explain and build: each core chapter has a picture, a tiny calculated example, short code and a closing box "what this means for the server". One small model is followed through the whole subseries, first in Python and then in Rust, and model files are taught as a field guide with annotated real files. Reason: an infrastructure engineer remembers a mechanism best when it ends in memory, bandwidth or a failure.

## What moves fast

Checked on 2026-12-31.

- **Attention designs:** DeepSeek-V4 (April 2026) combines compressed and heavily compressed sparse attention, manifold-constrained hyper-connections and the Muon optimiser. Its report lists 1.6 trillion total and 49 billion active parameters for the Pro version and one million tokens of context; the model repository carries an MIT licence. Hybrids with Mamba-2, Gated DeltaNet and Kimi Delta Attention are in use too. Pick the case study models when writing.
- **Text diffusion:** the vLLM project announced native support for DiffusionGemma in June 2026 and for ZAYA1.5-8B-Diffusion in December 2026. Decide then if the chapter becomes core.
- **Benchmarks age quickly:** a 2026 study of 60 language model benchmarks found that nearly half show saturation. OpenAI stopped reporting SWE-bench Verified in February 2026 because of contamination and flawed tasks. A later withdrawal of its advice to use SWE-bench Pro was reported by a third party. To verify.
- **Licences change between versions:** Gemma 3 has its own terms, while Gemma 4 E2B is listed as Apache 2.0. Read the licence file of the exact revision.
- **Regulation:** conditions for open models under the EU AI Act come from Commission guidelines of July 2025. The state at the end of 2026 is to verify.
- **Small practice models:** Qwen3.5 0.8B and 2B and Gemma 4 E2B exist beside the models in the table. Qwen3-0.6B stays in the plan because its plain grouped-query attention is easy to calculate.
- **Chat template, tool and reasoning formats** still differ between model families.

## Boundaries

- Calculating memory, speed and cost: [[01 - Maths 1 - Sizing and Debugging]]. This subseries explains where the terms come from.
- Gradients, proofs, diffusion and reinforcement learning maths: [[18 - Maths 2 - Reading Research Papers]].
- CUDA kernels and the GPU version of the tiny engine: GPU Programming with CUDA.
- Continuous batching, paged caches, quantisation methods, speculative decoding in engines, engine choice: Inference Engineering.
- Prefix-aware routing, split prefill and decode, autoscaling: The Inference Platform.
- Running pretraining, LoRA and reinforcement learning jobs: Training and Fine-Tuning.
- Registries, signing, evaluation platforms, retrieval systems, agent platforms, guardrails, managed model services on AWS and GCP: The ML Platform, LLM Applications and Agents, and AI Security.
- Storing and distributing large weight files: Storage and Data for AI.
- General serialisation formats are in [[38 - Serialization and Wire Formats]].

## Sources to start from

- [Attention Is All You Need](https://arxiv.org/abs/1706.03762) and [The Annotated Transformer](https://nlp.seas.harvard.edu/annotated-transformer/), Harvard NLP
- [Speech and Language Processing, 3rd edition draft](https://web.stanford.edu/~jurafsky/slp3/), Jurafsky and Martin
- [Deep Learning](https://www.deeplearningbook.org/), Goodfellow, Bengio, Courville
- [nanochat](https://github.com/karpathy/nanochat), [nanoGPT](https://github.com/karpathy/nanoGPT) and [llama2.c](https://github.com/karpathy/llama2.c), Karpathy; [candle](https://github.com/huggingface/candle) for Rust, Hugging Face
- [LLM Architecture Gallery](https://sebastianraschka.com/llm-architecture-gallery/), Raschka (found by search, the page refused an automated check)
- [GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints](https://arxiv.org/abs/2305.13245)
- [DeepSeek-V2](https://arxiv.org/abs/2405.04434) (latent attention), [DeepSeek-V3 Technical Report](https://arxiv.org/abs/2412.19437) and [DeepSeek-V4](https://arxiv.org/abs/2606.19348)
- [Kimi Linear: An Expressive, Efficient Attention Architecture](https://arxiv.org/abs/2510.26692)
- [DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning](https://arxiv.org/abs/2501.12948)
- Hugging Face docs: [Safetensors](https://huggingface.co/docs/safetensors/index), [Chat templates](https://huggingface.co/docs/transformers/chat_templating), [Model Cards](https://huggingface.co/docs/hub/model-cards)
- [GGUF specification](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md)
- [The Open Source AI Definition 1.0](https://opensource.org/ai/open-source-ai-definition)
- [When AI Benchmarks Plateau: A Systematic Study of Benchmark Saturation](https://arxiv.org/abs/2602.16763) and [Why we no longer evaluate SWE-bench Verified](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/)
- [Evaluation guidebook](https://github.com/huggingface/evaluation-guidebook), Hugging Face
