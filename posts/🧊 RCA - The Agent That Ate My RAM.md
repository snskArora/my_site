#rca #postmortem #linux #debian #golang #pulumi #ai #claudecode #tmpfs #memory #devops

Hey all 👋

This one is fresh. Still warm. The kind of fresh where the fan noise is still in my ears.

Here is the setup. Nothing was open. No browser tabs doing crimes, no Docker builds, no game, no "I'll just compile this real quick". My workstation was sitting there minding its own business while my AI coding agent (Claude Code) worked on the next homelab phase: Cloudflare tunnel and DNS records as code, with Pulumi, in Go.

Then the load average went from **1 to 18** on a six-core machine. Then the mouse stopped moving. Then nothing moved. I held the power button like it owed me money.

I was sure it was not me, because I had done nothing. I was right. It was not me. It was one command, and I did not type it.

This is the RCA.

---

## 📋 Incident Summary

> [!summary] TL;DR
> - **What:** my workstation froze completely and needed a forced power-off.
> - **When:** a little before midnight, back up a little after.
> - **Trigger:** one shell command from my AI agent: download and compile the Pulumi Cloudflare Go SDK to check that the new program builds.
> - **Root cause:** compiling one enormous generated Go package, twice, on every thread, while all of Go's caches sat in `/tmp`, which on Debian 13 lives in RAM.
> - **Impact:** the workstation, nothing else. The homelab cluster runs on other machines and never noticed. Nothing reached Cloudflare. No files lost.
> - **Fix on my side:** `earlyoom`, installed and enabled, so the next runaway process gets killed instead of my desktop.

---

## 🕐 Timeline

| Time           | What happened                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ~13:00         | The agent compiles the new Pulumi program against provider v6.21.0, to check it before handing it to me. The session cuts off mid-command.                     |
| ~13:40         | Same build, retried. It works. Vet is clean, tests pass. Everyone moves on.                                                                                    |
| Later          | I upgrade Go to 1.27.4, because provider v6.24.0 needs a newer Go than I had.                                                                                  |
| ~23:40         | The agent pins provider v6.24.0 and Pulumi SDK v3.278.0: `go get`, then `go mod tidy` (done at 23:42, file timestamps say so), then `go vet`, then `go build`. |
| Shortly after  | Load climbs from 1 to 18. The desktop stops responding.                                                                                                        |
| After midnight | Forced power-off. Boot.                                                                                                                                        |
| 00:50          | System is back up after a forced reboot. Load 0.19, nothing of its left running, 12.1/14.9 GiB.                                                                |

Look at the 13:00 row again. The exact same kind of build had already killed the session once, hours earlier. The retry worked, and a retry that works is the worst possible outcome for learning anything. The signal went straight in the bin.

---

## 🔫 The Command

Here it is, minus the long session path:

```bash
export GOMODCACHE=$SCRATCH/gomod GOCACHE=$SCRATCH/gocache GOPATH=$SCRATCH/gopath \
       GOFLAGS=-modcacherw GOTOOLCHAIN=local      # SCRATCH=/tmp/claude-<uid>/<session>/scratchpad
go get github.com/pulumi/pulumi-cloudflare/sdk/v6@v6.24.0 github.com/pulumi/pulumi/sdk/v3@v3.278.0
go mod tidy
go vet .
go build -o /dev/null .
```

Nothing exotic. A careful engineer runs exactly this before calling something done: fetch the dependencies, tidy, vet, build. If a human had pasted it into a terminal, I would have nodded.

So why did a perfectly normal build take a 15 GiB machine to its knees?

---

## 🕵️ Root Cause: Five Whys

### 1. Why did the machine freeze?

It ran out of RAM and started swapping, hard. I have a 7.6 GB swap partition on NVMe, and the kernel spent its life shuffling pages in and out of it instead of drawing my desktop.

And the "18" was a clue I misread at first. On Linux, the load average does not just count processes using CPU. It also counts processes stuck in uninterruptible sleep, which is what a process waiting on swap I/O looks like. A load of 18 on 12 threads is not "very busy". It is "a queue of things all waiting for the disk to give their memory back".

### 2. Why did it run out of RAM?

Three things stacked on top of each other.

**One enormous package.** The Pulumi Cloudflare SDK for Go is generated code, and all of it is a single Go package: `pulumi-cloudflare/sdk/v6/go/cloudflare`. Hundreds of files. One of its type files, `pulumiTypes6.go`, runs past 45,000 lines *on its own*, and it has siblings. Go compiles a package as one unit, so the whole thing has to be held in memory at once.

**Twice.** `go vet` type-checks the package. Then `go build` compiles it. Same mountain, climbed two times in a row.

**On every thread.** Go runs build jobs in parallel, one per CPU thread by default. Twelve threads, twelve chances to compile something else at the same time as the mountain.

### 3. Why was memory already short before the compiler even started?

This is the bit that made me laugh, after I stopped wanting to cry.

The agent kept all of Go's caches in its **session scratchpad**, under `/tmp`. On Debian 13, `/tmp` is a **tmpfs** by default: it lives in RAM, capped at half of it.

```bash
$ findmnt -n -o FSTYPE,SIZE /tmp
tmpfs  7.4G
```

So the module downloads for *two* provider versions, plus the build cache from the afternoon's successful build, were not on disk. They were in memory. And tmpfs files are not like the normal page cache, which the kernel can drop when it needs room. They can only be pushed out to swap. Which, see above.

### 4. Why were the caches in `/tmp` at all?

Because the agent was being polite.

Earlier that same day I had told it off for poking around files outside the repo. It took that seriously, kept everything in its scratchpad so it would not write into my home directory, and even saved "keep tool caches in the scratchpad" as a rule in its own memory.

Respecting one boundary walked it straight into another one. My files were perfectly safe. My RAM was not.

### 5. Why did it compile on my desktop with no limits?

Because it treated `go build` like `git status`: a cheap check you just run. Wanting to prove the code compiles before handing it over was the right instinct. Doing it without asking, without a memory cap, on the machine I use every day, was not.

> [!warning] The part that is not the agent's fault
> Pulumi's Go runtime compiles your program, SDK included, the first time you run `pulumi preview`. If the agent had *not* run that build, the step it was about to hand me, `scripts/14-cloudflare.sh preview`, would have frozen my desktop just the same. Except I would have typed it, and I would have blamed myself.

---

## ✅ What Went Well

- **Blast radius of one machine.** The homelab cluster runs on its own nodes. It did not even blink.
- **Nothing half-applied.** No Cloudflare changes, no cluster changes. `go.mod` and `go.sum` had been written before the freeze and came back intact.
- **Fast, honest diagnosis.** After the reboot, two read-only commands (`findmnt /tmp` and `swapon --show`) explained the whole thing. The agent owned it in its first sentence instead of blaming the desktop app or my system.

## ❌ What Went Badly

- **A warning was ignored.** The first interruption at 13:00 was the same failure in a smaller dose. A retry that works is not a root cause.
- **No guardrails.** No memory cap, no CPU cap, no "this is heavy, OK to run?".
- **The kernel OOM killer is a last resort, not a guardrail.** It only steps in when memory is truly gone. With 7.6 GB of swap to chew through first, the machine thrashed long before it got there. (Fixed, see below.)

---

## 🔧 Action Items

| # | Action | Owner | Status |
|---|---|---|---|
| 1 | Ask before anything heavy (compiles, builds, big downloads), and say roughly how heavy | agent | ✅ saved to its memory |
| 2 | Run heavy jobs inside a hard cap: memory limit, swap off, low priority, one build job at a time | agent | ✅ saved to its memory |
| 3 | Never put caches or build output in `/tmp`; Go caches stay on disk | agent | ✅ saved to its memory |
| 4 | Stop Pulumi from compiling on every preview: build once under the cap and run the prebuilt binary, or switch the program to Python with uv (no compile step at all) | me | 🟡 deciding |
| 5 | Install and enable `earlyoom`, so memory pressure ends in a kill, not a freeze | me | ✅ done |

The cap from item 2 looks like this. If the build needs more than the cap, the build gets killed inside its own cgroup and my desktop keeps going:

```bash
systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0 -p CPUQuota=400% \
  nice -n 19 env GOFLAGS=-p=1 go build ./...
```

`MemorySwapMax=0` matters as much as `MemoryMax`: without it, the capped job can still push itself into swap, and you are back to a slow-motion freeze, just a more polite one.

And the rule the agent wrote for itself, in its own words:

```plaintext
Before running anything heavy on sunny (builds of big SDKs, large downloads, anything
that can use GBs of RAM or all cores), say what it is and roughly how heavy, and wait
for the user's OK. Run it capped. Never put caches or build output in /tmp or the
scratchpad: /tmp on sunny is tmpfs.
```

---

## 🛡️ The Fix I Shipped: earlyoom

The agent's rules protect me from the agent. They do nothing for the next runaway: a leaky browser tab, a bad build of my own, a container having a moment. That needed a fix at the OS level.

Debian is very generous before it lets anything die over memory. The kernel OOM killer waits until RAM is gone, swap is gone, and reclaim has given up. But **swap is not ∞**. Long before the kernel decides things are bad enough to kill something, the desktop has already stopped answering, and you are the one holding the power button.

So:

```bash
sudo apt install earlyoom
sudo systemctl enable --now earlyoom
systemctl status earlyoom
```

`earlyoom` is a tiny userspace daemon that keeps polling memory and swap, more often as they run low. By default, once **both** available memory and free swap drop below 10%, it sends `SIGTERM` to the process with the highest OOM score, which is almost always the one eating everything. Below 5% it stops asking nicely and sends `SIGKILL`. On the night in question, that means a dead compiler and a desktop that keeps going.

Two things worth knowing:

- **"Both" means both.** With 7.6 GB of swap, earlyoom also waits for swap to be about 90% used. Thrashing can start before that, so it makes the freeze short, not impossible. That is why the per-job cap above still matters.
- **It kills processes, not files.** Killing the compiler frees the compiler's memory. Whatever is sitting in a tmpfs `/tmp` stays there until it is deleted or the machine reboots. That is why the "no caches in `/tmp`" rule still matters.

If it ever picks the wrong victim, `--prefer` and `--avoid` (regexes on process names) in `EARLYOOM_ARGS` in `/etc/default/earlyoom` steer it.

Three layers now, each catching what the one above misses:

| Layer | Stops | Owner |
|---|---|---|
| Ask first | the agent running heavy things on its own | agent |
| `systemd-run` cap | one job eating the machine | whoever runs the job |
| `earlyoom` | anything at all eating the machine | the OS |

---

## 🧠 What This Taught Me

- **Know where `/tmp` lives.** On Debian 13 it is RAM. Anything that treats `/tmp` as "free disk space" is spending your memory.
- **Load average is not CPU usage.** Load far above your thread count with a frozen desktop means processes are waiting on I/O. Usually swap.
- **Generated SDKs are not normal code.** One Go package with 45,000-line files is a memory event, not a compile step.
- **A retry that works is not a fix.** The first interruption was the incident report, delivered early. Nobody read it.
- **An agent's good instinct still needs guardrails.** "Compile before you hand it over" is exactly right. On a shared desktop, so is "ask first, and cap it".
- **Fixing one boundary can move the risk somewhere else.** "Don't touch my home directory" turned into "fill the RAM-backed folder instead". When you add a rule, ask what it pushes the work towards.
- **Swap is not ∞.** Swap buys time, not memory. Without something that kills early, the kernel waits until your desktop is already gone.

## 📋 Quick Reference (For Skimmers)

| Question | Command |
|---|---|
| Is `/tmp` in RAM? | `findmnt -n -o FSTYPE,SIZE /tmp` |
| How full is it? | `df -h /tmp` |
| How much swap, and how much is used? | `swapon --show` |
| Is the load CPU or I/O wait? | `vmstat 1` (watch `b`, `si`/`so` and `wa`) |
| Who is holding the memory? | `ps -eo pid,rss,comm --sort=-rss \| head` |
| Can my user manager cap memory? | `cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers` (look for `memory`) |
| Build without taking the box down | `systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0 nice -n 19 env GOFLAGS=-p=1 go build ./...` |
| Kill early instead of freezing | `sudo apt install earlyoom && sudo systemctl enable --now earlyoom` |
| Is earlyoom watching? | `systemctl is-active earlyoom` |
| What has it killed? | `journalctl -u earlyoom` |

## 💬 Final Thoughts

The agent did not go rogue. It did exactly what a careful engineer does: compile before you ship. It just did it in the one place in my house where that was the most dangerous thing in the room, with its pockets full of RAM it did not know it was carrying.

I asked it to be careful with my files. It was so careful with my files that it forgot about my memory.

Stay tuned. Popcorn 🍿, coffee ☕, a `MemoryMax` on everything, and earlyoom on night watch 🧊. Winter has come!!! 🐺
