#ai-infra

# Latency, Throughput and Little's Law

> [!abstract] What you will learn
> - The two waiting times of a token stream, and which one a user is complaining about.
> - Why more tokens per second for the GPU mean fewer tokens per second for each user.
> - How to get from requests per second to conversations in GPU memory with one multiplication.
> - How to find a contradiction in a benchmark report with the same formula.

## Summary

A normal web request has one latency. An answer that arrives token by token has two: the wait for the **first** token, and the pace of all the others. They have different causes and different cures.

Throughput is what the machine delivers in total. Larger batches raise it and slow down each user. A useful server therefore has to be judged by **goodput**: only work that kept its promise counts.

**Little's law** connects traffic and time: requests in the system = arrival rate x time in the system. It needs almost no assumptions. It tells you how many conversations must be in memory at once, and it exposes reports whose numbers cannot belong together.

## Two waiting times

| Name | Short | Meaning |
|---|---|---|
| Time to first token | TTFT | From sending the request until the first token arrives |
| Time per output token | TPOT | Average time between the tokens after the first one |
| Inter-token latency | ITL | One single gap between two tokens. Some tools use it as another name for TPOT |
| End-to-end latency | E2E | From sending the request until the last token |

```mermaid
flowchart LR
  A["Request sent"] --> B["Network"]
  B --> C["Waiting in a queue"]
  C --> D["Prefill: read the prompt"]
  D --> E["First token"]
  E --> F["Decode: one step per token"]
  F --> G["Last token"]
```

Everything before "First token" belongs to TTFT, everything after it to TPOT. An answer of N tokens has N - 1 gaps:

```text
E2E  = TTFT + (N - 1) x TPOT
TPOT = (E2E - TTFT) / (N - 1)
```

An answer of 400 tokens with a TTFT of 0.5 s and a TPOT of 25 ms:

```text
0.5 s + 399 x 0.025 s = 10.5 s
```

Compare two improvements. Halving the TTFT saves 0.25 s, 2 percent of the total. Halving the TPOT saves 5 s, almost half. For an answer of 5 tokens it is the other way round: 0.5 s of 0.6 s are TTFT.

### Which of the two is the complaint about?

| The user says | Number | Look first at |
|---|---|---|
| "Nothing happens for seconds, then it runs" | TTFT | Queue, long prompts, cache of earlier prompts not used |
| "The text crawls" | TPOT | Too many users per pass, long contexts, memory bandwidth |
| "It flows, stops, and flows again" | Single gaps, not their average | Long prefills of other users between two decode steps |
| "The job takes too long", and nobody reads along | E2E | Usually TPOT x answer length, or the length itself |

The third row is a trap. A stream with 399 gaps of 20 ms and one gap of 2 s has an average of 25 ms. The report looks perfect, and the user saw a two-second freeze. Look at the largest gaps too, not only at the TPOT.

> [!tip] Before you compare two reports
> Ask where the clock stands: in the client or in the server? Does TTFT include the queue? Is the first token inside the TPOT? NVIDIA's documentation, for example, includes queue and network in TTFT and excludes the first token from ITL. Other tools can differ.

## Throughput: per user and per GPU

Tokens per second can mean two things:

```text
per user = 1 / step time
per GPU  = users in the batch / step time
```

Take decode with Qwen3-8B on an H100 SXM. Each user has 2,000 tokens of context. One step reads all weights once (16.38 GB) and every user's KV cache, the saved state of the conversation (147,456 bytes per token). The calculation follows [[06 - Rooflines, Utilisation and Memory Levels]]: the longer of reading and calculating sets the time.

```python
weights, params, cache = 16.38e9, 8.19e9, 147_456
bandwidth, peak = 3.35e12, 989.5e12
context, extra = 2_000, 2 * 294_912

print("users   step   per user   per GPU")
for users in (1, 8, 32, 64, 128, 215):
    read = (weights + users * context * cache) / bandwidth
    calc = users * (2 * params + extra * context) / peak
    step = max(read, calc)
    print(f"{users:5} {step * 1e3:5.1f} ms {1 / step:6.0f}/s {users / step:8.0f}/s")
```

Output:

```text
users   step   per user   per GPU
    1   5.0 ms    201/s      201/s
    8   5.6 ms    179/s     1430/s
   32   7.7 ms    130/s     4152/s
   64  10.5 ms     95/s     6082/s
  128  16.2 ms     62/s     7922/s
  215  23.8 ms     42/s     9027/s
```

215 users are the most whose caches fit beside the weights in 80 GB, before the runtime takes its share.

This is the **trade-off curve** of every model server. From 1 to 32 users, the GPU delivers 21 times as much and each user loses a third of the speed: a very good trade. From 64 to 215, the GPU gains 48 percent and each user loses more than half. No point on the curve is "the best". A chat for readers can sit far down the list. A coding agent that waits for every token wants to be higher.

All values are ceilings for a server that only decodes. A real one also runs prefills and has gaps between the steps.

> [!example] A target turned into a batch size
> The promise is a TPOT of at most 20 ms. Assume that your server reaches 60 percent of the ideal speed, which you must measure. Then the ideal step may take 20 x 0.6 = 12 ms.
>
> Each user adds 2,000 x 147,456 bytes / 3.35 TB/s = 0.088 ms to the 4.89 ms of the weights. (12 - 4.89) / 0.088 = 80 users. Memory would allow 215, but the promise does not.

### Goodput: only kept promises count

A **service level objective** (SLO) is a target such as "TTFT below 0.5 s and TPOT below 30 ms". The industry benchmark MLPerf Inference uses this kind of pair. For Llama3.1-8B in its interactive category, the limits are 500 ms and 30 ms.

In 60 seconds a server finishes 600 requests. 540 of them met the TTFT target, 510 the TPOT target, and 480 met both.

```text
throughput = 600 / 60 = 10 requests per second
goodput    = 480 / 60 =  8 requests per second
```

Two percentages of 90 and 85 do not tell you the 80: count per request whether **both** were met. Research papers often use a slightly different definition: the highest request rate at which, for example, 90 percent of the requests meet the targets. Both meanings are useful, but do not compare one with the other.

With growing load, throughput rises and then stays flat. Goodput rises and then **falls**, because at some point nearly everybody waits too long. A server at full throughput can have a goodput near zero.

## Little's law

20 requests arrive per second, and each stays 10.5 seconds. How many are inside at a typical moment?

In one second 20 new ones enter. Those from the last 10.5 seconds are still there, the older ones have left:

```text
20 per second x 10.5 s = 210 requests inside
```

That is the whole law. In symbols, L = lambda x W:

```text
requests in the system = arrival rate x average time in the system
```

It holds for random or regular arrivals, for any distribution of the times, for one server or a hundred, and in any order of service. It needs three things:

1. **The system is stable.** In the long run as much leaves as enters.
2. **All three numbers are averages over the same long period.**
3. **All three describe the same box and the same requests.** Nothing disappears inside, or you count it.

You can draw the box where you like. Around the queue: waiting requests = arrival rate x waiting time. Around the GPU: running requests = arrival rate x running time.

> [!warning] Averages only
> The law says nothing about percentiles. 210 on average means that there are often 230. If requests start at random times and nobody has to wait, the typical spread is about the square root of the average, here 14 or 15. Plan for the average plus two spreads, about 240.

## Worked example: how many conversations fit into the memory?

The service gets 20 requests per second. A prompt has 1,500 tokens, an answer 400. TTFT 0.5 s, TPOT 25 ms, model Qwen3-8B.

1. **Time in the system:** 10.5 s, as above.
2. **Conversations at once:** 20 x 10.5 = 210.
3. **Size of one conversation:** it starts with 1,500 tokens and ends with 1,900. The average is about 1,700 x 147,456 bytes = 0.25 GB.
4. **Memory on average:** 210 x 0.25 = 53 GB.
5. **With the spread:** 240 x 0.25 = 60 GB.

Beside the weights, 63.6 GB are free on an H100, before the runtime takes its share. So one card is at its limit, with no room for a peak hour. If the server reserves the full 1,900 tokens from the start, 240 conversations need 67 GB and do not fit. All 210 conversations are counted as if they had already started, so the estimate is slightly high for the time in the queue.

Now change one input at a time:

| Change | Time inside | Conversations | Comment |
|---|---|---|---|
| None | 10.5 s | 210 | |
| TPOT 15 ms instead of 25 | 6.5 s | 130 | A faster GPU needs **less** memory for the same traffic |
| Answers of 800 tokens | 20.5 s | 410 | Twice the answer needs more than twice the memory |
| Twice the traffic | 10.5 s | 420 | In reality more, because a fuller server is slower |

The last comment is a feedback loop. More users per pass make every step slower. Slower steps keep requests inside for longer. That means more users per pass. With enough reserve the loop settles. Without it, the memory fills up and a queue appears outside, see [[08 - Queues and Pipelines]].

### The same law for connections

A gateway in front of the server keeps one connection open for each stream: 210 on average. A pool of 100 connections looks generous for 20 requests per second, because normal web requests last milliseconds. But Little's law turned around says:

```text
highest rate = connections / time = 100 / 10.5 s = 9.5 requests per second
```

The GPU is half empty, and the requests wait in the gateway. Limits for file descriptors, proxies and load balancers need the same check.

## Checking a benchmark

A report says: "64 parallel clients, 12 requests per second, average latency 8 seconds."

```text
12 per second x 8 s = 96 inside, but only 64 clients exist
```

This cannot be true if each client has one request at a time. Possible reasons: the rate counts something else, such as failed requests with a short life. The latency was measured in another period. Or the value is not an average but a high percentile. You cannot see which, but you know that you must ask.

The opposite also happens. 64 clients, 4 requests per second and 8 seconds give only 32. Then half of the clients were idle on average, and the test client may be the bottleneck.

## A simulation

A server has 40 places. Each request needs a place for 5 to 15 seconds, 10 on average, so the server can finish 4 per second. The program lets requests arrive at random and measures all three numbers separately.

```python
import heapq
import random


def simulate(rate, slots, requests, seed=1):
    random.seed(seed)
    now, free, rows = 0.0, [0.0] * slots, []
    for _ in range(requests):
        now += random.expovariate(rate)
        start = max(now, heapq.heappop(free))
        end = start + random.uniform(5, 15)
        heapq.heappush(free, end)
        rows.append((now, start, end))
    return rows, now


def average_inside(rows, a, b, horizon):
    return sum(max(0, min(r[b], horizon) - r[a]) for r in rows) / horizon


for rate in (3.0, 3.8, 4.4):
    rows, horizon = simulate(rate, slots=40, requests=200_000)
    done = [r for r in rows if r[2] <= horizon]
    through = len(done) / horizon
    total = sum(r[2] - r[0] for r in done) / len(done)
    wait = sum(r[1] - r[0] for r in done) / len(done)
    print(f"{rate}/s in, {through:.2f}/s out: inside {average_inside(rows, 0, 2, horizon):8.1f}"
          f" = {through:.2f} x {total:7.2f} s = {through * total:8.1f}"
          f" | waiting {average_inside(rows, 0, 1, horizon):8.1f}, running {average_inside(rows, 1, 2, horizon):5.1f}")
```

Output:

```text
3.0/s in, 2.99/s out: inside     30.1 = 2.99 x   10.04 s =     30.1 | waiting      0.1, running  29.9
3.8/s in, 3.79/s out: inside     45.4 = 3.79 x   11.97 s =     45.4 | waiting      7.5, running  37.9
4.4/s in, 4.00/s out: inside   9039.8 = 4.00 x 2059.82 s =   8234.5 | waiting   8999.8, running  40.0
```

At 3.0 and 3.8 per second the count of requests inside matches rate x time, and waiting and running add up to the total. The server is almost the same at both loads, but the wait has started to grow.

At 4.4 per second the system is not stable. Only 4.0 leave, thousands wait, and the two sides no longer match: 9,040 against 8,235. The time of the finished requests is too short, because those who wait longest have not finished yet. **If Little's law does not fit in a long test, suspect that the test never reached a steady state.**

## Assumptions and limits

- The formulas for E2E assume one token per step. With speculative decoding (a small model guesses several tokens ahead) tokens arrive in groups, and single gaps mean less.
- The trade-off curve ignores prefill, which takes time from decode on a shared GPU.
- Models with hidden reasoning produce tokens that nobody sees. For the user, the TTFT is then the time to the first **visible** token.
- Little's law gives no cause and no forecast of the waiting time. That needs the shape of traffic and work.

## Problems

1. An answer has 300 tokens. TTFT is 0.8 s and TPOT 20 ms. What is the end-to-end latency?
2. A request took 13.2 s, with a TTFT of 1.2 s and 401 tokens. What was the TPOT, and how many tokens per second does the user see?
3. A step with 48 users takes 12 ms. How many tokens per second are that per user and per GPU?
4. 8 requests arrive per second, and each stays 15 s. How many are in the system? How much cache do they need with Qwen3-8B at an average of 3,000 tokens?
5. The metrics show 36 waiting requests on average, at 12 requests per second. How long is the average wait?
6. A team halves the prefill time from 200 to 100 ms. The TTFT falls only from 3.1 to 3.0 s. Explain.
7. A report claims 50 requests per second, 4 s average latency, and 200 parallel clients that send the next request immediately after the answer. Is that possible?
8. In a test at a fixed rate, 30 requests enter and 27 leave per second. A colleague reads an average latency of 17 s from the first five minutes. What is wrong with this number?

> [!success]- Solutions
> 1. 0.8 + 299 x 0.02 = 6.8 s.
> 2. (13.2 - 1.2) / 400 = 30 ms, about 33 tokens per second.
> 3. 1 / 0.012 = 83 per user, and 48 / 0.012 = 4,000 per GPU.
> 4. 8 x 15 = 120 requests. 120 x 3,000 x 147,456 bytes = 53 GB on average, without reserve for peaks.
> 5. Little's law around the queue: 36 / 12 = 3 s.
> 6. Prefill is only a small part of the TTFT. About 2.9 s are something else, most likely a queue. More prefill speed helps a little, more capacity or fewer long requests would help much more.
> 7. Yes. 50 x 4 = 200, exactly the number of clients. The numbers fit together, which does not prove that they are good or that the load is realistic.
> 8. The system is not stable. 3 requests per second pile up, 900 after five minutes, so the latency grows as long as the test runs. The average depends only on when you stop. The useful result is the capacity: 27 per second.

## Sources

- Little, [Little's Law as Viewed on Its 50th Anniversary](https://people.cs.umass.edu/~emery/classes/cmpsci691st/readings/OS/Littles-Law-50-Years-Later.pdf)
- NVIDIA, [LLM benchmarking metrics](https://docs.nvidia.com/nim/benchmarking/llm/latest/metrics.html), for TTFT, ITL and tokens per second
- Zhong and others, [DistServe: Disaggregating Prefill and Decoding for Goodput-optimized Large Language Model Serving](https://arxiv.org/abs/2401.09670), for goodput as the highest rate that meets the targets
- MLCommons, [MLPerf Inference rules](https://github.com/mlcommons/inference_policies/blob/master/inference_rules.adoc), for the TTFT and TPOT limits, read on 2026-12-31
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
