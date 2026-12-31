#ai-infra

# A First Estimate for Training

> [!abstract] What you will learn
> - Why training a model needs about eight times the memory of its weights, before any text goes in.
> - Why adapter training (LoRA) fits on one card where full training does not.
> - Where the rule "6 x parameters x tokens" comes from, and how to turn it into days.
> - How close the rule comes to a published run with 16,384 GPUs.

## Summary

Two questions decide whether a training job is small, large or impossible. Does it fit into memory? And how long does the arithmetic take?

For full training with the usual settings, count **16 bytes per parameter**, plus working memory that depends on the text. For adapter training, count the frozen model once and 16 bytes only for the small trained part.

The arithmetic is about **6 x parameters x tokens**. Divide by what the GPUs really deliver, often 30 to 40 percent of their peak in a well-tuned large run, and you have the time. Training knowledge into a new model takes trillions of tokens and thousands of GPUs. Adjusting an existing one can take an hour.

## What one training step does

Training repeats one step many times. Training and Fine-Tuning explains the words below. Here they are only costs.

```mermaid
flowchart LR
  T["Batch of text"] --> F["Forward: predict each next token"]
  F --> L["Compare with the real text"]
  L --> B["Backward: find each weight's share in the error"]
  B --> O["Optimiser: change the weights a little"]
  O --> T
  F -. "keeps activations" .-> B
```

Four things must be in memory:

- **Weights:** the model itself.
- **Gradients:** one number per weight, which says in which direction to change it.
- **Optimiser state:** what the optimiser remembers about earlier gradients. The common optimiser Adam keeps two numbers per weight: a running average of the gradient and one of its square.
- **Activations:** the intermediate results of the forward pass. The backward pass needs them again.

## Memory, part one: bytes per parameter

Large runs usually calculate in BF16, but the changes per step are tiny. In BF16, adding 1 to 256 changes nothing, as [[03 - Number Formats]] shows, and small corrections would vanish in the same way. So the optimiser keeps an exact FP32 copy of the weights. This is called **mixed precision**.

| Item | Format | Bytes per parameter |
|---|---|---|
| Weights for calculating | BF16 | 2 |
| Gradients | BF16 | 2 |
| Exact copy of the weights | FP32 | 4 |
| Adam: average of the gradient | FP32 | 4 |
| Adam: average of its square | FP32 | 4 |
| **Total** | | **16** |

For Qwen3-8B: 8.19 billion x 16 = 131 GB, against 16.4 GB for running it. Three quarters of that belong to the optimiser.

Other settings give other sums. Everything in FP32 also needs 16 bytes: 4 + 4 + 8. Everything in BF16 needs 8, with the risk described above. Gradients in FP32 make it 18.

### What goes into a checkpoint

A training **checkpoint** is the saved state from which a job can continue. It needs only what cannot be calculated again:

| Item | Bytes per parameter | Saved? |
|---|---|---|
| Exact copy of the weights, FP32 | 4 | Yes |
| Both Adam averages, FP32 | 8 | Yes |
| BF16 weights | 2 | No, made by rounding the exact copy |
| Gradients | 2 | No, each step calculates new ones |

That is **12 bytes per parameter**: 98 GB for Qwen3-8B and 393 GB for Qwen3-32B. Activations are not saved either, if you save between two steps. The step number and the position in the data are saved too, but they are tiny. For using the finished model, the 2-byte weights are enough. [[12 - Failures and How Often to Save]] calculates how often to save.

### Dividing the 16 bytes

This part can be divided. If N GPUs share the training, each can hold 1/N of these bytes. Methods such as ZeRO and FSDP (fully sharded data parallel) do that, and pay with messages in every step. [[10 - Collectives and Splitting a Model]] has the cost.

## Memory, part two: activations

Activations grow with the text in the batch, not with the parameters alone. A paper on the Megatron software counts, for a layer of the GPT type, about `34 x S x B x d` bytes, plus a part for the attention scores. S is the number of tokens per text, B the number of texts, d the width. Modern attention kernels do not store the scores, so that part is left out.

One text of 4,096 tokens, with the width and the 36 layers of Qwen3-8B:

```text
keep everything:   34 x 4,096 x 4,096 bytes x 36 layers = 20.5 GB
keep only inputs:   2 x 4,096 x 4,096 bytes x 36 layers =  1.2 GB
```

The factor 34 belongs to another layer type, so take 20 GB as an order of magnitude. The second line is **activation checkpointing**, also called recomputation: keep only the input of each layer and calculate the rest again on the way back. Despite the name, it has nothing to do with the checkpoint on disk.

The price is a second forward pass, so a third more arithmetic. The same paper measured 39 percent more time for one layer of a 22 billion parameter model. Recomputing only selected parts cost 7 percent.

One item is easy to forget. The model gives a score to each of 151,936 possible tokens at each position. In FP32 that is 4,096 x 151,936 x 4 bytes = 2.5 GB, twice as much as the kept activations. Some software calculates it in pieces.

Unlike the first part, this working memory does not shrink with more GPUs if each GPU works on its own text.

## Adapter training: LoRA

**LoRA** (low-rank adaptation) freezes the model. Beside chosen matrices it adds two thin ones and trains only them. For a matrix with 4,096 inputs and 4,096 outputs and a **rank** of 16:

```text
full matrix:     4,096 x 4,096               = 16,777,216 parameters
two thin ones:   4,096 x 16 + 16 x 4,096     =    131,072 parameters
```

With rank 16 on the four attention matrices of all 36 layers, Qwen3-8B gets 15.3 million trained parameters, 0.19 percent of the model. Only these need gradients and optimiser state. Kept in FP32, they take 16 bytes each, 0.25 GB in all.

| Qwen3-8B, one text of 4,096 tokens | Model state | Working memory | Together |
|---|---|---|---|
| Full training | 131.1 GB | 3.7 GB | 134.8 GB |
| LoRA, frozen model in BF16 | 16.6 GB | 3.7 GB | 20.3 GB |
| LoRA, frozen model in 4 bits (QLoRA) | 6.3 GB | 3.7 GB | 10.0 GB |

The working memory is the 1.2 GB of kept activations plus 2.5 GB of scores. For the 4-bit line the AWQ file, 6.10 GB, serves as a stand-in. QLoRA has its own 4-bit format.

So full training needs at least two H100 with 80 GB, with 69 GB in each. LoRA fits on one card with 24 GB, with little to spare. A small adapter does not make the activations small. With long texts they, and not the adapter, decide what fits.

> [!warning] A plan needs reserve
> The table leaves out the runtime, buffers for messages, fragmented memory and the inner results of the layer being recomputed. A job that fills a card to 95 percent on paper will probably fail.

## Arithmetic: why 6

[[04 - Shapes and the Price of a Matrix Product]] gives the price of one matrix product: 2 operations per parameter and token. A training step makes three products of this size for each weight matrix:

| Product | Operations per parameter and token |
|---|---|
| Forward: inputs times weights | 2 |
| Backward: pass the error on to the layer before | 2 |
| Backward: calculate the gradient of the weights | 2 |
| **Sum** | **6** |

```text
operations = 6 x active parameters x tokens
```

"Tokens" means all tokens processed. Three rounds over the same data count three times. What the rule leaves out:

- **Attention.** It adds 8 percent for Qwen3-8B with texts of 4,096 tokens, and more for longer ones, as in [[05 - Counting a Whole Model]].
- **Recomputation.** It makes the 6 an 8. Utilisation figures count only the useful 6.
- **LoRA.** The frozen weights need no gradient, so the third product is skipped. About 4 remain. LoRA saves much memory, but only a third of the arithmetic.
- **Mixture of experts.** Use the active parameters here, but all stored ones for memory.

## From operations to days

```text
GPU seconds = operations / (peak per GPU x utilisation)
days        = GPU seconds / GPUs / 86,400
```

**Utilisation** here is MFU, model FLOPs utilisation: useful operations divided by the peak. It is the weakest input. [[06 - Rooflines, Utilisation and Memory Levels]] explains it. Use a measured value from a similar job if you have one.

## The calculator

It prints the memory table above and five jobs on H100 SXM GPUs. The numbers of GPUs and the utilisation, 30 to 40 percent, are assumptions.

```python
PEAK = 989.5e12


def memory(params, trained, bytes_frozen, width, layers, vocab, tokens):
    if trained == params:
        model = 16 * params
    else:
        model = bytes_frozen * params + 16 * trained
    kept = 2 * tokens * width * layers
    scores = 4 * tokens * vocab
    return model / 1e9, (kept + scores) / 1e9


qwen = dict(width=4096, layers=36, vocab=151_936, tokens=4096)
full = 8_190_735_360
adapter = 36 * 16 * (2 * (4096 + 4096) + 2 * (4096 + 1024))
print(f"adapter: {adapter:,} parameters, {100 * adapter / full:.2f}% of the model")
for name, trained, frozen in (("full", full, 0), ("LoRA, BF16 base", adapter, 2),
                              ("LoRA, 4-bit base", adapter, 6.10e9 / full)):
    model, work = memory(full, trained, frozen, **qwen)
    print(f"{name:<18}{model:6.1f} GB model state + {work:.1f} GB per GPU")

jobs = [("tune 8B, 30 million tokens", 8.19e9, 30e6, 2, 0.30),
        ("tune 32B, 1 billion tokens", 32.76e9, 1e9, 16, 0.30),
        ("pretrain 0.6B, 1 trillion", 0.596e9, 1e12, 64, 0.30),
        ("pretrain 8B, 15 trillion", 8.19e9, 15e12, 1024, 0.35),
        ("pretrain 405B, 15.6 trillion", 405e9, 15.6e12, 16_384, 0.40)]
for name, params, tokens, gpus, use in jobs:
    ops = 6 * params * tokens
    hours = ops / (PEAK * use) / 3600
    days = hours / gpus / 24
    time = f"{days:.1f} days" if days >= 1 else f"{24 * days:.1f} hours"
    print(f"{name:<30}{ops:.2e} FLOPs {hours:>12,.1f} GPU hours, {gpus:>6} GPUs: {time}")
```

Output:

```text
adapter: 15,335,424 parameters, 0.19% of the model
full               131.1 GB model state + 3.7 GB per GPU
LoRA, BF16 base     16.6 GB model state + 3.7 GB per GPU
LoRA, 4-bit base     6.3 GB model state + 3.7 GB per GPU
tune 8B, 30 million tokens    1.47e+18 FLOPs          1.4 GPU hours,      2 GPUs: 0.7 hours
tune 32B, 1 billion tokens    1.97e+20 FLOPs        183.9 GPU hours,     16 GPUs: 11.5 hours
pretrain 0.6B, 1 trillion     3.58e+21 FLOPs      3,346.2 GPU hours,     64 GPUs: 2.2 days
pretrain 8B, 15 trillion      7.37e+23 FLOPs    591,207.7 GPU hours,   1024 GPUs: 24.1 days
pretrain 405B, 15.6 trillion  3.79e+25 FLOPs 26,604,345.6 GPU hours,  16384 GPUs: 67.7 days
```

The range is enormous: from 1.4 GPU hours to 26.6 million. A rough classification, as a rule of thumb of this note:

| GPU hours | Class | What it needs |
|---|---|---|
| Below 100 | Small | One server. Restart it if it fails |
| 100 to 10,000 | Medium | A few servers, a good network, regular saving |
| 10,000 to 1 million | Large | A cluster and people who watch it |
| Above 1 million | Very large | A company's budget |

"Impossible" usually has one of two reasons. The memory per GPU does not fit even after splitting, or the days are more than anybody will wait. Pretraining 8B on 15 trillion tokens on a single H100 would take 67 years.

## Check against a published run

The Llama 3 paper gives the data for its largest model: 405 billion parameters, 15.6 trillion tokens, up to 16,384 H100. It reports 3.8 x 10^25 operations and, for this number of GPUs and texts of 8,192 tokens, 400 trillion operations per second and GPU, a utilisation of 41 percent.

```text
operations:   6 x 405 billion x 15.6 trillion   = 3.79 x 10^25        paper: 3.8 x 10^25
GPU hours:    3.79 x 10^25 / 400 trillion / 3,600 = 26.3 million       model card: 30.84 million
time:         26.3 million / 16,384 / 24        = 67 days
```

The operations agree. The hours are 15 percent below the published ones. That is the right direction, because the estimate assumes that all GPUs calculate all the time. The paper itself reports more than 90 percent effective training time and 466 interruptions in 54 days. With 90 percent, the estimate becomes 29.3 million hours. These sources do not explain the rest.

> [!warning] The same check with the smaller models
> The model card also lists 7.0 million GPU hours for the 70B model and 1.46 million for the 8B model, with about 15 trillion tokens. Calculated backwards, that is a utilisation of about 25 and 14 percent. The card does not say why. The operations are predictable, the utilisation is not.

## Assumptions and limits

- The result is a time for one successful run. Tests, failed runs and evaluation come on top.
- Loading data, saving and waiting for the network are hidden in the utilisation.
- The bytes per parameter are for Adam. Other optimisers keep less or more.

## Problems

1. How much memory does the model state of a model with 7 billion parameters need for full training in mixed precision? And with everything in BF16?
2. Qwen3-32B is to be trained fully on one server with 8 H100. Is the model state small enough? What else must fit?
3. You reduce the LoRA rank from 16 to 8 for Qwen3-8B. How many trained parameters remain, and how much memory do you save in total?
4. A fine-tuning job for 8B runs out of memory when the texts grow from 4,096 to 32,768 tokens. Activation checkpointing is on. How large are the kept activations and the scores now?
5. How large is a training checkpoint of a 14 billion parameter model? And how many GPU hours does full training with 50 million tokens need at 30 percent of an H100?
6. A team wants to pretrain 7 billion parameters on 2 trillion tokens with 256 H100 at 35 percent. How many days?
7. Somebody claims to have trained an 8B model on 1 trillion tokens in 5 days with 64 H100. Possible?
8. Qwen3-30B-A3B is to be trained fully. Which number of parameters do you use for memory, which for arithmetic? Calculate the state, and the operations for 1 trillion tokens.
9. LoRA needs only 0.19 percent of the parameters. Why is it not 500 times faster?

> [!success]- Solutions
> 1. 7 x 16 = 112 GB, and 7 x 8 = 56 GB.
> 2. 32.76 x 16 = 524 GB, or 65.5 GB per GPU. That leaves about 14 GB in each for activations, scores, buffers and the runtime. Possible with checkpointing and short texts, but tight.
> 3. Half, 7.7 million. That saves 7.7 million x 16 = 0.12 GB. It hardly matters, because the frozen model and the activations dominate.
> 4. Eight times as much: 9.7 GB of activations and 19.9 GB of scores. Calculate the scores in pieces, or shorten the texts.
> 5. 14 x 12 = 168 GB. 6 x 14 billion x 50 million = 4.2 x 10^18. Divided by 297 trillion per second: 14,100 s, about 3.9 GPU hours.
> 6. 6 x 7 billion x 2 trillion = 8.4 x 10^22 operations, 67,400 GPU hours, 11 days without interruptions.
> 7. No. 6 x 8.19 billion x 1 trillion = 4.9 x 10^22. At 100 percent of the 16-bit peak, 64 GPUs need 9.0 days. Perhaps it was fine-tuning, fewer tokens, or arithmetic in 8 bits.
> 8. Memory: all 30.53 billion, x 16 = 488 GB. Arithmetic: 3.04 billion active, x 6 x 1 trillion = 1.8 x 10^22.
> 9. The text still passes through the whole model, forward and backward. Only the gradient of the frozen weights is skipped, about 4 operations instead of 6.

## Sources

- Meta, [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783), for operations, utilisation and interruptions
- Meta, [Llama 3.1 model card](https://github.com/meta-llama/llama-models/blob/main/models/llama3_1/MODEL_CARD.md), for GPU hours, read on 2026-12-31
- Kaplan and others, [Scaling Laws for Neural Language Models](https://arxiv.org/abs/2001.08361), for the factor 6
- EleutherAI, [Transformer Math 101](https://blog.eleuther.ai/transformer-math/), for bytes per parameter
- Rajbhandari and others, [ZeRO: Memory Optimizations Toward Training Trillion Parameter Models](https://arxiv.org/abs/1910.02054)
- Korthikanti and others, [Reducing Activation Recomputation in Large Transformer Models](https://arxiv.org/abs/2205.05198)
- Hu and others, [LoRA: Low-Rank Adaptation of Large Language Models](https://arxiv.org/abs/2106.09685)
- Dettmers and others, [QLoRA: Efficient Finetuning of Quantized LLMs](https://arxiv.org/abs/2305.14314)
