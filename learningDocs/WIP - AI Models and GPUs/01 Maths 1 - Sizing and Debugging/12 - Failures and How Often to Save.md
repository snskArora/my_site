#ai-infra

# Failures and How Often to Save

> [!abstract] What you will learn
> - How a rare failure of one machine becomes a daily event for a job on many machines.
> - Why "it has run for three weeks, so it will soon fail" is wrong, and when failures are not independent.
> - How to turn a failure rate and a repair time into a number of spare nodes.
> - How often a training job should save its state, and how much time is lost even with the best interval.

## Summary

A large training job runs on many machines in lockstep. If one stops, usually all stop. So the failure rates add up: a node that fails once in 200 days gives a job on 128 nodes a failure every 37.5 hours, and a job on 2,048 nodes one every 2.3 hours.

After a failure the job starts again from its last **checkpoint**, a saved copy of its state. Saving often costs time on every save. Saving rarely costs more repeated work after each failure. The best interval is roughly the square root of 2 x save time x time between failures.

Most formulas here assume independent failures. A shared switch or power feed breaks that assumption.

## Just enough probability

The examples use one assumption: **a node with 8 GPUs has 5 failures per 1,000 days**, a chance of 0.5 percent per day. Published values of this size follow below.

### At least one

How likely is it that none of 1,000 GPUs fails today? They sit in 125 nodes. Each node survives the day with a chance of 0.995. For independent events, multiply:

```text
no failure at all      0.995^125     = 0.534
at least one failure   1 - 0.995^125 = 0.466
```

Always calculate "at least one" through its opposite, "none". Adding the chances (125 x 0.005 = 0.625) is wrong, because days with several failures count several times.

That sum is the **expected value**: the average number of failures per day. Averages may be added, even when events depend on each other.

| Nodes | Expected failures per day | At least one today | Average time between failures |
|---|---|---|---|
| 1 | 0.005 | 0.5% | 200 days |
| 128 | 0.64 | 47.4% | 37.5 hours |
| 2,048 | 10.24 | 99.997% | 2.3 hours |

### Exactly how many

The **binomial** formula gives the chance of exactly k failures among n independent nodes: (ways to choose k nodes) x p^k x (1 - p)^(n - k). For 128 nodes on one day: none 52.6 percent, one 33.9, two 10.8, three or more 2.7.

For many nodes and a small p, the **Poisson** formula gives nearly the same and needs only the average a: a^k x e^(-a) / k!. This helps in debugging. In one week you expect 4.5 failures, but 8.5 percent of all weeks bring eight or more by pure chance. One bad week does not prove that the last driver update was bad.

### What an alarm means

A **conditional probability** is the chance of one thing when another is already known. Suppose 0.5 percent of 1,000 nodes are broken. A health check finds 95 percent of the broken nodes, and wrongly reports 2 percent of the good ones.

That makes 5 x 0.95 = 4.75 true alarms and 995 x 0.02 = 19.9 false ones. Only 4.75 / 24.65 = 19 percent of the reported nodes are really broken, because good nodes are so many. Confirm with a second, different test before you replace hardware.

### The waiting time has no memory

If failures come at a constant rate, the time to the next one follows the **exponential distribution**:

```text
chance to survive a time t = e^(-t / average time between failures)
```

With an average of 37.5 hours, a job survives 8 hours with 81 percent and 24 hours with 53 percent. It survives 37.5 hours with only 37 percent.

This waiting time is **memoryless**. A job that ran for three weeks without trouble has the same chance to survive tomorrow as on its first day. Real hardware does not follow this perfectly: new parts can fail more often at first, and old parts wear out.

### Where independence is false

| Shared thing | What happens |
|---|---|
| Switch or power feed of a rack | All nodes behind it vanish at once |
| Bad batch of parts, same firmware | Many failures in the same weeks |

Two power supplies that each fail with 1 percent give 0.01 percent for both, if they are independent. Add a common cause with only 0.1 percent, and the result is 0.11 percent, eleven times worse.

## Failure arithmetic for many nodes

Two averages describe a machine. **MTBF** (mean time between failures) is used here for how long it runs before it fails. **MTTR** (mean time to repair) says how long it is then away. **Availability** is the share of time in which it works:

```text
availability = MTBF / (MTBF + MTTR) = 200 days / 203 days = 98.5%
```

This assumes a repair time of 3 days. Half the repair time gives the same availability as twice the MTBF.

- **Serial**: all parts are needed, so multiply availabilities. 128 nodes: 0.985^128 = 14.9 percent.
- **Redundant**: one of several is enough, so multiply the chances of being down. Two paths with 99 percent each give 99.99 percent, if they are independent and switching works.

### How often is the job interrupted?

If the job needs every node:

```text
MTBF of the job = MTBF of a node / number of nodes
```

> [!example] Published rates
> - Meta's Llama 3 report counts 419 unexpected interruptions in 54 days of pre-training. That is one every 3.1 hours. The job used up to 16,384 GPUs. If it was 2,048 nodes all the time (my assumption), that makes 3.8 per 1,000 node-days, software faults included.
> - A study of two research clusters at Meta gives 6.50 and 2.34 failures per 1,000 node-days. For a job on 16,384 GPUs it projects one failure every 1.8 hours.
>
> The value of 5 in this note is my round assumption within this range. Two clusters of one company differ by a factor of almost three, so measure your own.

### How many spare nodes?

Little's law from [[07 - Latency, Throughput and Little's Law]] answers this. Failures arrive at 0.64 per day and stay for 3 days, so on average 0.64 x 3 = 1.92 nodes are in repair. The Poisson formula gives the chance that the spares are enough:

| Spares for 128 nodes | Repair in 12 hours | Repair in 3 days | Repair in 14 days |
|---|---|---|---|
| 0 | 72.6% | 14.7% | 0.01% |
| 2 | 99.6% | 69.8% | 0.6% |
| 5 | over 99.9% | 98.6% | 11.8% |
| 6 | over 99.9% | 99.6% | 21.0% |
| 16 | over 99.9% | over 99.9% | 98.9% |

With 3 days you need 6 spares to be 99 percent sure. With 2, the average, the job is short of nodes 30 percent of the time.

Now one rack with 16 nodes loses its switch, and six spares do not help. Against such correlated failures you need a spare rack, a second switch, or an agreed waiting time.

### Spot capacity: a planned failure rate

**Spot** instances are cheaper cloud machines that the provider may take back. Treat this as one more failure rate. Assume a 5 percent chance per node and day (invented, measure your own) and 16 nodes:

```text
spot       16 x 0.0513 = 0.82 per day      (0.0513 = -ln(0.95))
hardware   16 x 0.005  = 0.08 per day
together                 0.90 per day, one every 26.6 hours
```

Independence is doubtful here too: when capacity is short, many nodes can go at once, and replacements may not exist. But there is a warning. AWS gives a notice two minutes before it stops or terminates an instance, on a best effort basis. On Google Cloud you can set a notice of 120 seconds. Without it you have only the shutdown period of up to 30 seconds.

Can a checkpoint be written in that time? The state for training Qwen3-32B is about 393 GB: 12 bytes per parameter with the usual settings, which [[16 - A First Estimate for Training]] explains. In 120 seconds that needs 3.3 GB/s, in 30 seconds 13.1 GB/s.

## How often to save

```mermaid
flowchart LR
  A["Work: 150 min"] --> B["Save: 5 min"]
  B --> A
  A -. "failure" .-> C["Lost: work since the last save"]
  C --> D["Restart: 15 min"]
  D --> A
```

Take 128 nodes with one failure every 37.5 hours (2,250 minutes), 5 minutes per save and 15 minutes per restart (both assumed). Three kinds of time are lost:

| Loss | Formula | Every 60 min | Every 150 min | Every 600 min |
|---|---|---|---|---|
| Saving | save time / interval | 8.3% | 3.3% | 0.8% |
| Repeated work | interval / (2 x MTBF of the job) | 1.3% | 3.3% | 13.3% |
| Restart (find the fault, replace the node, load the state) | restart time / MTBF of the job | 0.7% | 0.7% | 0.7% |
| Total | | 10.3% | 7.3% | 14.8% |

The 2 is there because a failure hits, on average, the middle of an interval. The sum of the first two is smallest where both are equal:

```text
save time / interval = interval / (2 x MTBF)
interval = sqrt(2 x save time x MTBF) = sqrt(2 x 5 x 2,250) = 150 minutes
```

This is the **Young and Daly approximation**. The share of useful time, often called the **goodput** of the job, is then about 93 percent.

- **The restart time is not in the formula.** It costs time, but it does not move the best interval.
- **The optimum is flat.** With twice or half the interval, the first two losses together grow by only a quarter, so a rough failure rate is good enough.
- **Scale hurts.** Four times the nodes means half the interval and twice the loss for saving and repeating. The restart loss even grows four times.

### What the formula assumes

1. Failures are independent and come at a constant rate.
2. Save and restart times are much shorter than the interval, and the interval is much shorter than the time between failures.
3. The job stands still while it saves, each save takes equally long, and every save can be read again.

Daly's later version treats the second point more carefully. It mainly subtracts one save time and here gives 146.7 instead of 150 minutes.

## A simulation

The program compares three answers. `simple` is one minus the three losses. `exact` is Daly's expected time for memoryless failures, which includes failures during save and restart. `simulate` draws 20,000 random failures and counts the finished intervals. Its last column breaks the first assumption: the average stays the same, but failures come in clusters (a Weibull distribution with shape 0.7).

```python
import math
import random


def simulate(m, save, restart, every, shape=1.0, failures=20_000, seed=1):
    rng = random.Random(seed)
    scale = m / math.gamma(1 + 1 / shape)
    useful = clock = 0.0
    for _ in range(failures):
        left = rng.weibullvariate(scale, shape)
        clock += left
        left -= restart
        if left > 0:
            useful += every * (left // (every + save))
    return useful / clock


def exact(m, save, restart, every):
    return every / (m * math.exp(restart / m) * math.expm1((every + save) / m))


def simple(m, save, restart, every):
    return 1 - save / every - every / (2 * m) - restart / m


save, restart = 5, 15
for nodes in (128, 2048):
    m = 200 * 24 * 60 / nodes
    best = math.sqrt(2 * save * m)
    print(f"{nodes} nodes, one failure every {m:.0f} min, rule says {best:.1f} min")
    print("  every   simple   exact   simulated   uneven failures")
    for factor in (0.1, 0.5, 1, 2, 4):
        t = best * factor
        print(f"{t:7.1f}{simple(m, save, restart, t):9.1%}{exact(m, save, restart, t):8.1%}"
              f"{simulate(m, save, restart, t):12.1%}"
              f"{simulate(m, save, restart, t, shape=0.7):18.1%}")
```

Output (all times in minutes):

```text
128 nodes, one failure every 2250 min, rule says 150.0 min
  every   simple   exact   simulated   uneven failures
   15.0    65.7%   74.2%       74.2%             74.2%
   75.0    91.0%   91.5%       91.5%             91.6%
  150.0    92.7%   92.9%       92.9%             93.1%
  300.0    91.0%   91.2%       91.3%             91.8%
  600.0    85.2%   85.9%       86.0%             87.3%
2048 nodes, one failure every 141 min, rule says 37.5 min
  every   simple   exact   simulated   uneven failures
    3.8   -45.3%   37.3%       37.4%             37.9%
   18.8    56.0%   65.1%       65.2%             66.8%
   37.5    62.7%   67.9%       68.1%             70.5%
   75.0    56.0%   62.6%       62.7%             67.3%
  150.0    32.7%   47.7%       47.9%             56.5%
```

What the numbers say:

- For 128 nodes all methods agree at the best interval. For 2,048 the simple sum is too pessimistic, and for very short intervals it is nonsense: minus 45 percent. Large losses may not just be added. Yet the interval from the rule is still good: the exact optimum, 34.2 minutes, gains only 0.1 points.
- Clustered failures do little harm here. This is only one kind of irregularity.
- The best interval does not rescue the large job. A third of its time is lost: about 126,000 of 393,000 GPU-hours per day.

### Saving in the background

An **asynchronous checkpoint** copies the state quickly, for example into the node's main memory, and writes it to storage while the GPUs continue. Only the short copy blocks, so put that time into the formula. With an assumed 0.5 instead of 5 minutes on 2,048 nodes:

| 2,048 nodes | Save every 37.5 min, blocks 5 min | Save every 11.9 min, blocks 0.5 min |
|---|---|---|
| Saving and repeated work | 26.7% | 8.4% |
| Restart | 10.7% | 10.7% |
| Copy not yet safe in storage | 0 | 3.6% |
| Useful time, simple sum | 63% | 77% |

A checkpoint that is still being written does not count. If writing takes 5 minutes, each failure loses about 5 minutes more. The write should also finish before the next one starts, so the interval cannot be much shorter than the write time.

Now the restart is the largest single loss.

## Assumptions and limits

- An MTBF is an average over many machines. It is not the lifetime of one machine.
- The formulas count only failures that stop the job. A slow node, or wrong results without an error message, costs time in other ways. A wrong state can also be saved, so keep several checkpoints.
- The wait for a free node is missing. Without spares it can be the largest loss.

## Problems

1. A GPU fails with a chance of 0.05 percent per day. How likely is a day without failure for 256 GPUs, and how many failures do you expect?
2. A node has an MTBF of 2,000 hours and an MTTR of 20 hours. What is its availability, and how often are all 64 nodes of a cluster up?
3. A job has run for three weeks without a failure. A colleague wants to restart it on fresh nodes "before it is due". What do you say?
4. After a firmware update you see 8 failures in a week. The average was 4.5. Do you roll back?
5. The job fails every 600 minutes on average, a save takes 4 minutes and a restart 10. What is the best interval, and what share of time is useful?
6. Five spares cover independent failures with 98.6 percent. One night, 16 nodes failed within the same minute. Was that bad luck?
7. You train Qwen3-32B on spot machines with two minutes of warning. The storage takes 2 GB/s. Is a last checkpoint possible after the warning?
8. On 2,048 nodes a save blocks for 0.5 minutes, and writing in the background takes 5 minutes. A colleague wants to cut the blocking time to 0.05 minutes. What would you improve first?

> [!success]- Solutions
> 1. 0.9995^256 = 88.0 percent. Expected failures: 256 x 0.0005 = 0.128 per day, about one in 8 days.
> 2. 2,000 / 2,020 = 99.0 percent. All 64: 52.9 percent, if they fail independently.
> 3. With a constant rate, the past changes nothing. The restart certainly costs time. A warning sign, such as rising memory errors, would be a good reason.
> 4. Not on this number alone. Eight or more happen in 8.5 percent of weeks without any cause. If all 8 show the same new error, that is much stronger evidence than the count.
> 5. sqrt(2 x 4 x 600) = 69 minutes. Losses: 5.8 + 5.8 + 1.7 = 13.2 percent (rounded at the end), so about 87 percent is useful.
> 6. Almost certainly not. For independent nodes this is practically impossible, so look for the common cause: switch, power, cooling, a shared service.
> 7. No. 393 GB / 2 GB/s = 197 seconds. Save regularly with the formula, and use the warning only for what fits, for example to finish a write that is already running.
> 8. The restart. With 0.05 minutes the formula asks for a save every 3.8 minutes, but a write takes 5, so the full gain cannot be reached. A restart in 5 instead of 15 minutes saves 7.1 points at once.

## Sources

- Bautista-Gomez and others, [A survey on checkpointing strategies: Should we always checkpoint à la Young/Daly?](https://par.nsf.gov/servlets/purl/10581045), 2024: derivation, assumptions and overlapping saves
- Arunagiri, Daly and Teller, [Propitious Checkpoint Intervals to Improve System Performance](https://www.cs.utep.edu/vladik/2009/tr09-09.pdf), 2009: Daly's exact formula and his correction, repeated from his paper of 2006
- Meta, [The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783), section 3.3.4
- Kokolis and others, [Revisiting Reliability in Large-Scale Machine Learning Research Clusters](https://arxiv.org/abs/2410.21680)
- AWS, [Spot Instance interruption notices](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-instance-termination-notices.html)
- Google Cloud, [Spot VMs](https://docs.cloud.google.com/compute/docs/instances/spot)
