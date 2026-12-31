#ai-infra

# Queues and Pipelines

> [!abstract] What you will learn
> - Why waiting time explodes near full load, and how to calculate it for one server.
> - Why a few long requests hurt everybody, and what can be done about it.
> - Why a server that batches looks full long before it is.
> - How to find the slowest stage of a pipeline, match the others to it, and take a cold start apart.

## Summary

A queue appears even when the server is fast enough on average, because requests come at random moments and need different amounts of work. The wait depends on **utilisation**, the share of time in which the server is busy. It explodes near 100 percent.

Two things set the height of the curve: how irregular the work is, and how many servers share the load.

A **pipeline** is a chain of stages. Its slowest stage sets the throughput, and work on any other stage changes nothing. Buffers between stages smooth out short bumps, but they only hide a stage that is too slow for a while.

## Why latency jumped after 10 percent more traffic

A server needs 1 second per request on average and handles one at a time. Traffic grows from 0.85 to 0.935 requests per second, which is 10 percent more.

| | Before | After |
|---|---|---|
| Utilisation | 85% | 93.5% |
| Average wait | 5.7 s | 14.4 s |

The free time fell from 15 to 6.5 percent, and only free time can work off a queue. **Look at the free share, not at the busy share.**

```text
utilisation u = arrival rate x average work per request
average wait  = f x u / (1 - u) x average work
```

The term u / (1 - u) is 1 at 50 percent, 4 at 80, 9 at 90 and 19 at 95 percent. The factor f describes how irregular the work is:

```text
f = (1 + C^2) / 2        C = standard deviation of the work / average work
```

The standard deviation is the typical distance from the average. If all requests are equal, C = 0 and f = 0.5. This is the Pollaczek-Khinchine formula, and it is exact under four assumptions:

1. One server that handles one request at a time.
2. Requests arrive at random and independently of each other (a Poisson process).
3. First come, first served.
4. Utilisation below 100 percent, observed for a long time.

It gives an average. Single requests wait much longer, see [[11 - Percentiles, Benchmarks and Noise]].

## The simulator

The program tests three kinds of work, each with an average of 1 second. The mixed kind has 90 percent short requests of 0.5 s and 10 percent long ones of 5.5 s.

```python
import heapq
import random

KINDS = {
    "fixed": (lambda: 1.0, 0.5),
    "random": (lambda: random.expovariate(1.0), 1.0),
    "mixed": (lambda: 5.5 if random.random() < 0.1 else 0.5, 1.625),
}


def average_wait(work, load, servers=1, requests=2_000_000):
    random.seed(7)
    now, total, free = 0.0, 0.0, [0.0] * servers
    for _ in range(requests):
        now += random.expovariate(load * servers)
        start = max(now, free[0])
        total += start - now
        heapq.heapreplace(free, start + work())
    return total / requests


print("load" + "".join(f"{kind:>9}{'formula':>9}" for kind in KINDS))
for load in (0.5, 0.7, 0.8, 0.9, 0.95):
    line = f"{load:4.0%}"
    for work, factor in KINDS.values():
        line += f"{average_wait(work, load):9.2f}{factor * load / (1 - load):9.2f}"
    print(line)
print(f"10 servers, 80% load, random: {average_wait(KINDS['random'][0], 0.8, servers=10):.2f}")
```

Output, average wait in seconds:

```text
load    fixed  formula   random  formula    mixed  formula
 50%     0.50     0.50     1.00     1.00     1.62     1.62
 70%     1.17     1.17     2.34     2.33     3.77     3.79
 80%     1.99     2.00     4.02     4.00     6.45     6.50
 90%     4.48     4.50     9.07     9.00    14.69    14.63
 95%     9.59     9.50    19.40    19.00    32.92    30.87
10 servers, 80% load, random: 0.20
```

Simulation and formula agree well. At 95 percent they differ by up to 7 percent, although two million requests were simulated. Near full load, one bad moment stays visible for a very long time. With four other random seeds, the mixed value at 95 percent lay between 30.0 and 33.4. A short test near full load proves little.

> [!tip] Many servers behind one queue
> The last line shows ten servers at the same 80 percent. The wait is 0.20 s instead of 4. All ten are rarely busy with long work at once. So one shared queue for ten replicas beats ten separate queues, and large fleets can run at a higher utilisation than small ones.

### Head room

Turn the formula around to find the highest utilisation for a promised wait W, measured in units of the average work:

```text
highest u = W / (W + f)
```

| Average wait at most | Fixed work | Random work | Mixed work |
|---|---|---|---|
| 1 x the work | 67% | 50% | 38% |
| 4 x the work | 89% | 80% | 71% |

The rest is **head room**, the price of short waits. Add more for a traffic peak, a failed server and the time until a new one is ready.

## Long requests block short ones

In the mixed case at 80 percent, everybody waits 6.5 s on average. For a short request of 0.5 s that is 13 times its own work. It stands behind a long one.

One cure is to divide the server's time equally among all present requests. The average time in the system for work x is then x / (1 - u), however irregular the work is:

| At 80 percent load | First come, first served | Time shared equally |
|---|---|---|
| Short request, 0.5 s | 7.0 s | 2.5 s |
| Long request, 5.5 s | 12.0 s | 27.5 s |

A separate simulation gave 2.46 and 26.9 s for the right column. Nine of ten requests become almost three times faster. The long ones pay for it.

For a language model, the long request is a long prompt. Prefill, the reading of the prompt, blocks the GPU for others. You can cut it into pieces and let other work run between them (**chunked prefill**), use separate lanes for long and short requests, or limit the accepted length.

## Batching: a server that gets faster with load

A GPU can process several requests together. Assume that a batch of k requests takes 100 ms + k x 10 ms. Alone, a request takes 110 ms, so the limit is 9.1 per second. A batch of 32 takes 420 ms, so the limit is 76 per second.

The program takes everybody who is waiting, up to 32, whenever the server becomes free.

```python
import random


def serve(rate, limit, requests=300_000):
    random.seed(5)
    arrivals, now = [], 0.0
    for _ in range(requests):
        now += random.expovariate(rate)
        arrivals.append(now)
    now = busy = latency = 0.0
    first = batches = 0
    while first < requests:
        now = max(now, arrivals[first])
        last = first
        while last < requests and last - first < limit and arrivals[last] <= now:
            last += 1
        work = 0.100 + 0.010 * (last - first)
        now += work
        busy += work
        latency += sum(now - a for a in arrivals[first:last])
        first, batches = last, batches + 1
    return latency / requests, busy / now, requests / batches


for rate in (2, 8, 20, 40, 60, 70):
    latency, busy, size = serve(rate, limit=32)
    print(f"{rate:3}/s: latency {latency * 1e3:4.0f} ms, busy {busy:4.0%}, batch {size:4.1f}")
```

Output:

```text
  2/s: latency  122 ms, busy  22%, batch  1.0
  8/s: latency  155 ms, busy  69%, batch  1.3
 20/s: latency  197 ms, busy  97%, batch  2.6
 40/s: latency  264 ms, busy 100%, batch  6.7
 60/s: latency  396 ms, busy 100%, batch 15.0
 70/s: latency  539 ms, busy 100%, batch 23.4
```

- At 20 per second the server is busy 97 percent of the time and can still take almost four times the traffic.
- So **busy time is no measure of load for a batching server.** Look at the batch size compared with its limit, at the length of the queue and at the memory for conversations.

The explosion has only moved, to 76 per second, where every batch is full. Modern model servers do not wait for a batch to end: requests join and leave after each step (continuous batching).

## Open and closed load

In an **open** system, users arrive whether or not the server keeps up, as in a public service. In a **closed** system, a fixed number of clients each wait for the answer before they send again, as many test tools do.

Take a server that needs 100 ms per request, and an update makes it 150 ms.

| | Before | After |
|---|---|---|
| Closed: 20 clients without pauses | 10/s, latency 2.0 s | 6.7/s, latency 3.0 s |
| Open: 8 requests per second | 80% busy, stable | 120%, the queue grows without end |

The closed test reports "50 percent slower". In production it is an outage. A closed test can never have more than 20 requests in the system. It finds the maximum throughput, but does not forecast latency.

## Pipelines: the slowest stage decides

```mermaid
flowchart LR
  A["Read and prepare: 4 batches/s"] --> B[("Buffer")]
  B --> C["GPU step: 5 batches/s"]
  C --> D["Result: 4 batches/s"]
```

A training step takes 200 ms, so the GPU can do 5 batches per second. Twelve processor workers prepare the data, and each needs 3 s per batch: 12 / 3 = 4 per second. The GPU waits 20 percent of the time.

```text
throughput     = the smallest of all stage capacities
workers needed = work per item / time allowed per item = 3 s / 0.2 s = 15, plus some reserve
```

### A buffer hides the problem for a while

Suppose 100 batches are ready at the start. The GPU takes 5 per second and 4 are refilled, so the buffer loses 1 per second. For 100 seconds everything looks perfect, and then the speed falls by 20 percent. A short benchmark never sees it.

```text
time until a buffer is empty or full = its size / difference of the two rates
```

A buffer that is always full means that the stage **after** it is the slow one. If it is always empty, look at the stage **before** it.

## Worked example: how many prefill cards per decode card?

Some services run prefill and decode (writing the answer) on two groups of GPUs. These are two stages of a pipeline, and the KV cache (the saved state of the conversation) moves between them.

Qwen3-8B on H100 SXM cards. A prompt has 1,500 tokens, an answer 400, and the promise is 25 ms per output token. **Assumed efficiency: 50 percent of the arithmetic peak in prefill and 60 percent of the ideal speed in decode. Measure your own.**

1. **Prefill:** 23.4 trillion operations / (989.5 trillion x 0.5) = 47 ms. One card handles 21.2 requests per second.
2. **Users per decode card:** the ideal step may take 25 x 0.6 = 15 ms. The weights need 4.89 ms, and each user adds 1,700 tokens of cache on average, 0.075 ms. That allows 135 users. Memory would allow 227.
3. **Decode:** a request stays 399 x 25 ms = 10 s. [[07 - Latency, Throughput and Little's Law]] gives 135 / 10 = 13.5 requests per second for one card.
4. **Ratio:** 21.2 / 13.5 = 1.6 decode cards per prefill card, or roughly 3 to 2.
5. **The way between them:** one prompt's cache has 0.22 GB and needs at least 4.4 ms over 400 Gb/s. Not the bottleneck here.

The ratio changes with the traffic:

| Prompt and answer | Prefill card | Decode card | Decode cards per prefill card |
|---|---|---|---|
| 1,500 and 400 | 21.2/s | 13.5/s | 1.6 |
| 6,000 and 400 | 4.9/s | 3.7/s | 1.3 |
| 1,500 and 1,200 | 21.2/s | 3.6/s | 5.8 |

For 20 requests per second at 70 percent of the capacity: 20 / (21.2 x 0.7) = 1.3, so 2 prefill cards. 20 / (13.5 x 0.7) = 2.1, so 3 decode cards.

With one prefill card, 94 percent busy, equal prompts would wait 0.4 s on average. With two it is about 0.02 s.

## Cold start is a pipeline too

A new replica (one more copy of the server) goes through stages that mostly run **one after another**. Then the times add up. The values are assumed for the example:

| Stage | Assumption | Time |
|---|---|---|
| New node | Virtual machine, driver, joins the cluster | 90 s |
| Container image | 12 GB at 0.4 GB/s, download and unpacking | 30 s |
| Weights | 16.38 GB at 1.25 GB/s (10 Gb/s) | 13 s |
| Warm-up | Compiling, first test requests | 40 s |
| **Total** | | **173 s** |

- A network twice as fast for the weights saves 6.6 s, 4 percent. A node that is ready and already has the image saves 120 s.
- **Inside** the weights stage, disk, network and PCIe can overlap. There the slowest one counts, not the sum.
- With 140 GB of weights the picture changes: they need 112 s at the same speed.

What happens meanwhile? Traffic jumps from 15 to 25 per second, and the old server can do 20. The queue grows by 5 per second, so 865 requests wait after 173 s. With two servers the spare capacity is 40 - 25 = 15 per second, and the queue is gone after another 58 s. The trouble lasts almost four minutes. So the cold start time decides how much head room you need, and scaling must start **before** the server is full.

## Assumptions and limits

- Real traffic is often burstier than random. Then the wait is longer than the formula says.
- In a model server, memory for conversations can be the limit before arithmetic is. The formulas give the direction, a load test gives the value.
- "The slowest stage decides" is true for averages. If stage times vary and buffers are small, the pipeline is slower than its slowest stage.
- Queues in networks follow the same rules, see [[21 - Queues, Scheduling and QoS]].

## Problems

1. A server needs 0.2 s per request on average, with C = 1. 4 requests arrive per second. What are the utilisation, the average wait and the average time in the system?
2. The same server gets requests of equal size. What is the wait now?
3. Traffic in problem 1 grows by 10 percent. By how much does the wait grow?
4. 95 percent of the requests need 0.1 s and 5 percent need 4.1 s. 2 arrive per second. How long is the average wait?
5. A GPU step takes 250 ms. Ten workers prepare data, and each needs 4 s per batch. How busy is the GPU, and how many workers are needed?
6. A prefill card handles 10 requests per second and a decode card 4. The traffic is 24 per second, and no card should be more than 75 percent loaded. How many of each?
7. A queue has room for 500 requests. 22 arrive per second and 20 are served. When does it overflow? What do you say to "we need a larger queue"?
8. A test with 50 clients without pauses shows 20 requests per second and 2.5 s latency. A colleague concludes: "At 19 per second in production we will have about 2.5 s." What is wrong?

> [!success]- Solutions
> 1. u = 4 x 0.2 = 80 percent. f = 1, so the wait is 4 x 0.2 = 0.8 s, and the time in the system 1.0 s.
> 2. f = 0.5, so 0.4 s.
> 3. u = 88 percent. 0.88 / 0.12 x 0.2 = 1.47 s, which is 83 percent more.
> 4. Average work 0.95 x 0.1 + 0.05 x 4.1 = 0.3 s, so u = 60 percent. Average of the squares: 0.95 x 0.01 + 0.05 x 16.81 = 0.85. C^2 = 0.85 / 0.09 - 1 = 8.44, f = 4.72. Wait: 4.72 x 1.5 x 0.3 = 2.1 s, at only 60 percent load.
> 5. 10 / 4 = 2.5 batches per second against 4, so the GPU is busy 62.5 percent of the time. 4 / 0.25 = 16 workers for the exact balance, a few more in practice.
> 6. 24 / 7.5 = 3.2, so 4 prefill cards. 24 / 3 = 8 decode cards.
> 7. After 500 / 2 = 250 s. A larger queue overflows later and makes everybody wait longer. More capacity or a limit on arrivals is needed.
> 8. The test was closed: never more than 50 requests were inside. Its throughput, 20 per second, is the capacity at this batch size. Random arrivals at 19 per second mean 95 percent load, where the queue can grow far beyond 50. The latency needs an open test at 19 per second.

## Sources

- Modiano, MIT course 6.263, [Lectures 8 and 9: M/G/1 Queues](https://ocw.mit.edu/courses/6-263j-data-communication-networks-fall-2002/65d9ab519ec4851af812f4b89ffaeedc_Lectures8_9.pdf), for the Pollaczek-Khinchine formula
- Zukerman, [Introduction to Queueing Theory and Stochastic Teletraffic Models](https://arxiv.org/abs/1307.2968), for shared time (processor sharing)
- Schroeder, Wierman and Harchol-Balter, [Open Versus Closed: A Cautionary Tale](https://www.usenix.org/conference/nsdi-06/open-versus-closed-cautionary-tale), 2006
- Yu and others, [Orca: A Distributed Serving System for Transformer-Based Generative Models](https://www.usenix.org/conference/osdi22/presentation/yu), for batches that change after each step
- Agrawal and others, [Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve](https://arxiv.org/abs/2403.02310), for chunked prefill
- Zhong and others, [DistServe](https://arxiv.org/abs/2401.09670), for separate prefill and decode
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
