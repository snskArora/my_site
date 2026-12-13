#homelab #jellyfin #btrfs #mergerfs #linux

Hey all 👋

On Sunday night I wiped the disk that held every video I own. On purpose.

I also made five separate mistakes while doing it, each one typed by my own hands, at least two of them as root. The library came through without a scratch.

I'd love to tell you that was skill.

Let's spread it out.

---

## 🗂️ Four Disks, One Port

[[🍞 Episode 15 - Full Bread, Zero Rupees, Warp Speed|Episode 15]] ended with the T7 at 83% full. The hardware on the table:

| Disk | Size | Story |
| --- | --- | --- |
| Samsung T7 | 1 TB SSD | Serving Jellyfin from msi, ext4, 83% full |
| Samsung 990 EVO | 1 TB NVMe | A spare, going into a USB enclosure |
| hdd1 | 1 TB, 2.5" | Rescued from an old laptop. NTFS, SMR, already retired once |
| hdd2 | 1 TB, 2.5" | Rescued from another old laptop |

Four brands, four eras, and no two capacities quite the same. A drawer's worth of storage, basically.

And the ports. msi has one USB-C port. dell has one too, and it's taken by a USB Ethernet adapter, because dell's own Ethernet port is cracked.

The first idea was a hub on msi, every disk on it, RAID the HDDs, done. It survived about five minutes of thinking. A RAID over a USB hub is a RAID whose members take turns leaving: one bumped cable, one power dip when a bus-powered HDD spins up, and the array drops a disk and starts resyncing.

---

## 🔁 Plan Five of Five

The plans, in fast forward. Mirror the HDDs: safe, but 1 TB of media, and I wanted 2. All four disks for Jellyfin, then: two pooled as the primary, two pooled as a backup. Pooled how? RAID0 stripes every file across both disks, so one dead disk takes the whole library with it. mergerfs merges two ordinary filesystems into one folder, and each file lives entirely on one disk, so a dead disk costs only its own files. Over USB, that isn't close.

Which filesystem? The first draft said XFS, until I noticed XFS doesn't checksum file contents. A silently corrupted video would simply play its corruption. btrfs checksums every block.

And the backup goes on dell, pulled nightly, with snapshots, so one dead machine never takes both copies.

Plan five was good. It had commands, a backup script, and systemd timers.

Then dell went down. Again.

---

## 💀 Dell, Out

The Inspiron's bootloader trouble was back. [[🛋️ Episode 13 - Moving In|Episode 13]] opened with "The Dell came back." This is the episode where it leaves.

A server that can't survive a restart isn't a server. It's a laptop with opinions.

So the plan shrank to what msi can do alone: the T7 and the 990 EVO, pooled, 2 TB for Jellyfin. The backup comes later, on whatever replaces dell. Until then there's one copy of everything, and that trade-off is written in the README so nobody forgets it. Especially me.

---

## 🧈 I Can't Believe It's Not Ext4

One decision took longer than all the others. The T7 was ext4, with every video on it, and making it btrfs means wiping it. I decided I wanted btrfs on both disks anyway, under one rule:

> The T7 does not get wiped until every file on it is proven identical somewhere else.

"Proven" means checksums of the originals, taken before anything moves, and the copy checked against them. Not "rsync finished".

btrfs is pronounced "butter FS", by the way. Better late than never.

Before any disk got touched, msi got one kernel parameter, `usbcore.autosuspend=-1`, because a USB disk that naps is a disk that drops. It also got the reboot to apply it.
The 990 EVO went first. Its health check, through the enclosure's bridge chip:

```plaintext
Power On Hours:                     14
Unsafe Shutdowns:                   32
Namespace 1 Utilization:            165,868,949,504 [165 GB]
```

Fourteen hours on the clock: practically new. Thirty-two unsafe shutdowns out of 89 power cycles: this drive has been yanked out of a lot of USB ports. And 165 GB in use on a drive I thought was empty, which was about to stop being a problem.

The health check taught me one more thing. The first time I looked, `/dev/sdb` was hdd1. Now `/dev/sdb` was the 990 EVO. Device letters are seats on a bus, so from here on every command names disks by `/dev/disk/by-id/`, and every fstab line uses `UUID=`.

Then `mkfs.btrfs`, with two copies of the metadata (`-m dup`) so btrfs can repair its own bookkeeping, and one trick on the mountpoint before anything gets mounted there:

```bash
sudo mkdir -p /srv/media/990evo && sudo chattr +i /srv/media/990evo
```

`chattr +i` makes the empty folder immutable. While no disk is mounted on it, nothing can write into it, so a copy can never silently land on msi's own system disk.

---

## 📦 Typo, Typo, All Good

A checksum of every original file on the T7, before anything moves:

```bash
cd /srv/media/t7
find . -path ./lost+found -prune -o -type f -print0 | sort -z | xargs -0 sha256sum > /home/msi/media-manifest.sha256
```

Then the copy: 848 GB, 78,909 files, 36 minutes, no errors. Then the check. Here's what I typed:

```plaintext
root@msi:/srv/media/t7# rsync ... /srv/media/t7/ /srv/media/990evo/data/ && cd /srv/media/990evo/dat
bash: cd: /srv/media/990evo/dat: No such file or directory
root@msi:/srv/media/t7# sha256sum -c --quiet ~/media-manifest.sha256 && echo "ALL GOOD"
sha256sum: /root/media-manifest.sha256: no properly formatted checksum lines found
```

**Blooper one:** `dat`, not `data`. The `cd` failed, so I was still standing in the T7. Had the check run, it would've proudly verified the T7 against itself, which is marking your own homework with your own homework.

**Blooper two:** that prompt says `root@`. In a root shell, `~` is `/root`, and `/root` happened to hold an empty leftover file with the same name. The error was right about that file. It was the wrong file.

Two typos, zero damage, because the check refuses to say ALL GOOD unless it actually reads every file. With the full path, from the right folder: `ALL GOOD`.


---

## 🚪 The Call Is Coming From Inside the Mount

Jellyfin goes down, and the T7 gets unmounted.

```plaintext
umount: /srv/media/t7: target is busy.
```

Something was using it. I went hunting for the culprit, and the culprit was in my own prompt:

```plaintext
msi@msi:/srv/media/t7$
```

My terminal was standing inside the disk I was trying to unmount. I was sawing the branch I sat on, and the branch said no.

**Blooper three.** `cd /`, and the disk was free. It gets better.

---

## 🧾 Return to Sender

The reformat was one block of commands: back up fstab, delete the old line, wipe the T7, format it, read its new UUID into a variable, append the new line. I ran it right after the failed unmount, in a shell where `$T`, the path to the T7, wasn't set. So `wipefs` and `mkfs.btrfs` were handed an empty path and failed. Nothing was wiped. `blkid` returned nothing, so the UUID variable was empty too.

The append didn't check. It wrote this into fstab:

```plaintext
UUID= /srv/media/t7 btrfs noatime,nosuid,nodev,nofail,x-systemd.device-timeout=30s 0 0
```

No UUID. Just `UUID=`, a space, and a mountpoint: an envelope addressed to "Dear ," and posted anyway, waiting for the next reboot to deliver it.

**Blooper four.** The second attempt had `$T` set, the disk unmounted, and a tape measure on the append:

```bash
[ ${#T7_UUID} -eq 36 ] && echo "UUID=$T7_UUID /srv/media/t7 btrfs ..." | sudo tee -a /etc/fstab
```

A UUID is exactly 36 characters long. Anything else, empty included, doesn't get in.

The wipe went through this time, and this is the entire funeral of an ext4 filesystem:

```plaintext
/dev/disk/by-id/usb-Samsung_PSSD_T7_...-part1: 2 bytes were erased at offset 0x00000438 (ext4): 53 ef
```

Two bytes. `0xEF53` is ext4's magic number, the two bytes that say "I am ext4". Erase them, and the disk stops claiming to be anything.

The tape measure let the real UUID in. It doesn't sweep up what got in earlier, though:

```plaintext
   [W] target specified more than once
   [W] unreachable source: UUID=: No such file or directory
ERROR: Could not create subvolume: Inappropriate ioctl for device
```

Two fstab lines for `/srv/media/t7`, and the broken one came first. `mount` picked it, pointed at nothing, and the T7 stayed unmounted. So the next command tried to create a btrfs subvolume on what was really msi's own system disk. btrfs refused, because that disk isn't btrfs, and even a plain `mkdir` would've bounced off the immutable flag. `chattr +i`, doing its one job.

For completeness: the second attempt's "back up fstab" step had faithfully copied the broken line into the backup. A backup of a mistake is still the mistake.

One `sed` to delete the line, one `findmnt --verify`, and: two lines, two UUIDs, zero errors.

---

## 🏊 No Half Pools

With both disks on btrfs, one last fstab line merges them (trimmed here):

```plaintext
/srv/media/t7/data:/srv/media/990evo/data /srv/media/pool fuse.mergerfs category.create=epmfs,...,x-systemd.requires-mounts-for=/srv/media/t7,x-systemd.requires-mounts-for=/srv/media/990evo 0 0
```

Two options earn their place. `epmfs` puts a new file on the disk where its folder already exists, so a title's files stay together. (The T7 came back empty, so I copied the folder names onto it. Otherwise every new title would've piled onto the 990 EVO while an empty T7 watched.)

`requires-mounts-for` is the important one: **half a pool never appears.** If a disk is missing at boot, `/srv/media/pool` stays an empty, immutable folder and Jellyfin refuses to start. It can never scan half a library and conclude the other half was deleted.

---

## 🎬 Commitment Issues

Inside the pod, every path stays the same; only the host side moves to the pool. Same library, same watch history, nothing to rescan. That was the plan.

```plaintext
Warning  FailedMount  kubelet  MountVolume.SetUp failed for volume "t7-mvs" : hostPath type check failed: /srv/media/t7/mvs is not a directory
```

**Blooper five: the commit without the change.** The message said "serve Jellyfin from the mergerfs pool." The commit contained twelve new files under `scripts/media/` and not one line of the HelmRelease. So Flux redeployed the old paths, which no longer exist, and `type: Directory` did what it was put there for: no folder, no pod. Jellyfin stayed down instead of coming up to an empty library and "cleaning up" every title.

Two smaller potholes on the way out. My go-to `flux reconcile helmrelease ... --with-source` only refreshes the chart; the file I'd changed is applied by the `apps` Kustomization. And a five-day-old pod stuck in `Unknown`, most likely stranded by that morning's reboot, was blocking the new one and needed a forced delete.

Then the real commit ([`51fc784`](https://github.com/snskArora/lab/commit/51fc784180c651abd91af3667d84472b69a840f7)), the right reconcile, and Jellyfin came back on the pool.


One Jellyfin setting changed for good: scheduled library scans are off. A scan while one disk has dropped would see half the titles missing and remove them, so scans now happen only when I add something.

---

## 🧠 What This Taught Me

- **Prove the copy before you wipe the original.** Checksums of the originals, taken first; "rsync finished" is not proof.
- **Name disks by what never changes.** `sdb` was two different disks in one night.
- **Guard every append to a config file.** One length check keeps a line with no UUID out of fstab.
- **After a failed attempt, look at what it left behind.** The retry was correct, and the leftovers beat it anyway.
- **Read the commit, not just its message.**

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Checksum every file before a move | `find . -type f -print0 \| sort -z \| xargs -0 sha256sum > manifest.sha256` |
| Check a copy against it | `cd <copy> && sha256sum -c --quiet /full/path/manifest.sha256 && echo "ALL GOOD"` |
| Make an empty mountpoint unwritable | `sudo chattr +i <mountpoint>` |
| Check fstab without mounting anything | `sudo findmnt --verify --tab-file /etc/fstab` |
| Append a line only if the UUID is real | `[ ${#UUID} -eq 36 ] && echo "UUID=$UUID ..." \| sudo tee -a /etc/fstab` |
| Reconcile a change that lives in your own repo | `flux reconcile kustomization apps --with-source` |

## 🚀 What's Next

The pool works: 1.8 TiB, two SSDs that think they're one, and still one copy of everything. Grafana agrees, though its disk panel cuts all three names off at `/srv/media...`, which is more guessing game than dashboard.

So next the library gets some proof of its own: a checksum for every file from before it arrived, a weekly check, and a panel that says which disk is which. That's [[🧾 Episode 17 - Checksum and Chill|Episode 17]].

## 💬 Final Thoughts

I spent a night walking into glass doors I'd installed myself. Every one of them held. The checksum check wouldn't say ALL GOOD on faith, an empty variable made `wipefs` fail instead of guess, and `chattr +i` kept my mess off the system disk. I made the mistakes. The guardrails did the rest.
