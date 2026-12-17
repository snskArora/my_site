#golang #testing #homelab #dataintegrity #ssh #haulpass


Hey all 👋

Nine minutes after I approved the first line of code for haulpass, its first tests ran. Every one of them passed. First try, race detector on.

The agent that had written them did not take a bow. Its next sentence was:

> I'm now checking that this is not luck.

It was right to distrust its own work. haulpass is the tool I'm building to copy files to my media server and prove they arrived intact, and over the next three days that code went through twelve audit passes, was killed mid-transfer at eight different moments, and was handed files damaged on purpose. Under those green tests sat a bug that left files on the target which no check would ever have reported.

---

## 🍀 Green on the First Try Is a Smell

Tests that pass straight away have two explanations: the code is right, or the tests aren't asking hard questions. So the agent ran the suite eight more times with the race detector, and then went after the real binary.

The tests have an odd shape, and that's my doing. My desktop, `sunny`, came with a condition:

> refrain from running any heavy thing, I don't want my system crashing, out of 14.9 GB about 9 GB is already used so you have about 4.5 to 5 GB at max for tests

No containers, then, and no VMs. The client and the server-side agent get wired together inside one process, and the test harness plays the villain with three injected faults: a chunk damaged in transit (it gets resent), a dropped connection (it gets replaced), and damage on the target's own disk (the file is sent again, and if it fails twice it is never put in place or recorded).

All three passed. That was the easy part.

---

## 🔍 Five Looks, Four Catches

Then came the audit: a fresh read of every source file, fix what turns up, and repeat until a pass comes out empty. On that first night it took five passes, and four of them found something. Smallest first:

- **Ctrl-C was too polite.** It waited for the current 16 MiB chunk to finish before stopping.
- **A silent link hung forever.** A connection that stopped answering was never given up on. Idle connections are now probed and replaced.
- **Small files crawled.** They were recorded at about 150 a second "because of three disk syncs each". Batched ledger writes brought 2,000 files to under a second.
- **The compression tuner misread the room.** It "mistook a busy target for a slow network and slowed the run".
- **The lock had a gap.** If the connection holding the library's lock dropped, its replacement never picked the lock back up.

And one more, which gets its own heading.

---

## 🐀 Stowaways

The agent ran the real binary, started a transfer, and killed it. Then it looked at what was left on the target.

A file's last step is the stamp, and at that point a stamp was two writes in this order: move the finished file into place, then add its line to the ledger. Kill the program between the two and you get a file sitting in the library, complete and verified, that the ledger has never heard of.

A stowaway. On board, not on the manifest.

Here's why that is worse than it sounds. The next run finds a file at that path with no record, treats it as somebody else's property, and refuses to touch it. And nothing in haulpass went looking for files the ledger didn't list. So it would have sat there for good: unrecorded, unreported, and blocking its own replacement.

The fix is the order. The ledger line is written first, and the file is moved into place after it. Now the worst a crash can leave behind is the opposite case: a passenger on the manifest who never boarded. That one is easy, because a roll call catches it. The next run sees an entry with no file and sends the file again.

The agent then interrupted the real binary at eight different moments, and the next run healed it every time. A day later I watched that same path run in my own terminal, on a test folder I had been interrupting and rerunning to see what it would do:

```plaintext
note  in/src/temp/20260208124620_000015.MP4  the ledger lists this file but the target lacks it; sending it again
```

Same two writes, opposite order. One order leaves a stowaway. The other leaves a no-show, and a no-show gets noticed.

---

## 🎨 The Lifeboat Was Painted On

Milestone one closed that night: 43 minutes after my "yes", 51 tests, five audit passes with the last one empty. The hand-over was honest about what none of that covered:

> it has not yet met a real OpenSSH server or your mergerfs pool, which is what your testing covers.

A day later the tool had grown a `customs` command that re-reads the whole library, and a crash course that told me what to do when customs finds a damaged file: haul the original again with `--overwrite`. Sensible. Then I asked for another audit, in words I would use again before the week was out:

> do a fresh audit and fix the issues from that and repeat this cycle until the audit comes out empty

Forty-seven minutes after the crash course, the audit reported that its own advice did nothing. A rerun compares the original's hash with the ledger, finds them equal, and skips the file. The damaged copy on the disk never gets looked at, with or without `--overwrite`. A file that rotted on the server could be detected and could not be repaired.

Reading the code hadn't caught it, because nobody had walked the whole story in one go: haul, damage, verify, haul again. The agent found it "only because I added a test that runs every command over a real SSH connection, which did not exist before". The fix is `haul --repair`, which has the server re-read what it already holds and replaces whatever no longer matches. A second bug was hiding behind the first: small files ignored a requested replacement whenever the ledger already had their hash.

The instructions for the lifeboat had been in the manual for 47 minutes before anyone tried to lower it.


---

## 🧮 Nine, One, None

The third cycle came a day and a half of features later, at half past two in the morning, with the same request. The count went like this.

**Pass one: nine.** Three of them:

- A ledger line cut short by a crash would have fused with the next line appended after it. Two entries become one corrupt one.
- A comma in a folder name split it into two folders when a list was sent to the server.
- A status check that holds the library's lock for an instant could collide with a job trying to start in that same instant, and make it refuse.

**Pass two: one.** An empty file left behind after a stop.

**Pass three: none.**

Two tests turned out to be liars of their own that week. One failed about one run in six, because a timestamp was stored to the second. Another registered the same plugin twice, which only a second run of the race detector noticed.

The last pass of the week went over the documentation, and the documentation had drifted in three directions at once. It said SSH key login was supported (not yet). It said the housekeeping timer wasn't built (it is). It said a conflict sends nothing (not true any more). The code had 91 tests by then. The README had none.

---

## 🧠 What This Taught Me

- **The order of two writes decides what a crash leaves behind.** Record first, then move, and the failure is one the next run can see.
- **Green on the first try is a question.** The answer was eight more runs and then an attack on the real binary.
- **Kill the real program, not a stand-in.** The stowaways only appeared when the actual binary died mid-transfer.
- **Test your own advice.** "Haul it again with `--overwrite`" was in the manual before anyone had tried it.
- **Audit until a pass comes out empty, and write down the count.** Twelve passes over three cycles, and the empty ones are the ones that count.

## 🚀 What's Next

Everything so far happened on one machine, with a pretend network and faults chosen in advance. Next, haulpass leaves the harbour for a real server. I file complaints against it all afternoon, and most of them turn out to be addressed to the wrong party.

## 💬 Final Thoughts

Ships get launched by breaking a bottle on the bow. This one got eight kills, twelve audit passes and a file ruined on purpose, and it came back up every time. That counts for more than the nine minutes when everything was green. Anything can pass a test it wrote for itself.
