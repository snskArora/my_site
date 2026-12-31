#ai-infra

# Number Formats

> [!abstract] What you will learn
> - How a computer stores a fractional number, and what range and precision mean.
> - Why FP16 can produce infinity where BF16 does not, although both have 16 bits.
> - How 8-bit and 4-bit formats work with shared scales, and how large a "4-bit" model really is.
> - Why two runs with the same input can give different answers, and when that is a bug.

## Summary

A number format decides three things at once: memory, speed and error. Half the bits means half the memory and, where memory bandwidth is the limit, up to twice the speed. The price is rounding.

Every floating point format divides its bits between **range** (how large and small a number may be) and **precision** (how finely it can be written). FP16 has more precision, BF16 has much more range. Models forgive small rounding errors, but not an overflow. That is a main reason why BF16 became so common.

Below 8 bits, a single number cannot describe much. Groups of numbers therefore share a **scale**. The scales need memory, and some parts of a model often stay at 16 bits. A "4-bit" model then uses 5 or 6 bits per parameter on average. Look at the file size, not at the name.

## Floating point: a number in three parts

It works like scientific notation. 1,234 is 1.234 x 10^3. A computer does the same with powers of two:

```text
value = sign x 1.fraction x 2^exponent
```

- The **sign** needs 1 bit.
- The **exponent** decides the range.
- The **fraction** (also called mantissa) decides the precision.

| Format | Sign | Exponent | Fraction | Largest number | Rounding error up to |
|---|---|---|---|---|---|
| FP32 | 1 | 8 | 23 | 3.4 x 10^38 | 0.000006% |
| BF16 | 1 | 8 | 7 | 3.4 x 10^38 | 0.4% |
| FP16 | 1 | 5 | 10 | 65,504 | 0.05% |
| FP8, type E5M2 | 1 | 5 | 2 | 57,344 | 12.5% |
| FP8, type E4M3 | 1 | 4 | 3 | 448 | 6.25% |

The names of the small formats say how the bits are divided: E4M3 has 4 exponent bits and 3 mantissa bits. The error column is the largest relative error when a number inside the normal range is rounded to the nearest value.

```mermaid
flowchart LR
  A["16 bits"] --> B["FP16: 5 exponent, 10 fraction"]
  A --> C["BF16: 8 exponent, 7 fraction"]
  B --> D["Fine steps, small range"]
  C --> E["Coarse steps, range of FP32"]
```

### Range: infinity and NaN

70,000 does not fit into FP16, whose largest number is 65,504. The result is infinity. In BF16 it becomes 70,144: not exact, but usable.

Infinity is dangerous because of what follows. Infinity minus infinity, or infinity times zero, gives **NaN** ("not a number"), and every calculation that touches a NaN gives NaN again. A few layers later the whole output is garbage.

> [!tip] When a model prints garbage or NaN
> Compare the format of the server with `torch_dtype` in the model's config. If the model was made for BF16 and runs in FP16, an overflow is the first suspect. Test with BF16 or FP32. If the problem disappears, it was the range.

At the other end, numbers too close to zero become zero. This is called underflow. FP16 turns 0.00000001 into 0, BF16 keeps it.

### Precision: numbers that vanish

0.1 has no exact form in binary, just as 1/3 has none in decimal. So every format stores a neighbour:

| Format | Stored value for 0.1 |
|---|---|
| FP32 | 0.100000001 |
| FP16 | 0.099976 |
| BF16 | 0.100098 |

In 64 bits, `0.1 + 0.2` gives 0.30000000000000004, and a test for equality with 0.3 fails.

The gap between neighbours grows with the number. From some point on, adding 1 changes nothing:

| Format | First whole number where +1 is lost |
|---|---|
| FP32 | 16,777,216 |
| FP16 | 2,048 |
| BF16 | 256 |

This is why a sum is usually kept in a larger format than its inputs. Millions of BF16 values that are added in BF16 would stop growing very early.

## Small formats and shared scales

### One scale for a group

INT8 stores whole numbers from -128 to 127, INT4 from -8 to 7. Weights are small fractions, so they need a **scale**: divide by it, round, store the whole number, and multiply again when reading. This is called **quantisation**.

Eight weights, stored with 4 bits. The scale is the largest absolute value divided by 7: 0.50 / 7 = 0.0714.

| Weight | 0.12 | -0.50 | 0.33 | 0.07 | -0.21 | 0.44 | -0.09 | 0.28 |
|---|---|---|---|---|---|---|---|---|
| Stored | 2 | -7 | 5 | 1 | -3 | 6 | -1 | 4 |
| Read back | 0.143 | -0.500 | 0.357 | 0.071 | -0.214 | 0.429 | -0.071 | 0.286 |

The largest error is 0.027. Now let the last weight be 2.80 instead of 0.28. The scale becomes 0.4, and everything else suffers:

| Weight | 0.12 | -0.50 | 0.33 | 0.07 | -0.21 | 0.44 | -0.09 | 2.80 |
|---|---|---|---|---|---|---|---|---|
| Stored | 0 | -1 | 1 | 0 | -1 | 1 | 0 | 7 |
| Read back | 0.0 | -0.4 | 0.4 | 0.0 | -0.4 | 0.4 | 0.0 | 2.8 |

One outlier has destroyed its neighbours: three of eight weights are now zero. This is the central problem of quantisation. The answer is to let fewer numbers share a scale, so that an outlier harms fewer of them. The price is more scales.

Some methods also store a **zero point**, a shift for groups whose values are not centred on zero.

### Who shares a scale

| Scale per | Extra bits per value | Comment |
|---|---|---|
| Whole tensor (one table of numbers) | almost 0 | One outlier harms everything |
| Row or channel | almost 0 | Common for INT8 |
| Group of 128, 16-bit scale and 4-bit zero point | 20 / 128 = 0.16 | Used in the real file below |
| Block of 32, 8-bit scale: MXFP4 | 8 / 32 = 0.25 | Open standard of the Open Compute Project |
| Block of 16, 8-bit scale: NVFP4 | 8 / 16 = 0.5 | NVIDIA, since the Blackwell generation |

MXFP4 and NVFP4 store the values themselves as tiny floating point numbers with 4 bits, type E2M1. It has only these sizes, each with plus and minus: 0, 0.5, 1, 1.5, 2, 3, 4 and 6. NVFP4 also has one 32-bit scale for the whole tensor.

## Worked example: a real "4-bit" model

Qwen publishes the 8B model in several formats. All files hold the same 8,190,735,360 parameters.

| Version | File size | Real bits per parameter |
|---|---|---|
| Original, BF16 | 16.38 GB | 16.0 |
| FP8 | 9.44 GB | 9.2 |
| AWQ, "4-bit" | 6.10 GB | 6.0 |
| GGUF Q4_K_M, "4-bit" | 5.03 GB | 4.9 |

Exactly 4 bits would be 4.10 GB. Where do the other 2.0 GB of the AWQ version come from? The model page and the config give the answer:

```text
kept in BF16      1,244,967,936 x 2 bytes          = 2.490 GB
4-bit values      6,945,767,424 x 0.5 bytes        = 3.473 GB
their scales      6,945,767,424 x 0.15625 bits / 8 = 0.136 GB
                                             total = 6.098 GB
```

The real files add up to 6.099 GB. The BF16 part is almost only the two token tables at the start and at the end of the model. For a small model they are a large share: 15 percent of the parameters and 41 percent of the bytes. For a very large model they matter much less.

> [!tip] The rule
> For weights that you can download, add up the file sizes. Use the formula with bits only when no file exists yet, and then add the parts that stay at 16 bits.

### What it does to speed

One pass reads the weights once, so fewer bytes raise the decode ceiling. On a card with 3.35 TB/s:

| Version | Ceiling for one user |
|---|---|
| BF16 | 204 tokens per second |
| FP8 | 355 tokens per second |
| AWQ | 549 tokens per second |

This holds only while memory bandwidth is the limit. In prefill, where arithmetic is the limit, a small format helps only if the GPU can calculate in it directly. If it cannot, it unpacks the values to 16 bits first, which saves memory but no arithmetic.

> [!warning] Smaller is not the same quality
> No formula in this note says how much worse the answers become. That depends on the model, the method and the task, and it must be measured.

## Order of addition and repeatability

In mathematics (a + b) + c equals a + (b + c). In floating point it does not, because each step is rounded:

```text
(0.1 + 0.2) + 0.3 = 0.6000000000000001
0.1 + (0.2 + 0.3) = 0.6
(10^20 - 10^20) + 1 = 1
10^20 + (1 - 10^20) = 0
```

A GPU adds thousands of numbers in parallel. The order depends on the method, and the method can depend on how many requests are in the batch. So the same prompt can give slightly different scores when the server is busy and when it is idle. Usually nothing visible happens. If two tokens are almost equal, the winner changes, and from there the text goes another way.

That explains an observation that surprises many people: even with temperature zero, where the most likely token is always chosen, a server can give different answers. An analysis by Thinking Machines Lab names the changing batch size as the main cause for inference servers, and not pure chance in the hardware.

### Is a difference a bug?

| Observation | Judgement |
|---|---|
| Same input, same batch, same software, same card, different bits | Look for the cause. Most single operations repeat exactly |
| Different batch size or a new version, tiny differences in scores | Normal |
| Scores differ in the first or second digit | Suspicious: wrong format, wrong weights, broken kernel |
| NaN or infinity | Bug or overflow |

To compare results, choose a tolerance before you look. A common form is: the difference may be at most a relative part of the value plus a small absolute amount. The relative part should fit the format. BF16 already rounds by up to 0.4 percent per value, so asking for six equal digits makes no sense.

## A small explorer in Rust

The program shows the bits of a number, converts to BF16 by hand, and adds the same ten million numbers in two orders. Compile it with `rustc -O fp.rs`.

```rust
fn bf16(x: f32) -> f32 {
    let bits = x.to_bits();
    let rest = bits & 0xffff;
    let mut top = bits >> 16;
    if rest > 0x8000 || (rest == 0x8000 && top & 1 == 1) {
        top += 1;
    }
    f32::from_bits(top << 16)
}

fn main() {
    for x in [0.1_f32, 3.1415927, 1000.7, 70000.0] {
        let b = x.to_bits();
        println!(
            "{x:>10} = {:01b} {:08b} {:023b}  as BF16: {}",
            b >> 31, (b >> 23) & 0xff, b & 0x7fffff, bf16(x)
        );
    }

    println!("16777216 + 1 = {}", 16_777_216.0_f32 + 1.0);

    let n = 10_000_000;
    let up: f32 = (1..=n).map(|i| 1.0 / i as f32).sum();
    let down: f32 = (1..=n).rev().map(|i| 1.0 / i as f32).sum();
    let exact: f64 = (1..=n).map(|i| 1.0 / i as f64).sum();
    println!("large first {up}, small first {down}, in 64 bits {exact:.4}");
}
```

Output:

```text
       0.1 = 0 01111011 10011001100110011001101  as BF16: 0.100097656
 3.1415927 = 0 10000000 10010010000111111011011  as BF16: 3.140625
    1000.7 = 0 10001000 11110100010110011001101  as BF16: 1000
     70000 = 0 10001111 00010001011100000000000  as BF16: 70144
16777216 + 1 = 16777216
large first 15.403683, small first 16.686031, in 64 bits 16.6953
```

The last line deserves a second look. The same numbers, added from the largest to the smallest, give 15.4. From the smallest to the largest they give 16.7, close to the correct result. In the first order the sum is soon so large that the small numbers vanish. Nothing crashed, and no warning appeared.

## Assumptions and limits

- "Bits per parameter" describes storage. While calculating, values are often unpacked to a larger format.
- Not everything is stored in the format of the weights. The KV cache has its own format, often 16 bits even when the weights have 4.
- The error column is about one rounding step. Errors in long calculations can add up or cancel.
- Hardware support differs. A format without support in the chip can still save memory, but not arithmetic.

## Problems

1. A model has 70 billion parameters. How large are the weights in BF16, and in NVFP4 if everything were stored in it?
2. A calculation in FP16 multiplies 300 by 300. What is the result? And in BF16?
3. How many bits per value does a format need with 4-bit values, blocks of 64 and an 8-bit scale?
4. Quantise 0.9, -0.3, 0.1 and 0.6 with 3 bits and whole numbers from -3 to 3. What is the largest error?
5. A small model has 1 billion parameters, 300 million of them in token tables that stay in BF16. The rest is stored at 4.5 bits. How large is the file, and how many bits per parameter are that?
6. An FP32 counter counts tokens by adding 1 each time. What happens after 16.8 million tokens?
7. A test compares the scores of two engine versions and demands exact equality. It fails with differences in the fourth digit, in BF16. What do you say?
8. A colleague changes a model from BF16 to a 4-bit version and finds that the first token does not come any faster. Is the version broken?

> [!success]- Solutions
> 1. 70 x 2 = 140 GB. 70 x 4.5 / 8 = 39.4 GB.
> 2. 90,000 is larger than 65,504, so FP16 gives infinity. BF16 gives 90,112, which is 0.12 percent off.
> 3. 4 + 8 / 64 = 4.125 bits.
> 4. Scale 0.9 / 3 = 0.3. Stored: 3, -1, 0, 2. Read back: 0.9, -0.3, 0.0, 0.6. The largest error is 0.1: the small value is lost completely.
> 5. 0.3 x 2 = 0.6 GB, and 0.7 x 4.5 / 8 = 0.394 GB. Together 0.99 GB, which is 7.95 bits per parameter. A "4-bit" model with twice the expected size.
> 6. It stops at 16,777,216, because adding 1 no longer changes the value. Counters belong in whole numbers or in 64 bits.
> 7. BF16 has a rounding error of up to 0.4 percent per value, so differences in the third or fourth digit are normal after a change of kernels. Use a tolerance, and also compare the quality of answers.
> 8. Not necessarily. The time to the first token is mostly prefill, limited by arithmetic. If the card unpacks 4 bits to 16 before calculating, the arithmetic stays the same. Decode should be faster.

## Sources

- Goldberg, [What Every Computer Scientist Should Know About Floating-Point Arithmetic](https://docs.oracle.com/cd/E19957-01/806-3568/ncg_goldberg.html)
- Micikevicius and others, [FP8 Formats for Deep Learning](https://arxiv.org/abs/2209.05433)
- Rouhani and others, [Microscaling Data Formats for Deep Learning](https://arxiv.org/abs/2310.10537)
- NVIDIA, [Introducing NVFP4](https://developer.nvidia.com/blog/introducing-nvfp4-for-efficient-and-accurate-low-precision-inference)
- Model files, read on 2026-12-31: [Qwen3-8B-AWQ](https://huggingface.co/Qwen/Qwen3-8B-AWQ), [Qwen3-8B-FP8](https://huggingface.co/Qwen/Qwen3-8B-FP8), [Qwen3-8B-GGUF](https://huggingface.co/Qwen/Qwen3-8B-GGUF)
- Thinking Machines Lab, [Defeating Nondeterminism in LLM Inference](https://thinkingmachines.ai/blog/defeating-nondeterminism-in-llm-inference/)
