#ai-infra

# Collectives and Splitting a Model

> [!abstract] What you will learn
> - The six ways in which a group of GPUs exchanges data, as small pictures.
> - Why a ring is best for large messages and a tree for small ones, and where the border lies.
> - What each kind of split sends, how often, and why that decides which network it needs.
> - How to estimate whether a model can be split over two servers with ordinary Ethernet.

## Summary

When many GPUs work on one model, they talk in groups. A **collective** is an operation in which every member of a group takes part, such as "add up all our numbers and give everybody the sum". Their cost follows from the message formula in [[09 - Parallel Work and the Cost of a Message]].

There are three basic ways to split a model. A **tensor split** cuts every layer into pieces and talks in every layer. A **pipeline split** gives each group whole layers and talks only at the borders. A **data split** gives everybody the whole model and talks once per training step. The first needs the fastest links, the second is content with slow ones, the third sends the most bytes at once.

## The collectives as pictures

Four workers A, B, C and D. Each line shows what they hold before and after.

```text
broadcast        A: x    B: -    C: -    D: -     ->   everybody: x
reduce           A: a    B: b    C: c    D: d     ->   A: a+b+c+d
all-gather       A: a    B: b    C: c    D: d     ->   everybody: a b c d
all-reduce       A: a    B: b    C: c    D: d     ->   everybody: a+b+c+d

reduce-scatter   A: a1 a2 a3 a4                   ->   A: a1+b1+c1+d1
                 B: b1 b2 b3 b4                        B: a2+b2+c2+d2
                 C: c1 c2 c3 c4                        C: a3+b3+c3+d3
                 D: d1 d2 d3 d4                        D: a4+b4+c4+d4

all-to-all       A: a1 a2 a3 a4                   ->   A: a1 b1 c1 d1
                 B: b1 b2 b3 b4                        B: a2 b2 c2 d2
                 C: c1 c2 c3 c4                        C: a3 b3 c3 d3
                 D: d1 d2 d3 d4                        D: a4 b4 c4 d4
```

"Reduce" means to combine, nearly always to add. An all-reduce is a reduce-scatter followed by an all-gather.

| Collective | Bytes each of p workers sends, n = full size | Typical use |
|---|---|---|
| Broadcast | about n, passed on in a chain | Load weights to all |
| All-gather | n x (p - 1) / p | Put divided results together |
| Reduce-scatter | n x (p - 1) / p | Add up gradients, each keeps a part |
| All-reduce | 2 x n x (p - 1) / p | Add up gradients or parts of a layer |
| All-to-all | n x (p - 1) / p, a different part to each | Send tokens to experts on other GPUs |

**Gradients** are the corrections for the weights that training calculates in each step. For many workers an all-reduce sends almost 2n per worker, **no matter how many workers there are**.

## Ring against tree

A **ring** cuts the data into p blocks. Each worker sends only to its right neighbour. In p - 1 steps the blocks collect the sum, in p - 1 more the finished blocks travel around.

```mermaid
flowchart LR
  A["Worker A"] -->|"block"| B["Worker B"]
  B -->|"block"| C["Worker C"]
  C -->|"block"| D["Worker D"]
  D -->|"block"| A
```

A **tree** combines the data in pairs up to one worker, and sends the result down again. That takes 2 x log2(p) rounds, but each round carries the full size.

```text
ring = 2 x (p - 1) x delay   +  2 x (p - 1) / p x n / bandwidth
tree = 2 x log2(p) x delay   +  2 x log2(p) x n / bandwidth
```

With a delay of 20 microseconds (us, an assumed value) and 50 GB/s:

| Workers | Size | Ring | Tree | Better |
|---|---|---|---|---|
| 8 | 10 KB | 0.28 ms | 0.12 ms | Tree |
| 8 | 1 GB | 35 ms | 120 ms | Ring |
| 1,024 | 10 KB | 41 ms | 0.40 ms | Tree, 100 times |
| 1,024 | 1 GB | 81 ms | 400 ms | Ring, 5 times |

Many workers with little data need the tree, much data needs the ring. Set both formulas equal to find the border:

```text
border = delay x bandwidth x (2(p - 1) - 2 log2 p) / (2 log2 p - 2(p - 1) / p)
```

For 8 workers this gives 1.9 MB, for 64 it gives 11 MB, and for 1,024 it gives 113 MB. The border moves up with the number of workers.

Other methods exist, and libraries choose between them. For tiny data, all workers can exchange in pairs, which needs log2(p) rounds and not twice as many. We use this one below:

```text
pairwise = log2(p) x (delay + n / bandwidth)
```

## A ring in Python

The program runs a ring all-reduce with four workers, then calculates the border.

```python
from math import log2


def ring_all_reduce(data):
    p, sent = len(data), 0
    for phase in ("add", "copy"):
        for step in range(p - 1):
            shift = step if phase == "add" else step - 1
            moves = [(w, (w - shift) % p) for w in range(p)]
            blocks = [data[w][b] for w, b in moves]
            for (w, b), value in zip(moves, blocks):
                right = data[(w + 1) % p]
                right[b] = right[b] + value if phase == "add" else value
            sent += 1
        print(f"after {phase:>4}: {data}")
    return sent


def ring(p, n, delay, bw):
    return 2 * (p - 1) * delay + 2 * (p - 1) / p * n / bw


def tree(p, n, delay, bw):
    return 2 * log2(p) * (delay + n / bw)


def crossover(p, delay, bw):
    steps, rounds = 2 * (p - 1), 2 * log2(p)
    return delay * bw * (steps - rounds) / (rounds - steps / p)


workers = [[1, 2, 3, 4], [10, 20, 30, 40], [100, 200, 300, 400], [1000, 2000, 3000, 4000]]
print("blocks sent per worker:", ring_all_reduce(workers))

delay, bw = 20e-6, 50e9
for p in (8, 64, 1024):
    line = [f"{p:>5} workers, equal at {crossover(p, delay, bw) / 1e6:6.1f} MB"]
    for n in (10_240, 1e9):
        line.append(f"{n:.0e} bytes: ring {ring(p, n, delay, bw) * 1e3:6.2f} ms, tree {tree(p, n, delay, bw) * 1e3:6.2f} ms")
    print(" | ".join(line))
```

Output:

```text
after  add: [[1, 2222, 3303, 4004], [11, 20, 3333, 4044], [111, 220, 300, 4444], [1111, 2220, 3300, 4000]]
after copy: [[1111, 2222, 3333, 4444], [1111, 2222, 3333, 4444], [1111, 2222, 3333, 4444], [1111, 2222, 3333, 4444]]
blocks sent per worker: 6
    8 workers, equal at    1.9 MB | 1e+04 bytes: ring   0.28 ms, tree   0.12 ms | 1e+09 bytes: ring  35.28 ms, tree 120.12 ms
   64 workers, equal at   11.4 MB | 1e+04 bytes: ring   2.52 ms, tree   0.24 ms | 1e+09 bytes: ring  41.90 ms, tree 240.24 ms
 1024 workers, equal at  112.5 MB | 1e+04 bytes: ring  40.92 ms, tree   0.40 ms | 1e+09 bytes: ring  80.88 ms, tree 400.40 ms
```

After the first three steps each worker owns one finished block (4444, 1111, 2222 and 3333). After three more everybody has everything. Each worker has sent 6 blocks of n / 4, which is 1.5 n, exactly 2 x 3 / 4 x n.

## The network in the middle

The formulas assume that each worker always has its full bandwidth. Cut the network into two halves and add up all links across the cut: that is the **bisection bandwidth**. If it is smaller than what one half could send, the network is **oversubscribed**. [[42 - Datacenter Networks]] explains such networks.

- In a **ring**, only one flow crosses the cut in each direction. A narrow middle hardly hurts.
- In an **all-to-all**, half of everything crosses. Each worker sends n / 2 to the other half. With a full middle this fits. With 7:1 oversubscription the crossing part runs at a seventh of the speed, and the operation takes about 7 x 1/2 = 3.5 times as long.

The ratio is a real one. The network for Llama 3 had full bandwidth inside groups of 3,072 GPUs and 1:7 above them.

Many senders can also hit one receiver at once (incast). [[43 - Datacenter Transports]] describes the answers.

## What each split sends

| Split | Who has what | What is sent | How often |
|---|---|---|---|
| Tensor | Each GPU has a slice of every layer | 2 all-reduces of tokens x d numbers | In every layer |
| Pipeline | Each group has some whole layers | tokens x d numbers, to one neighbour | Once per border |
| Data, training | Each has the whole model and own examples | An all-reduce of all gradients | Once per step |
| Data, inference | Independent copies | Nothing | Never |
| Experts | Each has some experts | All-to-all of tokens, there and back | In every layer with experts |

Here d is the width of the model, the number of values that describe one token. The tensor and pipeline rows count one forward pass. Training sends as much again on the way back.

> [!note] Surface against volume
> The work inside a piece grows faster than what crosses its border. The arithmetic of a layer grows with d x d, the data that leaves it only with d. Large models are therefore **easier** to split than small ones. More pieces make it harder.

## Worked example: Qwen3-32B on 8 GPUs

The model has 65.52 GB of weights, 64 layers and d = 5,120. The GPUs are H100 SXM with 3.35 TB/s of memory bandwidth and 989.5 trillion FLOP/s (operations per second). We compare one server with 8 GPUs and two servers with 4 GPUs each. Delays are assumed, bandwidths are nominal:

| Link | Delay | Bandwidth per GPU |
|---|---|---|
| NVLink, inside a server | 2 us | 450 GB/s |
| Cluster network, one 400 Gb/s adapter per GPU | 20 us | 50 GB/s |
| Ordinary Ethernet, 100 Gb/s shared by 4 GPUs | 50 us | 3.1 GB/s |

AWS gives P5 servers up to 3,200 Gb/s for 8 GPUs, so 400 Gb/s each. Google's A3 Mega has up to 1,800 Gb/s per server, so at most 225 Gb/s each.

### One user, decode (writing the answer)

Each token needs one pass through the weights, and 2 x 64 = 128 all-reduces of 5,120 x 2 bytes = 10 KB. That is far below the border, so we count pairwise rounds: 3 for 8 GPUs, one of them between the servers.

```text
read weights:  65.52 GB / 8 / 3.35 TB/s                 = 2.4 ms
talk, one server:            128 x 3 rounds x 2.02 us   = 0.8 ms
talk, two, cluster network:  128 x (2 x 2.02 + 20.2) us = 3.1 ms
talk, two, Ethernet:         128 x (2 x 2.02 + 53.3) us = 7.3 ms
```

| Setup | Time per token | Ceiling, tokens per second |
|---|---|---|
| 1 GPU | 19.6 ms | 51 |
| 8 GPUs, one server, tensor split | 3.2 ms | 310 |
| 2 x 4, tensor split, cluster network | 5.5 ms | 180 |
| 2 x 4, tensor split, Ethernet | 9.8 ms | 102 |
| 2 x 4, tensor inside, pipeline between, Ethernet | 5.5 ms | 182 |

In the last line each server has half of the layers, and only two tiny messages per token cross the Ethernet. The price: for one user the two servers work one after the other, so reading takes 4.9 ms and not 2.4.

The slow link is slow here because of its **delay**. More Gb/s with the same delay would change almost nothing.

### Prefill (reading the prompt) of 8,000 tokens

Now each all-reduce has 8,000 x 10 KB = 82 MB, and bandwidth decides. The arithmetic is 579 trillion operations, so 73 ms on 8 GPUs at peak speed. For two servers we assume a good library: it first adds up inside each server, and each GPU then exchanges only its quarter, 20 MB, with a partner.

| Setup | Calculate | Talk | Total |
|---|---|---|---|
| 8 GPUs, one server, tensor split | 73 ms | 44 ms | 117 ms |
| 2 x 4, tensor split, cluster network | 73 ms | 91 ms | 165 ms |
| 2 x 4, tensor split, Ethernet | 73 ms | 882 ms | 955 ms |
| 2 x 4, tensor inside, pipeline between, Ethernet | 146 ms | 43 ms | 189 ms |

So the answer is: **yes, this model can be split over two servers with ordinary Ethernet, but between layers and not through them.**

### Training with two copies

Now two servers with 8 GPUs each hold one copy of the model per server. In each step they add up gradients of 65.52 GB. Each GPU exchanges its eighth, 8.19 GB, with its partner in the other server. Assume 32,768 tokens per server and step and 40 percent of peak arithmetic. [[16 - A First Estimate for Training]] explains the operations.

```text
calculate:         6 x 32.76 billion x 32,768 / (8 x 989.5 trillion x 0.4) = 2.0 s
cluster network:   8.19 GB / 50 GB/s                                       = 0.16 s
100 Gb/s, shared:  65.52 GB / 12.5 GB/s                                    = 5.2 s
```

On the cluster network the exchange adds 8 percent, or almost nothing if it overlaps. On ordinary Ethernet the GPUs would wait most of the time.

## When a split across servers makes sense

If the model fits into one server, keep it there and add copies for more users. If not, split by tensor inside each server and by pipeline between them.

## Assumptions and limits

- All times are optimistic. They use peak arithmetic for prefill, full memory bandwidth and links without other traffic.
- Not counted: adding the numbers during a reduce, the KV cache (the stored state of the conversation) and the exchange after the output table.
- The decode result depends strongly on the assumed delays. Measure them.

## Problems

1. Eight GPUs each hold 4 GB of gradients. How many GB does each one send in a ring all-reduce? And with 64 GPUs?
2. Which collective is it? "Each GPU has calculated a quarter of the result, and all need the whole."
3. A ring has 256 workers, a delay of 10 us and 25 GB/s. How long does an all-reduce of 1 KB take, and how long does the tree need?
4. Where is the border between ring and tree for 16 workers, 5 us and 100 GB/s?
5. A model has 80 layers and d = 8,192 at 16 bits. How many bytes per token does one all-reduce carry, and how many all-reduces does a tensor split need?
6. The delay between two servers is 30 us. How long does the model in problem 5 wait per token for this link alone with a tensor split? Which ceiling does that set?
7. An all-to-all runs in a network with 3:1 oversubscription in the middle. By which factor does it become slower?
8. A team replaces 100 Gb/s by 400 Gb/s between two servers. One user's decode speed hardly changes. Why? What would have helped?

> [!success]- Solutions
> 1. 2 x 4 x 7 / 8 = 7 GB. With 64 GPUs 2 x 4 x 63 / 64 = 7.9 GB. Only 13 percent more.
> 2. An all-gather.
> 3. Ring: 2 x 255 x 10 us = 5.1 ms. Tree: 2 x 8 x 10 us = 0.16 ms. The bytes hardly matter in either.
> 4. 5 us x 100 GB/s = 0.5 MB. The factor is (30 - 8) / (8 - 1.875) = 3.59. The border is at 1.8 MB.
> 5. 8,192 x 2 = 16 KB, and 2 x 80 = 160 all-reduces.
> 6. With one round between the servers per all-reduce: 160 x 30 us = 4.8 ms. That alone limits one user to 208 tokens per second, even with infinitely fast GPUs.
> 7. Half of the data crosses the middle at a third of the speed: 3 x 1/2 = 1.5 times.
> 8. The messages are about 10 KB, so they pay for the delay and not for the bandwidth. A pipeline split between the servers, or keeping the model in one server, would have helped.

## Sources

- Thakur, Rabenseifner, Gropp, [Optimization of Collective Communication Operations in MPICH](https://www.cs.umd.edu/class/fall2019/cmsc714/readings/Thakur-MPICH.pdf), for the cost formulas
- Narayanan and others, [Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM](https://arxiv.org/abs/2104.04473), for tensor, pipeline and data split together
- Llama Team, [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783), section 3.3, for the network and its 1:7 ratio
- How To Scale Your Model: [Sharded Matrices](https://jax-ml.github.io/scaling-book/sharding) and [How to Think About GPUs](https://jax-ml.github.io/scaling-book/gpus)
- AWS, [Amazon EC2 P5 instances](https://aws.amazon.com/ec2/instance-types/p5/)
- Google Cloud, [GPU network bandwidth](https://docs.cloud.google.com/compute/docs/gpus/gpu-network-bandwidth), read on 2026-12-31
- Qwen, [Qwen3-32B](https://huggingface.co/Qwen/Qwen3-32B), for the config
