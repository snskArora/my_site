#homelab #jellyfin #btrfs #mergerfs #linux

Hey all 👋

[[🍞 Episode 15 - Full Bread, Zero Rupees, Warp Speed|Episode 15]] ended on a number: the T7 is 83% full.

This episode ends with 1.8 TiB, two SSDs that think they are one, and a T7 that is no longer ext4. In between: a Dell that left the cluster for good, five plans for the same four disks, seventy-nine thousand files checked one by one, and a line in `/etc/fstab` that should never have existed.

Let me show you that line first.

```plaintext
UUID= /srv/media/t7 btrfs noatime,nosuid,nodev,nofail,x-systemd.device-timeout=30s 0 0
```

No UUID. Just `UUID=`, a space, and a mountpoint. It sat in msi's fstab on Sunday night, next to the line it was supposed to replace, waiting for a reboot.

It never got one. How it got there, and why it was harmless, comes later. It is blooper number four. There are five.

---

## 🗂️ Four Disks, One Port

The hardware on the table:

| Disk | Size | Story |
| --- | --- | --- |
| Samsung T7 | 1 TB SSD | Serving Jellyfin from msi, ext4, 83% full |
| Samsung 990 EVO | 1 TB NVMe | A spare, going into a USB enclosure |
| hdd1 | 1 TB, 2.5" | Rescued from an old laptop. NTFS, SMR, retired in Episode 15 |
| hdd2 | 1 TB, 2.5" | Rescued from another old laptop |

Four different brands from four different eras, and every capacity a little different from the next.

And the ports. msi has one USB-C port. dell has one USB-C port too, and [[🛋️ Episode 13 - Moving In|Episode 13]] already gave it to a USB Ethernet adapter, because dell's own Ethernet port is cracked.

The first idea: a hub on msi, every disk on it, RAID the HDDs, done. It survived about five minutes of thinking. A RAID over a USB hub is a RAID whose members take turns leaving. One USB reset, a bumped cable, a power dip when a 2.5" HDD spins up on bus power, and the array drops a disk and starts resyncing. Two bus-powered HDDs on one hub is that power dip on a schedule.

---

## 🔁 Five Plans for Four Disks

In fast forward:

1. **Mirror the HDDs, SSDs for apps.** Safe. Also 1 TB of media, and I wanted 2.
2. **All four disks for Jellyfin.** Two pooled as primary (2 TB), two pooled as a backup (2 TB). Every other volume stays on the laptops' internal SSDs.
3. **RAID0 or mergerfs for "pooled."** RAID0 stripes every file across both disks: one dead disk and the whole library is gone, and one USB hiccup errors the whole array. mergerfs merges two ordinary filesystems into one folder, and each file lives entirely on one disk. A dead disk costs the files on that disk, the rest keeps playing, and each disk still reads on any Linux box. Over USB, it is not close.
4. **Which filesystem.** The first draft said XFS. Then I noticed XFS does not checksum file contents. A silently corrupted video would play its corruption until someone noticed a green smear in a movie. btrfs checksums every block. (Why that matters, and where it is not enough, is the whole of the next episode.)
5. **Primary on msi, backup on dell, nightly.** Not live RAID, which copies a mistake to both sides instantly, but a nightly pull with snapshots. On the other laptop, so one dead machine never takes both copies.

Plan five was good. It had commands, a backup script, systemd timers, and a udev rule for SMR disks, which sometimes go quiet for longer than the kernel likes to wait.

Then, at 3 AM on Sunday, dell went down. Again.

---

## 💀 Dell, Out

The Inspiron's bootloader trouble was back. Episode 13 opened with "The Dell came back." This is the episode where it leaves.

A server that cannot survive a restart is not a server. It is a laptop with opinions.

So dell leaves the cluster (its own chore, coming later), and the plan shrinks to what msi can do alone:

- **Now:** the T7 and the 990 EVO, pooled on msi, 2 TB for Jellyfin.
- **Later:** the backup, on whatever replaces dell. Designed and scripted already, so nothing on msi or in Jellyfin changes when it arrives.
- **Until then:** one copy of everything. That is the honest trade-off, and it is written in the README, so nobody forgets it. Especially me.

---

## 🧈 Butter, Not Ext4

One decision took longer than all the others. The T7 was ext4, with every video on it. With only one copy, the riskiest step in the whole project is wiping it to make it btrfs. So the first msi-only plan avoided that: keep the T7 as ext4, add it to the pool as it is.

Then I decided I wanted btrfs on both disks anyway. A short outage was fine. Even losing watch history would have been fine. (Neither happened, but I did not know that yet.) The conversion is safe as long as one rule holds:

> The T7 does not get wiped until every file on it is proven identical somewhere else.

"Proven" means checksums of the originals, taken before anything moves, and the copy checked against them. Not "rsync finished."

And the exposure is small. After the wipe I am at one copy of everything, which is exactly where keeping ext4 would have left me anyway. The extra risk is the 990 EVO dying in the hour between the wipe and the end of the setup.

btrfs is pronounced "butter FS." Better late than never.

---

## 🔧 Prep

Three things before any disk got touched.

**USB autosuspend off.** By default, Linux may power down a USB device it thinks is idle. A disk that naps is a disk that drops. One kernel parameter in `/etc/default/grub`:

```plaintext
GRUB_CMDLINE_LINUX_DEFAULT="usbcore.autosuspend=-1"
```

`update-grub`, reboot, and `/sys/module/usbcore/parameters/autosuspend` says `-1`. That reboot comes back later, as a ghost.

**mergerfs on a too-new Ubuntu.** mergerfs publishes a `.deb` per Ubuntu release, and the list ended at `plucky` (25.04). `lsb_release -cs` on msi said `resolute`: Ubuntu 26.04 LTS, newer than anything on the page. The rule for picking: a build for an older release runs on a newer one, never the other way round, and mergerfs carries its own FUSE library and needs nothing but glibc. So: check Ubuntu's own package first (`apt policy mergerfs`), and fall back to the `plucky` build.

**A health check.** The 990 EVO, through its enclosure's Realtek bridge chip (`smartctl -d sntrealtek`):

```plaintext
SMART overall-health self-assessment test result: PASSED
Critical Warning:                   0x00
Percentage Used:                    0%
Power On Hours:                     14
Unsafe Shutdowns:                   32
Media and Data Integrity Errors:    0
Namespace 1 Utilization:            165,868,949,504 [165 GB]
```

Fourteen hours on the clock: practically new. 32 unsafe shutdowns out of 89 power cycles: this drive has been yanked out of USB ports a lot. And 165 GB still in use on a drive I thought was empty. That was about to stop being true.

One more thing the health check taught me. Device letters move. The first time I looked, `/dev/sdb` was hdd1. Now `/dev/sdb` was the 990 EVO, and the T7 had moved from `sdc` to `sda`. So from here on, every command names disks by `/dev/disk/by-id/...`, and every fstab line uses `UUID=`. Names that never change.

---

## 💽 The 990 EVO Turns to Butter

```bash
sudo mkfs.btrfs -f -L 990evo -d single -m dup "$N"
```

`-d single` keeps one copy of the data, since it is one disk. `-m dup` keeps **two** copies of the metadata, so btrfs can repair its own damaged metadata from the spare.

```plaintext
Label:              990evo
UUID:               bf48224e-b79e-48fb-acbf-ff0b13fadb19
Filesystem size:    931.51GiB
Block group profiles:
  Data:             single            8.00MiB
  Metadata:         DUP               1.00GiB
Checksum:           crc32c
Devices:
   ID        SIZE  PATH
    1   931.51GiB  /dev/sdb1
```

`/dev/sdb1` is a partition, not the whole disk: my `$N` pointed at the partition. Harmless. Partition 1 spans the disk, and an fstab line by UUID does not care.

The mountpoint gets one trick before anything is mounted on it:

```bash
sudo mkdir -p /srv/media/990evo && sudo chattr +i /srv/media/990evo
```

`chattr +i` makes the empty folder immutable. While no disk is mounted there, nothing can write into it, so a copy can never silently land on msi's own disk. Mounting over it still works. Hold on to that flag. It saves me later.

Then fstab, by UUID, checked before it is trusted:

```bash
echo "UUID=bf48224e-b79e-48fb-acbf-ff0b13fadb19 /srv/media/990evo btrfs noatime,nosuid,nodev,nofail,x-systemd.device-timeout=30s 0 0" | sudo tee -a /etc/fstab
sudo findmnt --verify --tab-file /etc/fstab || sudo cp /etc/fstab.pre-990evo /etc/fstab
```

`findmnt --verify` checks the file without mounting anything, and `||` restores the backup if it finds a problem. `0 parse errors, 0 errors`, plus the warning about `/swap.img` that every Ubuntu fstab carries.

---

## 📦 790 GiB, Proven

Step one: a checksum of every original file on the T7, before anything moves.

```bash
cd /srv/media/t7
find . -path ./lost+found -prune -o -type f -print0 | sort -z | xargs -0 sha256sum > /home/msi/media-manifest.sha256
```

Step two: the copy.

```plaintext
847,952,190,685B 100%    387MB/s    0:36:28 (xfr#78909, to-chk=0/91361)
```

848 GB, 78,909 files, 36 minutes, 387 MB/s over a 5 Gbps USB link. No errors.

Step three: check the copy against the originals. Here is what I typed:

```plaintext
root@msi:/srv/media/t7# rsync ... /srv/media/t7/ /srv/media/990evo/data/ && cd /srv/media/990evo/dat
bash: cd: /srv/media/990evo/dat: No such file or directory
root@msi:/srv/media/t7# sha256sum -c --quiet ~/media-manifest.sha256 && echo "ALL GOOD"
sha256sum: /root/media-manifest.sha256: no properly formatted checksum lines found
```

**Blooper one:** `dat`, not `data`. The `cd` failed, so I was still standing in the T7. Had the check run, it would have proudly verified the T7 against itself.

**Blooper two:** that prompt says `root@`. In a root shell, `~` means `/root`, not `/home/msi`, and `/root` happened to hold an empty leftover file with the same name, from an earlier attempt. The error was right about that file. It was the wrong file.

Two typos, zero damage, because the check refuses to say ALL GOOD unless it actually reads every file. With the full path, from the right folder:

```bash
cd /srv/media/990evo/data && sha256sum -c --quiet /home/msi/media-manifest.sha256 && echo "ALL GOOD"
```

`ALL GOOD`, and the file count matched the manifest.


---

## 🚪 The Call Is Coming From Inside the House

Now Jellyfin goes down, and the T7 gets unmounted.

```plaintext
umount: /srv/media/t7: target is busy.
```

Something was using it. I went looking for what. The answer was in my own prompt:

```plaintext
msi@msi:/srv/media/t7$
```

My terminal was standing inside the disk I was trying to unmount. `cd /`, and the disk was free.

**Blooper three.** It gets better.

---

## 🧾 The Line With No UUID

The reformat was one block of commands: back up fstab, delete the old ext4 line, wipe the T7, format it, read its new UUID into `$T7_UUID`, append the new line.

I ran it right after the unmount had failed, in a shell where `$T`, the path to the T7, was not set. So:

- `wipefs -a "$T"` and `mkfs.btrfs "$T"` were handed an empty path, and failed. Nothing was wiped.
- `blkid ... "$T"` returned nothing, so `$T7_UUID` was empty.
- The append did not check. It wrote `UUID= /srv/media/t7 btrfs ...` into fstab.

**Blooper four.** The line from the top of the post.

The second attempt had `$T` set, the disk unmounted, and a bouncer on the append:

```bash
[ ${#T7_UUID} -eq 36 ] && echo "UUID=$T7_UUID /srv/media/t7 btrfs ..." | sudo tee -a /etc/fstab
```

A UUID is exactly 36 characters long. Anything else, empty included, does not get in.

The wipe went through this time, and this is the entire funeral of an ext4 filesystem:

```plaintext
/dev/disk/by-id/usb-Samsung_PSSD_T7_...-part1: 2 bytes were erased at offset 0x00000438 (ext4): 53 ef
```

Two bytes. `0xEF53` is ext4's magic number, the two bytes that say "I am ext4" (stored little-endian, hence `53 ef`). Erase them, and the disk stops claiming to be anything.

```plaintext
Label:              t7
UUID:               902697a2-7d43-410b-beea-86870d4b0fe5
```

The bouncer let the real UUID in. But a bouncer guards the door. It does not clean up what got in earlier:

```plaintext
   [W] target specified more than once
   [W] unreachable source: UUID=: No such file or directory
ERROR: Could not create subvolume: Inappropriate ioctl for device
```

Two fstab lines for `/srv/media/t7`, and the broken one came first. `mount` picked it, pointed at nothing, and the T7 stayed unmounted. The next command tried to create a btrfs subvolume at `/srv/media/t7/data`, which, with nothing mounted there, meant on msi's own system disk. btrfs refused, because msi's system disk is not btrfs. And even a plain `mkdir` would have hit the immutable flag from earlier. `chattr +i`, doing its one job.

To make it complete: the second attempt's "back up fstab" step had copied the broken line into the backup, too. A backup of a mistake is still the mistake.

The fix: delete that line, check, mount.

```bash
sudo sed -i '\|^UUID= /srv/media/t7 |d' /etc/fstab
```

```plaintext
17:UUID=bf48224e-b79e-48fb-acbf-ff0b13fadb19 /srv/media/990evo btrfs noatime,nosuid,nodev,nofail,x-systemd.device-timeout=30s 0 0
18:UUID=902697a2-7d43-410b-beea-86870d4b0fe5 /srv/media/t7 btrfs noatime,nosuid,nodev,nofail,x-systemd.device-timeout=30s 0 0
0 parse errors, 0 errors, 2 warnings
/srv/media/t7 /dev/sda1 btrfs  rw,nosuid,nodev,noatime,ssd,space_cache=v2,subvolid=5,subvol=/
Create subvolume '/srv/media/t7/data'
```

Two lines, two UUIDs, zero errors.

---

## 🏊 The Pool

With both disks btrfs and mounted by UUID, the last fstab line merges them:

```plaintext
/srv/media/t7/data:/srv/media/990evo/data /srv/media/pool fuse.mergerfs allow_other,category.create=epmfs,moveonenospc=true,minfreespace=20G,dropcacheonclose=true,fsname=media-pool,nofail,x-systemd.requires-mounts-for=/srv/media/t7,x-systemd.requires-mounts-for=/srv/media/990evo 0 0
```

The options that matter:

| Option | What it does |
| --- | --- |
| `category.create=epmfs` | A new file goes where its folder already exists, on the disk with more free space. A title's files stay together |
| `minfreespace=20G` | No new file on a disk with less than 20 GiB free |
| `moveonenospc=true` | If a disk fills up mid-write, the file moves to the other disk and the write continues |
| `x-systemd.requires-mounts-for` (once per disk) | The pool mounts only after both disks, and not at all if either one is missing |
| `allow_other` | Users other than root, including Jellyfin and me, can use it |

`requires-mounts-for` is the important one. **Half a pool never appears.** If a disk is missing at boot, `/srv/media/pool` stays an empty, immutable folder, and Jellyfin's hostPaths, all `type: Directory`, refuse to start the pod. Jellyfin can never scan half a library and conclude the other half was deleted.

Each disk also carries a marker file, `.branch-t7` on the T7 and `.branch-990evo` on the 990 EVO. Through the pool both are visible. When one is missing, that disk has dropped out, and every script checks for both before it touches anything.

And since the T7 came back empty, I copied the 990 EVO's top-level folder names onto it. `epmfs` only places a file on a disk where its folder already exists. Without those folders, every new title would pile onto the 990 EVO until it was full, with an empty T7 sitting right next to it.

---

## 🎬 Jellyfin, Back (Eventually)

The pod side was designed not to notice anything. Inside the pod, the paths stay `/media/t7/mvs`, `/media/t7/videos` and the rest, exactly as before. Only the host side moves, from `/srv/media/t7/<folder>` to `/srv/media/pool/<folder>`. Same paths, same library, same watch history, nothing to rescan.

That was the plan. Here is what happened:

```plaintext
NAME                       READY   STATUS              RESTARTS   AGE
jellyfin-bb6556977-ht8qr   0/1     ContainerCreating   0          56s
jellyfin-bb6556977-m2cgv   0/1     Unknown             0          5d
...
Warning  FailedMount  kubelet  MountVolume.SetUp failed for volume "t7-mvs" : hostPath type check failed: /srv/media/t7/mvs is not a directory
```

Two problems in one screenshot.

**Blooper five: the commit without the change.** The commit message said "serve Jellyfin from the mergerfs pool." The commit contained twelve new files under `scripts/media/` and not one line of `helmrelease.yaml`. So Flux redeployed the **old** paths, and `/srv/media/t7/mvs` no longer exists: the T7's files live under `/srv/media/t7/data` now. And `type: Directory`, there since the day Jellyfin moved in, did exactly what it was put there for. No folder, no pod. Jellyfin stayed down instead of coming up to an empty library and "cleaning up" every title.

**The wrong reconcile.** My go-to was `flux reconcile helmrelease jellyfin --with-source`. That only refreshes the Helm chart. The HelmRelease lives in my repo, and my repo is applied by the `apps` Kustomization:

```bash
flux reconcile kustomization apps --with-source
```

**The ghost.** `jellyfin-...-m2cgv`, `Unknown`, five days old, most likely stranded by msi's GRUB reboot that morning. Jellyfin uses the `Recreate` strategy, which waits for old pods to disappear before starting a new one, and this one was never going to disappear on its own:

```bash
kubectl -n media delete pod jellyfin-bb6556977-m2cgv --force --grace-period=0
```

Then the real commit ([`51fc784`](https://github.com/snskArora/lab/commit/51fc784180c651abd91af3667d84472b69a840f7)), the right reconcile, the ghost gone, and Jellyfin came back on the pool.


Two Jellyfin settings changed too, both because of the pool: real-time monitoring off, and the scheduled library scan's triggers removed. A scan that runs while one disk has dropped would see half the titles missing and remove them. Scans now happen only when I add something.

---

## 📊 The Board Agrees

Grafana's Jellyfin board, right after:

| Disk | Space used |
| --- | --- |
| t7 | 0.2% |
| 990evo | 85% |
| pool | 42.6% |

Lopsided on purpose. Everything from the old T7 lives on the 990 EVO, and new titles go to the emptier T7 first. The number that matters is the pool's.

That panel also had a bug: the names were cut off at `/srv/media...`, so the screenshot was more of a guessing game than a dashboard. That one, and a few more things, is next.

---

## 🧠 What This Taught Me

- **A RAID over USB is a RAID whose members take turns leaving.** Prefer a pool where a dropped disk costs its own files, not the whole array.
- **A server that cannot survive a restart is not a server.**
- **Prove the copy before you wipe the original.** Checksums of the originals, taken first. "rsync finished" is not proof.
- **Name disks by what never changes.** `sdb` was two different disks in one night. The UUIDs were not.
- **Guard every append to a config file.** `[ ${#UUID} -eq 36 ] &&` costs one line and keeps a line with no UUID out of fstab.
- **A bouncer does not clean up.** After a failed attempt, look at what it already left behind before trying again.
- **Make empty mountpoints immutable.** `chattr +i` turned "wrote to the system disk by mistake" into an error message.
- **Check your prompt before you unmount.** `msi@msi:/srv/media/t7$` is a confession.
- **Read the commit, not just its message.**
- **`type: Directory` on a hostPath is a safety net, not a nuisance.**

---

## 🚀 What Is Next

The pool works. "Works" is not the same as "safe," and there is still one copy of everything.

btrfs checks every block it reads. So a corrupted video gets caught, right?

Not if it was corrupted on its way in. Next episode: a manifest, a weekly check, a taint list, a backup that is waiting for a machine, and a Grafana panel that finally says which disk is which. [[🧾 Episode 17 - Checksum and Chill]].

Also waiting: dell's paperwork (leaving a cluster is a chore of its own), and `scripts/15-media-disks.sh`, which still believes the T7 is ext4.

---

## 💬 Final Thoughts

Four disks, five plans, one Dell down, and the plan that shipped uses two of them. That is not wasted planning. Every plan before the last one taught the last one something: no RAID over USB, checksums over hope, the backup on another machine the moment there is another machine.

And five bloopers in one night did no damage, because every step had a check that did not care how tired I was. The checksum check would not say ALL GOOD without reading the files. An empty variable made `wipefs` fail instead of guessing a disk. `findmnt --verify` complained about a line with no UUID. `chattr +i` would not let a subvolume land on the system disk. `type: Directory` would not start Jellyfin on a missing path.

I made the mistakes. The guardrails caught every one of them.
