#golang #homelab #ssh #dataintegrity #systemdesign #haulpass


Hey all 👋

I asked for a progress bar.

More exactly: I had a 62-line bash script that copied films to my Jellyfin box and checked that they arrived intact, and I asked my AI agent (Claude Code) to redo it in Go, with "a better view of progress and parallelism and other bells and whistles".

The reply was fourteen questions and no code.

Four days later the replacement is 12,712 lines of Go, with its own wire protocol, an agent that runs on the server, a terminal UI, plugins and 91 tests. The bash script is still in the repo. It takes up a few KB and has never asked me anything.

Let's weigh anchor.

---

## 🛶 The Rowboat Was Fine

The script is `media-add`, from [[🧾 Episode 17 - Checksum and Chill|Episode 17 of my HomeLab Chronicles]], and its README gives the reason it exists in one sentence:

> btrfs checksums whatever bytes arrive, so a file damaged on the way in (cable, USB bridge, RAM) looks healthy.

So it copies a folder to the media pool on `msi`, hashes both ends, and records the hashes only if every pair matches. The host, the pool path and a 50 GiB safety margin are welded into it.


The fourteen questions were my own doing: my standing rule for the agent is to raise every ambiguity before designing anything. It was like asking a carpenter for a shelf and being handed a site survey, under a survey policy I had written myself. (For the record, the agent writes the Go. I supply requirements, objections, real hardware and complaints.)

Then the request grew, three times, and every time it was me:

1. Sunday: a Go CLI in "a dedicated sub-dir" of my tools repo.
2. Monday evening: "this could become a generic (standalone repo)".
3. An hour later: "the base tool 'haulpass' should be generic and be heavily customizable using plugins and base configs".

A sub-directory on Sunday, a platform by Monday night. I'd love to blame the agent, but it keeps minutes.

---

## ⛴️ The Harbour Is Full of Fast Boats

Before any design, the agent went to see what already exists, and came back with a harbour's worth. [mscp](https://github.com/upa/mscp) copies over several SSH connections at once. [qcp](https://github.com/crazyscot/qcp) moves the data over QUIC. rclone does multi-threaded SFTP, and the list went on. Its verdict fit in two sentences:

> Raw speed is a crowded field.
>
> The gap is the integrity pipeline.

In what it found, nothing did the boring half together: read the file back off the receiving disk, keep a write-once manifest that remembers the proof, refuse to overwrite, tell Jellyfin, and put a terminal UI on top. Plenty of tools will get your cargo across the water quickly. Very few will open the crate on the far side and check it against the paperwork.

So that became the pitch: verified ingest, not just fast copy.

---

## ⚔️ Mutiny, in Both Directions

The design took one Monday, and the fun of reading it back is counting who overruled whom.

**I lost the first one.** I own both ends, so my plan was to compress the stream with zstd on the way out: "probably that will be faster". The answer: owning both ends does make it faster, "but not through compression". The speed comes from several connections at once, big files cut into chunks, and a single read of each original. The real prize is something on the far side that can check the disk. That something is the agent: the same binary, started over my ordinary SSH login. No daemon, no open port.

**The agent lost the next two.** It wanted to drive the system's own `ssh` command, and I had to confess something:

> All my ssh connections are password based and not key based (because anyone with access to my workstation can then also ssh into other systems I own).

The system `ssh` can only share a password by squeezing everything through one connection, which is the opposite of parallel. So haulpass carries its own SSH client, asks once, and keeps the password in memory only.

Then the wire format. It proposed JSON for control messages and, when I objected, protobuf for control plus a hand-rolled binary header for file chunks. Still two formats in one tool, so: "justify it". The reply opened with "You caught a real flaw", and the protocol became one frame for everything: a 12-byte envelope, a protobuf header, an optional raw payload.

**Then I pulled rank.** The agent's advice was no compression in version one, because "video is already compressed, so zstd saves roughly nothing". My reply began: "no add compression in this phase itself". It went in. The first real cargo it carried, 5.1 GiB of video, it compressed by 0.0 percent.

Two all. I only pulled rank once, and that's the one with a number on it.

---

## 🛃 No Pass, No Stamp

I'd asked for "a nice witty name" and got `haulpass`: "it hauls the files, and nothing is recorded until it passes verification". Once the first slice of code worked, I made the rest of the vocabulary follow. The part that ships files is the hauler. The read-back check is customs, and its workers are officers. A file that passes gets a stamp, and the stamp is a line in the ledger. The repo description more or less wrote itself:

> File sync with a customs desk. Haul -> verify -> record. No pass, no stamp.

The customs desk is the whole point. When a file lands on the server, the agent forces it onto the disk, tells the kernel to forget its cached copy, then reads the file back from the disk itself and compares hashes. The old script's check, run straight after the copy, could be answered from RAM. This one can't. A stamp means the bytes Jellyfin will actually play match the original.

---

## 🧠 What This Taught Me

- **Look around the harbour before you build a boat.** Speed was solved. Proof wasn't.
- **Owning both ends buys you a witness.** The agent's real value is that it can read the far disk.
- **One wire format is a design. Two is a negotiation.**
- **If you overrule the evidence, the result ships with a number attached.** Mine is 0.0 percent.

## 🚀 What's Next

All of this is still paper. Next comes the first evening of real code: forty-three minutes to a finished milestone, every test green on the first try, and then a deliberate attempt to sink the thing by killing it at the worst possible moments.

## 💬 Final Thoughts

I wanted a nicer progress bar and spent a day arguing about wire formats with a program. The script it replaces is 62 lines long, has never held a design meeting, and still works. But it can be fooled by RAM, and it only knows one harbour. So: a bigger boat, with a customs desk on board.

The code lives at [github.com/snskArora/haulpass](https://github.com/snskArora/haulpass).
