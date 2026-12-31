#ai-infra

# Debugging by Numbers

> [!abstract] What you will learn
> - A method for "it is slow": predict, measure, explain the gap.
> - How the method works in five typical cases, from out of memory to a benchmark that is too good.
> - A sizing sheet that you can copy and fill in.
> - All formulas of this subseries on one page.

## Summary

Without a prediction, a measurement says little. Is a step of 28 ms slow? Nobody knows, until somebody calculates that it should take 13.

So debugging starts with a number on paper. Then you measure the same quantity. The **gap** between the two is the clue: its size in seconds or bytes often tells you what to look for. An explanation is good when it predicts the size of the gap, and a small test confirms it.

The method does not find every fault, but it shows quickly where **not** to look.

## Predict, measure, explain

```mermaid
flowchart TD
  A["Complaint"] --> B["Make it a number: which one, when, for whom?"]
  B --> C["Predict it: ceiling and realistic value"]
  C --> D["Measure the same quantity"]
  D --> E{"Gap?"}
  E -- "small" --> F["Works as designed: change the design or the target"]
  E -- "large" --> G["Which cause has exactly this size?"]
  G --> H["One test that could prove you wrong"]
  H -- "confirmed" --> I["Fix it, measure again"]
  H -- "refuted" --> G
  E -- "better than the ceiling" --> J["You measure something else"]
```

1. **Make it a number.** "Slow" becomes "the first token takes 1.8 s on average at noon". Compare an idle server with a busy one: that separates the machine from the queue.
2. **Predict twice.** The ceiling uses data sheet values. The realistic value uses an efficiency that you measured before. This note assumes 50 percent of peak arithmetic in prefill (reading the prompt) and 60 percent of the ideal speed in decode (writing the answer).
3. **Explain the size.** A cause that explains 10 ms of a gap of 1.7 s is not the cause.
4. **Change one thing**, and say before the test what should happen.

Where the measured numbers come from, with vLLM (an open inference server) as the example:

| Question | Number |
|---|---|
| Is there a queue? | `vllm:num_requests_waiting`, `vllm:request_queue_time_seconds` |
| Is the memory for conversations full? | `vllm:kv_cache_usage_perc`, `vllm:num_preemptions` |
| Which phase is slow? | `vllm:time_to_first_token_seconds`, `vllm:inter_token_latency_seconds` |
| Did a cache help? | `vllm:prefix_cache_hits` / `vllm:prefix_cache_queries` |
| Is the GPU idle, or waiting for memory? | GPU utilisation, SM activity (share of processor groups with work) and memory bandwidth, see [[06 - Rooflines, Utilisation and Memory Levels]] |

## Five cases

> [!warning] These cases are constructed
> The predictions are calculated. The "measured" values are **invented** so that each case teaches one pattern. All use Qwen3-8B in BF16 (16 bits per parameter).

The program calculates the predictions:

```python
WEIGHTS, ACTIVE, SQUARE, KV = 16.38e9, 7.57e9, 294_912, 147_456
PEAK, BANDWIDTH = 989.5e12, 3.35e12


def prefill_ops(s, cached=0):
    return 2 * ACTIVE * (s - cached) + SQUARE * (s**2 - cached**2)


free = 24e9 * 0.92 - WEIGHTS - 2e9
print(f"1 memory: {free / 1e9:.2f} GB free = {free / KV:,.0f} tokens; "
      f"missing {(free - 20_400 * KV) / 1e9:.2f} GB")

mix = [(0.95, 2_000), (0.05, 30_000)]
work = [(share, prefill_ops(s) / (PEAK * 0.5)) for share, s in mix]
mean = sum(p * t for p, t in work)
square = sum(p * t * t for p, t in work)
u, f = 6 * mean, square / mean**2 / 2
print(f"2 queue: prefill {work[0][1] * 1e3:.0f} and {work[1][1] * 1e3:.0f} ms, "
      f"u {u:.0%}, f {f:.2f}, wait {f * u / (1 - u) * mean:.2f} s")

step = (WEIGHTS + 32 * 2_000 * KV) / BANDWIDTH / 0.6
print(f"3 step: {step * 1e3:.1f} ms, {32 / step:,.0f} tokens/s; "
      f"at 28 ms {32 / 0.028:,.0f} tokens/s, GPU busy {step / 0.028:.0%}")

print(f"4 nodes: planned {400 + 40} ms, slow node {400 / 0.833 + 40:.0f} ms, "
      f"seven nodes {400 * 8 / 7 + 40:.0f} ms")

cached = next(c for c in range(8_000) if 40 * prefill_ops(8_000, c) <= PEAK)
print(f"5 claim: at most {PEAK / prefill_ops(8_000):.1f} requests/s, "
      f"40/s needs {cached / 8_000:.0%} of each prompt from a cache")
```

Output:

```text
1 memory: 3.70 GB free = 25,092 tokens; missing 0.69 GB
2 queue: prefill 64 and 1455 ms, u 80%, f 3.09, wait 1.63 s
3 step: 12.8 ms, 2,491 tokens/s; at 28 ms 1,143 tokens/s, GPU busy 46%
4 nodes: planned 440 ms, slow node 520 ms, seven nodes 497 ms
5 claim: at most 7.1 requests/s, 40/s needs 84% of each prompt from a cache
```

### Case 1: out of memory at long context

**Complaint:** a card with 24 GB serves one user who sends long documents. Short ones work. At about 20,400 tokens the server stops with "out of memory".

**Predict**, as in [[14 - Memory Sizing]]: 24 x 0.92 - 16.38 of weights - 2 of runtime = 3.70 GB for the KV cache (the saved state of the conversation). At 147,456 bytes per token that is 25,092 tokens.

**Gap:** 4,700 tokens, which is 0.69 GB. So look for something of about 0.7 GB.

**Explain:** the list of processes on the card shows a second program with 0.7 GB, a forgotten notebook. **Test:** stop it. The limit should move to about 25,000 tokens, and it does.

**Lesson:** 32,000 tokens would not fit in any case. They need 4.72 GB, or half of that with a cache in 8 bits.

### Case 2: the first token is slow

**Complaint:** the time to first token (TTFT) is 1.7 s on average for short prompts. In the night it is 0.07 s.

**Predict:** a prompt of 2,000 tokens needs 64 ms. The night value fits, so the machine is healthy. The gap of 1.6 s exists only under load, so it is a queue.

**Explain:** 6 requests arrive per second, and 5 percent of them have 30,000 tokens. Such a prompt needs 1,455 ms. The prefill GPU is 80 percent busy, and the work is very irregular, f = 3.09. The formula in [[08 - Queues and Pipelines]] gives a wait of 1.63 s. This is the size of the gap.

**Check from a second side:** Little's law says 6 x 1.63 = 10 waiting requests on average. The metric shows 9 to 11.

**Fix:** the few long prompts cause 55 percent of the work. With an own GPU for them, short prompts wait 18 ms on average.

### Case 3: low utilisation

**Complaint:** `nvidia-smi` shows 46 percent. "The GPU is too large for us."

**Predict:** 32 users with 2,000 tokens each. A decode step takes 7.7 ms at the ceiling and 12.8 ms at 60 percent, so 2,491 tokens per second.

**Measure:** 28 ms per step, 1,143 tokens per second. 12.8 of 28 ms are 46 percent: exactly the utilisation shown. The GPU does its part at the expected speed, then it has nothing to do for 15.2 ms.

**Explain:** a profile of the server process shows about 15 ms on one processor core between two steps, for choosing tokens, turning them into text and sending them.

**Fix:** let this work overlap with the next step. Then the longer time counts instead of the sum: 15.2 ms, or about 2,100 tokens per second. The processor is still the slower stage, so shorten its work next. A smaller GPU would not help.

### Case 4: uneven nodes

**Complaint:** a training job on 8 nodes with 8 GPUs each needs 520 ms per step. Planned were 400 ms of arithmetic and 40 ms of communication.

**Measure:** the average arithmetic time is 410 ms, which looks harmless. Per node it is seven times 400 and once 480. In a job in lockstep the slowest worker sets the pace, see [[09 - Parallel Work and the Cost of a Message]]: 480 + 40 = 520.

**Explain:** 400 / 480 = 0.83, so look for something on this node that is 17 percent slower. Its GPU clock is 17 percent lower. The driver gives heat as the reason, and a fan is broken.

**Fix:** take the node out. Seven healthy nodes with the same total work need 400 x 8 / 7 + 40 = 497 ms. **Seven nodes are faster than eight with a slow one.**

**Lesson:** show the slowest node, not only the average.

### Case 5: a benchmark that is too good

**Claim:** "One H100 serves 40 requests per second with prompts of 8,000 tokens."

**Predict:** one such prefill needs 140 trillion operations. At 100 percent of the peak, the card can do 7.1 per second. The claim is almost six times above the **ceiling**.

**Explain:** 40 per second are possible only if at least 84 percent of each prompt comes from a cache. The test sent the same document with different short questions.

**Test:** repeat it with prompts that share nothing. The result is 4.2 per second, 59 percent of the ceiling. Both numbers are correct, for different traffic. [[11 - Percentiles, Benchmarks and Noise]] has the full checklist.

### What the cases have in common

| Gap | Typical causes |
|---|---|
| Constant number of bytes | Another process, buffers, a second copy of something |
| Only under load | Queue, long requests of others, full cache |
| Constant time per step | Processor, network delay, copying |
| Constant factor | Clock, number format, wrong kernel, bits against bytes (8), GB against GiB (1.07) |
| Grows with length | Attention, reading the cache |
| Better than the ceiling | A cache, other lengths, fewer bits, a sum over several GPUs |

## Sizing sheet

Copy the table and fill in the last column. The example is the load of [[15 - Speed, Fleet and Token Cost]], on H100 SXM cards.

| Line | Example | Yours |
|---|---|---|
| **Load** | | |
| 1. Model, format, GB of weights | Qwen3-8B, BF16, 16.38 | |
| 2. Prompt and answer tokens, average and largest | 2,000 and 300, largest not known | |
| 3. Requests per second, peak and average | 20 and 6.67 | |
| 4. Targets for TTFT and TPOT (time per output token) | 1 s and 33.3 ms | |
| **Card** | | |
| 5. Memory, bandwidth, operations per second | 80 GB, 3.35 TB/s, 989.5 trillion | |
| 6. Measured efficiency: arithmetic, bandwidth | 50% and 60%, assumed | |
| **Memory** | | |
| 7. Cache per token | 147,456 bytes | |
| 8. Cache per conversation at its final length | 2,300 tokens, 0.34 GB | |
| 9. Free for cache: usable part - weights - runtime | 73.6 - 16.38 - 2 = 55.2 GB | |
| 10. Conversations that fit: line 9 / line 8 | 162 (with 8,000 tokens each: 46) | |
| **Speed** | | |
| 11. Prefill time | 64 ms | |
| 12. Step time: weights + users x cache | 8.15 ms + users x 0.158 ms | |
| 13. Requests per second at the TPOT target | 6.81, with 68 users | |
| 14. Smaller limit: line 10 or line 13 | 68, so the speed decides | |
| **Fleet** | | |
| 15. Replicas: peak / (line 13 x 0.7), rounded up, + spare | 5 + 1 = 6 | |
| 16. Cold start time, and growth in that time | 6 minutes, 6 requests per second | |
| 17. Price per million tokens at real use | 0.75 USD | |
| **Check** | | |
| 18. What was assumed and not measured? | Lines 6 and 16, runtime memory | |

## Reference sheet: all formulas

The conditions of each formula stand in its note.

**Counting:** [[01 - The Machine as a Black Box]], [[03 - Number Formats]], [[04 - Shapes and the Price of a Matrix Product]], [[05 - Counting a Whole Model]]. L layers, d width, f inner width, H heads, K key-value heads, h head width, V vocabulary, S prompt tokens.

```text
weight memory = number of parameters x bytes per parameter
extra bits per value = bits of the scale / values that share it
operations = 2 x m x k x n                            [m, k] times [k, n]
attention, per layer      2 x d x H x h + 2 x d x K x h
feed-forward, per layer   3 x d x f
token and output table    2 x V x d                   half if they are shared
linear operations = 2 x active parameters x tokens
attention operations = 2 x L x H x h x S x S          prefill
```

**Units and growth:** [[02 - Units, Estimates and Growth]]

```text
GB/s = Gb/s / 8        1 GiB = 1.074 GB        1 kWh = 3.6 million joules
time to double = log(2) / log(growth factor)
```

**Speed limits:** [[01 - The Machine as a Black Box]], [[06 - Rooflines, Utilisation and Memory Levels]]

```text
decode ceiling for one user = memory bandwidth / bytes of weights
reachable speed = the smaller of peak arithmetic and operations per byte x memory bandwidth
overlap:     time = max(reading, calculating, sending)
no overlap:  time = reading + calculating + sending
MFU = useful operations / peak operations
average time = hit rate x fast time + miss rate x slow time
break-even bandwidth = cache bytes per token / operations per token x arithmetic speed
```

**Latency and queues:** [[07 - Latency, Throughput and Little's Law]], [[08 - Queues and Pipelines]]

```text
E2E  = TTFT + (N - 1) x TPOT                          N answer tokens
per user = 1 / step time      per GPU = users in the batch / step time
requests in the system = arrival rate x average time in the system
utilisation u = arrival rate x average work per request
average wait  = f x u / (1 - u) x average work        f = (1 + C^2) / 2
highest u = W / (W + f)                               W in units of the average work
throughput = the smallest of all stage capacities
time until a buffer is empty or full = its size / difference of the two rates
```

**Many workers:** [[09 - Parallel Work and the Cost of a Message]], [[10 - Collectives and Splitting a Model]]. N or p workers, s serial share, n bytes.

```text
efficiency = speed-up / N
speed-up = 1 / (s + (1 - s) / N)                      fixed job (Amdahl)
scaled speed-up = s + (1 - s) x N                     growing job (Gustafson)
time = delay + size / bandwidth      break-even size = delay x bandwidth
ring = 2 x (p - 1) x delay + 2 x (p - 1) / p x n / bandwidth
tree = 2 x log2(p) x delay + 2 x log2(p) x n / bandwidth
pairwise = log2(p) x (delay + n / bandwidth)
```

**Measuring and failures:** [[11 - Percentiles, Benchmarks and Noise]], [[12 - Failures and How Often to Save]]. p here is a chance or a share.

```text
at least one of n = 1 - (1 - p)^n                     independent events
standard error of a mean = standard deviation / sqrt(runs)
standard error of a share = sqrt(p x (1 - p) / n)
chance to survive a time t = e^(-t / average time between failures)
availability = MTBF / (MTBF + MTTR)
MTBF of the job = MTBF of a node / number of nodes
interval = sqrt(2 x save time x MTBF)                 MTBF of the job
```

**Next token:** [[13 - From Scores to the Next Token]]. a = chance that a guess is accepted, n guesses.

```text
probability of token i = e^(score i) / sum over all tokens of e^(score)
perplexity = e^(average surprise)                     surprise = -ln(probability)
tokens per round = 1 + accepted guesses = (1 - a^(n+1)) / (1 - a)
```

**Sizing and cost:** [[14 - Memory Sizing]], [[15 - Speed, Fleet and Token Cost]]. r requests per second for one replica.

```text
KV cache = 2 x L x K x h x tokens x bytes per number
usable memory = 0.92 x card memory
conversations = (usable memory - weights - runtime) / cache of one conversation
TPOT  = step time / (1 - r x prefill time)
users = r x answer tokens x TPOT
r = (TPOT - weights time) / (TPOT x (prefill time + answer tokens x time per user))
replicas = peak traffic / (r x 0.7), rounded up, + spare
price per million tokens = price per hour / million tokens per hour
break-even share = reserved / on demand               of all hours
break-even tokens per day = price of the fleet per day / API price per token
break-even in hours  = purchase / (rent - running cost)
```

**Training:** [[16 - A First Estimate for Training]]

```text
model state = 16 bytes x parameters                   full training, mixed precision, Adam
training checkpoint = 12 bytes x parameters
kept activations = 2 x S x d x L bytes per text       only the inputs of the layers
operations = 6 x active parameters x tokens
GPU seconds = operations / (peak per GPU x utilisation)
```

## Assumptions and limits

- Real gaps often have two or three causes at once. Explain the largest one first, fix it, and predict again.
- A matching number is not a proof. Two causes can have the same size, so test before you fix.
- Wrong answers need other methods. This note is about speed, memory and cost.

## Problems

1. Qwen3-8B on an H100 gives a single user 60 tokens per second with a short context. Predict, and judge the gap.
2. A server should have 55.2 GB of cache for Qwen3-8B. Its log reports room for 187,000 tokens. How large is the gap, and what do you suspect?
3. Loading 16.38 GB over a 10 Gb/s network takes 40 s. Predict and compare. Which stage do you check?
4. A step should take 13 ms and takes 21 ms, with 8 users and with 32 users. What does the constant gap tell you?
5. A job on 16 nodes takes 600 ms per step instead of 500. The average arithmetic time is only 6 ms above the plan. What do you look at next?
6. In case 2, only 1 percent of the requests are long instead of 5. What is the wait at 6 requests per second?
7. A report claims 300 tokens per second for one user with Qwen3-8B in BF16 on an H100. Name three questions.
8. A fix was expected to save 10 ms and saved 2. The team is happy with the improvement. And you?

> [!success]- Solutions
> 1. The ceiling is 204, and 60 percent of it about 123. 60 is 29 percent of the ceiling, so a factor of two is missing. Check the format that is really loaded (32 instead of 16 bits?), the clock, and the time between steps.
> 2. 55.2 GB / 147,456 bytes = 374,000 tokens. Half is missing, a constant factor: perhaps the cache uses 32 bits per number, or only half of the memory was free.
> 3. 16.38 / 1.25 = 13 s. The network explains a third. Check the other stages: storage at the source, a single connection, unpacking, reading from disk.
> 4. It costs 8 ms per step and not per user. So it is not choosing tokens for each user, but something that happens once: planning the batch, a message, a wait.
> 5. The values per node. 16 x 6 = 96 ms: one node that is about 100 ms slower explains everything.
> 6. Average work 0.99 x 0.0636 + 0.01 x 1.4545 = 0.0775 s, u = 46 percent, f = 2.09, wait 0.14 s. Four percentage points fewer long prompts make the wait 12 times shorter.
> 7. The ceiling is 204. Is it per user or for the GPU? Are several tokens produced per pass (speculative decoding)? Was the format really BF16, and was it one card?
> 8. The explanation was wrong, or only a fifth of the truth. Keep the fix, but look for the other 8 ms, or for a new bottleneck that hides the gain.

## Sources

- Gregg, [The USE Method](https://www.brendangregg.com/usemethod.html), a related method: check utilisation, saturation and errors for every resource
- vLLM, [Production metrics](https://docs.vllm.ai/en/stable/usage/metrics/), for the names of the metrics, read on 2026-12-31
- NVIDIA, [nvidia-smi documentation](https://docs.nvidia.com/deploy/nvidia-smi/index.html), for clocks and the reasons for lower clocks
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
- Qwen, [Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B), for the config and file sizes
- The sources of each formula are listed in its note
