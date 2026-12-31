#ai-infra

# Parallel Work and the Cost of a Message

> [!abstract] What you will learn
> - Why ten GPUs are rarely ten times faster, and how a tiny serial part decides the result.
> - The difference between strong and weak scaling, and how to read a scaling chart honestly.
> - What it costs to send a message, and the size at which bandwidth begins to matter.
> - How to decide between a faster link, a shorter one and fewer messages.

## Summary

Work that is divided over many workers has three enemies: a part that cannot be divided, workers that wait for the slowest one, and messages between them.

The first enemy has a law. If 1 percent of the work must be done one step after another, no number of workers makes the job more than 100 times faster. That is Amdahl's law. It holds for a job of fixed size. If the job grows with the machine, Gustafson's law gives a friendlier picture.

The third enemy has a formula with two numbers: `time = delay + size / bandwidth`. Small messages pay for the delay, large ones for the bandwidth. Find out which of the two you pay for before you buy a faster link.

## Speed-up and efficiency

```text
speed-up   = time with 1 worker / time with N workers
efficiency = speed-up / N
```

A job takes 800 minutes on one GPU and 140 on 8. The speed-up is 800 / 140 = 5.7, the efficiency 71 percent. You pay for 8 GPUs and get the work of 5.7.

## Amdahl's law: the job stays the same

Take a job of 100 minutes. 99 minutes can be divided, 1 minute cannot (reading a config, writing a result, a step on one machine).

```text
  8 workers:  1 + 99 / 8   = 13.4 minutes   ->  7.5 times faster
 64 workers:  1 + 99 / 64  =  2.5 minutes   -> 39 times faster
512 workers:  1 + 99 / 512 =  1.2 minutes   -> 84 times faster
```

The divisible part melts away, and the one minute stays. With s as the serial share:

```text
speed-up = 1 / (s + (1 - s) / N)          limit for very many workers: 1 / s
```

| Workers | s = 0.1% | s = 1% | s = 5% |
|---|---|---|---|
| 8 | 7.9 | 7.5 | 5.9 |
| 64 | 60 | 39 | 15 |
| 512 | 339 | 84 | 19 |
| 4,096 | 804 | 98 | 20 |
| Limit | 1,000 | 100 | 20 |

With s = 5 percent, going from 512 to 4,096 workers costs eight times the money and brings 3 percent.

A few GPUs hide the problem. With 8 workers, a serial share of 1 percent costs 6.5 percent efficiency. With 512 workers it wastes 84 percent.

## Gustafson's law: the job grows with the machine

Gustafson objected in 1988 that people do not buy a machine 1,000 times larger to solve the same small problem. They solve a larger one in the same time. The serial part often stays as it is.

Suppose the large machine works 1 minute on the serial part and 99 minutes on the divisible part, with 512 workers. One worker alone would need 1 + 99 x 512 = 50,689 minutes. The speed-up is 507, an efficiency of 99 percent.

```text
scaled speed-up = s + (1 - s) x N         s = serial share, measured on the large machine
```

Both laws are right, but the `s` in them is measured in different places.

| | Strong scaling | Weak scaling |
|---|---|---|
| What is fixed | The whole job | The work per worker |
| Law | Amdahl | Gustafson |
| Question | How much sooner is it finished? | How much more can I do in the same time? |
| AI example | One request divided over 8 GPUs. One training step with a fixed batch | Each new GPU brings its own part of the batch |
| Usual result | Efficiency falls soon | Efficiency falls slowly |

## Is 70 percent at 512 GPUs good or bad?

It depends on which kind of scaling was measured.

**Strong scaling:** 70 percent is a very good result. Turn Amdahl's law around to see what it means. The speed-up is 358, and

```text
s = (N / speed-up - 1) / (N - 1) = (512 / 358.4 - 1) / 511 = 0.084%
```

Everything that does not scale adds up to less than one part in a thousand. With 1,024 GPUs the efficiency would still fall to 54 percent.

**Weak scaling:** each GPU has the same work as before, so 70 percent means that 30 percent of each step is spent on waiting and messages. The money of 154 GPUs is lost.

Before you believe a scaling chart, ask four questions:

1. Was the job fixed, or did it grow?
2. What is the starting point? "90 percent efficiency" from 256 to 512 GPUs says nothing about the way from 1 to 256.
3. Are the axes logarithmic? They hide large losses, as [[02 - Units, Estimates and Growth]] shows.
4. Does it count useful work, or only busy GPUs?

## The slowest worker sets the pace

Many jobs work in steps, and at the end of each step everybody waits for everybody. If one of 512 GPUs is 10 percent slower, for example because it is too hot, all 512 become 10 percent slower.

Rare events also stop being rare. Suppose each worker has a small hiccup in 1 of 1,000 steps, independently of the others:

| Workers | Steps with at least one hiccup |
|---|---|
| 8 | 0.8% |
| 512 | 40% |
| 4,096 | 98% |

The calculation is `1 - 0.999^N`. The effect returns in [[11 - Percentiles, Benchmarks and Noise]].

## What one message costs

A message needs time even if it is empty: software prepares it, the network card reads it, switches forward it, the receiver wakes up. This is the **start-up delay**. After that the bytes flow at the bandwidth of the link.

```text
time = delay + size / bandwidth
```

The point where both parts are equal is the **break-even size**:

```text
break-even size = delay x bandwidth
```

The bandwidths below are nominal. **The delays are assumed round values, not measured ones.** Measure your own.

| Link | Delay (assumed) | Bandwidth | 10 KB | 1 MB | 1 GB | Break-even |
|---|---|---|---|---|---|---|
| Inside a server, NVLink | 2 us | 450 GB/s | 2.0 us | 4.2 us | 2.2 ms | 0.9 MB |
| Cluster network, 400 Gb/s | 20 us | 50 GB/s | 20.2 us | 40 us | 20 ms | 1.0 MB |
| Ordinary network, 100 Gb/s | 50 us | 12.5 GB/s | 51 us | 130 us | 80 ms | 0.6 MB |

"us" means microseconds, millionths of a second. NVLink is NVIDIA's direct connection between GPUs.

For 10 KB the bandwidth does not matter at all. A link with 10 times the bandwidth and the same delay would save about 1 percent.

```mermaid
flowchart TD
  A["Messages are slow"] --> B{"Size compared with delay x bandwidth"}
  B -->|"much smaller"| C["You pay for delay"]
  B -->|"much larger"| D["You pay for bandwidth"]
  C --> E["Shorter path, fewer and larger messages"]
  D --> F["Faster link, fewer bytes, smaller number format"]
```

### Many small messages or one large one

One GB over the cluster network, sent one message after another:

| Divided into | Time |
|---|---|
| 1 message | 20 ms |
| 1,000 messages of 1 MB | 40 ms |
| 100,000 messages of 10 KB | 2,020 ms |

The last version is 100 times slower, because it pays the delay 100,000 times. Pack small messages together, or do not wait for the answer before sending the next one. With the second method the delays overlap, as with a TCP window.

### A faster link or a shorter one?

For the cluster network, change one property at a time:

| Message | Today | Half the delay | Twice the bandwidth |
|---|---|---|---|
| 10 KB | 20.2 us | 10.2 us | 20.1 us |
| 1 MB | 40 us | 30 us | 30 us |
| 100 MB | 2,020 us | 2,010 us | 1,020 us |

So the question "faster or shorter?" is answered by the size of the message, not by the data sheet. AI systems have both extremes: training exchanges gigabytes per step, and a model split for one user about 10 KB at a time, very often. [[10 - Collectives and Splitting a Model]] calculates both.

## Worked example: calculating against talking

One training step needs 800 ms of arithmetic on one GPU. With N GPUs the arithmetic is divided, and in each step every GPU exchanges 2 GB at 50 GB/s, which takes 40 ms. The delay is negligible here.

If the GPUs first calculate and then talk, the times add up (**sum rule**). If talking happens in the background while the next part is calculated, only the longer of the two counts (**maximum rule**).

| GPUs | Calculate | One after the other | Speed-up | Overlapped | Speed-up |
|---|---|---|---|---|---|
| 8 | 100 ms | 140 ms | 5.7 | 100 ms | 8.0 |
| 32 | 25 ms | 65 ms | 12.3 | 40 ms | 20 |
| 64 | 12.5 ms | 52.5 ms | 15.2 | 40 ms | 20 |
| 256 | 3.1 ms | 43.1 ms | 18.6 | 40 ms | 20 |

Overlap makes communication free as long as it is shorter than the arithmetic, here up to 20 GPUs. After that nothing helps except sending less, a faster link or more arithmetic per step. And the 40 ms behave exactly like Amdahl's serial part, although nobody programmed anything serial: 40 / 800 = 5 percent, so the limit is 20.

The number to watch is the **ratio of calculating to talking**. With 100 ms against 40 ms it is 2.5 and healthy. Below 1 they mostly wait. A larger batch raises it: more arithmetic against the same exchange.

## Measuring delay and bandwidth

The program sends messages of growing size to a second thread over TCP on the same machine (loopback), gets them back, and takes half of the time. From the medians it fits the two numbers of the formula. Compile it with `rustc -O msg.rs`.

```rust
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::Instant;

const SIZES: [usize; 7] = [64, 1024, 16384, 65536, 262144, 1048576, 16777216];

fn rounds(size: usize) -> usize {
    (400_000_000 / (size + 40_000)).clamp(30, 5_000)
}

fn main() -> std::io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let echo = thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        s.set_nodelay(true).unwrap();
        for size in SIZES {
            let mut buf = vec![0u8; size];
            for _ in 0..rounds(size) {
                s.read_exact(&mut buf).unwrap();
                s.write_all(&buf).unwrap();
            }
        }
    });

    let mut s = TcpStream::connect(address)?;
    s.set_nodelay(true)?;
    let mut points = Vec::new();
    for size in SIZES {
        let mut buf = vec![1u8; size];
        let mut times = Vec::new();
        for _ in 0..rounds(size) {
            let start = Instant::now();
            s.write_all(&buf)?;
            s.read_exact(&mut buf)?;
            times.push(start.elapsed().as_secs_f64() / 2.0);
        }
        times.sort_by(f64::total_cmp);
        points.push((size as f64, times[times.len() / 2]));
    }
    echo.join().unwrap();

    // Least squares, weighted so that relative errors count.
    let (mut w, mut wx, mut wy, mut wxx, mut wxy) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for (x, y) in &points {
        let k = 1.0 / (y * y);
        w += k;
        wx += k * x;
        wy += k * y;
        wxx += k * x * x;
        wxy += k * x * y;
    }
    let cost = (w * wxy - wx * wy) / (w * wxx - wx * wx);
    let delay = (wy - cost * wx) / w;

    println!("delay {:.1} us, bandwidth {:.2} GB/s, break-even size {:.0} bytes",
        delay * 1e6, 1e-9 / cost, delay / cost);
    println!("{:>10} {:>12} {:>12} {:>8}", "bytes", "measured us", "formula us", "error");
    for (x, y) in &points {
        let f = delay + x * cost;
        println!("{:>10} {:>12.1} {:>12.1} {:>7.0}%",
            x, y * 1e6, f * 1e6, 100.0 * (f / y - 1.0));
    }
    Ok(())
}
```

Output on a laptop processor with six cores:

```text
delay 7.7 us, bandwidth 6.36 GB/s, break-even size 49258 bytes
     bytes  measured us   formula us    error
        64          7.5          7.8       4%
      1024          8.2          7.9      -3%
     16384         10.1         10.3       2%
     65536         19.1         18.1      -5%
    262144         55.0         49.0     -11%
   1048576        140.4        172.7      23%
  16777216       3334.7       2646.7     -21%
```

> [!warning] This is not a network
> Loopback copies bytes in memory. No cable, switch or network card takes part. It shows the **method**. Run it between two real machines to learn something about your network.

What the result teaches:

- Up to about 16 KB you pay mostly for the delay.
- The formula with only two numbers follows sizes from 64 bytes to 16 MB, a range of 260,000, with errors of at most 23 percent.
- The errors have a pattern. Around 1 MB the machine is faster than the formula, and at 16 MB slower. A likely reason is that very large messages no longer fit into the processor's cache. The program does not prove this.
- Other programs were running too. Five runs gave delays from 6.3 to 8.1 us and bandwidths from 6.2 to 8.2 GB/s. One run is not a result.

## Assumptions and limits

- Amdahl and Gustafson know no messages. Real communication often **grows** with the number of workers, so a speed-up can not only flatten but fall again.
- The message formula describes one message on an otherwise empty link. When several flows share a link, each gets a part of the bandwidth, and queues add delay.
- Nominal bandwidth is a ceiling, and the delay is not one constant. It depends on the path and the software.

## Problems

1. A job has a serial share of 4 percent. What are the speed-up and the efficiency with 16 workers, and what is the limit?
2. A fixed job runs 40 times faster on 64 GPUs. Which serial share does this correspond to?
3. A link has a delay of 10 us and 200 Gb/s. What is the break-even size? How long do 4 KB and 100 MB take?
4. A program sends 10,000 blocks of 100 KB one after another over a link with 30 us delay and 12.5 GB/s. How long does it take, and how long as one message?
5. A step needs 300 ms of arithmetic on one GPU and a fixed exchange of 30 ms. Compare 16 and 32 GPUs, with and without overlap.
6. Two colleagues talk about the same program with a serial share of 2 percent and 256 workers. One says "42 times faster", the other "251 times". Who is right?
7. A chart shows 70 percent efficiency at 512 GPUs and 55 percent at 1,024, for a fixed job. Does the second half of the GPUs pay off?
8. A vendor offers a network with twice the bandwidth. Your messages have 8 KB, and the delay is 20 us at 50 GB/s. What do you answer?

> [!success]- Solutions
> 1. 1 / (0.04 + 0.96 / 16) = 10.0. Efficiency 62.5 percent. Limit 1 / 0.04 = 25.
> 2. (64 / 40 - 1) / 63 = 0.95 percent.
> 3. 200 Gb/s = 25 GB/s. 10 us x 25 GB/s = 250 KB. 4 KB: 10.2 us, nearly all delay. 100 MB: 4.01 ms, nearly all bandwidth.
> 4. Each block needs 30 + 8 = 38 us, so 0.38 s together. One message of 1 GB needs 0.08 s. Packing is almost 5 times faster.
> 5. Without overlap: 18.75 + 30 = 48.75 ms and 9.4 + 30 = 39.4 ms, so speed-ups of 6.2 and 7.6. With overlap both take 30 ms, a speed-up of 10.
> 6. Both may be. 42 is Amdahl for a fixed job, 251 is Gustafson for a job that grows with the machine. They must say which job they mean.
> 7. The speed-up rises from 358 to 563, which is 1.57 times for twice the money. The job finishes sooner, but each result costs 27 percent more. It pays off if the time is worth that.
> 8. 8 KB need 20 us of delay and 0.16 us of transfer. Twice the bandwidth saves 0.08 us, less than half a percent. Send fewer and larger messages, or shorten the path.

## Sources

- Amdahl, [Validity of the Single Processor Approach to Achieving Large Scale Computing Capabilities](https://www3.cs.stonybrook.edu/~rezaul/Spring-2019/CSE613/reading/Amdahl-1967.pdf), 1967
- Gustafson, [Reevaluating Amdahl's Law](https://users.cs.utah.edu/~hari/teaching/paralg/Gustafson88.pdf), 1988
- Thakur, Rabenseifner, Gropp, [Optimization of Collective Communication Operations in MPICH](https://www.cs.umd.edu/class/fall2019/cmsc714/readings/Thakur-MPICH.pdf), which uses the same formula for one message
- [How To Scale Your Model: How to Think About GPUs](https://jax-ml.github.io/scaling-book/gpus), for the bandwidth of NVLink per direction
- AWS, [Amazon EC2 P5 instances](https://aws.amazon.com/ec2/instance-types/p5/), for a cluster network of 3,200 Gb/s per server, which is 400 Gb/s for each of the 8 GPUs
