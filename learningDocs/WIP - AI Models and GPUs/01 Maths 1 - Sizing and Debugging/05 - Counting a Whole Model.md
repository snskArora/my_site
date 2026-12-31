#ai-infra

# Counting a Whole Model

> [!abstract] What you will learn
> - How to calculate the exact number of parameters of a model from its config file.
> - How much arithmetic a request needs, and why the rule "2 operations per parameter" has limits.
> - Which parts grow in proportion to the text, and which grow with its square.
> - Why a mixture-of-experts model needs the memory of a large model and the arithmetic of a small one.

## Summary

A model's config lists about ten numbers. They are enough to calculate the parameters exactly, not only roughly. If your count differs from the published one, you have misunderstood the model, and it is better to learn that before you buy hardware.

The arithmetic of a request has two parts. The **linear** part costs 2 operations per active parameter and token. The **attention** part compares tokens with each other, so it grows with the square of the text length. For short texts it can be ignored. For long ones it can become the larger part, first in small models.

The names of the parts are explained in How AI Models Work. Here they are only boxes with a size.

## What a config says

These entries of `config.json` matter for counting. The values belong to Qwen3-8B.

| Entry | Value | Short name | Meaning |
|---|---|---|---|
| `num_hidden_layers` | 36 | L | Number of equal layers, one after another |
| `hidden_size` | 4,096 | d | How many numbers describe one token |
| `intermediate_size` | 12,288 | f | Inner width of the feed-forward part |
| `num_attention_heads` | 32 | H | Parallel parts of the attention |
| `num_key_value_heads` | 8 | K | How many of them have their own cache |
| `head_dim` | 128 | h | Width of one head. If missing: d / H |
| `vocab_size` | 151,936 | V | Number of known tokens |
| `tie_word_embeddings` | false | | Whether first and last table are the same |

## Counting the parameters

```mermaid
flowchart LR
  A["Token table: V x d"] --> B["Layer 1"]
  B --> C["..."]
  C --> D["Layer L"]
  D --> E["Output table: V x d"]
  subgraph one["Inside each layer"]
    F["Attention: 2dHh + 2dKh"] --> G["Feed-forward: 3df"]
  end
```

| Part | Formula | Qwen3-8B |
|---|---|---|
| Attention, per layer | 2 x d x H x h + 2 x d x K x h | 41,943,040 |
| Feed-forward, per layer | 3 x d x f | 150,994,944 |
| Small scaling vectors, per layer | 2 x d + 2 x h | 8,448 |
| All 36 layers | 36 x the sum | 6,946,071,552 |
| Final scaling vector | d | 4,096 |
| Token table and output table | 2 x V x d | 1,244,659,712 |
| **Total** | | **8,190,735,360** |

This is exactly the published number. The shares are worth remembering: 66 percent sit in the feed-forward parts, 18 percent in attention, 15 percent in the two tables.

> [!note] The formula belongs to a family of models
> It fits models built like Llama and Qwen3: a feed-forward part with three matrices and no extra bias values. The `2 x h` in the scaling vectors belongs to Qwen3 and is missing in Llama. Other families differ in details. Check your formula against a published number before you trust it.

A quick estimate for this kind of model without the tables: since f is about 3 x d and attention is small, one layer has roughly 11.5 x d x d parameters. For the 8B model: 36 x 11.5 x 4,096 x 4,096 = 6.9 billion.

## Arithmetic, part one: the linear part

Every token passes through all matrices, and each parameter costs one multiplication and one addition:

```text
linear operations = 2 x active parameters x tokens
```

"Active" excludes the token table at the start, because it is only looked up. For Qwen3-8B, 7.57 billion of the 8.19 billion parameters are active, so 15.1 billion operations per token.

One refinement for prefill: only the last token of the prompt needs a prediction, so engines usually skip the output table for all others. For an estimate this hardly matters.

## Arithmetic, part two: attention

In attention, each token looks at itself and at all tokens before it. In a prompt of S tokens these are about S x S / 2 pairs. Each pair costs 2 x h operations for the comparison and 2 x h for the use of the result, in every head and layer:

```text
attention operations = 2 x L x H x h x S x S       (prefill of S tokens)
```

For Qwen3-8B that is 294,912 x S x S:

| Prompt | Linear part | Attention part | Attention adds |
|---|---|---|---|
| 1,000 tokens | 15.1 trillion | 0.3 trillion | 2% |
| 8,000 tokens | 121 trillion | 18.9 trillion | 16% |
| 32,000 tokens | 484 trillion | 302 trillion | 62% |

Double the prompt, and the linear part doubles while the attention part becomes four times as large.

> [!example] A correction to the first note
> In [[01 - The Machine as a Black Box]] a prompt of 30,000 tokens took at least 0.50 s on an H100, with the remark that the estimate is too low. Now with both parts: 0.42 s for the layers and 0.27 s for attention, together 0.69 s. For 2,000 tokens attention adds only 1 ms, and the simple rule was good enough.

Small models reach this point earlier. The linear part grows with d x d and the attention part only with d. For Qwen3-0.6B both parts are nearly equal at 8,000 tokens (9.5 and 7.3 trillion). A test with a small model therefore overstates how much long prompts hurt a large one.

### And in decode?

A new token looks at all S earlier tokens once. The work per token grows in proportion to S, not with its square. More important is the reading: the whole KV cache of the conversation is read for each new token.

| Context of Qwen3-8B | Weights read | Cache read | Ceiling for one user at 3.35 TB/s |
|---|---|---|---|
| Almost empty | 16.4 GB | 0 | 204 tokens per second |
| 8,000 tokens | 16.4 GB | 1.2 GB | 191 tokens per second |
| 32,000 tokens | 16.4 GB | 4.7 GB | 159 tokens per second |

So a long conversation becomes slower while it grows. Unlike the weights, the cache is **not** shared in a batch: each user brings an own one, and all of them are read.

## What grows how

| Quantity | Grows with the text length | Typical surprise |
|---|---|---|
| Weights | not at all | |
| KV cache | in proportion | Memory is full long before arithmetic is |
| Linear arithmetic | in proportion | |
| Attention arithmetic in prefill | with the square | A prompt 10 times as long needs more than 10 times the time |
| Work per token in decode | in proportion | Long chats flow more slowly |

**Activations** are the intermediate results between the layers. For 2,000 tokens in Qwen3-8B one layer hands over 2,000 x 4,096 x 2 bytes = 16 MB. In inference they are thrown away after the next step, so they stay small. In training they must be kept, which changes the picture completely.

## Mixture of experts: stored and active

In a **mixture of experts** (MoE) each layer has many feed-forward parts, the experts, and a small router chooses a few of them for each token. Qwen3-30B-A3B has 128 experts per layer and uses 8 for each token.

| | Stored | Active per token |
|---|---|---|
| Parameters | 30.5 billion | 3.04 billion |
| At 2 bytes | 61.1 GB | 6.1 GB |

This explains the name: 30B stored, 3B active. Memory must be sized with the first number, arithmetic with the second.

Reading lies in between, and it depends on the batch. One token needs 8 experts. Many tokens together need more different ones:

| Tokens in one pass | Different experts used per layer, on average |
|---|---|
| 1 | 8 of 128 |
| 16 | 82 of 128 |
| 64 | 126 of 128 |

This assumes that tokens choose at random and independently, which real ones do not quite do. The direction is right: a single user reads little and is served fast, and a large batch reads nearly the whole model. The rule "reading is shared for free" is therefore weaker for MoE than for ordinary models.

## The counter

The program reads config files and prints parameters, arithmetic and cache. Call it with the paths of downloaded files: `python3 count.py Qwen3-8B.json`.

```python
import json
import sys


def count(c):
    d, heads = c["hidden_size"], c["num_attention_heads"]
    head = c.get("head_dim", d // heads)
    kv = c["num_key_value_heads"]
    layers = c["num_hidden_layers"]
    qwen3 = c["model_type"].startswith("qwen3")

    attention = 2 * d * heads * head + 2 * d * kv * head
    norms = 2 * d + (2 * head if qwen3 else 0)
    if "num_experts" in c:
        expert = 3 * d * c["moe_intermediate_size"]
        router = d * c["num_experts"]
        stored = c["num_experts"] * expert + router
        active = c["num_experts_per_tok"] * expert + router
    else:
        stored = active = 3 * d * c["intermediate_size"]

    table = c["vocab_size"] * d
    tables = table if c["tie_word_embeddings"] else 2 * table
    total = layers * (attention + stored + norms) + d + tables
    used = layers * (attention + active + norms) + d + table
    square = 2 * layers * heads * head
    cache = 2 * layers * kv * head * 2
    return total, used, square, cache


for path in sys.argv[1:]:
    total, used, square, cache = count(json.load(open(path)))
    name = path.split("/")[-1].removesuffix(".json")
    print(f"{name:<24}{total:>16,} parameters, {used / 1e9:6.2f} billion per token")
    for s in (1_000, 8_000, 32_000):
        linear, attention = 2 * used * s, square * s * s
        print(f"{s:>10} tokens: linear {linear / 1e12:7.1f}, attention {attention / 1e12:7.1f} "
              f"trillion FLOPs, KV cache {cache * s / 1e9:5.2f} GB")
```

Output for three models:

```text
Qwen3-0.6B                   596,049,920 parameters,   0.60 billion per token
      1000 tokens: linear     1.2, attention     0.1 trillion FLOPs, KV cache  0.11 GB
      8000 tokens: linear     9.5, attention     7.3 trillion FLOPs, KV cache  0.92 GB
     32000 tokens: linear    38.1, attention   117.4 trillion FLOPs, KV cache  3.67 GB
Qwen3-8B                   8,190,735,360 parameters,   7.57 billion per token
      1000 tokens: linear    15.1, attention     0.3 trillion FLOPs, KV cache  0.15 GB
      8000 tokens: linear   121.1, attention    18.9 trillion FLOPs, KV cache  1.18 GB
     32000 tokens: linear   484.4, attention   302.0 trillion FLOPs, KV cache  4.72 GB
Qwen3-30B-A3B             30,532,122,624 parameters,   3.04 billion per token
      1000 tokens: linear     6.1, attention     0.4 trillion FLOPs, KV cache  0.10 GB
      8000 tokens: linear    48.7, attention    25.2 trillion FLOPs, KV cache  0.79 GB
     32000 tokens: linear   194.7, attention   402.7 trillion FLOPs, KV cache  3.15 GB
```

It also gives the published totals exactly for Qwen3-32B (32,762,123,264) and SmolLM2-135M-Instruct (134,515,008). For Qwen3-0.6B it prints 596,049,920, because it counts the shared table once, while the file stores it twice.

Look at the last model. At 32,000 tokens its attention part is twice as large as the linear part. MoE makes the feed-forward work small, but it does not make attention cheaper.

## When the simple rule breaks

| Situation | What changes |
|---|---|
| Long prompts | Add the attention part |
| Mixture of experts | Use active parameters for arithmetic, stored ones for memory |
| Attention with a window or compressed attention | The square growth stops or becomes weaker |
| Prompt starts like an earlier one, and the cache is kept (prefix caching) | Only the new tokens are calculated |
| Images or sound as input | They become tokens too, plus an own small model in front |

## Problems

1. A model has L = 32, d = 4,096, f = 14,336, H = 32, K = 8, h = 128, V = 128,256 and two separate tables. It has no scaling vectors for the heads. How many parameters are that, to three digits?
2. How many operations does the linear part of a request with 1,500 prompt tokens and 500 answer tokens need for Qwen3-8B?
3. A prompt grows from 4,000 to 40,000 tokens. By which factor do the linear part and the attention part grow?
4. At which prompt length are both parts equal for Qwen3-32B? Active parameters: 31.98 billion. L x H x h = 524,288.
5. A model is called "120B-A12B" and is stored at 1 byte per parameter. How much memory do the weights need, and how many operations does a token cost in the linear part?
6. A team tests with one user and an MoE model and measures an excellent speed. What do you warn them about?
7. Your formula gives 7.0 billion parameters, and the model page says 8.2 billion. Vocabulary and width are 151,936 and 4,096. What did you probably forget?
8. A chat runs for two hours, and the user notices that the answers flow more and more slowly. Is something broken?

> [!success]- Solutions
> 1. Attention: 2 x 4,096 x 4,096 + 2 x 4,096 x 1,024 = 41.9 million. Feed-forward: 3 x 4,096 x 14,336 = 176.2 million. 32 layers: 6.98 billion. Tables: 2 x 128,256 x 4,096 = 1.05 billion. Together 8.03 billion.
> 2. 2 x 7.57 billion x 2,000 = 30.3 trillion operations. Prompt and answer tokens cost the same arithmetic. Only the way they are processed differs.
> 3. 10 and 100.
> 4. 2 x 31.98 billion x S = 2 x 524,288 x S x S, so S = 31.98 billion / 524,288 = about 61,000 tokens. That is more than this model's config allows (40,960), so the linear part always stays larger.
> 5. 120 GB, and 2 x 12 billion = 24 billion operations.
> 6. One user touches only a few experts per pass. With many users nearly all experts are read, and the time per pass grows. The test must be repeated with a realistic number of users.
> 7. The two token tables: 2 x 151,936 x 4,096 = 1.24 billion.
> 8. Probably not. The cache grows with each token and is read for each new one. Check the length of the conversation first. Many applications shorten or summarise old parts for this reason.

## Sources

- [How To Scale Your Model: All the Transformer Math You Need to Know](https://jax-ml.github.io/scaling-book/transformers)
- [Transformer Inference Arithmetic](https://kipp.ly/transformer-inference-arithmetic/)
- EleutherAI, [Transformer Math 101](https://blog.eleuther.ai/transformer-math/)
- Configs and parameter counts, read on 2026-12-31: [Qwen3-0.6B](https://huggingface.co/Qwen/Qwen3-0.6B), [Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B), [Qwen3-32B](https://huggingface.co/Qwen/Qwen3-32B), [Qwen3-30B-A3B](https://huggingface.co/Qwen/Qwen3-30B-A3B), [SmolLM2-135M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct)
