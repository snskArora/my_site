#homelab #jellyfin #btrfs #dataintegrity #grafana

Hey all 👋

Here is a question I could not answer at the start of this episode.

btrfs checksums every block it writes, and checks every block it reads. If one bit flips on a disk, btrfs notices, refuses to hand over the bad data, and says so in the kernel log. [[🧈 Episode 16 - Butter Late Than Never|Episode 16]] put both of my media disks on btrfs for exactly that reason.

So how does a corrupted video end up on a btrfs disk, looking perfectly healthy, forever?

By being corrupted before btrfs ever saw it.

By the end of this episode, every video in my library goes through four checks: one at the door, one every week, one every month, and one every night that is still waiting for a machine to run on. Let's start at the door.

---

## 🦠 Corrupted on the Way In

A copy is a relay race: source disk, RAM, cable, the bridge chip inside a USB enclosure, and only then btrfs. btrfs computes its checksum at the very end, from whatever bytes arrived. If a tired cable or a flaky bridge chip changed a byte on the way, btrfs checksums the damaged version, faithfully, and from then on guards the damage as if it were the real thing.

Scrubs pass. Reads succeed. The video has a green smear at minute 47, and nothing will ever tell me.

The only way to catch that is to compare against the original while the original still exists. That one idea is this whole episode.

---

## 🧾 The Manifest

Every video in the pool has one line in `/srv/media/pool/.manifest.sha256`:

```plaintext
<sha256 of the original file>  ./videos/2026-12 Coorg/day1.mp4
```

The first ~79,000 lines came from Episode 16: the checksums of the T7's files, taken before anything moved, and the same file that proved the copy. Everything added since then comes from one script.

---

## 🚪 Check One: At the Door

[`media-add`](https://github.com/snskArora/lab/blob/b3c729be0e5a71a2ee1ee04f39554803817911a4/scripts/media/media-add) runs on sunny, my desktop:

```bash
media-add ~/trips/coorg "videos/2026-12 Coorg"
```

What it does, stopping at the first problem:

1. **Both disks present?** It checks the two marker files from Episode 16 over SSH. A disk that dropped out means no copy.
2. **Enough space?** What I am adding, plus 50 GiB.
3. **Nothing overwritten.** A dry run of rsync lists files that already exist on msi. Any name at all stops the script. Media here is write-once.
4. **Copy.** `rsync -rt` (not `-a`), logging in as `msi`, with folders set to 755 and files to 644, so Jellyfin (uid 1000) can always read them.
5. **Hash the originals**, on sunny, before anyone touches them.
6. **Check the copy on msi against those hashes.** A single mismatch, and nothing gets recorded.
7. **Append** the hashes to the manifest.
8. **Start a Jellyfin scan** through its API.

Step 6 is check one. A bad cable cannot sneak a bad byte past it, because the reference is the file on my desktop, not whatever arrived.

Step 7 has a detail I care about more than it deserves: `>>`, not `>`. One `>` replaces the whole manifest with the last trip's checksums. The difference between "append" and "erase seventy-nine thousand lines" is one character, so it lives in a script, not in my fingers.

Why not just drag files into the folder? It works: mergerfs places the file, and Jellyfin plays it after a scan. Here is what a plain copy quietly skips:

| | Plain copy | `media-add` |
| --- | --- | --- |
| Shows up in Jellyfin | Only after a manual scan, since scheduled scans are off (Episode 16) | Scan started for me |
| Readable by Jellyfin | Not if copied as root (`sudo cp`, a root file manager) | Owned by `msi`, 644 |
| Proven identical to the original | No | Yes, before anything is recorded |
| Covered by the weekly check | No: it is not in the manifest | Yes |
| Both disks present, enough space, nothing overwritten | Not checked | Refuses otherwise |

Files that arrive some other way, say from a phone app, can be registered afterwards with three commands from the runbook. That records the copy as it is, so it cannot catch a bad copy. But from then on, the weekly check covers it.

---

## 🔍 Check Two: Every Sunday

`media-verify` runs on msi every Sunday at 11:00. It recomputes the SHA-256 of every file in the manifest and compares. About 40 minutes for the whole library.

Two kinds of failure come out of it:

- `FAILED`: the file can be read, but its content no longer matches what was recorded when it arrived.
- `FAILED open or read`: btrfs refuses to hand the file over, because its own checksums caught damage on the disk.

Either way, the path goes into `/srv/media/pool/.tainted`. That file is the list of everything that needs my attention.

Before it starts, `media-verify` checks both disk markers. A check that runs while a disk is missing would skip that disk's files, report "all good," and be completely wrong.

---

## 🧽 Check Three: Every Month

`media-scrub` runs on the first Saturday of every month. `btrfs scrub` reads every block on both disks and checks each one. Metadata is stored twice (`-m dup` from Episode 16), so damaged metadata gets repaired from its spare copy. Damaged file data only gets reported, because there is one copy of it, and that is check two's job to name.

Then it reads each disk's error counters, `btrfs device stats`, the five numbers that should stay at zero for the life of the disk.

---

## 🧊 Tainted Means Frozen

So a file is on the taint list. What now?

Today, with one copy, the answer is short: delete the file and its manifest line, `media-add` it again from the original, delete its line from `.tainted`. The runbook has every command.

The interesting part is what "tainted" will mean once the backup exists: **frozen**. The nightly backup reads the taint lists from both machines and excludes those paths. An excluded file is neither copied nor deleted. If the primary copy goes bad, the bad version never reaches the backup, and the good copy sits there untouched until I fix it. Then I delete the line, and the file syncs normally again.

That is check four. It does not run yet. Its script is written, though, and it has opinions.

---

## 🗄️ Check Four: The Backup That Waits

Designed for dell, now waiting for whatever replaces it:

- **The backup pulls, msi never pushes.** On msi, the backup host's SSH key may run exactly one thing: `rrsync -ro /srv/media/pool`. Read-only, and only below the pool. Nothing that ever goes wrong on msi can write to the backup.
- **Both markers, or no backup.** With one primary disk missing, the pool shows half the library. A plain `rsync --delete` would then delete half the backup to match. So the script checks both markers first, and `--max-delete=100` stops any run that wants to delete more than 100 files. A big deliberate cleanup means one run by hand with a higher limit.
- **Unreadable files never delete anything.** When rsync hits a read error on the source, it skips every deletion in that run. The script marks the run as partial in its metrics instead of pretending it was fine.
- **A snapshot after every run.** A read-only btrfs snapshot of each backup disk, keeping the 7 newest plus the 4 newest from Sundays.

The snapshots nearly did not make it, because of a worry I had about space.

---

## 📸 The Snapshot Myth

My worry went like this. I come back from trips with 10 to 30 GB of video. Four weekend trips in a month, 30 days of snapshots, and that is 80 to 100 GB of snapshot overhead on a 2 TB backup.

That is not how btrfs snapshots work.

A snapshot does not copy anything. It shares every block with the live files. It only starts holding space of its own when a block it shares is **deleted or overwritten** in the live copy, because then the snapshot is the last thing still pointing at it.

| What I do in a month | Space the snapshots hold |
| --- | --- |
| Add four trips, 100 GB | About zero: a few MB of metadata |
| Delete or re-export 100 GB of old videos | 100 GB, until the last snapshot holding them expires |

So the trip month costs nothing. Space only lingers when I take things away, and it lingers at most as long as the oldest snapshot. With 7 daily and 4 Sunday snapshots, a mistake can be undone for about a month, and a big deliberate delete frees its space within a month, or right away if I delete the older snapshots by hand.

The myth almost cost me a month of undo. It took one table to bust it.

---

## 🩺 Auditing My Own Plan

Before any of this ran, I went through the whole plan once more, as if a stranger had written it. It found mistakes in my own design:

1. **"A dropped disk comes back by itself."** It does not. After a USB drop, the dead mount stays dead until I unmount it (`umount -l`) and mount it again. The runbook says so now.
2. **"A nightly `rsync --delete`."** With half the pool visible, that deletes half the backup. Hence the markers and `--max-delete` above.
3. **"Scheduled library scans."** A scan while one disk is missing removes that disk's titles, and their watch history with them. Scheduled scans are off; `media-add` starts a scan after each add.
4. **"New files go to the disk with the most free space."** That was mergerfs's `mfs` policy, and it scatters a series across both disks, episode by episode. Lose a disk and every series loses random episodes. `epmfs` puts a file where its folder already is, so a title stays together.
5. **"Two 1 TB disks make 2 TB."** They make about 1.8 TiB, and a backup with snapshots needs room to breathe. The rule now: keep the library under about 80% of the smaller pool, around 1.5 TiB.

Five more mistakes caught on paper, before they could cost a byte. Episode 16 had its bloopers at 4 AM with a terminal open. These were cheaper.

---

## 📊 Which Disk Is Which

The Space used panel on the Jellyfin board looked like this:

```plaintext
/srv/media...   0.218%
/srv/media...   85.0%
/srv/media...   42.6%
```

Three bars and three identical names. The names were cut off before the part that mattered.

The board is built from Python in [my repo](https://github.com/snskArora/lab/blob/4151159c65c1d8b3ee8b78f0844bef673c4bbccb/apps/homelab/monitoring/grafana/dashboards/homelab/homelab-jellyfin.py), so the fix went into the builder: a new helper, `values_table()`, that merges several queries into one table. The bar gauge became a table with short names and real sizes:

| Disk | Used | Free | Size | Used % |
| --- | --- | --- | --- | --- |

`label_replace` turns `/srv/media/990evo` into `990evo`, and the Used % column still draws a coloured bar. The rest of the row got new panels, too:

| Panel | Turns red when |
| --- | --- |
| Media mounts OK (of 3) | Fewer than the T7, the 990 EVO and the pool are mounted and readable |
| Mounted read-only | btrfs switched a disk to read-only |
| Tainted files | Anything is on the taint list |
| btrfs errors (last scrub) | Any error counter is above zero |
| Last checksum check | More than 8 days since `media-verify` ran |
| Last scrub | More than 32 days since `media-scrub` ran |

And "Media disk free (lowest)" in the Health row became "Media pool free," because the 990 EVO at 85% is by design (Episode 16), and the pool is what fills up.

The new panels read numbers the scripts write: each run drops a small `.prom` file into `/var/lib/node-exporter/textfile`. node-exporter only reads that folder if you ask it to, so its HelmRelease got one extra argument. The chart already mounts the host's `/` at `/host/root`, read-only:

```yaml
extraArgs:
  - --collector.textfile.directory=/host/root/var/lib/node-exporter/textfile
```

Then the build script's live check, which runs every query on the board:

```plaintext
homelab/homelab-jellyfin.json: 25 queries with data, 4 empty or failing
   empty: [Tainted files] max(media_tainted_files{node="msi"})
   empty: [btrfs errors (last scrub)] sum(abs(media_btrfs_errors{node="msi"}))
   empty: [Last checksum check] time() - max(media_verify_last_run_timestamp_seconds{node="msi"})
   empty: [Last scrub] time() - max(media_scrub_last_run_timestamp_seconds{node="msi"})
```

Four empty, exactly the four that wait for the scripts' first run. As I write this, `media-verify` is reading 790 GiB for the first time.


---

## 📖 A Runbook for 3 AM Me

Episode 16 happened at 4 AM. 4 AM me does not remember what `umount -l` does, or why it is fine after a USB drop and terrible before a wipe.

So the [runbook](https://github.com/snskArora/lab/blob/6803cd5d960696fb31a630d81fb6098fe72e599f/runbooks/media-disks.md) explains **every command and every flag where it is used**. Adding videos, deleting them, a flagged file, a dropped disk, Jellyfin stuck in ContainerCreating, unplugging safely, btrfs errors, SMART, rebuilding the mounts after a reinstall. Each block has an expected output and a "what each does" list. A taste:

> `umount -l <path>` is a lazy unmount: it detaches the mount at once and finishes cleaning up when nothing uses it any more. Here the device is gone, so a normal unmount would hang or fail. Never use `-l` on a disk you are about to check or wipe.

Nobody reads a runbook until the night they need one. The runbook's job is to be right that night.

---

## 🧠 What This Taught Me

- **A checksum protects what it was computed from.** btrfs guards whatever bytes arrived. Only a comparison with the original proves those bytes were right.
- **Make the safe path the easy path.** `media-add` is one command, and it is also the only path that checks, records, and scans.
- **`>>` and `>` are one character apart.** Keep that character in a script.
- **A check that runs with a disk missing lies.** Every script looks for both markers first.
- **Frozen beats synced.** A bad file that cannot reach the backup is a bad file I can still fix.
- **Snapshots keep what you delete, not what you add.** Size the retention by your deletes.
- **Audit your plan like a stranger wrote it.** On paper, mistakes cost nothing.
- **A panel that hides its names is decoration.**
- **Write the runbook for the worst version of yourself.**

---

## 🚀 What Is Next

The four checks: at the door, every Sunday, every month, and every night. Three run today. The fourth needs a machine.

So, in no particular order, and all of them real:

- **A backup host** for the HDDs, and the first nightly pull.
- **dell's paperwork:** draining it and removing it from the cluster properly.
- **`scripts/15-media-disks.sh`**, which still thinks the T7 is ext4.
- **IPv6 WireGuard**, fully designed, waiting for my ISP. Full bread.
- **Alerting.** Episode 14 put it at the top of the backlog. Episode 15 said it was getting comfortable there. Every panel in this episode is ready to page me the moment alerting exists. It is next. For real this time.

---

## 💬 Final Thoughts

At the start of Episode 15, Jellyfin was a pod on one USB disk that only worked at home. Now my friends stream it from their own flats for zero rupees, it lives on two disks that behave like one, and every file in it has a checksum that remembers the day it arrived.

None of the scripts in this episode are clever. A dry run, a hash, a comparison, an append, a marker file. What makes them work is that they run every time, in the same order, whether I am careful or tired. The careful version of me wrote them so the tired version cannot skip them.

Episode 15 retired the list that used to close these posts. Episode 16 went without one. I missed it. So it is back, starting fresh: one word per episode and it starts where it started.

Popcorn 🍿, for a Netflix and chill that Netflix was not invited to.
