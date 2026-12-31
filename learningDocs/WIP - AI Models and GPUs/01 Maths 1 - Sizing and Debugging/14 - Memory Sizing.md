#ai-infra

# Memory Sizing

> [!abstract] What you will learn
> - How to calculate the KV cache of a conversation from five numbers in a config file.
> - Why this formula can be wrong by a factor of 4, 5 or 57, and how the config warns you.
> - How to get from the memory of a card to the number of conversations that fit.
> - How much memory to leave free, and what a common inference server keeps back by default.

## Summary

The memory of a GPU server has four parts: weights, cache for the conversations, working buffers, and a margin. The weights are fixed and known. The buffers and the margin are a few GB. What remains is for the cache, and it decides how many users can be served together.

The cache of one conversation is easy to calculate for a classic model: layers, heads, head width, tokens, bytes. Many newer models save cache on purpose, and then the simple formula gives far too much. The config file shows which kind of model it is.

Because the cache gets only what is left, small changes have large effects. A model that nearly fills one card can serve many times more users on two.

## The four parts

```mermaid
flowchart LR
  A["Card: 80 GB"] --> B["Margin 8%: 6.4 GB"]
  A --> C["Weights: 16.4 GB"]
  A --> D["Runtime and buffers: 2 GB, assumed"]
  A --> E["Left for KV cache: 55.2 GB"]
  E --> F["46 conversations of 8,000 tokens"]
```

- **Weights.** Add up the sizes of the model files. For a model with shared token tables, the memory use can be a little smaller.
- **KV cache** (key-value cache). The saved state of each conversation. It grows with every token.
- **Runtime and buffers.** Libraries, prepared programs for the GPU, and intermediate results of the running pass. No config lists them. They must be measured.
- **Margin.** Free memory for what the plan did not see.

## The cache formula

For each token the model saves two vectors, a **key** and a **value**. It does this in every layer, for every key-value head. Qwen3-8B has 36 layers, 8 key-value heads and vectors of 128 numbers, at 2 bytes each:

```text
2 vectors x 36 layers x 8 heads x 128 numbers x 2 bytes = 147,456 bytes per token
x 8,000 tokens                                          = 1.18 GB
```

As a formula with the names from [[05 - Counting a Whole Model]]:

```text
KV cache = 2 x L x K x h x tokens x bytes per number
```

Use K, the number of key-value heads, and not H, the number of attention heads. In Qwen3-8B, H is 32, and the mistake would give four times too much.

| Model | L | K | h | Bytes per token | 32,000 tokens |
|---|---|---|---|---|---|
| Qwen3-0.6B | 28 | 8 | 128 | 114,688 | 3.67 GB |
| Qwen3-8B | 36 | 8 | 128 | 147,456 | 4.72 GB |
| Qwen3-30B-A3B | 48 | 4 | 128 | 98,304 | 3.15 GB |
| Qwen3-32B | 64 | 8 | 128 | 262,144 | 8.39 GB |

The size of a model says little about its cache, which follows layers and heads. The 0.6B model needs only 22 percent less per token than the 8B model, although its weights are 14 times smaller.

"Tokens" means everything in the conversation: system text, earlier turns, the prompt and the answer written so far.

## Where the simple formula is wrong

The formula assumes that every layer keeps every token at full size. Four kinds of models break this assumption. All values below come from configs read on 2026-12-31.

### Sliding window: old tokens are dropped

In Gemma 3 12B, 40 of 48 layers look only at the last 1,024 tokens and keep only those. Every sixth layer sees everything. The config says `sliding_window: 1024` and `sliding_window_pattern: 6`. One layer needs 2 x 8 x 256 x 2 = 8,192 bytes per token:

```text
simple formula:   48 x 8,192 x 32,000                        = 12.58 GB
8 full layers:     8 x 8,192 x 32,000                        =  2.10 GB
40 window layers: 40 x 8,192 x  1,024                        =  0.34 GB
real need:                                                      2.43 GB
```

The formula is wrong by a factor of 5.2 here. At 1,000 tokens it is exactly right, because the window is not yet full. At 128,000 tokens the factor is 5.8.

> [!warning] A window in the config is not always in use
> The config of Qwen3-8B contains the words `sliding_window` too, but with `null` and `use_sliding_window: false`.

### Latent attention: a compressed copy

DeepSeek-V3 does not save keys and values for its 128 heads. It saves one compressed vector of 512 numbers and a small one of 64, per layer and token:

```text
simple formula:  2 x 61 x 128 x 128 x 2 bytes = 3,997,696 bytes per token
real need:       61 x (512 + 64) x 2 bytes    =    70,272 bytes per token
```

A factor of 57. A model with 688.6 GB of files needs less than half of the cache per token of Qwen3-8B. The sign in the config is `kv_lora_rank`.

### Hybrid models: a state that does not grow

In Qwen3-Next-80B-A3B, only every fourth layer is a normal attention layer. The other 36 keep a **state** of fixed size, however long the text is. For 32,000 tokens at 2 bytes per number:

```text
simple formula, 48 layers     3.15 GB
12 attention layers           0.79 GB
36 fixed states, together     0.04 GB
real need                     0.83 GB
```

Signs in the config: `full_attention_interval`, or words such as `linear`, `mamba` and `state`.

### Compressed and sparse attention

DeepSeek-V4-Pro lists `compress_ratios` for its layers, mostly 4 and 128 in turn. Here five numbers no longer describe the cache. Read the model report, or measure. A sizing tool should refuse to answer, and not guess.

> [!tip] A rule for new models
> Look in the config for `sliding`, `layer_types`, `lora_rank`, `linear`, `state` and `compress`. If nothing like this is there, the simple formula fits. If something is there, the simple formula is usually an upper bound: safe for "does it fit", useless for "how many users".

The inference server must support the saving too. If it keeps all tokens of a window layer, you pay the full price.

## From the card to the number of conversations

Worked example: Qwen3-8B on one H100 SXM with 80 GB, conversations of 8,000 tokens.

1. Usable part: 92 percent of 80 GB = 73.6 GB.
2. Minus weights: 73.6 - 16.38 = 57.2 GB.
3. Minus 2 GB for runtime and buffers, an assumption: 55.2 GB.
4. Divided by 1.18 GB: **46 conversations**.

The first note found 53, without margin and runtime. 53 is the upper bound, 46 is a plan.

### What brings more users?

| Change | Conversations |
|---|---|
| Plan above | 46 |
| Weights in 4 bits (6.10 GB instead of 16.38) | 55 |
| Cache in 8 bits instead of 16 | 93 |
| Both | 111 |
| 2,000 of the 8,000 tokens are the same system text, stored once | 62 |

For this model the cache format matters more than the weight format. For a model that nearly fills the card it is the other way round. A smaller format can cost quality, in the cache as well as in the weights, and that must be tested.

Now Qwen3-32B, with 2.10 GB per conversation:

| Cards | Free for cache | Conversations |
|---|---|---|
| 1 x 80 GB | 6.1 GB | 2 |
| 2 x 80 GB | 77.7 GB | 37 |

Twice the hardware gives 18 times the conversations, because the weights are paid only once. This assumes an even split. Whether the split costs speed is a question for [[10 - Collectives and Splitting a Model]].

## Conversations grow

A request arrives with 6,000 tokens and leaves with 8,000. If the server counts only the prompts, 62 requests fit into 55.2 GB. When all of them have written their answers, they need 73 GB. The memory runs out in the middle of the work.

vLLM then stops some requests, frees their cache and calculates it again later. This is called **preemption**. No error appears, only a log warning and a slow answer. Plan with the final length.

## Margin and fragmentation

**Fragmentation** means that memory is free but cannot be used, because it is in the wrong place or already promised.

The old way was to reserve one block per request for the longest possible text. Qwen3-8B allows 40,960 tokens, so each request would reserve 6.04 GB. Only 9 would fit, and at 8,000 tokens each, 80 percent of the reserved memory would stay empty. The paper behind vLLM measured such systems: only 20 to 38 percent of the cache memory held real tokens.

The answer is the same as in an operating system: pages. The cache is cut into small blocks, and a conversation gets a new one only when it needs it. vLLM 0.36.0 uses blocks of 64 tokens by default. On average half a block per conversation is wasted: 32 x 147,456 = 4.7 MB, or 0.2 GB for 46 conversations.

### What vLLM keeps free

vLLM fills the card on purpose: what weights and buffers do not need becomes cache. So `nvidia-smi` shows a nearly full card, even without users. That is not a leak.

The setting is `gpu_memory_utilization`. Its default depends on how the cache is measured. In version 0.36.0:

| Case | Default | Free margin |
|---|---|---|
| "Extensible" cache, normal on NVIDIA and AMD cards | 1.0 | Cache is sized after warm-up from the memory really free. On NVIDIA at least 1 GiB stays free, or 75 percent of the measured short-time peak if that is more, and the peak itself |
| Other cases, sized from an estimate | 0.92 | 8 percent of the card |

Check the documentation of the version you run. If another process uses the same card, lower the value yourself.

At start, vLLM logs the size of the cache in tokens and the "maximum concurrency" for a request of the full length. Compare this line with your calculation. For the plan above: 55.2 GB / 147,456 bytes = about 374,000 tokens.

## A sizing tool

[[05 - Counting a Whole Model]] has a program that counts parameters. This one adds the cache. The weights are typed in as GB, from the file sizes. Arguments: GB per card, number of cards, tokens, then `config=GB of weights` for each model.

```python
import json
import sys

FRACTION, RUNTIME = 0.92, 2e9     # share of the card in use, assumed runtime memory


def cache_bytes(c, tokens, size=2):
    if "compress_ratios" in c:
        return None
    layers = c["num_hidden_layers"]
    if "kv_lora_rank" in c:
        return layers * (c["kv_lora_rank"] + c["qk_rope_head_dim"]) * tokens * size

    head = c.get("head_dim") or c["hidden_size"] // c["num_attention_heads"]
    per_token = 2 * c["num_key_value_heads"] * head * size
    if "linear_num_value_heads" in c:
        full = layers // c["full_attention_interval"]
        keys = c["linear_num_key_heads"] * c["linear_key_head_dim"]
        values = c["linear_num_value_heads"] * c["linear_value_head_dim"]
        state = values * c["linear_key_head_dim"]
        state += (2 * keys + values) * c["linear_conv_kernel_dim"]
        return full * per_token * tokens + (layers - full) * state * size

    full, window = layers, c.get("sliding_window") or 0
    if "layer_types" in c:
        full = c["layer_types"].count("full_attention")
    elif "sliding_window_pattern" in c:
        full = layers // c["sliding_window_pattern"]
    elif window and c.get("use_sliding_window", True):
        full = 0
    return per_token * (full * tokens + (layers - full) * min(tokens, window))


card, cards, tokens = float(sys.argv[1]) * 1e9, int(sys.argv[2]), int(sys.argv[3])
print(f"{cards} x {card / 1e9:.0f} GB, {tokens:,} tokens per conversation")
for item in sys.argv[4:]:
    path, weights = item.split("=")
    c = json.load(open(path))
    c = c.get("text_config", c)
    name = path.split("/")[-1].removesuffix(".json")
    one = cache_bytes(c, tokens)
    if one is None:
        print(f"{name:<16} compressed attention: read the model report")
        continue
    free = cards * (card * FRACTION - RUNTIME) - float(weights) * 1e9
    print(f"{name:<16} cache {one / 1e9:6.3f} GB each, free {free / 1e9:7.1f} GB, "
          f"conversations {max(0, int(free // one)):5}")
```

Output of three calls:

```text
1 x 80 GB, 8,000 tokens per conversation
Qwen3-8B         cache  1.180 GB each, free    55.2 GB, conversations    46
Qwen3-32B        cache  2.097 GB each, free     6.1 GB, conversations     2
Qwen3-30B-A3B    cache  0.786 GB each, free    10.5 GB, conversations    13
gemma-3-12b-it   cache  0.860 GB each, free    47.2 GB, conversations    54
gpt-oss-20b      cache  0.200 GB each, free    57.8 GB, conversations   289
DeepSeek-V4-Pro  compressed attention: read the model report
1 x 80 GB, 32,000 tokens per conversation
Qwen3-8B         cache  4.719 GB each, free    55.2 GB, conversations    11
Qwen3-32B        cache  8.389 GB each, free     6.1 GB, conversations     0
Qwen3-30B-A3B    cache  3.146 GB each, free    10.5 GB, conversations     3
gemma-3-12b-it   cache  2.433 GB each, free    47.2 GB, conversations    19
gpt-oss-20b      cache  0.790 GB each, free    57.8 GB, conversations    73
DeepSeek-V4-Pro  compressed attention: read the model report
4 x 80 GB, 8,000 tokens per conversation
Qwen3-32B        cache  2.097 GB each, free   220.9 GB, conversations   105
Qwen3-Next-80B   cache  0.237 GB each, free   123.7 GB, conversations   522
```

Look at Qwen3-32B with 32,000 tokens: zero conversations. The weights fit, but there is no room for even one such request. "It fits" always needs a second half: with how many tokens, for how many users.

## Assumptions and limits

- Runtime memory of 2 GB per card is an assumption. Measure it: used memory after start, minus weights, minus cache.
- The card is taken as exactly 80 GB. Use the value that `nvidia-smi` shows, and mind GB and GiB. See [[02 - Units, Estimates and Growth]].
- Images, adapters, a draft model for speculative decoding, and caches kept for later requests need memory too.
- The numbers say how many conversations fit, not how fast they run. Speed is the topic of [[15 - Speed, Fleet and Token Cost]].

## Problems

1. A model has 32 layers, 32 attention heads, 8 key-value heads and a head width of 128, at 16 bits. How many bytes per token does the cache need, and how much for 10,000 tokens?
2. A card with 4.29 GB is used at 92 percent. Qwen3-0.6B takes 1.19 GB, the runtime 0.5 GB. How many conversations of 8,192 tokens fit?
3. All layers of the model in problem 1 use a sliding window of 4,096 tokens. How large is the cache at 30,000 tokens, with and without the window?
4. A card has 24 GB. Qwen3-8B is loaded in 4 bits (6.10 GB) and the cache is stored in 8 bits. Runtime 1.5 GB, usable 92 percent. How many conversations of 8,000 tokens fit?
5. Your formula says 12.6 GB for one conversation, the server uses 2.4 GB. What do you look for in the config?
6. Qwen3-30B-A3B (61.07 GB) gets a second 80 GB card. Use the plan of this note. How many conversations of 8,000 tokens fit before and after?
7. The server runs well for ten minutes. Then answers stop for seconds and continue, without any error. GPU memory is at 97 percent all the time. What do you suspect, and where do you look?
8. A colleague wants to add more users and suggests weights in 4 bits instead of 16. The model has 16 GB of weights on an 80 GB card. What do you answer?

> [!success]- Solutions
> 1. 2 x 32 x 8 x 128 x 2 = 131,072 bytes. For 10,000 tokens 1.31 GB.
> 2. 4.29 x 0.92 = 3.95 GB, minus 1.69 = 2.26 GB. One conversation needs 0.94 GB, so 2 fit.
> 3. Without: 131,072 x 30,000 = 3.93 GB. With: 131,072 x 4,096 = 0.54 GB, and it never grows beyond that.
> 4. 22.08 - 6.10 - 1.5 = 14.48 GB. One conversation needs 0.59 GB at 8 bits. 24 fit.
> 5. A window (`sliding_window`, `layer_types`), a compressed cache (`kv_lora_rank`), or layers with a fixed state. A factor of about 5 is typical when five of six layers use a window.
> 6. Before: 73.6 - 61.07 - 2 = 10.5 GB, divided by 0.786 = 13. After: 147.2 - 61.07 - 4 = 82.1 GB, so 104. Eight times as many.
> 7. Preemption: conversations have grown until the cache was full, and some were stopped and calculated again. The 97 percent say nothing, because the server takes the memory at start. Look for the preemption warning in the log or the preemption counter in the metrics.
> 8. It frees 10 to 12 GB of about 55, so roughly a fifth more users. An 8-bit cache would nearly double the number. Test the quality in both cases, and check first whether memory is the limit at all.

## Sources

- Configs and file sizes, read on 2026-12-31: [Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B), [Qwen3-32B](https://huggingface.co/Qwen/Qwen3-32B), [Qwen3-30B-A3B](https://huggingface.co/Qwen/Qwen3-30B-A3B), [Qwen3-0.6B](https://huggingface.co/Qwen/Qwen3-0.6B), [gpt-oss-20b](https://huggingface.co/openai/gpt-oss-20b), [DeepSeek-V3](https://huggingface.co/deepseek-ai/DeepSeek-V3), [DeepSeek-V4-Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro), [Qwen3-Next-80B-A3B](https://huggingface.co/Qwen/Qwen3-Next-80B-A3B-Instruct), and [a copy of Gemma 3 12B](https://huggingface.co/unsloth/gemma-3-12b-it), because the original asks for a login
- Google, [Gemma 3 Technical Report](https://arxiv.org/abs/2503.19786), for the window layers
- DeepSeek, [DeepSeek-V2](https://arxiv.org/abs/2405.04434), for the size of the latent cache
- Hugging Face Transformers, [code of Qwen3-Next](https://github.com/huggingface/transformers/blob/main/src/transformers/models/qwen3_next/modeling_qwen3_next.py), for the shape of the fixed states
- Kwon and others, [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180)
- vLLM, [Engine arguments](https://docs.vllm.ai/en/stable/configuration/engine_args/) and [Optimization](https://docs.vllm.ai/en/stable/configuration/optimization/); version 0.36.0, [extensible_kv_cache.py](https://github.com/vllm-project/vllm/blob/v0.36.0/vllm/v1/worker/extensible_kv_cache.py) and [cache.py](https://github.com/vllm-project/vllm/blob/v0.36.0/vllm/config/cache.py)
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
