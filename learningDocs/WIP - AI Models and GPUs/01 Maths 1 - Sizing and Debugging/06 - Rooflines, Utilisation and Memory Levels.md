#ai-infra

# Rooflines, Utilisation and Memory Levels

> [!abstract] What you will learn
> - How to put any piece of work under a "roof" and see whether arithmetic or memory limits it.
> - Why decode stays far below the roof of an H100, even with many users.
> - What the 100 percent in `nvidia-smi` really measures.
> - How to decide whether to fetch a saved cache from slower memory or to calculate it again.

## Summary

A chip has two speed limits: how fast it calculates and how fast it reads memory. Which one counts depends on the work, on its **operations per byte**. The **roofline** is a picture of this: a slope where memory is the limit, then a flat top where arithmetic is.

The common GPU utilisation hides the difference. It only says that something was running. A GPU can show 100 percent while it uses 0.3 percent of its arithmetic.

Memory has several levels with very different bandwidths. The same kind of division tells whether to load old results from a slower level or to calculate them again.

## The roof

[[01 - The Machine as a Black Box]] found the border at 295 tokens per pass for an H100 SXM. [[04 - Shapes and the Price of a Matrix Product]] gave the reason: the card can do 295 operations in the time in which it reads one byte.

```text
989.5 trillion operations/s / 3.35 trillion bytes/s = 295 operations per byte
```

The work has a ratio too, called **operational intensity**: operations done for each byte read from memory.

With 10 operations per byte, memory can feed at most 33.5 trillion operations per second, 3 percent of the peak. With 1,000 it could feed 3,350 trillion, but the chip stops at 989.5. As a formula:

```text
reachable speed = the smaller of   peak arithmetic
                                   operations per byte x memory bandwidth
```

With a log scale on both axes:

```text
trillion operations per second
   990 |                                       //-------------C----------
       |                                   ////
       |                              /////
       |                          ////
       |                      ////
    50 |                  /B//
       |             /////
       |         ////
       |     ////
       | ////
   2.5 |A
       +-----------------------------------------------------------------
        1                   16                  295           2000      8192
                       operations per byte
A = decode for one user, B = decode for 53 users with 8,000 tokens each, C = prefill of 2,000 tokens
```

Under the slope, only more bandwidth or fewer bytes help. Under the flat top, only more arithmetic or fewer operations help.

## Prefill and decode under the H100 roof

The program places several passes of Qwen3-8B. It counts 2 operations per parameter and token. For decode it adds the attention work and the reading of the KV cache (the saved state of each conversation) from [[05 - Counting a Whole Model]]. For prefill it leaves attention out, which would add about 1 ms at 2,000 tokens.

```python
params, layer_ops = 8_190_735_360, 2 * 294_912
weights, cache = 2 * params, 147_456
peak, bandwidth = 989.5e12, 3.35e12


def place(name, ops, read):
    speed = min(peak, ops / read * bandwidth)
    limit = "arithmetic" if speed == peak else "bandwidth"
    ms = ops / speed * 1e3
    print(f"{name:<24}{ops / read:8.1f}{speed / 1e12:8.1f}{speed / peak:7.1%}{ms:8.2f} ms  {limit}")


print(f"{'pass':<24}{'ops/byte':>8}{'TFLOP/s':>8}{'peak':>7}{'time':>8}")
for s in (100, 295, 2_000):
    place(f"prefill {s}", 2 * params * s, weights)
for users, context in ((1, 0), (32, 0), (32, 8_000), (53, 8_000)):
    ops = users * (2 * params + layer_ops * context)
    place(f"decode {users} x {context}", ops, weights + users * context * cache)
```

Output (FLOP/s means arithmetic operations per second):

```text
pass                    ops/byte TFLOP/s   peak    time
prefill 100                100.0   335.0  33.9%    4.89 ms  bandwidth
prefill 295                295.0   988.2  99.9%    4.89 ms  bandwidth
prefill 2000              2000.0   989.5 100.0%   33.11 ms  arithmetic
decode 1 x 0                 1.0     3.4   0.3%    4.89 ms  bandwidth
decode 32 x 0               32.0   107.2  10.8%    4.89 ms  bandwidth
decode 32 x 8000            12.5    41.8   4.2%   16.16 ms  bandwidth
decode 53 x 8000            14.2    47.5   4.8%   23.55 ms  bandwidth
```

**Prefill climbs the slope quickly.** Every prompt token adds operations but no weight bytes.

**Decode does not.** Without conversations in memory, 32 users give 32 operations per byte. With 8,000 tokens each they give only 12.5, because every user also brings 1.18 GB that must be read. More users add bytes and operations together, so the ratio approaches a fixed value:

```text
one user:  21.1 billion operations / 1.18 GB of cache = 17.9 operations per byte
```

That is far from 295, and batching alone cannot change it.

> [!example] Will a GPU with more FLOP/s make this faster?
> Card X has twice the arithmetic of the H100 and the same memory. Card Y has the same arithmetic and twice the bandwidth.
>
> | Work | H100 | Card X | Card Y |
> |---|---|---|---|
> | Prefill, 2,000 tokens | 33.1 ms | 16.6 ms | 33.1 ms |
> | Decode step, 32 users with 8,000 tokens | 16.2 ms | 16.2 ms | 8.1 ms |
>
> Neither card is "twice as fast". Ask which phase is too slow.

## Measured: a real roof

The program reads 252 MB of numbers on a laptop processor. For each number it does a growing count of steps, each one multiplication and one addition. The last column repeats the work on 98 KB that fit into the processor's cache.

Save it as `roof.rs` and compile it with `rustc -O -C target-cpu=native roof.rs`. Without the second option `mul_add` can be very slow.

```rust
use std::hint::black_box;
use std::time::Instant;

const LANES: usize = 64;
const THREADS: usize = 6;

fn work<const STEPS: usize>(data: &[f32]) -> f32 {
    let mut sum = [0.0_f32; LANES];
    for block in data.as_chunks::<LANES>().0 {
        let mut v = *block;
        for _ in 0..STEPS {
            for x in &mut v {
                *x = x.mul_add(0.999, 0.001);
            }
        }
        for (s, x) in sum.iter_mut().zip(&v) {
            *s += x;
        }
    }
    sum.iter().sum()
}

fn measure<const STEPS: usize>(data: &[f32], passes: usize) -> (f64, f64) {
    let part = data.len() / THREADS;
    let run = || {
        let start = Instant::now();
        std::thread::scope(|s| {
            for piece in data.chunks_exact(part) {
                s.spawn(move || {
                    for _ in 0..passes {
                        black_box(work::<STEPS>(black_box(piece)));
                    }
                });
            }
        });
        start.elapsed().as_secs_f64()
    };
    let best = (0..25).map(|_| run()).fold(f64::MAX, f64::min);
    let numbers = (part * THREADS * passes) as f64;
    let ops = numbers * (2 * STEPS + 1) as f64;
    (ops / best / 1e9, numbers * 4.0 / best / 1e9)
}

fn line<const STEPS: usize>(large: &[f32], small: &[f32]) {
    let (ops, bytes) = measure::<STEPS>(large, 1);
    let passes = (4_000 / STEPS).max(40) * 10;
    let (cached, _) = measure::<STEPS>(small, passes);
    println!("{STEPS:>5} {:>9.2} {bytes:>9.1} {ops:>9.0} {cached:>9.0}",
        (2 * STEPS + 1) as f64 / 4.0);
}

fn main() {
    let large = vec![0.5_f32; THREADS * 10 * 1024 * 1024];
    let small = vec![0.5_f32; THREADS * 4 * 1024];
    println!("steps  ops/byte      GB/s   GFLOP/s  in cache");
    macro_rules! lines {
        ($($n:literal)*) => { $(line::<$n>(&large, &small);)* };
    }
    lines!(1 2 4 8 16 32 64 128);
}
```

Output on six cores:

```text
steps  ops/byte      GB/s   GFLOP/s  in cache
    1      0.75      25.7        19       426
    2      1.25      25.4        32       524
    4      2.25      25.7        58       440
    8      4.25      25.8       110       477
   16      8.25      25.0       206       412
   32     16.25      22.9       372       415
   64     32.25      17.9       577       441
  128     64.25       7.5       480       470
```

- **The slope:** up to 8 operations per byte, memory delivers about 25 GB/s. The extra arithmetic costs no time.
- **The flat top:** from about 32 on, the speed stays near 500 GFLOP/s (billion operations per second), and the bandwidth in use falls.
- **The corner:** 500 / 25 = 20 operations per byte. Around it the measured values are below the ideal line, because the overlap of reading and calculating is not perfect.
- **The second roof:** from the cache, the work with 0.75 operations per byte runs 22 times faster, at about 570 GB/s.

So a chip has one roof for each memory level: the same flat top, but a higher slope when the data are closer.

> [!note] How exact is this?
> Best of 25 runs per value, on a computer where other programs were running. Between six runs the slope changed by about 3 percent. The values from 32 operations per byte on, and those in the cache, moved between about 290 and 580 GFLOP/s. The shape is reliable, the height of the top only roughly.

## What utilisation hides

### The number in nvidia-smi

NVIDIA's tool `nvidia-smi` gets its values from a library called NVML (NVIDIA Management Library). The documentation defines GPU utilisation as:

> Percent of time over the past sample period during which one or more kernels was executing on the GPU.

A **kernel** is a program that runs on the GPU. The sample period is between 1/6 second and 1 second, depending on the product. One small kernel that only waits for memory counts as much as a perfect one. The value answers "was it idle?" and nothing else. The memory utilisation beside it is similar: the share of time with memory traffic, not the share of the bandwidth, and not how full the memory is.

```mermaid
flowchart TD
  A["GPU utilisation"] --> B{"High?"}
  B -- no --> C["GPU waits for work: requests, data, CPU, network"]
  B -- yes --> D{"Memory bandwidth in use near its practical peak?"}
  D -- yes --> E["Memory bound: fewer bytes, or more users per read"]
  D -- no --> F{"Arithmetic near its peak?"}
  F -- yes --> G["Arithmetic bound: fewer operations, or a faster chip"]
  F -- no --> H["Neither: small kernels, waiting between steps, slow code"]
```

### Better numbers

| Number | What it says | Where from |
|---|---|---|
| SM activity | How many of the GPU's processor groups (streaming multiprocessors) had something to do. Waiting for memory counts as active | DCGM, NVIDIA's monitoring tool for data centres |
| Memory bandwidth utilisation | Share of cycles with memory traffic. NVIDIA says about 80 percent is the practical maximum | DCGM |
| Model FLOPs utilisation (MFU) | Useful operations / peak operations | Calculate it |
| Effective bandwidth | Useful bytes / time | Calculate it |

Suppose a test with one user shows 150 tokens per second for Qwen3-8B:

```text
effective bandwidth = 150 x 16.38 GB        = 2.46 TB/s,           73% of the peak
MFU                 = 150 x 16.38 billion   = 2.46 trillion FLOP/s, 0.25% of the peak
```

The MFU is tiny, and still this is a good result: 73 percent of the memory peak is close to what is possible. To use this GPU better, put more users into a pass.

> [!tip] MFU counts useful work only
> It counts the operations that the model needs, not extra ones that the software adds. In training, arithmetic should be the limit: the PaLM paper reported 46.2 percent. In decode a low MFU is no fault.

### The longer time, or the sum?

```text
overlap:     time = max(reading, calculating, sending)
no overlap:  time = reading + calculating + sending
```

At 295 tokens per pass, reading and calculating need 4.89 ms each. With perfect overlap the pass takes 4.89 ms, without any it takes 9.78 ms. Calculate both. The truth lies between them, and if a measurement is above the sum, something that you did not count takes time.

## Memory levels

Time to read 1 GB at peak, with the values from [[02 - Units, Estimates and Growth]]:

| Level | Bandwidth | Time for 1 GB |
|---|---|---|
| High-bandwidth memory (HBM) of the H100 | 3,350 GB/s | 0.3 ms |
| Another GPU in the server, over NVLink | 450 GB/s | 2.2 ms |
| Host memory, over PCIe Gen5 | 64 GB/s | 16 ms |
| Another server, 100 Gb/s network | 12.5 GB/s | 80 ms |
| Local disk, assumed speed | 7 GB/s | 143 ms |

Even closer are the caches and registers in the chip: faster, but too small for whole models.

### A small miss rate costs a lot

A **hit** finds the data in the fast level. The average time is a weighted sum:

```text
average time = hit rate x fast time + miss rate x slow time
99% HBM, 1% host:  0.99 x 0.299 + 0.01 x 15.6 = 0.45 ms per GB = 2,200 GB/s
95% HBM, 5% host:                                1.06 ms per GB =   940 GB/s
```

One percent of misses takes away a third of the bandwidth. If all weights of the 8B model came over PCIe for each pass, one user would get at most 64 / 16.38 = 3.9 tokens per second instead of 204.

## Worked example: fetch the cache or calculate it again?

A user returns to a conversation of 8,000 tokens. Its KV cache of 1.18 GB is no longer in GPU memory.

**Calculate:** prefill of 8,000 tokens needs 121 + 18.9 = 140 trillion operations. At peak that is 141 ms, at half of the peak 283 ms.

**Fetch:**

| From | Time | Against 141 ms |
|---|---|---|
| Host memory, 64 GB/s | 18 ms | 8 times faster |
| 100 Gb/s network | 94 ms | Faster |
| Disk, 7 GB/s | 169 ms | Slower than a perfect prefill, faster than a realistic one |
| 25 Gb/s network | 377 ms | Slower |

The break-even is a bandwidth, and the length of the text almost cancels out:

```text
break-even bandwidth = cache bytes per token / operations per token x arithmetic speed
                     = 147,456 / 15.1 billion x 989.5 trillion = 9.6 GB/s
```

With the attention part included, it is 8.3 GB/s at 8,000 tokens. At half of the peak speed both values halve. Above it, fetch. For Qwen3-32B the break-even is only 4.1 GB/s at peak: its cache per token is less than twice as large, but calculating a token costs four times as much. **The larger the model, the more it pays to keep the cache.**

Fetching also leaves the arithmetic free for other requests. Against it speaks that the cache must be written first, which is wasted if the user never returns.

## Assumptions and limits

- The roofline gives a ceiling. It knows nothing about small kernels, waiting for the CPU or a poor order of access. For a forecast, use measured peaks.
- Start-up delays are ignored. For many small pieces they matter more than bandwidth, see [[09 - Parallel Work and the Cost of a Message]].

## Problems

1. A card has 400 trillion operations per second and 2 TB/s. Where is the corner of its roof?
2. How many operations per second can that card reach at most for work with 50 operations per byte? Which percentage of the peak is that?
3. The weights change from BF16 to a format with 1 byte, and the arithmetic stays at 16 bits. What happens to the operations per byte of decode for one user, and to its speed?
4. `nvidia-smi` shows 98 percent. A colleague wants to buy a second GPU because "this one is full". What do you check first?
5. One user gets 90 tokens per second from a model with 18 GB of weights on an H100. How large is the effective bandwidth, and is it good?
6. A prefill has 6 ms of reading and 9 ms of calculating. You measure 21 ms. What do you conclude?
7. 98 percent of the bytes come from HBM and 2 percent from host memory over PCIe. What is the effective bandwidth?
8. A cache of 3 GB can be calculated again in 400 ms. The storage delivers 5 GB/s. Fetch or calculate? And if the GPU is idle at that moment?

> [!success]- Solutions
> 1. 400 / 2 = 200 operations per byte.
> 2. 50 x 2 trillion = 100 trillion, 25 percent of the peak.
> 3. Half the bytes and the same operations: 2 instead of 1. The ceiling doubles from 204 to about 409 tokens per second.
> 4. How many requests run together, the memory bandwidth in use and the MFU. 98 percent only means that a kernel was running nearly all the time.
> 5. 90 x 18 = 1,620 GB/s, 48 percent of the peak. There is a gap to about 80 percent. Time between steps is one possible reason.
> 6. Even without overlap it should take 15 ms. 6 ms or more belong to something that is not in the model: waiting for the CPU, a queue, copying, or a kernel far below its peak.
> 7. 0.98 x 0.2985 + 0.02 x 15.6 = 0.605 ms per GB, about 1,650 GB/s. Half of the bandwidth is gone.
> 8. Fetching takes 600 ms, so calculating is faster. If the GPU is idle, even more so. On a busy GPU, fetching can still be right: this user waits 200 ms longer, but others get the arithmetic.

## Sources

- Williams, Waterman and Patterson, [Roofline: An Insightful Visual Performance Model](https://www2.eecs.berkeley.edu/Pubs/TechRpts/2008/EECS-2008-134.pdf)
- [How To Scale Your Model: All About Rooflines](https://jax-ml.github.io/scaling-book/roofline)
- NVIDIA, [NVML: nvmlUtilization_t](https://docs.nvidia.com/deploy/nvml-api/api/structnvmlUtilization__t.html) and [nvidia-smi documentation](https://docs.nvidia.com/deploy/nvidia-smi/index.html), for the definition of utilisation
- NVIDIA, [DCGM feature overview](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/feature-overview.html), for the profiling metrics
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
- Chowdhery and others, [PaLM: Scaling Language Modeling with Pathways](https://arxiv.org/abs/2204.02311), for model FLOPs utilisation
- Own measurement on a laptop processor with six cores, 2026-12-31
