#golang #homelab #performance #linux #storage #haulpass


Hey all 👋

05:18 on a Thursday morning, and this is the bottom panel of haulpass, the tool I built to move films to my media server:

```plaintext
haul 1 -> /srv/media/pool/mvs/eng [========================================] 100%  (0/0 files) (0/0 B)
haul 1 queued: 121 source(s) -> /srv/media/pool/mvs/eng
haul 1 started -> /srv/media/pool/mvs/eng
```

A hundred and twenty-one sources queued. A progress bar at 100 percent. And in brackets, the fine print: zero of zero files, zero of zero bytes. Finished, in the strictest possible sense.

It had sat like that for ten minutes. I had checked for disk pressure, found none, and written down the only conclusion on offer: "the haul is not even starting".

It had started. It was, at that moment, working harder than it ever had.

---

## 🌫️ Quiet Is Not the Same as Idle

haulpass has one rule it will not bend: a file is skipped only when its content has just been read and proven equal to what the server holds, "never on name or size alone". So before a haul sends anything, it asks the server which of the selected files its ledger already lists. Then it reads every one of those originals off my disk, start to finish, and hashes it. Same hash, skip. Different hash, conflict.

For a folder of new films, that phase is over before you notice it. This was not a folder of new films. It was 121 folders and files on a USB hard disk, and most of them were on the server already. How many? At 05:18 the tool couldn't tell me, because it printed nothing until the whole plan was known. The next build could, and did:

```plaintext
note  the target already lists 384 of 439 files: reading the originals here to compare them (152.3 GiB) before anything is sent
```

To find out which few files needed sending, it first had to read 152.3 GiB of films that were already there. Silently. With a bar that had no total yet and so reported 100 percent of nothing. And the `x` key, which cancels a haul, did nothing either until the hashing was over.

So the panel wasn't lying, exactly. Zero of zero was an honest count of everything it knew.

---

## 🏗️ Eight Dockers, One Crane

It gets worse, and this part is in my own handwriting.

The day before, the agent had asked whether two more commands should be made to work on several files at once. My reply, exactly as typed:

> yers make those parllel as well, any other optimizations?

That tells you how much thought went into it. One of the other optimisations was this comparison step. It had hashed files one after another, and within minutes it hashed up to eight at once. On my desktop's SSD that's simply faster.

The disk that morning was a Seagate Expansion Drive, and the kernel is quite clear about what that is. Its `rotational` flag under `/sys/block` reads `1`.

One means it spins. A spinning disk has a single arm with a single head, and it reads one place at a time. Ask it for eight films at once and it does not read eight films at once. It reads a little of the first, swings across the platter to the second, reads a little, swings on to the third. Eight dockers, one crane, and the crane spends most of the shift travelling.

Wednesday's optimisation was Thursday's outage.

The agent was careful about how it knew any of this. No haulpass process was still running by the time it looked, so the diagnosis came from the code and from the log file, not from watching it happen. And the claim that one reader beats eight on that disk was labelled too: "my reasoning from how such disks behave, not something I measured on your Seagate". Noted. The reasoning is also about as old as the hard disk.

---

## 📒 One Witness

About an hour before all this, around four, I had asked for one more feature: write the log to a file, capped at 70,000 lines.

That file's first three lines are this incident:

```plaintext
2026-12-17 05:06:09  tui  started: haulpass tui
2026-12-17 05:08:20  tui  haul 1 queued: 121 source(s) -> /srv/media/pool/mvs/eng
2026-12-17 05:08:20  tui  haul 1 started -> /srv/media/pool/mvs/eng
```

Then nothing. A log that says "started" and then holds its breath for ten minutes is evidence of a kind: whatever was going on, it was going on in a part of the program that had never been taught to speak.


---

## 🩹 First Fix: Say Something

The first repair was three small courtesies. The comparison announces itself with a count, and shows a moving line while it works. It can be cancelled between blocks. And it asks the kernel whether the source disk spins, and if it does, sends one reader, not eight.

I restarted the same haul at 05:27 and got the note you saw above: 384 of 439 files already listed, 152.3 GiB to read "before anything is sent".

That's a long sentence to take in at half past five in the morning. The agent had already put the arithmetic in writing: one reader, about 100 MB/s from that disk, every already-present file read once. Call it most of half an hour of honest, visible, cancellable waiting before the first new film left the building.

A minute later I typed:

> true but why should we wait till every file is checked, as soon as one file is confirmed for transfer can't we start hauling it?

---

## ⛴️ Don't Hold the Ferry for the Paperwork

There were reasons it waited. Three things were decided on the complete plan: whether any file conflicts with what the server has (in which case nothing at all was sent), whether everything will fit in the free space, and the totals for the progress bar. Start early, and each of those needs a new rule.

The agent laid out the options. I answered "all rec" (my shorthand for: take every recommendation), for the third time that week, and the rules became:

- Files the server has never heard of leave at once. That's settled in the first second, from the server's answer alone.
- Files it already lists are compared in the background, and then skipped, sent, or held back.
- A conflict no longer stops the haul. The conflicting files wait at the dock, and I get asked about them once, at the end.
- Free space is checked as each file joins the queue.

The code was ready in five minutes and could not be installed, because my 05:27 haul was still running and I had asked that nothing be rebuilt under a running haul. So I cancelled it. The cancel worked, which twenty minutes earlier it would not have.

At 05:43 the same 121 sources went in for the third time:

```plaintext
note  the target already lists 385 of 427 files: reading the originals here to compare them (152.3 GiB) while the others are sent
```

"Before anything is sent" had become "while the others are sent". That's the whole fix, and you can read it in the log.

```plaintext
haul 1 done: 42 stamped, 385 skipped in 1:08:50, 64.9 GiB sent as 64.9 GiB over 5 stream(s)
plugin  jellyfin  Jellyfin is scanning its libraries (42 new files)
```


Forty-two files delivered, 385 proven identical and left alone, and Jellyfin told to go and look. I committed the change at 06:09 with this message:

```plaintext
fix(compare, haul): start hauling as sson as an eligible target  is found isntead of watining for pre flight checks to land
```

Three typos in one line. That is what 06:09 looks like.

---

## ⚖️ The Rule That Stayed

One thing did not change that morning, and it's the expensive one. Those 385 files were still read in full, all 152.3 GiB, to prove that they matched. They will be read in full again the next time I haul that folder.

rsync would not have done that. By default it skips a file when its size and modification time match, and reads nothing. The agent offered me that shortcut twice during the week, once dressed up as a cache of source hashes and once plainly, and spelled out the price both times: a file that changes without its timestamp moving gets skipped as identical, and a source file quietly rotting on its disk is never noticed. I turned the cache down. The plain version is still on the list of open decisions.

So "skipped" in haulpass keeps meaning what it has meant since the first night: read just now, and proven equal.

---

## 🧠 What This Taught Me

- **Silence is a bug.** The comparison was correct for ten minutes and looked dead for all of them.
- **Parallel is not faster on a disk with one head.** Ask the kernel whether it spins before sending eight readers.
- **Yesterday's optimisation is today's first suspect.**
- **Start what you're sure about while you check the rest.** New files didn't need the verdict on the old ones.
- **A progress bar needs a way to say "I don't know the total yet".** 100 percent of zero is true and useless.

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Does the kernel think a disk spins (`ROTA` 1 means yes) | `lsblk -d -o NAME,ROTA,TRAN,MODEL` |
| The same, for one disk | `cat /sys/block/<disk>/queue/rotational` |
| USB link speed of a disk (480M is USB 2) | `lsusb -t` |
| Read a file bypassing the page cache | `dd if=<file> of=/dev/null bs=1M iflag=direct status=progress` |

## 🚀 What's Next

The lab is due one or two hard disks for Jellyfin, which will put spinning platters on the receiving side as well. And there's a list of things haulpass has still never done for real: its housekeeping timer on the server, its release workflows, a copy from one remote machine to another. That list is where this goes next.

## 💬 Final Thoughts

By a quarter to nine the queue had stamped 1,136 files, 587.6 GiB across nine hauls. It began with a bar at 100 percent of nothing. I have built plenty of things that did nothing, loudly. This was my first that did everything and kept it to itself.

Would you let a rerun skip a file because its size and timestamp still match, as rsync does? My "no" costs 152.3 GiB of reading every time.
