#homelab #jellyfin #btrfs #dataintegrity #grafana

Hey all 👋

I spent all of [[🧈 Episode 16 - Butter Late Than Never|Episode 16]] moving my library onto btrfs, a filesystem that checksums every block and refuses to hand over a damaged one. It has never once been wrong about a file.

That's the problem. Hand btrfs a video that got mangled on its way in, and it will checksum the mangled version, file it neatly, and defend it for the rest of its life.

So this episode sets four traps for one bad byte. Three are armed. The fourth is waiting for a computer I don't own yet. And before any of them ran, I caught my own plan holding a command that would've deleted half my backup. To keep things tidy.

---

## 🦠 Signed For, Damaged in Transit

A copy is a relay race: source disk, RAM, cable, the bridge chip inside a USB enclosure, and only then btrfs. btrfs computes its checksum at the very end, from whatever bytes arrived.

Which makes it a notary. It will swear, correctly and forever, that the document hasn't changed since the day it was stamped. It has no opinion on whether the document was a forgery when it walked in.

So if a tired cable changes one byte on the way, the scrubs pass, the reads succeed, the video has a green smear at minute 47, and nothing will ever tell me.

The only way to catch that is to compare against the original while the original still exists. That one idea is the whole episode. The rest is plumbing and paranoia.

---

## 🚪 Trap One: Papers, Please

Every video in the pool has one line in `/srv/media/pool/.manifest.sha256`:

```plaintext
<sha256 of the original file>  ./videos/2026-12 Coorg/day1.mp4
```

The first ~79,000 lines are Episode 16's, taken off the T7 before anything moved. Everything since comes through one script, [`media-add`](https://github.com/snskArora/lab/blob/b3c729be0e5a71a2ee1ee04f39554803817911a4/scripts/media/media-add), run from sunny, my desktop:

```bash
media-add ~/trips/coorg "videos/2026-12 Coorg"
```

It's a border officer, and it's not in a hurry. It turns the whole trip around if either disk has dropped out of the pool, if there isn't room for the new files plus 50 GiB, or if a single existing file would be overwritten (media here is write-once). Only then does it copy. Then it hashes the originals on my desktop, hashes the copies on msi, and compares. One mismatch and nothing gets recorded. A clean sheet, and the hashes are appended to the manifest and Jellyfin is told to scan.

The append, by the way, is `>>`. Its evil twin `>` would replace seventy-nine thousand lines with last weekend's trip. They're one character apart, and my typing record is public (see: all of Episode 16). So that character lives in a script, where my fingers can't reach it.

Can I still just drag files into the folder? Sure, the way you can leave your front door on the latch. They'll play after a manual scan. They're also unproven, invisible to every check below, and unreadable by Jellyfin if I copied them as root. The runbook has three commands for registering strays afterwards. That can't prove the copy was good, but it does put the file on the weekly round.

Traps armed: **1 of 4**.

---

## ⛪ Traps Two and Three: Sunday Service, Monthly Scrub

**Every Sunday at 11:00**, `media-verify` recomputes the SHA-256 of every file in the manifest. About 40 minutes for the whole library, and it fails in two flavours:

- `FAILED`: the file reads fine, but it isn't what arrived. The forgery.
- `FAILED open or read`: btrfs caught damage on the disk itself and won't hand the file over.

Either way, the path lands in `/srv/media/pool/.tainted`, the list of everything that needs me.

**On the first Saturday of the month**, `media-scrub` has btrfs read every block on both disks. Metadata is stored twice, so damage there gets repaired from the spare. File data has one copy, so damage there only gets reported, and putting a name to the victim is Sunday's job. Then it reads each disk's error counters: five numbers that should stay at zero for the life of the disk.

Both scripts check that both disks are present before they start. A check that runs with a disk missing skips half the library and reports "all good". That isn't a check. That's a horoscope.

Traps armed: **3 of 4**. Don't get used to it.

---

## 🧊 Trap Four: Frozen Assets

So a file is on the taint list. Today, with one copy of everything, the answer is short: delete it, `media-add` it again from the original, cross it off.

The interesting part is what "tainted" means once a backup exists: **frozen**. The nightly backup reads the taint list and leaves those paths alone. Not copied, not deleted. A bad file on the primary can never overwrite the good one on the backup, and the good one sits there, untouched, until I fix things.

The backup script is written, and it has opinions:

- **It pulls. msi never pushes.** The backup host's key may run exactly one thing on msi: `rrsync -ro /srv/media/pool`. Read-only, and only below the pool.
- **An unreadable file never deletes anything.** If rsync hits a read error, it skips every deletion in that run, and the script marks the run as partial instead of pretending.
- **A snapshot after every run.** The 7 newest, plus the 4 newest Sundays.

What it doesn't have is a machine. It was written for dell, and dell has left the building.

Traps armed: **still 3 of 4**.

---

## 📸 The Invoice That Never Came

Those snapshots nearly didn't make it, because I did some arithmetic. I come back from a trip with 10 to 30 GB of video. Four trips in a month, a month of snapshots: 80 to 100 GB of overhead, on a 2 TB backup.

Confident arithmetic. Wrong arithmetic.

A btrfs snapshot doesn't copy anything. It shares every block with the live files, and only starts holding space of its own when a block is **deleted or overwritten**, because then the snapshot is the last thing still pointing at it. Add four trips, 100 GB: a few MB of bookkeeping. Delete 100 GB of old videos: 100 GB held, until the last snapshot that remembers them expires.

Snapshots charge you for what you take away. I nearly cancelled a month of undo over an invoice that was never coming.

---

## 🩺 A Second Opinion, Also Mine

Before any of this ran, I read the whole plan once more as if a stranger had written it, and I didn't much like him. He'd left five mistakes in it. Worst last.

1. **"Two 1 TB disks make 2 TB."** They make about 1.8 TiB, and snapshots need room to breathe. The library stays under about 1.5 TiB.
2. **"A dropped disk comes back by itself."** It doesn't. After a USB drop, the dead mount stays dead until I unmount it and mount it again.
3. **"New files go to the emptier disk."** That scatters a series across both disks, episode by episode. Lose a disk, and every show has holes in it. `epmfs` keeps a title together.
4. **"Scheduled library scans."** One disk drops, Jellyfin sees half the titles gone, and helpfully tidies them out of the library, watch history included. Scans now happen only when `media-add` asks.
5. **"A nightly `rsync --delete`."** One disk drops, the pool shows half the library, and rsync faithfully deletes the other half from the backup. From the backup. The one thing in this house whose entire job is to not do that.

Number five is why every script here looks for both disks before it does anything, and why `--max-delete=100` stops any backup run that wants to delete more than a hundred files.

Episode 16's bloopers happened at 4 AM with a terminal open. These five happened on paper and cost nothing. I can recommend paper.

---

## 📊 Three Disks in a Trench Coat

The disk panel on the Jellyfin board looked like this:

```plaintext
/srv/media...   0.218%
/srv/media...   85.0%
/srv/media...   42.6%
```

Three bars, one name. Which disk is nearly full? Place your bets.

The board is built from [Python in my repo](https://github.com/snskArora/lab/blob/4151159c65c1d8b3ee8b78f0844bef673c4bbccb/apps/homelab/monitoring/grafana/dashboards/homelab/homelab-jellyfin.py), so the fix went into the builder. The panel is now a table with real names (`t7`, `990evo`, `pool`) and real sizes, next to six new panels that turn red when a mount is missing, a disk has gone read-only, anything is on the taint list, btrfs has counted an error, or a check is overdue. The scripts feed them by dropping a small file of numbers where node-exporter can read it.

The build's live check runs every query on the board:

```plaintext
homelab/homelab-jellyfin.json: 25 queries with data, 4 empty or failing
```

Four empty: exactly the four that are waiting for the scripts' first run. As I write this, `media-verify` is reading 790 GiB for the first time, and I'm refreshing a panel like it's a cricket score.


One last artefact. Every command and every flag in this post is explained in a [runbook](https://github.com/snskArora/lab/blob/6803cd5d960696fb31a630d81fb6098fe72e599f/runbooks/media-disks.md), written for the version of me who shows up at 4 AM and doesn't remember why `umount -l` is fine after a USB drop and terrible before a wipe. Nobody reads a runbook until the night they need one. Its only job is to be right that night.

---

## 🧠 What This Taught Me

- **A checksum protects whatever it was computed from.** btrfs guards the bytes that arrived; only the original can say whether they were the right bytes.
- **Make the safe path the lazy path.** `media-add` is one command, so it actually gets used.
- **A check that runs with a disk missing lies.** Ask whether everything is present before asking whether everything is fine.
- **Snapshots cost what you delete, not what you add.**
- **Audit your plan like a stranger wrote it.** Mine had five mistakes in it and zero lines of code.

## 🚀 What's Next

Three traps armed, one waiting on a backup host. That goes on the list with dell's paperwork, a script that still thinks the T7 is ext4, and IPv6 WireGuard, which is waiting on my ISP.

And alerting. Episode 14 put it at the top of the backlog. Episode 15 said it was getting comfortable there. I have now built six panels that turn red and exactly zero ways to find out without looking at them. It's next. For real this time.

## 💬 Final Thoughts

None of these scripts are clever. A hash, a comparison, an append, a marker file: code you'd be embarrassed to demo. They work because they run every time, in the same order, whether I'm careful or tired. Careful me wrote them so tired me can't skip them, and tired me has a record.

Episode 15 retired the list that used to close these posts. I missed it. So it's back, starting over where it started:

Popcorn 🍿, for a Netflix and chill that Netflix was not invited to.
