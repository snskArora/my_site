#golang #homelab #ssh #zstd #compression #haulpass


Hey all 👋

The first real cargo that haulpass ever carried to my media server was seven episodes of a series, 5.1 GiB of video. It compressed that by 0.0 percent, and it finished the trip at the highest effort setting it has.

That was a feature I had insisted on, against advice, doing exactly as much as it could.

haulpass is my file transfer tool with a customs desk: it copies to a server and records nothing until the server has read the file back off its own disk. That Tuesday was its first day outside my own desktop, and I spent it raising complaints. Seven of them, by my count. This post keeps score of how many were upheld.

---

## 🧪 The Maiden Voyage Went Next Door

The very first run never touched the network. It hauled a test folder from one directory on my desktop to another, as a rehearsal:

```plaintext
78 stamped, 0 skipped, 0 failed, 8.3 GiB in 1m28.863s
```

A rerun skipped everything it had already carried, in seven seconds. With one file changed, it refused to overwrite until I allowed it, and kept the old copy in a trash folder. With my finger on Ctrl-C, it stopped, and picked up where it had left off on the next run. Everything behaved.


So I copied the binary to `msi`, the media server, and pointed haulpass at it for real.

---

## 🪪 Complaint One: Mistaken Identity

```plaintext
$ ./haulpass haul --to msi@msi --root /home/msi/haultest --dest in ~/haultest/src
error: ssh: handshake failed: knownhosts: key mismatch
```

A key mismatch is what you get when the server isn't who it claims to be. It's the one SSH error you're supposed to take seriously. Except that plain `ssh` and `scp` had just talked to that same server, from that same terminal, seconds earlier.

The server was fine and so was my `known_hosts` file. An SSH server can prove its identity with several kinds of key. OpenSSH asks for the kind it already has on file. The Go SSH library took the first kind on offer, compared it with a saved key of a different kind, and reported an impostor. Right passport, wrong page.

haulpass now reads which key types `known_hosts` holds for a host and asks the server for only those. The other fix on the table was to make me run `ssh-keyscan`, and it was turned down for a good reason: that "pushes a library quirk onto the user".

**Raised: 1. Upheld: 1.**

---

## 📦 Complaint Two: Nothing to Declare

With the handshake fixed, files moved, and I didn't like the clock:

```plaintext
4 stamped, 53 skipped, 0 failed, 1.5 GiB in 3m13.374s
```

Compression was my idea. The agent had advised against it for a library of video, and I had overruled it ([[🚢 Episode 1 - We're Going to Need a Bigger Boat|Episode 1]] has the argument). So when a compressed transfer took about as long as I'd expect an uncompressed one to take, I wanted an inspection: "check if the compression is working".

It was. The verdict:

> Compression is working; it just has nothing to gain on your test data.

My test folder was MP4s, PDFs, JPGs and PNGs, every one of them already compressed by whatever made it. To show that the machinery does turn, the agent hauled a 100 MiB file of random bytes together with a 116 MiB text log. The log went from 116 MiB to about 8. Then it gave every haul a second summary line, so I could watch for myself. On my own data, that line read:

```plaintext
compression: 2.4 GiB sent as 2.4 GiB (0.2% saved), effort at the end: zstd 3
```

Zero point two percent. I had demanded a vacuum-packing machine for a cargo of tin cans.

**Raised: 2. Upheld: 1.**

---

## 🧗 Complaint Three: Full Steam, Empty Hold

Then came that first real cargo, and its receipt:

```plaintext
7 stamped, 0 skipped, 0 failed, 5.1 GiB in 10m43.191s
compression: 5.1 GiB sent as 5.1 GiB (0.0% saved), effort at the end: zstd 11
```

haulpass tunes its compression effort while it runs, and the rule was simple. If chunks are queuing for a free connection, the network is the bottleneck, so squeeze harder and send fewer bytes. On a slow link the network is always the bottleneck. So on 5.1 GiB of video that would not shrink at all, the tuner kept concluding that the answer was more effort, and climbed step by step to the top. The rule was missing a condition: "and data is shrinking".

That one was a real bug. It was also one I'd been warned about roughly an hour earlier, under the heading "Two things worth your decision", which I had not decided.

The repair came with a rule of my own ("let's just skip for any saving below 2%, the CPU cost isn't worth it"), and it exposed a detail of my own spec. At the start I had specified a default zstd level of 3 or 4, tunable between 2 and 12. The pure-Go zstd library has exactly four effort steps, roughly levels 1, 3, 7 and 11. My 3 and my 4 are the same step.

These days video isn't even tested. Files with a known compressed extension (`mkv`, `mp4`, `jpg`, `zip`, `pdf`) skip the compressor entirely.

**Raised: 3. Upheld: 2.**

---

## 🗂️ Two I Won't Dwell On

I reported that the command line was remembering my password between runs. It wasn't, and the evidence was my own paste, which showed it asking both times. (It does reuse the password inside one run, because a haul opens several SSH connections and I would otherwise be typing it about eight times.)

I also objected to a folder called `in` that everything kept landing in. The answer:

> The `in` is not built in: it is only the value I put after `--dest` in the test commands.

I had been typing `--dest in` in every command, straight off the test instructions, and then blamed the tool for obeying. In my defence, there was a real itch underneath: a source folder kept its own name below the destination. That got changed, and `-s` and `-d` now behave like `cp` with recursion always on.

**Raised: 5. Upheld: 2.**

---

## 🚤 Complaint Six: Why Is There a Tugboat?

Every update to the server's copy of haulpass went over `scp`. A file transfer tool, delivered by a different file transfer tool. So I asked, with a wink:

> why use scp, why not just our haulpass tool ;)

Because it would have broken the very thing it was delivering, came the answer. haulpass stamps every file it delivers with mode `0644`. A binary delivered by haulpass would arrive not executable, and the next run could not start the agent. On top of that: the very first copy needs an agent that isn't there yet, a ledger and a `.haulpass` folder would appear in `~/.local/bin`, and the old agent would be receiving its own replacement.

A ship can't tow itself into a harbour it has never visited. So my wink became a command, `haulpass agent install`. It checks the server's OS and CPU, uploads under a temporary name, checks the hash, checks that the upload actually runs, and only then renames it over the old one. `agent upgrade` is the same command in a different hat.

One wrinkle surfaced a day later. Both ends reported their version as `dev`, so the warning for "the server runs a different build" could never fire. And the plain `haulpass` on my PATH turned out to be a stale copy that I had been running without knowing. Untagged builds now name themselves after their own checksum (`dev-5d6db7ba`), and the copy on my PATH is a symlink to the fresh build.

**Raised: 6. Upheld: 2.**

---

## 🎬 Complaint Seven: Those Are Different Films

That evening the log panel of the terminal UI showed a warning about a film I was hauling. It named the film, then the words "same content already on the target as", then two other films. I own all three, I have watched all three, and they are not the same film. I said so:

> those are different movies and I have seen them and they are different so something wrong over there

Here is the shape of that line, with the names taken out:

```plaintext
warning  mvs/eng/<film one>/<promo>.jpg  same content already on the target as mvs/eng/<film two>/<promo>.jpg, mvs/eng/<film thr~
```


It was never about the films. Each folder had arrived with the same small promotional JPEG inside, identical down to the byte, and haulpass warns when content it is about to store already exists somewhere else in the library. The warning was correct. It was also wider than the panel, which cut it off at the edge, so what I had read was three film titles and a verdict.

The warning stayed ("warning is fine, I can live with it"), and the panel learned to wrap long lines and scroll back. The log from two mornings later holds 73 of those warnings, so I'm getting what I asked for.

**Raised: 7. Upheld: 2. Settled out of court: 3** (the folder layout, the install command, the log panel).

---

## 🧠 What This Taught Me

- **Compression needs something to compress.** Video, photos and PDFs are packed already; on my library the saving was 0.0 to 0.2 percent.
- **A tuner must check that what it tunes is doing anything.** "The network is slow" was true, and still the wrong reason to try harder.
- **Read the whole line before arguing with it.** I objected to the film titles in a warning whose point was the file name.
- **A version label that always says `dev` warns about nothing.**
- **On day one, suspect the tester.** Seven raised, two upheld.

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| See which host key types you have saved for a server | `ssh-keygen -F <host>` |
| Check whether a file compresses at all | `zstd -3 -c <file> \| wc -c` (compare with `wc -c < <file>`) |
| Check a checksum manifest, quietly | `sha256sum -c --quiet <manifest> && echo ledger ok` |
| Find every copy of a command on your PATH | `type -a <command>` |

## 🚀 What's Next

One complaint from that day isn't on this list, because it needed an evening to itself: the hauls to `msi` were slow, and going from four parallel streams to eight changed nothing. Next, I follow the bytes across my house to find out where they were queuing.

## 💬 Final Thoughts

Seven complaints, two upheld. The rest were a folder I had named myself, a password it had in fact forgotten, a feature I'd demanded doing all it could, a wink, and a JPEG. The tool has a customs desk. It turns out my bug reports needed one more than my files did.

0.0 percent at maximum effort is my personal record for wasted work. What's yours?
