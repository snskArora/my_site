#ai-infra

# Speed, Fleet and Token Cost

> [!abstract] What you will learn
> - How to get from a model, a chip and two latency targets to a number of replicas.
> - How to compare instances of AWS and Google Cloud for the same load.
> - How to turn an hourly price into a price per million tokens, and why utilisation decides it.
> - At which daily volume an own GPU is cheaper than an API.

## Summary

A replica, one running copy of the model, spends its time on two jobs. **Prefill** reads prompts and is limited by arithmetic. **Decode** writes answers and is limited by memory bandwidth. Both times together give the requests per second of one replica, and the peak traffic then gives the number of replicas.

The cost of a token is then one division: price per hour / tokens per hour. Your traffic decides the second number. A GPU at 16 percent of its capacity makes tokens six times as expensive as a full one.

> [!warning] Ceilings are not forecasts
> Data sheet values give ceilings. This note multiplies them with an **assumed efficiency**: 50 percent of the arithmetic peak and 60 percent of the bandwidth peak, as for the decode steps in [[07 - Latency, Throughput and Little's Law]]. Neither was measured. Replace them with your own benchmark before you buy anything.

## The load

| Input | Value |
|---|---|
| Model | Qwen3-8B in BF16 (2 bytes per parameter), 16.38 GB |
| Prompt and answer | 2,000 and 300 tokens |
| Traffic | 20 requests per second at the peak, 6.67 on average |
| Target for the first token (TTFT, time to first token) | 1 second |
| Target for the stream (TPOT, time per output token) | 33.3 ms, so 30 tokens per second for each user |

The **peak to average ratio** is 3. You buy for the peak, but the tokens come from the average.

## One replica

### Prefill: from arithmetic

[[05 - Counting a Whole Model]] gives the operations: 2 x 7.57 billion x 2,000 for the layers and 294,912 x 2,000 x 2,000 for attention, together 31.5 trillion. An H100 SXM does 989.5 trillion per second:

```text
at the peak:       31.5 / 989.5         = 32 ms
at 50% efficiency: 31.5 / (989.5 x 0.5) = 64 ms
```

Of the 1 second for the first token, more than 0.9 remain for network and queue.

### Decode: from bandwidth

One decode step reads the weights once for everybody. It also reads the KV cache, the saved state of each conversation. [[14 - Memory Sizing]] derives its size: 147,456 bytes per token for this model. In the middle of its answer a user has 2,000 + 150 tokens, so 0.317 GB. At 60 percent of 3.35 TB/s:

```text
weights, shared by all:  16.38 GB / 2.01 TB/s = 8.15 ms
cache, for each user:    0.317 GB / 2.01 TB/s = 0.158 ms

step time = 8.15 ms + users x 0.158 ms
```

| Users in the batch | Step | Tokens per second, all users | Each user |
|---|---|---|---|
| 1 | 8.3 ms | 120 | 120 |
| 52 | 16.4 ms | 3,180 | 61 |
| 128 | 28.3 ms | 4,517 | 35 |

At 52 users the caches cost as much reading as the weights.

### Both on one GPU

Prefill and decode take turns. Suppose the replica gets r requests per second. Prefill then takes r x 64 ms of every second, and decode must live with the rest. So the time between two tokens is longer than the step:

```text
TPOT  = step time / (1 - r x prefill time)
users = r x answer tokens x TPOT                (Little's law)
```

The second line comes from [[07 - Latency, Throughput and Little's Law]]. Together:

```text
r = (TPOT - weights time) / (TPOT x (prefill time + answer tokens x time per user))
  = (33.3 - 8.15) / (33.3 x (0.0636 + 300 x 0.000158))
  = 6.8 requests per second, with 68 users in the batch
```

The decode step alone takes only 18.9 ms. The rest of the 33.3 ms goes to prefills, which the trade-off curve in the latency note leaves out.

Now check the memory. The plan of [[14 - Memory Sizing]] (92 percent of the card, minus weights, minus 2 GB for the runtime) leaves 55.2 GB on this card. That is enough for 46 conversations of 8,000 tokens, or 162 of our 2,300 tokens. We need 68, so the TPOT target is the limit here, not the memory.

## From targets to replicas

At 6.8 the target is met only without any variation. [[08 - Queues and Pipelines]] shows why nobody should plan there. This note plans with 70 percent, which is a policy:

```text
usable rate      = 6.81 x 0.7  = 4.77 requests per second
for the peak     = 20 / 4.77   = 4.2, so 5 replicas
with one spare   = 6 replicas
```

The spare covers one broken server or one update. [[12 - Failures and How Often to Save]] shows how to calculate the number of spares for a larger fleet. If a whole availability zone (a separate data centre) may fail, five replicas must survive: 3 + 3 + 2 = 8 with three zones.

```mermaid
flowchart LR
  A["Model and prompt"] --> B["Prefill time"]
  A --> C["Decode step"]
  B --> D["Requests per second for one replica"]
  C --> D
  T["TPOT target"] --> D
  D --> E["x 0.7 reserve"]
  P["Peak traffic"] --> F["Replicas"]
  E --> F
  F --> G["+ spare, + growth during start-up"]
```

### Start-up time belongs in the plan

A new replica needs a machine, an image, the weights and a warm-up. Assume 6 minutes. The traffic grows by 1 request per second each minute:

```text
growth while waiting = 6 minutes x 1 = 6 requests per second
extra replicas       = 6 / 4.77      = 1.3, so 2
```

These two must already run when the growth begins. If the cloud has no free GPU at that moment, autoscaling adds nothing.

## Prices, in one place

> [!info] Price table, read on 2026-12-31
> USD per hour, Linux, without disks, traffic and tax. Replace the values here, the method stays. AWS "reserved" means 3 years, no upfront payment.
>
> | Machine | Accelerator | Region | On demand | Other |
> |---|---|---|---|---|
> | AWS p5.4xlarge | 1 H100 | N. Virginia | 6.88 | Reserved 2.972, Capacity Block 5.97 |
> | AWS g7e.2xlarge | 1 RTX PRO 6000 | N. Virginia | 3.363 | |
> | AWS trn2.3xlarge | 1 Trainium2 | Hyderabad, Melbourne, Sao Paulo | not listed | Capacity Block 2.235 |
> | Google g4-standard-48 | 1 RTX PRO 6000 | Iowa | 4.500 | 1 year 3.105, 3 years 1.979, spot 1.848 |
> | Google a3-highgpu-8g | 8 H100 | Iowa | 88.49 | Spot 52.70 |
>
> | API, Amazon Bedrock, N. Virginia | Input per million | Output per million |
> |---|---|---|
> | Llama 3.1 8B | 0.22 | 0.22 |
> | Qwen3 32B | 0.15 | 0.60 |
> | Nova Lite | 0.06, cached 0.015 | 0.24 |
>
> AWS spot price for p5.4xlarge: `<fill in from your account>`.

An AWS **Capacity Block** is a prepaid reservation for up to 182 days.

## The same load on three AWS chips and on Google Cloud

The program needs three numbers per chip. AWS lists 667 trillion dense 16-bit operations and 2.9 TB/s for one Trainium2. For the RTX PRO 6000, NVIDIA lists 1,597 GB/s and "1 PFLOP", which seems to include sparsity, a mode that skips zeros. The dense value of 468 trillion is therefore derived: twice the listed 32-bit (TF32) value, the ratio in NVIDIA's table of related cards.

```python
from math import ceil

WEIGHTS, ACTIVE, SQUARE, KV = 16.38e9, 7.57e9, 294_912, 147_456
PROMPT, ANSWER, PEAK, AVERAGE = 2_000, 300, 20, 20 / 3
TPOT, FULL = 1 / 30, 0.7
CALC, READ = 0.5, 0.6  # assumed shares of the peak values


def size(flops, bandwidth):
    prefill = (2 * ACTIVE * PROMPT + SQUARE * PROMPT**2) / (flops * CALC)
    weights = WEIGHTS / (bandwidth * READ)
    user = (PROMPT + ANSWER / 2) * KV / (bandwidth * READ)
    rate = (TPOT - weights) / (TPOT * (prefill + ANSWER * user))
    users = rate * ANSWER * TPOT
    return prefill, weights, user, rate, users


chips = {
    "H100 SXM": (989.5e12, 3.35e12, 6.88),
    "RTX PRO 6000": (468e12, 1.597e12, 3.36312),
    "Trainium2": (667e12, 2.9e12, 2.235),
}
print("chip          prefill  weights  per user  req/s  users  replicas  $ per million")
for name, (flops, bandwidth, price) in chips.items():
    prefill, weights, user, rate, users = size(flops, bandwidth)
    n = ceil(PEAK / (rate * FULL)) + 1
    tokens = AVERAGE * (PROMPT + ANSWER) * 3600 / 1e6
    print(f"{name:<13}{prefill * 1e3:5.0f} ms{weights * 1e3:6.1f} ms{user * 1e3:7.3f} ms"
          f"{rate:7.2f}{users:7.0f}{n:10}{n * price / tokens:15.2f}")
```

Output:

```text
chip          prefill  weights  per user  req/s  users  replicas  $ per million
H100 SXM        64 ms   8.1 ms  0.158 ms   6.81     68         6           0.75
RTX PRO 6000   134 ms  17.1 ms  0.331 ms   2.08     21        15           0.91
Trainium2       94 ms   9.4 ms  0.182 ms   4.82     48         7           0.28
```

Replicas include one spare. The last column divides the hourly bill of all replicas by the tokens of an average hour.

**AWS with GPUs.** The g7e costs half as much per hour as the p5, and still its tokens are more expensive. With less than half the bandwidth, the weights alone take 17 of the 33 ms, so only 21 users share a step.

**AWS with Trainium.** Trainium2 looks clearly cheapest, but the price is a prepaid block in other regions, and the efficiency is assumed for a chip with its own software, Neuron. Its model list has a guide for Qwen3-32B, but none was found there for the 8B model. This is a reason to run a test, not to sign.

**Google Cloud.** The same chips need the same number of replicas. The size of the machines and the ways to buy them differ.

| Choice | Machines, with a spare | USD per hour | USD per million tokens |
|---|---|---|---|
| g4-standard-48, on demand | 15 | 67.50 | 1.22 |
| a3-highgpu-8g, on demand | 2, with 16 GPUs | 176.98 | 3.21 |

Google offers the machine with one H100 only as **spot** (it can be taken away at any time) or **flex-start** (it runs for at most seven days). The smallest on-demand unit with this chip has eight GPUs, and the spare is a whole machine too. Our load is too small for it. Google's counterpart to Trainium is the TPU. The same method works for it.

### How much depends on the assumption?

| Assumed efficiency: arithmetic, bandwidth | H100, requests per second | H100 replicas with spare | RTX PRO 6000 replicas with spare |
|---|---|---|---|
| 100%, 100% (ceiling) | 14.2 | 4 | 7 |
| 50%, 60% (this note) | 6.8 | 6 | 15 |
| 35%, 45% | 4.4 | 8 | 31 |

The slower chip reacts more strongly, because it works close to the TPOT target.

## The cost of a token

### From hour to million

A full H100 replica serves 6.81 x 2,300 = 15,700 tokens per second, input and output together, or 56.4 million per hour:

```text
full:      6.88 / 56.4            = 0.12 USD per million tokens
in use:    6.67 / (6 x 6.81)      = 16% of the capacity
real:      0.12 / 0.163           = 0.75 USD per million tokens
```

The factor of six comes from the peak ratio of 3, the reserve of 30 percent and the spare. Filling the empty hours often saves more than faster software.

### Input, cached input and output

Divide the time of the full GPU:

| Token | GPU time | USD per million, full GPU |
|---|---|---|
| Input | 63.6 ms / 2,000 = 32 microseconds | 0.06 |
| Output | 18.9 ms / 68 users = 277 microseconds | 0.53 |
| Cached input | 2.3 microseconds to fetch it from host memory at 64 GB/s | far below input |

An output token costs almost nine times as much GPU time as an input token. For a **cached** token (the prompt begins like an earlier one, and its KV cache was kept) the arithmetic is gone. It is not free: the cache needs storage, and every decode step still reads it.

If 1,500 of the 2,000 prompt tokens are cached, prefill falls from 64 to 16 ms, and one replica serves 11.9 requests per second instead of 6.8. Three replicas then carry the peak instead of five.

Nova Lite shows the same order: cached input, input and output cost 1 to 4 to 16. But a price is not a cost: Llama 3.1 8B has one price for both directions.

### Three prices for the same hour

**On demand** promises nothing and costs the most: good for peaks. **Reserved** means that you pay for 1 or 3 years, used or not: good for the base load. **Spot** can be interrupted at any time: good for batch work and extra replicas. The failures note treats interruptions as one more failure rate. On Google's g4 the three cost 4.50, 1.98 (3 years) and 1.85 USD per hour.

A reservation pays off from a certain share of hours:

```text
break-even share = reserved / on demand = 2.972 / 6.88 = 43% of all hours
```

Now let the fleet follow this day of 1,325 million tokens: 4 hours at 20 requests per second, 8 hours at 8, and 12 hours at 1.33. With a spare that is 6, 3 and 2 replicas, 72 GPU hours instead of 144.

| H100 fleet on AWS | USD per day | USD per million |
|---|---|---|
| 6 replicas all day, on demand | 991 | 0.75 |
| Follows the traffic, on demand | 495 | 0.37 |
| 6 replicas all day, reserved | 428 | 0.32 |
| 2 reserved, the rest on demand | 308 | 0.23 |

The start-up reserve would add a few hours.

### Energy

An H100 may draw 700 W. Assume 1.5 times that with its share of the server and the cooling, so 1.05 kWh per hour:

```text
average token = 1,050 W / 15,700 per second = 0.067 joules, or 0.019 kWh per million
output token  = 1,050 W x 277 microseconds  = 0.29 joules
```

At an assumed 0.10 USD per kWh, energy costs 0.105 USD per hour, under 2 percent of the on-demand price.

## Renting, buying or calling an API

**Rent or API.** They cost the same at:

```text
break-even tokens per day = price of the fleet per day / API price per token
```

With Llama 3.1 8B, a model of similar size, at 0.22 USD:

| One H100 on AWS | Per day | Break-even per day | Share of the full capacity |
|---|---|---|---|
| On demand | 165 USD | 751 million tokens | 55% |
| Reserved | 71 USD | 324 million tokens | 24% |

Two replicas for safety double the volume. The share matters more, because growing traffic also needs more GPUs. With a peak three times the average and a planned load of 70 percent, a fixed fleet reaches 23 percent at best. On demand it never beats this API price, and reserved it just misses it. For our load the API costs 291 USD per day and the best fleet 308. Even the larger Qwen3 32B would cost only 276.

This is only the money. These are other models with other quality. Privacy or an own fine-tuned model can speak for the fleet, the work of running it for the API.

**Rent or buy.** With **invented placeholder values**: 30,000 USD for a GPU with its share of the server, 4 years, and 0.50 USD per hour for power, space and staff.

```text
own hour             = 30,000 / 35,040 hours + 0.50  = 1.36 USD
break-even in hours  = purchase / (rent - running cost)
against reserved     = 30,000 / (2.972 - 0.50)       = 12,136 hours, about 17 months
```

Interest, resale value, spare parts and idle time are missing. Data Centres, Capacity and Cost takes them up.

## Assumptions and limits

- The efficiency of 50 and 60 percent is the weakest input, and it differs between chips.
- All requests have average length. In reality, long prompts of others interrupt the stream.
- Prefill and decode do not overlap here. Engines that mix both in one step can do better.
- One accelerator per replica. A split model adds messages, see [[10 - Collectives and Splitting a Model]].
- The queue is not calculated. Test the TTFT target with percentiles, see [[11 - Percentiles, Benchmarks and Noise]].

## Problems

Use Qwen3-8B and the efficiency of this note.

1. A chip has 500 trillion operations per second and 2 TB/s. How long does the prefill of 1,000 tokens take, and how fast is decode for one user without cache?
2. One replica reaches 5 requests per second at its limit. The peak is 48. How many replicas do you need with 70 percent and one spare? And if one of three zones may fail?
3. An instance costs 4 USD per hour and could serve 40 million tokens per hour. It is used at 25 percent. What does a million tokens cost?
4. Answers grow from 300 to 600 tokens. What happens to the 6.8 requests per second of the H100?
5. A machine is needed 8 hours a day. The reserved price is 43 percent of the on-demand price. Which one do you choose, and what changes at 12 hours?
6. Traffic grows by 0.5 requests per second each minute, and a replica needs 10 minutes to start. How many extra H100 replicas must be ready?
7. A colleague says: "The g7e costs half of the p5, so our tokens will cost half." Answer with the numbers of this note.
8. Prompts of 30,000 tokens must get their first token within 1 second on an H100. Do more replicas help?

> [!success]- Solutions
> 1. Operations: 15.14 + 0.29 = 15.4 trillion. Divided by 250 trillion per second: 62 ms. Decode: 1.2 TB/s / 16.38 GB = 73 tokens per second.
> 2. 48 / 3.5 = 13.7, so 14, and 15 with the spare. For a zone failure, 14 must remain in two zones: 7 per zone, 21 together.
> 3. 4 / (40 x 0.25) = 0.40 USD.
> 4. The average context grows to 2,300 tokens, so each user costs 0.169 ms per step. r = (33.3 - 8.15) / (33.3 x (0.0636 + 600 x 0.000169)) = 4.6 requests per second, a third less.
> 5. 8 hours are 33 percent, less than 43: on demand. 12 hours are 50 percent: reserved.
> 6. 10 x 0.5 = 5 requests per second. 5 / 4.77 = 1.05, so 2.
> 7. The price is 49 percent, but the rate is only 31 percent (2.08 against 6.81 requests per second). At full use a token costs 60 percent more.
> 8. No. The arithmetic is 454 + 265 = 720 trillion operations, 1.45 seconds at 50 percent efficiency, even on an idle server. Replicas shorten the queue, not the prefill. A cached prefix, a shorter prompt, a faster chip or several GPUs for one prompt help.

## Sources

All read on 2026-12-31.

- AWS hardware: [EC2 P5](https://aws.amazon.com/ec2/instance-types/p5/), [EC2 G7e](https://aws.amazon.com/ec2/instance-types/g7e/), [Trainium2 architecture](https://awsdocs-neuron.readthedocs-hosted.com/en/latest/about-neuron/arch/neuron-hardware/trainium2.html), [Neuron model reference](https://awsdocs-neuron.readthedocs-hosted.com/en/latest/libraries/nxd-inference/developer_guides/model-reference.html)
- AWS prices: [EC2 price list for N. Virginia](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/us-east-1/index.csv) (300 MB, version of 2026-12-29), [Bedrock price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json), [Capacity Blocks prices](https://aws.amazon.com/ec2/capacityblocks/pricing/) and [how they work](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/capacity-blocks-how.html)
- Google Cloud: [accelerator-optimised machines](https://docs.cloud.google.com/compute/docs/accelerator-optimized-machines), [their prices](https://cloud.google.com/products/compute/pricing/accelerator-optimized), [spot prices](https://cloud.google.com/spot-vms/pricing), [flex-start](https://docs.cloud.google.com/compute/docs/instances/about-flex-start-vms)
- NVIDIA: [H100](https://www.nvidia.com/en-us/data-center/h100/), [RTX PRO 6000 Blackwell Server Edition](https://www.nvidia.com/en-us/data-center/rtx-pro-6000-blackwell-server-edition/), [RTX Blackwell PRO architecture](https://www.nvidia.com/content/dam/en-zz/Solutions/design-visualization/quadro-product-literature/NVIDIA-RTX-Blackwell-PRO-GPU-Architecture-v1.0.pdf)
