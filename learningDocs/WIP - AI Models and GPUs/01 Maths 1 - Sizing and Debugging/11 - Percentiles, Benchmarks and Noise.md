#ai-infra

# Percentiles, Benchmarks and Noise

> [!abstract] What you will learn
> - Why every worker can look healthy while the service is slow.
> - Why percentiles cannot be averaged, and how a histogram can double a p99.
> - How a slow server can hide its own slowness from a load test.
> - How to decide whether a gain of 2 percent is real.

## Summary

An average describes the machine. A **percentile** describes what users feel. The p99 is the value that 99 percent of the requests do not exceed, so one request in a hundred is slower. It needs many samples, and it cannot be averaged over servers.

A benchmark answers one question under stated conditions. Most misleading results are not lies: the load was unrealistic, the cache was warm, or the test tool waited politely while the server was stuck.

Every result also contains **noise**: repeat the test, and the number changes. Before you believe a difference, compare it with the difference between two identical runs.

## Averages and percentiles

Ten answers take 1, 1, 1, 1, 1, 1, 1, 1, 2 and 20 seconds.

| Measure | Value | Meaning |
|---|---|---|
| Mean | 3.0 s | The sum divided by ten. No request was like this |
| Median, p50 | 1 s | Half of the requests are not slower |
| p90 | 2 s | Nine of ten are not slower |
| Maximum | 20 s | The worst one seen |

Use the mean for capacity: Little's law in [[07 - Latency, Throughput and Little's Law]] needs it. Use p50 for the typical user and p95 or p99 for the unlucky ones. For language models, measure TTFT (time to first token) and TPOT (time per output token) separately, because they have different causes.

### The tail when many workers must answer

Suppose a worker is slow for 1 percent of its requests. One request now needs an answer from 100 workers:

```text
all 100 are fast:        0.99^100 = 0.37
at least one is slow:    1 - 0.37 = 0.63
```

```mermaid
flowchart LR
  R["One request"] --> A["Worker 1: 99% fast"]
  R --> B["Worker 2: 99% fast"]
  R --> C["... worker 100: 99% fast"]
  A --> W["Wait for the slowest"]
  B --> W
  C --> W
  W --> U["User: only 37% fast"]
```

That is how every node can be fine while the service is slow. For 99 percent fast requests, each of the 100 workers would have to be fast in 99.99 percent of its answers.

A model that is split over 8 GPUs has the same problem in every step: 7.7 percent of the steps would meet a slow GPU. The formula assumes that workers are slow independently. Shared causes, such as storage, break it.

### Percentiles cannot be averaged

| | Requests | Latency | p99 |
|---|---|---|---|
| Server A | 9,000 | all 0.2 s | 0.2 s |
| Server B | 1,000 | all 4.0 s | 4.0 s |
| Average of the two p99 | | | 2.1 s |
| Average weighted by requests | | | 0.58 s |
| **All requests together** | 10,000 | | **4.0 s** |

A percentile is a position in a sorted list. Two positions from two lists do not tell you the position in the joined list. Add up the histograms first, then calculate the percentile.

### Bucket error

A **histogram** does not store each value. It counts how many fall into each **bucket**, a range with fixed borders. The default borders of vLLM for TTFT include 0.5, 0.75, 1.0, 2.5 and 5.0 seconds (main branch, read on 2026-12-31).

Suppose all requests take between 1.1 and 1.2 seconds. All of them land in the bucket from 1.0 to 2.5. Prometheus knows nothing about their place inside, and assumes that they are spread evenly:

```text
reported p99 = 1.0 + 0.99 x (2.5 - 1.0) = 2.49 s
true p99     = at most 1.2 s
```

The dashboard is wrong by a factor of two, and nothing is broken. Put a bucket border exactly at your target. Then the share of requests within the target is exact.

### How many samples for a p99?

With 100 samples, only one is expected above the true p99, and in 37 percent of the tests there is none at all. With 1,000 samples about 10 lie above it. That is a practical minimum, and even then the result moves visibly, as the program below shows.

## Measuring the load, not the tool

### A slow server delays its own test

A **closed loop** test sends the next request when the last answer has arrived. An **open loop** test sends by the clock, as independent users do.

Take a server that needs 0.1 s per request and freezes once for 5 seconds. We want 5 requests per second. The closed client gets stuck in the freeze, notes **one** slow answer, and sends the missing requests later. In real life about 25 users would have clicked during the freeze. This error is called **coordinated omission**: tool and server together leave out the bad samples.

This program shows it, and also checks the claims about samples and workers.

```python
import math
import random

random.seed(7)


def pct(xs, p):
    return sorted(xs)[math.ceil(p / 100 * len(xs)) - 1]


def finish(start, free):
    begin = max(start, free)
    if 30 <= begin < 35:
        begin = 35
    return begin + 0.1


def load(wait_for_answer):
    free, out = 0, []
    for i in range(300):
        planned = i * 0.2
        sent = max(planned, free) if wait_for_answer else planned
        if sent >= 60:
            break
        free = finish(sent, free)
        out.append(free - sent)
    return out


for name, waits in (("closed", True), ("open", False)):
    xs = load(waits)
    print(f"{name:<7}{len(xs)} requests, p50 {pct(xs, 50):.2f} s, "
          f"p95 {pct(xs, 95):.2f} s, p99 {pct(xs, 99):.2f} s, max {max(xs):.2f} s")

print(f"true p99: {math.exp(0.8 * 2.3263):.2f} s")
for n in (100, 1_000, 10_000):
    runs = [pct([random.lognormvariate(0, 0.8) for _ in range(n)], 99)
            for _ in range(500)]
    print(f"{n:>6} samples: 90% of runs report {pct(runs, 5):.2f} to {pct(runs, 95):.2f} s")

for w in (1, 8, 100):
    slow = sum(any(random.random() < 0.01 for _ in range(w)) for _ in range(20_000))
    print(f"{w:>4} workers: {slow / 200:.1f}% slow, formula {100 * (1 - 0.99 ** w):.1f}%")
```

Output:

```text
closed 300 requests, p50 0.10 s, p95 0.10 s, p99 0.10 s, max 5.10 s
open   300 requests, p50 0.10 s, p95 3.60 s, p99 4.80 s, max 5.10 s
true p99: 6.43 s
   100 samples: 90% of runs report 3.74 to 8.35 s
  1000 samples: 90% of runs report 5.46 to 7.32 s
 10000 samples: 90% of runs report 6.09 to 6.74 s
   1 workers: 0.9% slow, formula 1.0%
   8 workers: 7.8% slow, formula 7.7%
 100 workers: 63.1% slow, formula 63.4%
```

Same server, same freeze, same number of requests. One tool reports a p99 of 0.10 s, the other 4.80 s. The honest tool measures from the moment at which the request **should** have been sent. The load generator wrk2 was built for this reason.

A closed loop is not always wrong. It fits a batch job with a fixed number of workers, but not independent users.

### A checklist for an honest benchmark

| Point | What goes wrong without it |
|---|---|
| Warm-up | Loading and compiling are counted as serving |
| Steady state | The queue is still growing when the test ends |
| Input and output lengths | 128 tokens in and out say little about prompts of 8,000. Use lengths from real traffic, also for the spread |
| Prefix cache | Repeated prompts are partly skipped, see below |
| Several load levels | One point hides the knee of the curve. Raise the rate until the target breaks |
| One change at a time | New engine, new driver and new model: which one helped? |
| Pinned versions | Nobody can repeat the test next month |
| Clocks and heat | A cool GPU runs faster in minute 1 than in minute 30 |

> [!example] How a prefix cache flatters
> A test sends prompts of 8,000 tokens to Qwen3-8B. The first 7,500 are always the same, and the engine keeps their KV cache, the stored state of tokens that were already read. With the formulas from [[05 - Counting a Whole Model]], a full prefill needs 140 trillion operations. With the cache, 9.9 trillion remain, 14 times less. If your real prompts share nothing, the test promises a TTFT that you will never see.

### What MLPerf demands

MLPerf Inference is a public benchmark with written rules. In its Server and Interactive scenarios, requests arrive at random times, the test lasts at least 600 seconds, and 99 percent of the requests must meet the limits. The result is the highest rate at which this still works. A KV cache may not be shared between requests.

| Model | Normal limit: TTFT / TPOT | Interactive limit: TTFT / TPOT |
|---|---|---|
| Llama3.1-8B | 2,000 ms / 100 ms | 500 ms / 30 ms |
| Llama2-70b | 2,000 ms / 200 ms | 450 ms / 40 ms |
| DeepSeek-r1 | 2,000 ms / 80 ms | 1,500 ms / 15 ms |
| GPT-OSS-120B | 3,000 ms / 80 ms | 2,000 ms / 20 ms |

These are values from the rules file, read on 2026-12-31. For a p99 the same file suggests 270,336 requests as a starting point, for a margin of 0.05 percentage points. A stopping rule allows shorter tests if the system is clearly within the limit.

### Is "3x faster" true?

Ask: faster in what, TTFT, TPOT or tokens per second for the whole GPU? At which load, and within which latency limit? With which lengths, cache settings, versions and number format? How many runs? If an answer is missing, the claim is not false, but unfinished.

## Noise: is a 2 percent gain real?

Five equal runs give 1,010, 990, 1,040, 960 and 1,000 tokens per second.

- The mean is 1,000.
- The **variance** is the average squared distance from the mean, here 850. For samples, divide by 5 - 1 instead of 5.
- The **standard deviation** is its square root, 29. This is the typical distance of one run.
- The **standard error** is 29 / sqrt(5) = 13. This is the typical error of the mean.

A **confidence interval** is a range from a method that catches the true value in, say, 95 percent of all tests. For many runs it is the mean plus or minus 2 standard errors. For only five runs the factor is 2.8, so here 1,000 plus or minus 36.

A gain of 2 percent is 20 tokens per second, much less than 36. These five runs cannot show it. With this noise you would need about 33 runs per version to find such a gain in 80 percent of the attempts. To halve the error you need four times as many runs.

It is often cheaper to reduce the noise. Run A and B in **pairs**: same machine, same requests, alternating A, B, B, A. Slow drifts such as heat then hit both.

Keep two questions apart. Is the difference real? And is it large enough to matter? The second is about the **effect size**. With enough runs, 0.1 percent is real too, and still not worth a migration.

## An accuracy score of 100 questions

A model answers 80 of 100 questions correctly. The standard error of a share p with n questions is `sqrt(p x (1 - p) / n)`, here 4 points. The 95 percent interval is about twice as wide on each side:

| Questions | Score 80%, plus or minus |
|---|---|
| 100 | 7.8 points |
| 1,000 | 2.5 points |
| 10,000 | 0.8 points |

So 82 against 84 on 100 questions proves nothing. Pairs help here too: both versions answer the same questions, and only those count where they differ.

The **bootstrap** gives an interval without a formula. Draw n results at random from your n results, with repetition, and calculate the difference. Do this 2,000 times. The middle 95 percent of the differences are the interval.

```python
import random

random.seed(7)


def interval(draw, times=2_000):
    xs = sorted(draw() for _ in range(times))
    return f"{100 * xs[int(0.025 * times)]:+.1f} to {100 * xs[int(0.975 * times)]:+.1f}"


def mean(xs):
    return sum(xs) / len(xs)


def compare(both, only_a, only_b, neither):
    pairs = [(1, 1)] * both + [(1, 0)] * only_a + [(0, 1)] * only_b + [(0, 0)] * neither
    n = len(pairs)
    a, b = [p[0] for p in pairs], [p[1] for p in pairs]
    diff = [y - x for x, y in pairs]
    paired = interval(lambda: mean(random.choices(diff, k=n)))
    separate = interval(lambda: mean(random.choices(b, k=n)) - mean(random.choices(a, k=n)))
    print(f"{n} questions, A {100 * mean(a):.0f}%, B {100 * mean(b):.0f}%: "
          f"paired {paired}, separate {separate} points")


compare(79, 3, 5, 13)
compare(790, 30, 50, 130)

for k in (1, 5, 20):
    best = [max(sum(random.random() < 0.8 for _ in range(100)) for _ in range(k))
            for _ in range(2_000)]
    print(f"best of {k:>2} equal versions: {mean(best):.1f}% on average, true value 80%")
```

Output:

```text
100 questions, A 82%, B 84%: paired -3.0 to +8.0, separate -8.0 to +12.0 points
1000 questions, A 82%, B 84%: paired +0.4 to +3.8, separate -1.4 to +5.2 points
best of  1 equal versions: 79.9% on average, true value 80%
best of  5 equal versions: 84.6% on average, true value 80%
best of 20 equal versions: 87.2% on average, true value 80%
```

With 1,000 questions the paired interval lies just above zero: the gain is probably real, somewhere between 0.4 and 3.8 points. Treated as two separate tests, the same scores prove nothing. Neither do 100 questions.

> [!warning] The best of many runs
> The last three lines compare versions that are all exactly equal. The best of 20 scores 87.2 on average, although each is worth 80. Whoever tries 20 settings and reports the winner reports luck. Choose on one set of questions, then measure the winner once on a fresh set.

## Assumptions and limits

- The simulations use invented latencies. They show the effects, not your server.
- The bootstrap needs independent samples. Requests from the same burst are not independent, so repeat whole runs and resample the runs.
- The formula for scores leaves out other errors: unclear questions, a wrong answer key, or questions that were in the training data.

## Problems

1. A request needs 20 workers, each slow in 1 percent of the cases. How many requests are slow? And if each is slow in 5 percent?
2. Two regions report a p95 of 300 ms and 700 ms. The manager writes "500 ms on average". What is wrong, and what can you say about the joint p95?
3. A test has 200 requests. How many are expected above the true p99? What do you think of its p99?
4. All requests take 5.5 s. The bucket goes from 5.0 to 7.5. Which p50 does the dashboard show?
5. A client waits for each answer. The server freezes for 20 seconds, and normally it gets 10 requests per second. How many slow requests does the client note, and how many would have arrived in the freeze?
6. A model scores 70 percent on 400 questions. Give the 95 percent interval.
7. Version B is 1 percent faster in one run of each. Two runs of A differ by 3 percent. What do you say?
8. A vendor shows a TTFT of 60 ms with prompts of 8,000 tokens for Qwen3-8B on one H100. Is that possible without a cache?

> [!success]- Solutions
> 1. 1 - 0.99^20 = 18 percent. 1 - 0.95^20 = 64 percent.
> 2. Percentiles cannot be averaged. Without the histograms you only know that the joint p95 lies between 300 and 700 ms. If one region has nearly all the traffic, it lies near the value of that region.
> 3. Two. The value depends on two or three requests, so it is hardly more than an anecdote. Report p90, or collect more.
> 4. 5.0 + 0.5 x 2.5 = 6.25 s, although no request took so long.
> 5. One. About 200 would have arrived, and those near the start would have waited almost 20 seconds.
> 6. sqrt(0.7 x 0.3 / 400) = 2.3 points, times 1.96 = 4.5. So 65.5 to 74.5 percent.
> 7. The difference is smaller than the noise. Nothing is shown yet. Repeat in pairs.
> 8. No. A full prefill needs 140 trillion operations, and the card delivers at most 989.5 trillion per second at 16 bits: 141 ms at least. Either a cache helped, or the format or the hardware was another one.

## Sources

- Dean and Barroso, [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/)
- MLCommons, [MLPerf Inference rules](https://github.com/mlcommons/inference_policies/blob/master/inference_rules.adoc), read on 2026-12-31
- Prometheus, [Histograms and summaries](https://prometheus.io/docs/practices/histograms/), and [histogram_quantile](https://prometheus.io/docs/prometheus/latest/querying/functions/#histogram_quantile)
- vLLM, [default bucket borders](https://github.com/vllm-project/vllm/blob/main/vllm/v1/metrics/buckets.py), read on 2026-12-31
- Tene, [wrk2](https://github.com/giltene/wrk2), on coordinated omission
- Hoefler and Belli, [Scientific Benchmarking of Parallel Computing Systems](https://htor.inf.ethz.ch/publications/img/hoefler-scientific-benchmarking.pdf)
- Miller, [Adding Error Bars to Evals](https://arxiv.org/abs/2411.00640), for scores and paired comparisons
