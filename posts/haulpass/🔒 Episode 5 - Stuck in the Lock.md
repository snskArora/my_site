#golang #homelab #dataintegrity #ssh #linux #haulpass


Hey all 👋

The ledger of my media library is a text file on the server: 15 MB, about 60,000 lines, one hash per line. On Wednesday afternoon I asked haulpass, the tool I built to fill that library, to rewrite all of it under a different hash.

Some time later it stopped me with an error. My settings and my ledger disagreed, it said, and the cure was to run `haulpass ledger migrate`.

The command I had just run was `haulpass ledger migrate`.

I reported it in one line: "now the user is basically stuck".

The user was not stuck. The user was wrong, for the second time in ten minutes, with a third on the way.

---

## 🏷️ Duty Free

Every file haulpass delivers gets a line in the ledger: a hash of its contents, and its path. Mine were SHA-256, because the bash script that came before used `sha256sum`. But SHA-256 is a cryptographic hash, built to resist someone forging a file on purpose, and nobody is forging my copy of a film. I only need to notice a flipped bit. xxh3-128 does that job several times faster and pays no cryptographic duty at all.

Switching sounds like one line in a config file. The agent spelled out what that one line would do:

> haulpass would start a fresh, empty `.manifest.xxh3-128` and ignore the sha256 ledger. Every file on the pool would look unstamped

So it needed a proper command. Read each recorded file once, compute the old hash and the new one in the same pass, and write the new entry only if the old hash still matches. That way the chain of proof back to the originals survives the change of paperwork. It also got a guard: a library can hold only one ledger, and if the settings name a different one, haulpass refuses at the door.

Before building any of it, the agent was straight with me: "Is it worth it for you? Probably not for speed." My network was the slow part, not the hashing. I typed "all rec", which is how I accept every recommendation in a list at once, and went ahead.

---

## ⚖️ "That Is Criminal"

The first version worked through the ledger one file at a time. I watched it do that for a while, and then I pressed charges:

> the migrate is running sequentially, considering the amount of files it is handling that is criminal, use parallel computing goroutines and speed it up, just to give the context the current manifest file is 15MB with about 60k lines

Five minutes later it had a pool of workers. On a test set of 4,098 files it went from 1.40 seconds with one worker to 0.29 with twelve, with an honest footnote: those files were already in memory, so the figure showed hashing speed and said nothing about disks.

The drill was to stop the slow run, upgrade the server's copy and start again. A resumed migration skips whatever is already in the new ledger, so nothing is lost by restarting.

Then I wandered off into an argument about whether the ledger should become a SQLite database. (No. A ledger of 60,000 lines loads in about 50 milliseconds, and nobody had tested SQLite's locking on a filesystem like my pool's.) At 16:52 I pulled myself back with a message that opens "next is my idiocracy" and admits to "a lot of side tracks on this thread".

Eleven minutes later I was back with a dead connection.

---

## 🔒 The Lock That Wasn't Stray

```plaintext
error: wait: remote command exited without exit status or exit signal
$ haulpass ledger migrate --new-hash xxh3-128
msi@msi password:
error: Process exited with status 1: error: a transfer holds the root: migrate when it has finished
```

The first line is my connection giving up in the middle of the migration. The rest is me starting it again and being told that the library is locked by a transfer. There was no transfer. My reading: the dead connection had left a lock file behind, and a stale scrap of state was now holding my whole library hostage. I wrote back with two question marks ("what about locks??") and a demand that jobs stop leaving "this stray lock file" lying around.


The reply:

> The lock was not stray. When your connection died, the first migration kept running on msi and still held the root

Nothing was stuck. The server had never noticed that I'd left. It was still reading films, still writing new hashes, and it held the lock because it was using it. The thing I couldn't see was doing exactly what I had asked.

The awkward part is the timing. Three minutes before I sent that message, I had asked whether anything other than hauling survives a network drop, and the answer had included this about the migration:

> it keeps migrating and keeps hauls locked out until then, which is harmless but can confuse.

It confused.

In fairness to me, the same message, question marks and all, contained the fix. I had asked why we couldn't just tell the agent what to do and let it carry on while it "keeps streaming the status, so that even a network drop doesn't hinder it". That became the design. A migration now runs as a job of its own on the server, and my terminal only follows it. Run the same command again and it re-attaches, or reports how the job ended while I was away. `--stop` stops it. And the lock is one the kernel holds for the job's own process:

> it is released the moment the job ends, however it ends. It cannot go stale.

---

## 🚧 Refused Entry, on Grounds of Success

Nine minutes later I ran the migration once more and got this:

```plaintext
error: Process exited with status 1: error: the settings name the ledger .manifest.sha256, but this root's ledger is .manifest.xxh3-128: set hash (or ledger) to match it, or move it over with "haulpass ledger migrate"
```

Hence "the user is basically stuck". The answer was one line:

> You are not stuck: that message means the migration finished.

The old ledger was gone from the library's root and the new one stood in its place, which only happens once every entry has been dealt with. The orphaned job had run to the end by itself. What stopped me at the door was the guard from two hours earlier, the one that refuses to work when the settings and the ledger disagree. It was doing its job perfectly. Nobody had taught it the difference between "you forgot to migrate" and "you have just finished migrating", so it greeted the success of its own tool as a violation and prescribed the command that had caused it.

The server keeps a timestamp of the moment the migration recorded its result: 17:04. My message about the stray lock is stamped 17:03. I had complained about that lock with about a minute of its life left.

One line in my profile (`hash = "xxh3-128"`) and the door opened. Asking for a migration that has already happened now gets a plain answer: this library is already migrated, and here is the line to set.

---

## 🩺 Eight Greens and a FAIL

With the profile fixed, I asked `doctor` for a check-up:

```plaintext
ok    settings       msi@msi:/srv/media/pool, ledger hash xxh3-128
ok    connect        SSH login works
ok    agent          haulpass version dev-5d6db7ba
ok    timer          no housekeeping timer (optional: "haulpass agent install --timer")
ok    root           /srv/media/pool exists
ok    required paths all 2 present
ok    free space     1.1 TiB free, 0 B must stay free
ok    ledger         .manifest.xxh3-128 with 16853 files
FAIL  last verify    2026-12-16 17:04, 152 problems
error: 1 checks failed
```

> The one `FAIL` is a mistake in how the migration recorded its result, not damage.

The migration had met 152 entries it could not carry over: files that were missing, unreadable, or no longer matched their old hash. It left them out of the new ledger, as designed. Then it wrote "152 problems" into the record that `doctor` reads, about a ledger those 152 were no longer in. And the list of which 152 had been printed, faithfully, to the terminal of the run that lost its connection.

Both were fixed: no false count, and the list now goes into a file on the server, where a dropped connection can't take it along.

And one of the eight greens was green for a bad reason. `0 B must stay free`: my new profile had no free-space margin at all, so a large enough haul could have filled the pool to the brim. The old script had a 50 GiB margin built in. I had lost it in the move, and `doctor` had politely said `ok`.


---

## 🧹 Thrown Overboard, on Purpose

One line of that check-up carries a number of its own: `.manifest.xxh3-128 with 16853 files`. Twice that afternoon I had told the agent this ledger had about 60,000 lines. Add the 152, and that is roughly 17,000 files behind 60,000 lines. (For readers of [[🧾 Episode 17 - Checksum and Chill|Episode 17 of my HomeLab Chronicles]]: yes, this is the manifest that started out with about 79,000.)

The agent went looking for a culprit inside the file. Its reading was that the old manifest listed the same paths several times over, most likely re-stamped by the old bash script on reruns, while the new ledger keeps one line per file. That is a reading, not a finding.

Most of the missing lines needed no detective, though, because they were my own doing. In the background of all this I had a side job on the go, from the evening until about four in the morning: deduplicating the library. Second copies of films and other files came off the pool, and their lines came out of the manifest with them. So did everything under `.Trash-1000`, the folder where a file manager keeps whatever you delete through it. Those lines went, and so did the files behind them, which gave back a load of lines and about 50 GB. The ledger had been vouching for my rubbish.


---

## 🐢 The Hash Got Faster. The Disk Did Not.

Thirteen minutes after the check-up I had a fresh charge: "even though you parallelized customs it is slow, check the parallelization logic". (Customs is the command that re-reads the library and compares every file with the ledger. Earlier that afternoon I had ordered it parallelised too, on the same "criminal" grounds.)

The logic was fine. The measurement, on six 700 MB files on my desktop's NVMe, with the cache dropped each time:

| Hash | 1 worker | 2 workers | 6 workers |
| --- | --- | --- | --- |
| sha256 | 3.4 s | 1.8 s | 0.95 s |
| xxh3-128 | 1.5 s | 0.93 s | 0.79 s |

Read the two rows as two different stories. With SHA-256 the hashing is the slow part, so every extra worker helps. With xxh3-128 a single worker already gets through about 2.7 GiB a second, which is faster than most disks can hand data over. After that, the workers are only queuing at the disk.

So in one afternoon I had demanded a faster hash and then demanded parallel workers, and the first demand had made the second one nearly pointless. On a pool of large video files on USB disks, the disk was always going to be the limit. (Those are my desktop's numbers. The verdict on the pool is drawn from them, not measured there.)


---

## 🧠 What This Taught Me

- **A lock you can't explain is probably held by something that is still working.** Look for the worker before you look for the crowbar.
- **A guard needs a way to say "you already did this".** Mine refused its own tool's success and prescribed the command that had caused it.
- **Long jobs on a remote machine shouldn't hang off your Wi-Fi.** Start the job there and follow it from here.
- **Don't send a job's findings only to the terminal that started it.** The list of 152 went to a screen that was no longer connected.
- **A faster hash moves the bottleneck to the disk and stops there.**

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Is that job still running on the server | `ssh user@host 'pgrep -af "<name>"'` |
| Lines in a checksum manifest | `wc -l < <manifest>` |
| Distinct paths in it | `sed 's/^[0-9a-f]*  //' <manifest> \| sort -u \| wc -l` |
| Paths in the old list that the new one lacks | `comm -23 <(sed 's/^[0-9a-f]*  //' <old> \| sort -u) <(sed 's/^[0-9a-f]*  //' <new> \| sort -u)` |
| Check a sha256 manifest, quietly | `sha256sum -c --quiet <manifest> && echo ledger ok` |

## 🚀 What's Next

The ledger now speaks a faster hash, and every check that used to plod through files one at a time runs in parallel. The first big haul after that was 121 sources off a USB hard disk, at five in the morning. That's the next episode, and the parallel part has a role in it.

## 💬 Final Thoughts

For half an hour every message the tool gave me was true, and every conclusion I drew from it was wrong. The lock was held, so I called it stray. The migration had finished, so I called myself stuck. It never lied once. It just hadn't been taught a way to say "done", and I hadn't learned to check whether a thing was still working before declaring it broken.
