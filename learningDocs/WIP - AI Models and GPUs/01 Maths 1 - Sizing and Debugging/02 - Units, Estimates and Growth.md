#ai-infra

# Units, Estimates and Growth

> [!abstract] What you will learn
> - The unit mistakes that make an estimate wrong by a factor of 2, 7 percent or 8, and how to catch them.
> - How to estimate on purpose with rounded numbers, and how large the error can be.
> - How to find the input that matters most.
> - How to read a log scale and a straight line on a scaling chart.

## Summary

Most wrong capacity plans are not wrong because of difficult maths. Somebody mixed bits with bytes, counted both directions of a link, or trusted three rough inputs as if they were exact.

Three habits prevent nearly all of it. Write the unit beside every number and let the units cancel. Calculate the same thing from two directions. Ask which input would change the answer most, and check that one first.

Growth needs one more tool, the logarithm. It turns "how many times must I double?" into a plain number, and it makes scaling charts readable.

## Units that look alike

| Pair | Difference | Factor |
|---|---|---|
| Gb/s and GB/s | Bits and bytes. Network links are given in bits, memory and files in bytes | 8 |
| GB and GiB | 1,000,000,000 bytes and 1,073,741,824 bytes | 1.074 |
| FLOPs and FLOP/s | A number of operations and a speed. FLOP means one operation on fractional numbers | A unit of time |
| MAC and FLOP | One MAC is a multiplication and an addition together, usually counted as 2 FLOPs | 2 |
| Per direction and total | A link of 64 GB/s in each direction is often sold as 128 GB/s | 2 |
| Dense and "with sparsity" | Peak arithmetic for normal work, and for work where many values are zero | 2 on the H100 |
| Tokens per second per user and per GPU | What one person sees, and what the machine delivers | The number of users |
| Watts and joules | Power, and energy. One watt is one joule per second | A unit of time |

### GB and GiB

The gap between the decimal and the binary unit grows with the size:

| Prefix | Binary unit is larger by |
|---|---|
| kilo | 2.4% |
| mega | 4.9% |
| giga | 7.4% |
| tera | 10.0% |

A card sold with "4 GB" reports 4096 MiB in `nvidia-smi`. That is 4 GiB, or 4.29 GB in decimal units. The weights of Qwen3-8B at 2 bytes are 16.38 GB, which a tool that counts in GiB shows as 15.26. Nothing was lost. This series uses decimal GB unless GiB is written.

### Both directions

NVIDIA lists the H100 SXM with 900 GB/s of NVLink, the direct connection between GPUs, and 128 GB/s of PCIe Gen5, the connection to the rest of the server. Both are totals of two directions. Loading weights uses one direction only, so the useful numbers are 450 and 64 GB/s:

```text
16.38 GB / 64 GB/s = 0.26 s      right
16.38 GB / 128 GB/s = 0.13 s     looks better, is wrong
```

### Per user and per GPU

A server that gives 50 users 40 tokens per second each delivers 2,000 tokens per second. "2,000 tokens per second" and "40 tokens per second" can be the same measurement. A report that does not say which one it means says nothing.

### Watts and joules

An H100 SXM may draw up to 700 W. At 2,000 tokens per second:

```text
700 J/s / 2,000 tokens/s = 0.35 J per token
1 million tokens x 0.35 J = 350,000 J = 0.097 kWh
```

One kWh is 3.6 million joules. This is the GPU alone at full power, without the server and the cooling.

## Let the units check the formula

Write the units and cancel them like numbers. The decode ceiling from the note [[01 - The Machine as a Black Box]]:

```text
(bytes / second) / (bytes / token) = tokens / second      correct
(bytes / token) / (bytes / second) = seconds / token      also useful, but another quantity
```

If the result has a unit that makes no sense, the formula is wrong, whatever the number says. If the unit is right, the formula can still be wrong by a factor without a unit, such as 2 or 8. For that there is the second direction.

> [!example] A mistake of factor 8, caught
> "Loading 35 GB over our 100 Gb/s network takes 0.35 seconds."
>
> 35 GB / 100 Gb/s gives GB / Gb x s. The units do not cancel, because one is bytes and the other is bits. Correct: 100 Gb/s = 12.5 GB/s, and 35 / 12.5 = 2.8 s.

## Estimate on purpose

An estimate has a goal: to decide something. "Does it fit on one card?" needs far less precision than an invoice.

1. **Round to one or two digits.** 16.38 becomes 16, 3.35 becomes 3.
2. **Round in the safe direction when it matters.** For "does it fit" round needs up and supply down.
3. **Give a lower and an upper bound** instead of one number.
4. **Check from a second direction.**

The second direction with the 8B model: from the name, 8 billion x 2 bytes = 16 GB. From the config, layers and widths give 8,190,735,360 parameters, so 16.38 GB. From the disk, five files of 3.996 + 3.993 + 3.960 + 3.188 + 1.245 = 16.38 GB. Three paths, one answer.

### Errors multiply

Three inputs, each up to 10 percent wrong, multiplied:

```text
all too high:  1.1 x 1.1 x 1.1 = 1.33
all too low:   0.9 x 0.9 x 0.9 = 0.73
```

The worst cases are a third too high and a quarter too low. If the three errors are independent, they usually cancel in part. The typical error is then the square root of the sum of squares: about 17 percent instead of 33. Use the worst case for "must never fail" and the typical one for "roughly how many".

### Find the input that matters

Change one input by 20 percent and look at the answer. How many conversations of 8,000 tokens fit beside Qwen3-32B on one card? The weights take 65.5 GB and one conversation takes 2.10 GB.

| Card memory | Free after the weights | Conversations |
|---|---|---|
| 80 GB | 14.5 GB | 6 |
| 96 GB (20% more) | 30.5 GB | 14 |

20 percent more memory gives more than twice as many conversations. The reason is the subtraction: a small remainder of two large numbers reacts strongly to both. Whenever a formula contains "what is left after", check its inputs carefully. In a pure product, 20 percent more in gives 20 percent more out.

## Numbers worth knowing by heart

| Thing | Rounded value | Note |
|---|---|---|
| Memory of a small 4 GB card | 100 GB/s | 112 GB/s is reported for one common laptop card. Measure yours |
| H100 SXM memory | 80 GB, 3.35 TB/s | NVIDIA's values |
| H100 SXM arithmetic at 16 bits | 1,000 trillion FLOP/s | Dense |
| NVLink, H100 generation | 450 GB/s per direction | Between GPUs in one server |
| PCIe Gen5 with 16 lanes | 64 GB/s per direction | GPU to host |
| 100 Gb/s Ethernet | 12.5 GB/s | Before protocol overhead |
| A person reading silently | 4 words per second | 238 words per minute on average for English non-fiction |

The steps are more important than the values: own memory is about 7 times faster than NVLink, NVLink about 7 times faster than PCIe, and PCIe about 5 times faster than a 100 Gb/s network. Moving data one step further out costs roughly one order of magnitude (a factor of ten), sometimes a little less.

> [!note] What is fast enough for a reader?
> With about four tokens for three English words, a common rule of thumb that depends on the model and the language, 238 words per minute are about 5 tokens per second. A stream of 10 to 20 tokens per second is therefore ahead of most readers. Programs, agents and hidden reasoning steps do not read like people, and for them every token per second counts.

## Is the claim possible?

A quick test for any claim: calculate the ceiling and compare.

"Our engine gives one user 500 tokens per second with Qwen3-8B in 16-bit on a card with 1 TB/s." The ceiling is 1,000 / 16.38 = 61 tokens per second. The claim is 8 times above it. So one of these must be true: the number is per GPU and not per user, the weights are stored in fewer bits, several tokens are produced per pass, a cached answer was measured, or the claim is false. Ask which.

A claim **below** the ceiling is not proved by this. It is only not impossible.

## Logarithms: counting the steps

A logarithm answers "how many times must I multiply?". log2(1,024) = 10, because ten doublings lead from 1 to 1,024. log10(1,000,000) = 6, because a million has six zeros.

That is why log2 appears wherever work is divided in halves. If 1,024 GPUs pass on a message in pairs, and everybody who has it helps in the next round, all of them have it after 10 rounds, not after 1,023.

### Growth that multiplies

If traffic grows by 10 percent each month, the growth itself grows:

```text
after 12 months:      1.1^12 = 3.1 times
time to double:       log(2) / log(1.1) = 7.3 months
time to ten times:    log(10) / log(1.1) = 24 months
```

A quick approximation for the doubling time is 70 divided by the percentage: 70 / 10 = 7 months. It works well for small percentages.

You will also meet the number e, about 2.718. It is the base for growth that happens continuously and not in monthly steps. For sizing you only need to know that `exp(x)` multiplies again and again, and that `ln` is its reverse.

### Log scales

On a normal axis equal distances mean equal **differences**: 10, 20, 30. On a log axis equal distances mean equal **factors**: 1, 10, 100. A log axis makes small and large values readable together. It also hides differences: a gap that looks tiny can be a factor of two. Always read the labels.

If both axes are logarithmic, a power law becomes a straight line, and its slope is the exponent:

| Slope | When x doubles, y becomes | Example |
|---|---|---|
| 0 | the same | More GPUs without effect |
| 0.5 | 1.4 times | |
| 1 | 2 times | Perfect scaling |
| 2 | 4 times | Work that grows with the square of the length |

> [!example] Reading a scaling chart
> A chart on two log axes shows 8 times the speed of one GPU with 8 GPUs, and 300 times with 512. The line looks almost perfectly straight and steep. The slope between the two points is:
>
> log(300 / 8) / log(512 / 8) = 0.87
>
> Each doubling of the GPUs brings 2^0.87 = 1.83 times the speed, not 2. At 512 GPUs that leaves 300 / 512 = 59 percent. More than 200 GPUs are paid for and lost. The chart looks good because the log scale makes this gap small.

## Problems

1. A network card has 400 Gb/s. How long does it take at least to receive 140 GB?
2. `nvidia-smi` shows 24,576 MiB. How many GB is that?
3. A document gives a model's work as 4 trillion MACs per request. A GPU reaches 400 trillion FLOP/s in practice. How long does the arithmetic take?
4. A server delivers 3,000 tokens per second to 120 users. Is that enough for people who read along?
5. An estimate multiplies four inputs, each possibly 20 percent too low. How wrong can the result be?
6. You plan 16 GB cards for a model with 14 GB of weights. Conversations need 0.5 GB each. How many fit? What happens if the weights are 15 GB after all?
7. Usage grows by 20 percent each month. You need hardware for 10 times today's usage. When, roughly?
8. A chart has a normal x axis and a logarithmic y axis, and it shows a straight line going up. What kind of growth is that?
9. "We moved a 70 GB model from host memory to the GPU in 0.6 seconds over PCIe Gen5 with 16 lanes." Possible?

> [!success]- Solutions
> 1. 400 / 8 = 50 GB/s. 140 / 50 = 2.8 s.
> 2. 24,576 MiB = 24 GiB = 24 x 1.0737 = 25.8 GB.
> 3. 4 trillion MACs = 8 trillion FLOPs. 8 / 400 = 0.02 s = 20 ms. Without the factor 2 you would say 10 ms.
> 4. 3,000 / 120 = 25 tokens per second for each user, about five times normal reading speed. Yes on average. Whether each user gets it at each moment is another question.
> 5. The true value can be up to (1 / 0.8)^4 = 2.4 times the estimate. The estimate itself is then only 0.41 of the truth.
> 6. (16 - 14) / 0.5 = 4. With 15 GB only 2 fit: 7 percent more weights halve the number of conversations. In practice the runtime takes a share too, so this plan has no reserve at all.
> 7. log(10) / log(1.2) = 12.6 months.
> 8. Growth by a constant factor per step (exponential). Equal steps on the x axis multiply y by the same number.
> 9. No. 70 GB / 64 GB/s = 1.1 s at least in one direction. Somebody has perhaps divided by 128, or a part was already on the GPU.

## Sources

- NIST, [Metric (SI) Prefixes](https://www.nist.gov/pml/owm/metric-si-prefixes)
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/), for memory, NVLink, PCIe and power
- NVIDIA, [Hopper Architecture In-Depth](https://developer.nvidia.com/blog/nvidia-hopper-architecture-in-depth/), for PCIe per direction
- [How To Scale Your Model: How to Think About GPUs](https://jax-ml.github.io/scaling-book/gpus/), for NVLink per direction
- Brysbaert, "How many words do we read per minute? A review and meta-analysis of reading rate", Journal of Memory and Language 109, 2019
- Qwen, [Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B), for the file sizes
