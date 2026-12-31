#ai-infra

# Maths 1 - Sizing and Debugging

The small amount of maths that lets you say "this model fits" or "this GPU is waiting for memory" before you touch a machine. Every note ends with problems, and the solutions are folded.

| No. | Note | Question it answers |
|---|---|---|
| 01 | [[01 - The Machine as a Black Box]] | Which resource should I ask about first? |
| 02 | [[02 - Units, Estimates and Growth]] | Is the claim I just read even possible? |
| 03 | [[03 - Number Formats]] | How much memory does a "4-bit" model really use? |
| 04 | [[04 - Shapes and the Price of a Matrix Product]] | Why is a batch of 32 almost as fast as a batch of 1? |
| 05 | [[05 - Counting a Whole Model]] | How much arithmetic is one request? |
| 06 | [[06 - Rooflines, Utilisation and Memory Levels]] | The GPU shows 100 percent, so why is it slow? |
| 07 | [[07 - Latency, Throughput and Little's Law]] | How many conversations must fit at 20 requests per second? |
| 08 | [[08 - Queues and Pipelines]] | Why did latency jump when traffic grew by only 10 percent? |
| 09 | [[09 - Parallel Work and the Cost of a Message]] | Is 70 percent efficiency at 512 GPUs good or bad? |
| 10 | [[10 - Collectives and Splitting a Model]] | Can this model be split over two nodes? |
| 11 | [[11 - Percentiles, Benchmarks and Noise]] | Can I trust "3x faster than the other engine"? |
| 12 | [[12 - Failures and How Often to Save]] | How many spare nodes does this cluster need? |
| 13 | [[13 - From Scores to the Next Token]] | What do temperature, top-k and top-p change? |
| 14 | [[14 - Memory Sizing]] | Does this model fit, and for how many users? |
| 15 | [[15 - Speed, Fleet and Token Cost]] | How many instances for this traffic, and at what price? |
| 16 | [[16 - A First Estimate for Training]] | Is this training job small, large or impossible? |
| 17 | [[17 - Debugging by Numbers]] | Where do I start when "it is slow"? |

## How to read it

- In order, each note uses only what came before. With less time, read 01 to 09, 11, 14, 15 and 17 first.
- The rest can wait: 13 until Inference Engineering, 10 until Networks for AI, 12 and 16 until Training and Fine-Tuning.
- [[17 - Debugging by Numbers]] ends with a sizing sheet to copy and one page with all formulas.
- The examples use the same models and the same card everywhere, so numbers can be compared between notes. Prices and product facts are from 2026-12-31.

The full topic list is in the plan: [[01 - Maths 1 - Sizing and Debugging]].
