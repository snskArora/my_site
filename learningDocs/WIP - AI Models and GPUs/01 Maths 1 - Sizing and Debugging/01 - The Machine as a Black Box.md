#ai-infra

# The Machine as a Black Box

> [!abstract] What you will learn
> - What a language model is when you look at it only from the outside: a file, an input and a loop.
> - Why one request has two phases that stress a GPU in opposite ways.
> - The five resources that can run out, and which one to ask about first.
> - How to get a first speed limit for a model with one division.

## Summary

A language model, seen from the outside, is a large file of numbers. A server loads the file into GPU memory. Text goes in as small pieces called **tokens**, one new token comes out, and the server repeats this until the answer is finished.

Every request has two phases. **Prefill** reads the whole prompt at once and needs a lot of arithmetic. **Decode** writes the answer one token at a time, and for a single user it mostly waits for memory. The same GPU can therefore be limited by two different things within one request.

Five resources can run out: arithmetic, memory size, memory bandwidth, network and time. Sizing means calculating which one runs out first. Debugging means finding out which one did.

This note opens nothing inside the model. That is the job of the subseries How AI Models Work.

## A model is a file of numbers

The numbers are called **parameters** or **weights**. They were fixed during training and do not change while the model answers. The first sizing formula is one multiplication:

```text
weight memory = number of parameters x bytes per parameter
```

Many models are published with 2 bytes per parameter. Four real ones:

| Model | Parameters in the file | At 2 bytes each |
|---|---|---|
| SmolLM2-135M-Instruct | 134,515,008 | 0.27 GB |
| Qwen3-0.6B | 751,632,384 | 1.50 GB |
| Qwen3-8B | 8,190,735,360 | 16.38 GB |
| Qwen3-32B | 32,762,123,264 | 65.52 GB |

> [!example] Why does a "0.6B" model hold 0.75 billion numbers?
> The model uses one large table twice: at the start, to turn tokens into numbers, and at the end, to turn numbers back into tokens. Its config says so: `tie_word_embeddings: true`. The table has 151,936 x 1,024 = 155,582,464 entries, and the file stores it twice.
>
> Without the copy, 596,049,920 parameters remain. That is the "0.6B", and 1.19 GB when the table is held in memory only once.
>
> So the name, the file size and the memory use can be three different numbers, each with a good reason. When an estimate is off, look for the reason before you add a safety factor.

## Tokens go in, one token comes out

A token is a piece of text: a word, part of a word, or a sign. The model knows a fixed list of them, 151,936 entries in the Qwen3 configs above. The loop looks like this:

```mermaid
flowchart LR
  P["Prompt as tokens"] --> F["Prefill: read all tokens at once"]
  F --> T["Next token"]
  T --> Q{"Finished?"}
  Q -- no --> D["Decode: read one token"]
  D --> T
  Q -- yes --> A["Answer complete"]
  F -. "writes notes" .-> K[("KV cache")]
  D -. "reads all, adds one" .-> K
```

The **KV cache** is the server's memory of the conversation. The model saves some results for every token it has read, so that it does not have to read the text again for each new token. The cache grows with every token and stays in GPU memory while the answer is being written.

## Two phases, two different limits

To produce anything, the GPU has to read the weights from its memory and calculate with them. Two rules of thumb are enough for now. Both are derived in later notes of this subseries.

- **Reading:** one pass through the model reads all weights once, no matter how many tokens go through together.
- **Calculating:** each token costs about 2 operations per parameter, one multiplication and one addition.

Here they are with Qwen3-8B on an NVIDIA H100 SXM. NVIDIA lists 80 GB of memory, 3.35 TB/s of memory bandwidth, and 1,979 trillion 16-bit operations per second "with sparsity", a mode that skips zeros. Normal dense work gets half of that, 989.5 trillion.

```text
read the weights once      16.38 GB / 3.35 TB/s                      = 4.89 ms
calculate 1 token          2 x 8.19 billion / 989.5 trillion per s   = 0.017 ms
calculate 2,000 tokens     2,000 x 0.0166 ms                         = 33.1 ms
```

Reading and calculating overlap, so the slower of the two sets the time.

| Pass | Reading | Calculating | Limited by |
|---|---|---|---|
| Decode, 1 token for one user | 4.89 ms | 0.017 ms | Memory bandwidth |
| Prefill, 2,000 tokens | 4.89 ms | 33.1 ms | Arithmetic |

In decode the arithmetic part of the GPU has nothing to do for more than 99 percent of the time. In prefill the same chip is limited by its arithmetic. The border lies where both times are equal, at about 295 tokens in one pass.

This also gives the first speed limit you can calculate for any model and any card:

```text
decode ceiling for one user = memory bandwidth / bytes of weights
                            = 3.35 TB/s / 16.38 GB
                            = about 204 tokens per second
```

> [!note] A ceiling, not a forecast
> The real speed is lower. The calculation leaves out reading the KV cache, small gaps between steps, and the fact that neither peak value is fully reached. It is still useful: if somebody claims 500 tokens per second for one user with this model, this format and this card, a trick must be involved, and you can ask which one.

### Why servers put users together

One decode pass reads all weights whether it serves one user or fifty. If 50 users share the pass, 50 tokens come out for almost the same reading time. This is called **batching**, and it is the reason why a GPU server can be affordable. It ends when arithmetic becomes the limit, or when the memory is full of conversations.

## The five resources

| Resource | Question | Typical sign that it ran out |
|---|---|---|
| Arithmetic | How many operations per second? | Long prompts take long before the first word appears |
| Memory size | Do weights and conversations fit? | Out of memory at start or at long context, or requests that wait although the GPU could do more |
| Memory bandwidth | How fast can the GPU read its own memory? | The answer flows slowly, even for a single user |
| Network | How fast do data move between GPUs, servers and storage? | More GPUs bring little, or new servers take long to start |
| Time | Is somebody waiting in a queue? | Slow only when busy, fine when idle |

Time is not hardware, but it runs out in the same way: a user waits for a fixed number of seconds at most, and a queue uses up part of them.

### Which one to ask about first

```mermaid
flowchart TD
  A["Something is wrong"] --> B{"Does it run at all?"}
  B -- no --> M["Memory size"]
  B -- yes --> C{"Is it also slow with one user on an idle server?"}
  C -- no --> T["Time: queue, or memory full of conversations"]
  C -- yes --> E{"Which part is slow?"}
  E -- "first word" --> P["Arithmetic: long prompt?"]
  E -- "flow of words" --> W["Memory bandwidth"]
  E -- "start of a new server" --> N["Network and storage"]
```

The tree gives the first question, not the diagnosis. A wrong setting or a broken card can produce every one of these signs.

## Worked example: how many conversations fit?

Take the same model and card. Each token of a conversation needs 147,456 bytes of KV cache in this model. Accept the number for now. It comes from the config, and the note on memory sizing derives it.

1. Weights: 16.38 GB. Left of 80 GB: 63.6 GB.
2. One conversation of 8,000 tokens: 8,000 x 147,456 bytes = 1.18 GB.
3. Conversations that fit: 63.6 / 1.18 = 53, rounded down.

This is an upper bound, because the runtime needs memory too. It already shows something important: after loading, the free memory decides how many users can share a pass, and so how well the bandwidth is used. Memory size and speed are connected.

## A small calculator

The program prints all numbers of this note. Change the first lines for another model or card.

```python
params = 8_190_735_360        # Qwen3-8B, from the model page
bytes_per_param = 2           # BF16
cache_per_token = 147_456     # bytes, taken as given here
bandwidth = 3.35e12           # bytes/s, H100 SXM
arithmetic = 1979e12 / 2      # FLOP/s, half of the "with sparsity" value
memory = 80e9                 # bytes

weights = params * bytes_per_param
read = weights / bandwidth
print(f"weights            {weights / 1e9:8.2f} GB")
print(f"read them once     {read * 1e3:8.2f} ms")
print(f"decode ceiling     {1 / read:8.0f} tokens/s for one user")

for tokens in (1, 100, 2_000, 10_000):
    calc = 2 * params * tokens / arithmetic
    limit = "arithmetic" if calc > read else "bandwidth"
    print(f"{tokens:6} tokens: read {read * 1e3:5.2f} ms, calculate {calc * 1e3:7.3f} ms -> {limit}")

print(f"break-even         {read / (2 * params / arithmetic):8.0f} tokens")
chat = 8_000 * cache_per_token
print(f"one 8,000 token chat {chat / 1e9:6.2f} GB, room for {int((memory - weights) / chat)}")
```

Output:

```text
weights               16.38 GB
read them once         4.89 ms
decode ceiling          204 tokens/s for one user
     1 tokens: read  4.89 ms, calculate   0.017 ms -> bandwidth
   100 tokens: read  4.89 ms, calculate   1.656 ms -> bandwidth
  2000 tokens: read  4.89 ms, calculate  33.111 ms -> arithmetic
 10000 tokens: read  4.89 ms, calculate 165.553 ms -> arithmetic
break-even              295 tokens
one 8,000 token chat   1.18 GB, room for 53
```

## What this picture leaves out

- Why a model has this shape, and what the KV cache contains.
- Models that use only a part of their weights for each token (mixture of experts). For them, "bytes read per pass" is smaller than the file.
- Weights stored with less than 2 bytes, which makes both the file and the reading time smaller.
- The embedding table at the start, which is looked up and not read in full. For large models the error is small.
- Work that is split over several GPUs.

Each of these changes a number in the formulas. None changes the method: find the bytes, find the operations, divide by what the hardware can do, and see which time is longer.

## Problems

Use the numbers from this note. Two significant digits are enough.

1. How much memory do the weights of SmolLM2-135M-Instruct need at 2 bytes per parameter?
2. A card reads its memory at 100 GB/s. Imagine it has room for Qwen3-8B at 2 bytes per parameter. What is the decode ceiling for one user?
3. A prompt of 30,000 tokens arrives at an idle H100 with Qwen3-8B. How long does the prefill take at least, and what limits it?
4. You can buy card A with twice the arithmetic of the H100, or card B with twice its memory bandwidth. The service has one user at a time, short prompts and long answers. Which one?
5. How many conversations of 8,000 tokens fit beside Qwen3-32B on one H100, if each token needs 262,144 bytes of cache?
6. The weights of Qwen3-32B are copied to a new server over a link of 25 Gb/s. How long does it take at least?
7. Users say: "In the morning it is fine, at noon the first word takes ten seconds, then the text flows normally." Which resource do you ask about first?
8. A colleague says: "GPU arithmetic is used at 1 percent, so we can put a much smaller GPU there." What do you answer?

> [!success]- Solutions
> 1. 134,515,008 x 2 = 269,030,016 bytes, about 0.27 GB.
> 2. 100 / 16.38 = about 6.1 tokens per second. The same model is more than 30 times slower than on the H100, only because of bandwidth.
> 3. 2 x 8.19 billion x 30,000 / 989.5 trillion = about 0.50 s. Reading the weights takes 0.005 s, so arithmetic is the limit. The estimate is too low for such a long prompt, because some work grows faster than the number of tokens.
> 4. Card B. One user with long answers means decode with one token per pass, limited by memory bandwidth. Card A would make the 0.017 ms shorter, not the 4.89 ms.
> 5. One conversation needs 8,000 x 262,144 bytes = 2.10 GB. Left are 80 - 65.5 = 14.5 GB. 14.5 / 2.10 = 6.9, so 6 at most, before the runtime takes its share.
> 6. 25 Gb/s are 25 / 8 = 3.125 GB/s. 65.5 / 3.125 = about 21 s. Note the division by 8: links are given in bits, files in bytes.
> 7. Time. It is slow only when busy, and only before the first word, so requests probably wait in a queue. The next question is why they wait: too many requests, or no memory left for another conversation.
> 8. Low use of arithmetic is normal in decode with few users. The GPU waits for its memory. A smaller GPU often has less memory bandwidth too, and then every user gets a slower answer. First ask how many users share a pass, and whether more could.

## Sources

- Model configs and file sizes, read on 2026-12-31: [Qwen3-0.6B](https://huggingface.co/Qwen/Qwen3-0.6B), [Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B), [Qwen3-32B](https://huggingface.co/Qwen/Qwen3-32B), [SmolLM2-135M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct)
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/), for memory, bandwidth and operations per second
- NVIDIA, [Mastering LLM Techniques: Inference Optimization](https://developer.nvidia.com/blog/mastering-llm-techniques-inference-optimization), for prefill and decode
- [How To Scale Your Model: All About Rooflines](https://jax-ml.github.io/scaling-book/roofline), for the comparison of reading time and calculating time
