#ai-infra

# From Scores to the Next Token

> [!abstract] What you will learn
> - How a model's raw scores become probabilities, and how one token is picked.
> - What temperature, top-k, top-p and min-p each do to the same five tokens.
> - What perplexity says, and what it does not say.
> - How many guesses a small helper model gets right on average, and what that brings in speed.
> - Which settings can change the speed of a server, and which cannot.

## Summary

A model does not output a word. It outputs one score for every token it knows, 151,936 of them in Qwen3-8B. A small step at the end turns the scores into probabilities and draws one token. That step is called **sampling**.

The sampling settings reshape the probabilities. Temperature makes the favourite stronger or weaker. Top-k, top-p and min-p cut off unlikely tokens. All of this happens after the expensive part, so it hardly changes the time per token. It can change the length of the answer, and so the time per request.

One case is different. In **speculative decoding** a small model guesses several tokens ahead, and the large model checks them in one pass. There the probabilities decide how many guesses are accepted, and so the speed.

## From scores to probabilities

The raw scores are called **logits**. They can be negative, and they do not add up to anything. Suppose the text so far is "The server is", and only five tokens exist:

| Token | slow | down | busy | up | purple |
|---|---|---|---|---|---|
| Score | 4.0 | 3.0 | 2.5 | 1.0 | -1.0 |
| e^score | 54.60 | 20.09 | 12.18 | 2.72 | 0.37 |
| Divided by the sum, 89.95 | 60.7% | 22.3% | 13.5% | 3.0% | 0.4% |

This is the **softmax**: raise e (about 2.718) to each score, then divide by the sum. Every result is positive, and together they give 100 percent.

```text
probability of token i = e^(score i) / sum over all tokens of e^(score)
```

Only differences between scores matter. Add 10 to all five, and the probabilities stay the same. A difference of 1 always means a factor of 2.718: "slow" is 2.7 times as likely as "down".

## The settings, one by one

```mermaid
flowchart LR
  A["Scores from the model"] --> B["Divide by temperature"]
  B --> C["Softmax"]
  C --> D["Cut: min-p, top-k, top-p"]
  D --> E["Make the rest add up to 100%"]
  E --> F["Draw one token with a random number"]
```

**Temperature** divides all scores before the softmax. Below 1 the differences grow, and the favourite wins more often. Above 1 they shrink, and rare tokens get a chance. At exactly 0 the division is impossible, so engines treat 0 as "always take the highest score". This is **greedy** choice.

**Top-k** keeps the k most likely tokens.

**Top-p**, also called nucleus sampling, goes down the list from the most likely token and stops as soon as the sum reaches p. When the model is sure, few tokens remain. When it is not, many do.

**Min-p** keeps every token that has at least a given part of the favourite's probability. With 0.1 and a favourite of 60.7 percent, the border lies at 6.07 percent.

After each cut the remaining probabilities are divided by their sum. Here are the five tokens under each setting, in percent:

| Setting | slow | down | busy | up | purple |
|---|---|---|---|---|---|
| Temperature 1, no cut | 60.7 | 22.3 | 13.5 | 3.0 | 0.4 |
| Temperature 0.5 | 84.2 | 11.4 | 4.2 | 0.2 | 0.0 |
| Temperature 2 | 41.9 | 25.4 | 19.8 | 9.4 | 3.4 |
| Top-k 2 | 73.1 | 26.9 | 0 | 0 | 0 |
| Top-p 0.8 | 73.1 | 26.9 | 0 | 0 | 0 |
| Min-p 0.1 | 62.9 | 23.1 | 14.0 | 0 | 0 |
| Temperature 2, then top-p 0.8 | 48.1 | 29.2 | 22.7 | 0 | 0 |
| Temperature 2, then min-p 0.1 | 43.4 | 26.3 | 20.5 | 9.7 | 0 |

The 0.0 is rounded, a 0 after a cut is a true zero. Check top-p 0.8 by hand: 60.7 is not enough, 60.7 + 22.3 = 83.0 is. Two tokens remain, and 60.7 / 83.0 = 73.1 percent.

The settings influence each other. At temperature 2 the same top-p lets one more token through, because the probabilities are flatter. vLLM, an open inference server, applies temperature first, then min-p, then top-k and top-p (version 0.36.0). With another order, the same settings can give another distribution.

> [!tip] Why the cut matters with a real vocabulary
> If 150,000 nonsense tokens have 0.0001 percent each, together they have 15 percent. About one token in seven would be nonsense. A cut removes the whole tail at once.

### Which sampling setting changed?

Two servers run the same model, and one writes more wildly. Before you suspect the weights, compare the settings really in use. A request without a temperature gets a default. Qwen3-8B ships a file `generation_config.json` with temperature 0.6, top-k 20 and top-p 0.95. vLLM loads this file unless told otherwise. A server that ignores it uses its own defaults, and in vLLM these are temperature 1 with no cut. Send all settings explicitly when you compare.

### Seeds

A **seed** is the starting point of the random number generator: same seed, same sequence of random numbers. It fixes the draw, not the scores. If the scores differ slightly, for example because the batch had another size, the same random number can pick another token. The reason is in [[03 - Number Formats]].

## Log probabilities and perplexity

The probability of a long text is a tiny number, so computers add logarithms and do not multiply. ln(0.9) is -0.11, ln(0.05) is -3.00. APIs return these values as **logprobs**. Zero means certain. The more negative, the more surprised the model was.

**Perplexity** is the average surprise, turned back into a plain number. Take four tokens that the model gave 90, 60, 99 and 5 percent:

```text
surprise:    0.11 + 0.51 + 0.01 + 3.00 = 3.62     (before rounding)
average:     3.62 / 4 = 0.906
perplexity:  e^0.906 = 2.47
```

On average the model was as unsure as if it chose between 2.5 equally likely tokens. A perfect prediction gives 1.

Use perplexity to compare two versions of the same model on the same text, for example before and after quantisation. Do not compare models with different vocabularies, because they cut the text into different pieces. A low perplexity does not prove that answers are correct.

## Speculative decoding: what do guesses bring?

Decode for one user leaves the arithmetic of the GPU nearly idle. Checking five tokens in one pass costs almost the same as producing one. Speculative decoding uses this:

1. A small **draft model** writes n guesses, one after another.
2. The large model reads all n guesses in one pass and compares.
3. The guesses are accepted up to the first wrong one. The large model's pass also supplies one correct token of its own.

With the right acceptance rule the output follows exactly the distribution of the large model. Only the speed changes.

### Expected number of accepted guesses

Assume each guess is accepted with probability a = 0.8, independently of the others. The second guess counts only if the first was accepted too, so it counts with 0.8 x 0.8. With four guesses:

```text
0.8 + 0.64 + 0.512 + 0.410 = 2.36 accepted guesses
plus the large model's own token = 3.36 tokens per round
```

As a formula, for n guesses:

```text
accepted guesses = a + a^2 + ... + a^n
tokens per round = 1 + accepted guesses = (1 - a^(n+1)) / (1 - a)
```

One rejected guess throws away all that follow, so 80 percent acceptance does not mean 3.2 of 4.

### Worked example: is it faster?

Take Qwen3-8B as the large model and Qwen3-0.6B as the draft, both on one H100 SXM. Reading the weights once takes 4.89 ms and 0.36 ms. One round with four guesses:

```text
draft:   4 x 0.36 ms = 1.42 ms        (0.355 ms before rounding)
check:   1 x 4.89 ms
total:   6.31 ms for 3.36 tokens = 1.88 ms per token
without: 4.89 ms per token            speed-up 2.6
```

This is an upper limit: it counts only the reading of weights. The 80 percent are an assumption. Measure it.

## The program

The column "simulated" draws 200,000 random rounds to check the formula.

```python
import math
import random

tokens = ["slow", "down", "busy", "up", "purple"]
scores = [4.0, 3.0, 2.5, 1.0, -1.0]


def softmax(scores, temperature=1.0):
    top = max(scores)
    e = [math.exp((s - top) / temperature) for s in scores]
    return [x / sum(e) for x in e]


def keep(p, allowed):
    kept = [x if ok else 0.0 for x, ok in zip(p, allowed)]
    return [x / sum(kept) for x in kept]


def top_k(p, k):
    limit = sorted(p, reverse=True)[k - 1]
    return keep(p, [x >= limit for x in p])


def top_p(p, share):
    allowed, total = [False] * len(p), 0.0
    for i in sorted(range(len(p)), key=lambda i: -p[i]):
        allowed[i] = True
        total += p[i]
        if total >= share:
            break
    return keep(p, allowed)


def min_p(p, part):
    return keep(p, [x >= part * max(p) for x in p])


def show(name, p):
    print(f"{name:<18}" + "".join(f"{100 * x:8.1f}" for x in p))


p = softmax(scores)
hot = softmax(scores, 2.0)
print(" " * 18 + "".join(f"{t:>8}" for t in tokens))
show("temperature 1", p)
show("temperature 0.5", softmax(scores, 0.5))
show("temperature 2", hot)
show("top-k 2", top_k(p, 2))
show("top-p 0.8", top_p(p, 0.8))
show("min-p 0.1", min_p(p, 0.1))
show("T 2, top-p 0.8", top_p(hot, 0.8))
show("T 2, min-p 0.1", min_p(hot, 0.1))

random.seed(7)
print("\nseed 7:", " ".join(random.choices(tokens, p, k=8)))

answer = [0.90, 0.60, 0.99, 0.05]
surprise = [-math.log(x) for x in answer]
print("log probabilities:", " ".join(f"{-s:.2f}" for s in surprise))
print(f"perplexity: {math.exp(sum(surprise) / len(surprise)):.2f}")


def tokens_per_round(a, guesses):
    return sum(a ** i for i in range(guesses + 1))


def simulate(a, guesses, rounds=200_000):
    total = 0
    for _ in range(rounds):
        accepted = 0
        while accepted < guesses and random.random() < a:
            accepted += 1
        total += accepted + 1
    return total / rounds


large, small = 16.38 / 3.35, 1.19 / 3.35      # ms to read the weights once
print("\naccepted guesses  tokens/round  simulated  speed-up")
for a in (0.5, 0.8, 0.9):
    for n in (2, 4, 8):
        t = tokens_per_round(a, n)
        gain = t * large / (large + n * small)
        print(f"  {a:.0%} each  {n:>3}  {t:12.2f}  {simulate(a, n):9.2f}  {gain:8.2f}")

draft = [3.0, 3.4, 2.0, 1.5, -0.5]
print()
for t in (0.5, 1.0, 2.0):
    overlap = sum(map(min, softmax(scores, t), softmax(draft, t)))
    print(f"temperature {t}: a guess is accepted with {overlap:.0%}")
```

Output:

```text
                      slow    down    busy      up  purple
temperature 1         60.7    22.3    13.5     3.0     0.4
temperature 0.5       84.2    11.4     4.2     0.2     0.0
temperature 2         41.9    25.4    19.8     9.4     3.4
top-k 2               73.1    26.9     0.0     0.0     0.0
top-p 0.8             73.1    26.9     0.0     0.0     0.0
min-p 0.1             62.9    23.1    14.0     0.0     0.0
T 2, top-p 0.8        48.1    29.2    22.7     0.0     0.0
T 2, min-p 0.1        43.4    26.3    20.5     9.7     0.0

seed 7: slow slow down slow slow slow slow slow
log probabilities: -0.11 -0.51 -0.01 -3.00
perplexity: 2.47

accepted guesses  tokens/round  simulated  speed-up
  50% each    2          1.75       1.75      1.53
  50% each    4          1.94       1.94      1.50
  50% each    8          2.00       2.00      1.26
  80% each    2          2.44       2.44      2.13
  80% each    4          3.36       3.36      2.60
  80% each    8          4.33       4.32      2.74
  90% each    2          2.71       2.71      2.37
  90% each    4          4.10       4.10      3.17
  90% each    8          6.13       6.13      3.87

temperature 0.5: a guess is accepted with 45%
temperature 1.0: a guess is accepted with 70%
temperature 2.0: a guess is accepted with 84%
```

At 50 percent, eight guesses are worse than two, because the draft time is paid for almost nothing. At 90 percent, long guesses pay off.

## Which settings can change the speed?

| Setting | Time per token | Why |
|---|---|---|
| Temperature, top-k, top-p, min-p | Practically no | The model pass is the same. Sorting the scores is small beside it, though not free |
| Seed | Practically no | Only the random numbers change |
| Maximum answer length, stop words | No, but the time per request changes | Fewer or more passes |
| Speculative decoding, number of guesses | Yes | Several tokens per pass |
| Temperature **with** speculative decoding | Yes, indirectly | It changes the acceptance |

About the last row: with an exact acceptance rule, a guess survives with a probability equal to the overlap of both distributions: for each token take the smaller of the two probabilities, and add them up. In this example the overlap grows from 45 to 84 percent when the temperature rises from 0.5 to 2, because the two models have different favourites. With the same favourites a low temperature would help instead.

The answer length matters too. The end of an answer is itself a token. If its probability in each step rises from 0.5 to 1 percent, the average length falls from 200 to 100 tokens, if the probability is the same in every step. The tokens per second stay equal, but each request takes half as long. Compare output tokens before you call a server faster.

## Assumptions and limits

- **Independent guesses.** The formula treats each guess like a coin with the same chance. In real text, easy and hard passages alternate, so the same average can give another speed-up.
- **Cheap checking.** This holds for few users. With 64 users and four guesses, one pass checks 64 x 5 = 320 tokens. That is above the 295 tokens where the arithmetic of the H100 becomes the limit for this model. The gain shrinks and can become a loss.
- **Extra memory.** The draft model needs 1.19 GB for weights and 114,688 bytes of cache per token, which leaves less room for conversations. See [[14 - Memory Sizing]].
- Other settings exist, such as penalties for repeated tokens. They change scores before the softmax.

## Problems

1. Three tokens have the scores 2, 1 and 0. What are their probabilities? What are they for 12, 11 and 10?
2. Five tokens have 40, 30, 15, 10 and 5 percent. Which remain with top-k 3, with top-p 0.8 and with min-p 0.3?
3. At temperature 0.5, what is the ratio between two tokens whose scores differ by 1? And at temperature 2?
4. A model gives three tokens the probabilities 0.5, 0.25 and 0.8. What is the perplexity?
5. Each guess is accepted with 60 percent. How many tokens does a round with 3 guesses bring, and how many with 10?
6. In problem 5, one draft step costs a quarter of a pass of the large model. Is speculation faster with 3 guesses? With 10?
7. A team sets the temperature from 1.0 to 0.2. The median time per request falls by 30 percent, and the tokens per second for each user do not change. Speculative decoding is off. What happened?
8. Two servers run the same weights. The same request without sampling settings gives calm answers on one and wild ones on the other. What do you check first?

> [!success]- Solutions
> 1. e^2 = 7.39, e^1 = 2.72, e^0 = 1, sum 11.11. So 66.5, 24.5 and 9.0 percent. For 12, 11 and 10 the same, because only differences count.
> 2. In all three cases the first three. Top-p: 40 + 30 = 70 is not enough, with 15 it is 85. Min-p: the border is 0.3 x 40 = 12 percent. They remain with 47.1, 35.3 and 17.6 percent.
> 3. The difference becomes 1 / 0.5 = 2, so e^2 = 7.4. At temperature 2 it becomes 0.5, so e^0.5 = 1.65.
> 4. The surprises are 0.693, 1.386 and 0.223, average 0.768. e^0.768 = 2.15.
> 5. 1 + 0.6 + 0.36 + 0.216 = 2.18 tokens. With 10 guesses 2.49 tokens: seven more guesses bring only 0.31 tokens.
> 6. A round costs 1 + 3 x 0.25 = 1.75 passes for 2.18 tokens, so the speed-up is 1.24. With 10 guesses it costs 3.5 passes for 2.49 tokens: 0.71, which is slower than without speculation.
> 7. The answers became shorter. Time per token is the same, so fewer tokens were produced. Check the number of output tokens per request, and whether the short answers are still good enough.
> 8. The defaults. One server probably loads the model's `generation_config.json` and the other does not. Send temperature, top-k, top-p and min-p explicitly and compare again.

## Sources

- Holtzman and others, [The Curious Case of Neural Text Degeneration](https://arxiv.org/abs/1904.09751), for top-p
- Nguyen and others, [Turning Up the Heat: Min-p Sampling for Creative and Coherent LLM Outputs](https://arxiv.org/abs/2407.01082)
- Leviathan, Kalman, Matias, [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192), for the expected number of tokens, its assumption and the overlap rule
- vLLM, [Sampling parameters](https://docs.vllm.ai/en/stable/api/vllm/sampling_params.html) and [Engine arguments](https://docs.vllm.ai/en/stable/configuration/engine_args/), read on 2026-12-31
- vLLM 0.36.0, [sampler.py](https://github.com/vllm-project/vllm/blob/v0.36.0/vllm/v1/worker/gpu/sample/sampler.py), for the order of the steps
- Qwen, [generation_config.json of Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B/blob/main/generation_config.json)
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
