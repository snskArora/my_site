#networking #design #linux

# Durable State: Write-Ahead Logs and Crash Recovery

> [!abstract] What you will learn
> - Which parts of a protocol's state must survive a crash, and how to avoid storing the rest.
> - What `fsync`, `fdatasync`, `O_DSYNC` and `O_DIRECT` guarantee on Linux, and what they do not.
> - Why a failed `fsync` must not be retried, and what to do instead.
> - How to design a write-ahead log: record format, checksums, torn writes, segments, snapshots and truncation.
> - How etcd, Kafka, PostgreSQL and SQLite lay out their logs, and why they differ.
> - How one flush can serve many requests, with the latency and throughput sums.
> - How security protocols keep counters and nonces from repeating after a restart.
> - How to test recovery by generating every state that a crash can leave behind.

## Summary

A protocol message is often a promise. A vote says "I will not vote for anyone else in this term". An acknowledgement says "you may forget this, I have it". A packet number says "I have never used this number with this key". The other side relies on the promise, so the sender must still keep it after a crash. State that survives a crash or a power cut is called **durable**.

The basic rule is one line: **make it durable first, then speak.** The rest of this file is about doing that correctly and cheaply.

The usual tool is a **write-ahead log** (WAL): a file to which records are only appended. Before the program acts on a change, it appends a record of the change and forces it to storage. After a crash it reads the log from a known point and repeats the changes. Appending is fast, one flush can cover many records, and an unfinished write can only damage the end.

| Question | Short answer |
|---|---|
| What must be stored? | Whatever another party relies on after you sent the message |
| When? | Before the message leaves |
| Is `write()` enough? | It survives a crash of the process, not of the machine |
| Which call? | `fdatasync` on the file, plus `fsync` on the directory after creating or renaming a file |
| The flush failed. Retry? | No. Stop, restart, and recover from what is on the device |
| How do you find the end of the log? | A length, a checksum and a position check in every record |
| How do you make it fast? | One flush for all requests that are waiting |
| How do you know it works? | Simulate a crash at every step, then run recovery |

[[47 - State Replication, Consensus and Storage Protocols]] explains why votes and log entries matter and how copies on other machines can replace a disk. [[48 - Byzantine and Leaderless Consensus and Distributed Transactions]] adds protocols that must store more, such as prepared transactions. [[54 - Implementing a Protocol]] covers the program structure and deterministic simulation. This file covers the storage between them.

> [!info] What was used as evidence
> The rules come from RFCs, POSIX (the standard for Unix-like system interfaces) and the Linux man-pages project (release 6.20). Kernel behaviour was read in Linux v7.4. The log formats come from etcd v3.7.5, Kafka 4.4.0, PostgreSQL 19.0 and the SQLite file format document. They are illustrations, not standards.

## What must be durable

### The test

For each message, ask: *if I crash right after sending this and forget everything, can someone be harmed?* If yes, the state behind the message must be stored before the message is sent.

| Message or action | Store first | What breaks otherwise | Source |
|---|---|---|---|
| A vote in Raft | Term and vote | Two votes in one term, so two leaders | Raft paper, figure 2 |
| Acknowledging a Raft log entry | The entry | A "committed" entry can vanish | Raft paper, figure 2 |
| An NFS (Network File System) write reply marked stable | The data, and the metadata needed to read it | The client discards its copy, and the data is gone | RFC 8881, section 18.32 |
| A packet encrypted with a long-lived key | A counter value at or above the one used | The same nonce is used twice | RFC 5116, section 3.1 |
| A stateful hash-based signature (LMS) | The next unused leaf number | One-time key used twice, so signatures may be forged | RFC 8554, section 5.4.1 |
| An SNMPv3 (network management) message after a reboot | The incremented boot counter | Old messages are accepted again | RFC 3414, section 2.2.2 |

LMS (Leighton-Micali Signatures) is a signature scheme in which each small key may sign once. RFC 8554 states the order as a requirement: the incremented number must be stored "before releasing the signature". It is the purest example of the rule.

Some state needs no such care:

- **State that both sides can rebuild.** A TCP or QUIC connection is lost in a restart, and both sides open a new one.
- **State that is only a hint.** Examples are round-trip time estimates, caches and a peer's last address. An old value costs time, not correctness.
- **State that later traffic repeats.** In Raft the commit index may be lost, because a new leader's messages restore it. The etcd raft library asks for a flush when the term, the vote or the entries change, and not when only the commit index changes (`MustSync()` in `rawnode.go`).

### Do you need to store it at all?

A disk write on the critical path is expensive. Protocol designers have found six ways to avoid it or make it rare.

| Technique | How it works | Cost | Example |
|---|---|---|---|
| **New identity** | Throw away the keys and start a new session | A handshake, and good randomness | TLS, QUIC, WireGuard session keys |
| **Boot counter** | Store one number per restart. Combine it with a counter in memory | One write per boot | `snmpEngineBoots` |
| **Clock** | Use the time as a number that only grows | Fails if the clock goes back | The timestamp in WireGuard's first handshake message ([[16 - Tunnels and Overlays]]) |
| **Reserve ahead** | Store a limit above the numbers in use, and jump to it after a crash | Some numbers are skipped | OSCORE, RFC 8613, appendix B.1.1 |
| **Wait** | Stay silent until all old messages must have expired | Time after each restart | TCP quiet time, RFC 9293, section 3.4.3 |
| **Ask a peer** | Run a recovery exchange with a fresh random value before taking part | A round trip, and live peers | OSCORE with the Echo option; Viewstamped Replication |

RFC 9293 still describes the quiet time: a host that lost its sequence numbers should send nothing for one maximum segment lifetime, taken as 2 minutes. The same RFC says that it is rarely needed today. Random initial sequence numbers and ports have made confusion unlikely. That is the first technique replacing the fifth.

> [!tip] Look for the cheapest row that works
> **Rule of thumb.** Prefer a new identity, then a boot counter, then reserving ahead. Use a flush per message only when the message itself carries new information that must not be lost. To check your choice, write down what happens if the machine restarts twice in one second.

## What Linux guarantees

### The layers between `write()` and the medium

```mermaid
flowchart TD
  A["Application buffer"] -->|"write()"| B["Page cache in kernel memory"]
  B -->|"fsync, fdatasync, or background writeback"| C["Drive's volatile cache"]
  C -->|"cache flush, or a write with FUA"| D["Non-volatile medium"]
  A -.->|"O_DIRECT skips the page cache"| C
```

- A crash of the **process** loses only the application buffer. The page cache belongs to the kernel.
- A crash of the **kernel** or a power cut also loses the page cache.
- A **power cut** also loses the drive's cache, if that cache is volatile.

This explains a common false result. Killing a process with `SIGKILL` and finding all data intact proves nothing about `fsync`.

A drive with a volatile write cache reports a write as complete before the data is on the medium. The kernel therefore needs two tools (`Documentation/block/writeback_cache_control.rst`). A **cache flush** pushes everything already completed to the medium. **Force Unit Access** (FUA) marks one write that must not be reported complete until it is there.

### The calls

| Call or flag | What it guarantees on success | What it does not do |
|---|---|---|
| `write()` | Later reads on this machine see the data | Nothing about a crash |
| `fsync(fd)` | Data and all metadata of the file are on the device, including a flush of the disk cache | Does not necessarily store the file's name in its directory |
| `fdatasync(fd)` | The same, but only the metadata needed to read the data back. A new file size counts, a new timestamp does not | As above |
| `O_DSYNC`, or `RWF_DSYNC` on one `pwritev2()` | Each write behaves as if followed by `fdatasync()`. `RWF_DSYNC` covers only the range written | Cannot group several writes under one flush |
| `O_SYNC` | Each write behaves as if followed by `fsync()` | As above |
| `O_DIRECT` alone | The kernel tries to pass the data straight to the device, around the page cache | **Not durable.** Without `O_SYNC` or `O_DSYNC`, the drive cache is not flushed and metadata may be missing |
| `sync_file_range()` | Starts or waits for writing pages | Writes no metadata and flushes no drive cache. Its man page calls it "extremely dangerous" |
| `fsync(dirfd)` | Names created, renamed or removed in the directory are on the device | Nothing about the contents of the files |
| `close()` | Nothing about storage | Data may still be only in memory |

These rows are from the man pages `fsync(2)`, `open(2)`, `readv(2)`, `sync_file_range(2)` and `write(2)`. The last-but-one row follows from `fsync(2)`, which asks for an explicit `fsync()` on the directory.

POSIX is weaker than Linux. Its rationale for `fsync` says that a "null implementation is permitted", for example where a system cannot assure non-volatile storage. Durability is thus a property of your whole stack, not of the function name.

> [!warning] An overlay mount can switch durability off
> Linux overlayfs, which container runtimes use to build a container's root file system, has a mount option called `volatile`. With it, all sync calls to the upper file system are omitted (`Documentation/filesystems/overlayfs.rst`). `fsync` returns success and stores nothing. Keep protocol state on a real volume, and check the mount options there.

### Order is not guaranteed either

Between two flushes, the file system and the drive may store writes in any order. If you write record 1 and then record 2 with no flush between them, a crash can leave record 2 without record 1.

Pillai and others (OSDI 2014) tested six Linux file systems in 16 configurations and found that atomicity and ordering vary widely, even between modes of the same file system. They then checked eleven applications, among them databases and version control systems, and found 60 weaknesses. Many of them came from assuming an order that nobody had promised. Kernels have changed since. The lesson has not: rely only on what the man page states.

What you may assume:

- **A single sector overwrite is atomic.** This is common practice rather than a promise. The same study observed it on all tested file systems, but warned that it might not hold on future devices.
- **Anything larger can be torn.** A **torn write** is one in which some sectors are new and others are old.
- **`rename()` replaces a name atomically** for running programs (`rename(2)`). Whether the new name survives a crash depends on the directory flush.

Linux 6.11 added `RWF_ATOMIC`, a flag for `pwritev2()` that asks for a write that is never torn. The size must be a power of two within the limits that `statx()` reports, the offset must be aligned to it, and the file system and device must support it. On ext4 it needs direct I/O and a capable device (`Documentation/filesystems/ext4/atomic_writes.rst`). It removes tearing. It does not add durability, so a flush is still needed. A log with checksums does not need it.

### Replacing a small file safely

For a few bytes of state that change rarely, a log is not needed. Write a new file and swap the names:

1. Create a temporary file in the same directory, and write the full contents.
2. `fsync` the temporary file.
3. `rename` it over the old name.
4. `fsync` the directory.

Without step 2, the new name may point to an empty file after a crash. Without step 4, the old contents may come back. Old contents mean an old vote or an old counter, which is the failure this file is about.

Kafka stores its controller's vote this way: a JSON file is written, synced, renamed, and the parent directory is flushed (`FileQuorumStateStore.java` and `Utils.java`). PostgreSQL has one helper, `durable_rename()`, which does all the steps and also syncs the file under its new name.

ext4 detects the pattern without step 2 and forces the data out before the rename is committed (option `auto_da_alloc`, on by default). Its documentation says that this exists because "many broken applications" skip `fsync()`. Do not depend on it.

### When the flush fails

If `fsync` returns an error, the natural reaction is to call it again. On Linux this is wrong.

Rebello and others (USENIX ATC 2020) injected single write errors under ext4, XFS and Btrfs on Linux 5.2.11. All three file systems marked the failed pages as clean. The next `fsync` found nothing to write and returned success, although the data was never stored.

| After one failed data block | ext4 (ordered mode) and XFS | Btrfs |
|---|---|---|
| Page state | Clean | Clean |
| What a read returns while the page is cached | The new data, which is not on disk | The old data |
| What a read returns later | The old contents of the block | The old data |
| Second `fsync` | Success | Success |

The kernel's documentation describes the same contract. After an error has been reported once on a file descriptor, later calls return 0 unless a new error occurs (`Documentation/filesystems/vfs.rst`). Since Linux 4.13, every descriptor that was open when the error happened gets the error once (`fsync(2)`). In Linux v7.4, ext4 still records the error and ends the write without marking the page dirty again (`fs/ext4/page-io.c`).

PostgreSQL had retried failed flushes for about 20 years before a user lost data. Since version 12, and in updates to older versions, it crashes on purpose and recovers from its log. The setting is `data_sync_retry`, off by default.

> [!danger] The rule for a failed flush
> Treat the file's contents after its last successful flush as unknown. Do not send the reply. Do not retry on the same descriptor. Stop the process and recover, or give up the replica. etcd exits when saving its log fails (`server/etcdserver/raft.go`).

Even stopping has a gap. After the restart, the page cache may still hold the record that is not on disk. Recovery reads it, accepts it, and the program tells others that it is durable. The paper found this effect in LevelDB, SQLite and PostgreSQL, and advises applications to recover from the on-disk contents. Two defences:

- **Read the log with `O_DIRECT` during recovery**, so that the device answers and not the cache.
- **Rewrite the uncertain tail** in recovery and flush it, before acting on it. A fresh write makes the pages dirty again.

Both are **Rule of thumb** here: they follow from the mechanism. Test them with an error-injecting device, as described under testing below.

A full disk is the same kind of problem at a worse moment. `fallocate()` reserves space, and later writes to that range are guaranteed not to fail for lack of space (`fallocate(2)`).

### Drives that do not keep the promise

Zheng and others (FAST 2013) cut the power of 15 flash drives and 2 hard disks during writes, with flushes in use. 13 of the 15 flash drives failed in some way: damaged bits, partly completed operations, writes out of order, or a dead device. Those drives are more than ten years old, so the count says little about yours. It does show that a flush command is a claim by the drive.

Drives with **power-loss protection** have a capacitor that gives them time to save their cache. If the drive then declares its cache non-volatile, the kernel sends no flushes, and an `fsync` becomes much cheaper. The specification of NVMe, the interface of most modern flash drives, was not read for this file.

```bash
# "write back" means the kernel sends flushes; "write through" means it does not
cat /sys/block/nvme0n1/queue/write_cache
# 1 if single writes can bypass the drive cache
cat /sys/block/nvme0n1/queue/fua
```

> [!warning] Do not "fix" latency by writing to `write_cache`
> The file is writable, but it changes only what the kernel believes. Setting `write through` on a drive with a volatile cache removes the flushes and with them the durability (`Documentation/ABI/stable/sysfs-block`).

## Designing the log

### The record

A reader of the log after a crash has one problem: it must find the last good record without any outside help. Each field in a record exists to answer one question.

| Field | Question it answers |
|---|---|
| Length | Where does the next record start? |
| Checksum | Was this record written completely, and is it undamaged? |
| Position: sequence number, offset, or link to the previous record | Does this record belong *here*, or is it left over from earlier use of the file? |
| Generation: term, epoch or a random salt | Which life of the log wrote it? |
| Type and version | How do I read the payload? |

This is the same design problem as framing on a byte stream ([[38 - Serialization and Wire Formats]]), with one difference. A network receiver can ask the sender to repeat. A log reader cannot.

Five rules follow.

1. **Check the length before using it.** It may be garbage. etcd refuses a length larger than the rest of the file.
2. **Let the checksum cover the header too.** If the length, type or sequence number is outside, a damaged header can pass.
3. **Never let the length field be torn.** etcd pads each record to a multiple of 8 bytes, so that the 8-byte length never crosses a sector boundary. PostgreSQL also aligns the start of each record.
4. **Chain or number the records.** A checksum proves that a record is intact. It does not prove that it is current.
5. **Give the format a version**, in each file header at least. The program that recovers may be newer than the one that crashed.

A 32-bit CRC (cyclic redundancy check) misses a random error with a chance of about 1 in 4 billion. It protects against accidents and not against an attacker, who can compute a new one. See [[02 - Bits, Signals and the Physical Link]] for what a CRC detects.

### Four real formats

| | etcd WAL | Kafka record batch (version 2) | PostgreSQL WAL record | SQLite WAL frame |
|---|---|---|---|---|
| Overhead | 8-byte length, then a Protocol Buffers message with type, CRC and data, then padding | 61 bytes per batch | 24 bytes, plus block headers | 24 bytes per database page |
| Checksum | CRC-32C, chained: it continues from the previous record | CRC-32C per batch | CRC-32C per record | Two 32-bit sums, cumulative over all frames |
| Covered | The data field only | From the attributes to the end of the batch | The whole record except the CRC itself | Page number, commit field and page; salts are compared separately |
| Position check | The chained CRC | Offsets, and the leader's epoch | Exact link to the previous record (`xl_prev`), and the page address in each page header | Two salt values that must match the file header |
| End of log | Zero length, or a torn last record | First invalid batch | First invalid record | Last valid frame that marks a commit |
| Files | Segments of 64 MB, preallocated | Segments, named by first offset | Segments, normally 16 MB, recycled by renaming | One file, overwritten from the start |

Details worth copying:

- **PostgreSQL's previous-record link** is there for recycled files. The source says that the check "guards against torn WAL pages where a stale but valid-looking WAL record starts on a sector boundary" (`xlogreader.c`).
- **SQLite's salts** solve the same problem. Each time the log restarts from the beginning, the first salt is incremented and the second is random. All old frames become invalid at once, with no need to erase them.
- **Kafka's CRC leaves out the leader epoch** on purpose, so that a broker can fill in that field without computing the sum again. The base offset, the length and the format version also lie outside it. This saves work and leaves four header fields without protection.
- **etcd carries the CRC across files.** Each new segment starts with a record that holds the last CRC of the old one, so a missing or swapped segment is noticed.

### Torn end or damaged middle?

A bad checksum has two possible causes, and they need opposite reactions.

- **A crash during the last append.** The record was never acknowledged. Discard it and continue.
- **Damage to a record that was already durable.** Someone relies on it. Discarding it, and everything after it, breaks a promise.

Alagappan and others (FAST 2018) call the confusion of the two *entanglement*. They show how it loses data in a replicated system: a node finds a damaged entry, cuts its log there, and then forms a majority with other nodes that were behind. The committed entries are gone from every node that counts.

How to tell them apart:

- **Look for a valid record further on.** If a later record from the same generation was written after a flush of the damaged one, the damage is not a crash.
- **Look at the shape of the damage.** etcd preallocates zeroed files and calls a record torn only if it is in the last segment and one of its 512-byte sectors is all zeros (`isTornEntry()` in `decoder.go`). It then cuts the record off. On any other mismatch it refuses to start.
- **Keep a separate persist record.** The paper stores each entry's identifier and position in a second place, written in the same flush.
- **The very last record can be undecidable.** The paper states this for a last entry whose persist record is present, when both were written under one flush. Its answer is to mark the entry as damaged and let the other replicas decide.

> [!danger] A replica with a damaged log is not an empty replica
> Deleting the data directory and rejoining under the same identity throws away votes and acknowledgements that others count on. The same paper lists this as a common administrator's fix that can lose data. Remove the member and add it again as a new one, as described in [[47 - State Replication, Consensus and Storage Protocols]].

### After recovery, clean the tail

Suppose the crash left record 5 torn and record 6 complete, because the drive stored them out of order. Recovery stops at 4. The program then writes a *new* record 5 with the same length. On the next restart the reader finds 4, the new 5, and then the *old* 6, which has a valid checksum and the expected number. A record that was discarded has come back.

etcd's source describes this situation, and etcd overwrites the rest of the file with zeros before it appends (`ReadAll()` in `wal.go`). Chained checksums also stop it, because the old 6 was chained to the old 5. The fifth worked example shows both.

### Segments and preallocation

One endless file cannot be shortened at the front. Logs are therefore split into **segments**. When one is full, a new one is started, and old segments are deleted whole.

Creating a segment is itself a crash-sensitive step. etcd does it in this order (`cut()` in `wal.go`):

1. Cut the old file to its used length and flush it.
2. Take a temporary file that was preallocated in the background.
3. Write the starting records: the previous CRC, the metadata, and the current term and vote. Flush.
4. Rename it to its final name, which contains a sequence number and the first log index. Flush the directory.

Step 3 repeats the vote in every segment. This allows old segments to be deleted without searching them for the last vote.

**Preallocation** has two benefits. Space is reserved, and appends no longer change the file size. There is a detail that surprises people: `fallocate()` alone does not make appends as cheap as overwrites. It marks blocks as allocated but unwritten. The first write to each still changes metadata, which must go through the file system's journal. Files that were filled with real zeros avoid that. PostgreSQL does this by default (`wal_init_zero`) and then reuses old segments (`wal_recycle`).

For direct writes with `O_DSYNC`, the kernel's shared direct I/O code can use a single FUA write instead of a write plus a flush, but only for a pure overwrite that needs no metadata change (`fs/iomap/direct-io.c`). That is the cheapest durable write Linux offers, and it needs a file that is already filled.

On a copy-on-write file system an overwrite is always a new allocation, so neither trick helps. PostgreSQL's documentation says so for both settings.

### Snapshots and cutting the log

Replaying from the beginning gets slower every day. A **snapshot** (in databases, a **checkpoint**) stores the state itself at one log position. Older records are then not needed.

The order matters:

1. Write the snapshot completely, and flush it, including its directory entry.
2. Append a record to the log that says "a snapshot exists for position N", and flush it.
3. Only now delete log segments that lie entirely before N.

A crash after step 1 leaves an unused file. A crash after step 2 leaves some old segments. Both are harmless. In any other order, a crash can leave a pointer to a snapshot that does not exist, or a gap between snapshot and log. etcd follows this order and gives the same reason in a comment (`SaveSnap()` in `server/storage/storage.go`).

Three checks at recovery:

- The snapshot has its own checksum, and the state it contains agrees with the position it claims. etcd refuses to start if its database is behind the snapshot record.
- The first log record needed is N + 1. If it is missing, stop.
- In a replicated log, a snapshot counts only if its position is committed. etcd ignores snapshot records above the last stored commit index.

**Compaction** is the other way to shorten a log: keep the newest record for each key. Take care not to remove protocol state with the data. Kafka keeps the first and last sequence numbers of a batch even when all its records are gone. Without them, a restarted broker could not recognise a repeated message from a producer.

### Index and other derived files

An index makes lookups fast, and it can always be rebuilt from the log. So do not flush it with every write, and do not trust it after a crash. Kafka rebuilds the indexes of all segments after the last known flushed position, unless it finds a marker of a clean shutdown (`LogLoader.java`, `LogSegment.java`). Decide for each file whether it is **the truth** or **derived**, and write that down. Only the truth needs `fsync`.

## Making it fast

### Group commit

A flush costs about the same for one record as for fifty. **Group commit** uses this. While one flush is running, new records collect in memory. When it ends, all of them go out in the next one. No timer is needed: a slow disk produces bigger groups by itself. This is the same idea as sending one network message for all entries that gathered during the last round trip.

Let F be the time of one flush and λ (lambda) the number of requests per second, with enough load to keep the disk busy.

- Without grouping, the limit is 1/F requests per second.
- With grouping, each flush carries about λ × F requests.
- A request waits on average F/2 for the running flush and then F for its own: **1.5 F**. The worst case is **2 F**.

These sums, and the two in the next paragraph, are this file's own derivation and not a published result. The model assumes that requests arrive evenly and that a flush takes the same time whatever the size of the group. Check it against a histogram of your own flush and reply times.

An extra delay d before each flush makes groups larger: λ × (F + d). The average wait becomes 1.5 F + 0.5 d. PostgreSQL offers this as `commit_delay`, off by default. Its documentation explains that groups form anyway at high client counts, and suggests half of the measured flush time as a starting value.

> [!warning] Reply only to the requests that the flush covered
> Note the log position before starting the flush. When it returns, release only the replies at or below that position. Records that were appended while the flush was running are not covered.

### Keep the disk off the path

- **Flush in parallel with sending.** A Raft leader may send entries to followers while its own flush runs. It counts itself only when the flush is done.
- **Pipeline.** The core can keep working on new messages while replies wait for the flush. The etcd raft library offers this as asynchronous storage writes: each reply is attached to the storage request that must finish first (`doc.go`). A sans-I/O core needs only one new output, "store this, then send that" ([[54 - Implementing a Protocol]]).
- **Separate the log from other files.** A flush of another file on the same file system can delay yours. **Rule of thumb:** give the log its own device if the 99th percentile matters. Test by comparing the flush histogram with and without the other load.
- **Let the caller choose.** PostgreSQL lets each transaction select `synchronous_commit`. With `off`, a crash may lose the most recent transactions, but it leaves the database consistent. That is very different from switching `fsync` off, which can corrupt everything.

### The slowest flush decides

Averages mislead here. A leader heartbeat or a client timeout is missed because of the slowest flush, not the average one. etcd's hardware guide warns that slow disk writes can make heartbeats time out and trigger an election. etcd logs a warning when a flush takes more than one second, and exports a histogram, `etcd_disk_wal_fsync_duration_seconds`.

A quorum hides single slow disks. With three voters, a commit needs the two fastest. If each flush is slow with probability 1%, independently, two or more are slow together with probability 3 × 0.01² × 0.99 + 0.01³ = 0.0298%. That is about 34 times rarer. The sum is this file's own, and it stands or falls with the assumption of independence. The gain disappears if the replicas share a disk system or if one specific disk must always take part.

## Counters and nonces across restarts

Security protocols have the strictest requirement of all. An old vote loses data. A repeated nonce can reveal plaintext and allow forgery ([[30 - Cryptography for Protocol Designers]]). And the harm cannot be undone by recovering later.

### Reserving ahead

RFC 5116 (section 3.1) describes the idea for authenticated encryption: store a nonce value "several values ahead", so that not every message waits for storage. OSCORE (Object Security for Constrained RESTful Environments), which protects messages for small devices ([[08 - Constrained-Device Networking]]), gives an exact procedure in RFC 8613, appendix B.1.1:

- Before using a sequence number that is divisible by K, store it. Call the stored value SSN1.
- After a restart, continue from SSN1 + K + F.

K sets how rarely you write. F covers a write that was still on its way when the power failed. If the device cannot bound that delay, the RFC says that the method MUST NOT be used.

A stricter form needs no F. It is this file's own derivation and not part of the RFC; the timestamp oracle in [[48 - Byzantine and Leaderless Consensus and Distributed Transactions]] reserves ranges in the same way. Keep a stored **ceiling**, and never use a number at or above it:

```python
def next_number(self):
    if self.n >= self.ceiling:
        self.store_durably(self.ceiling + K)   # returns only after the flush
        self.ceiling += K
    self.n += 1
    return self.n - 1

def after_restart(self):
    self.n = self.ceiling = self.load()
```

In practice, raise the ceiling in the background when half of the block is used, so that no message waits.

### Boot counters

SNMPv3 (Simple Network Management Protocol, version 3; see [[45 - Management and Telemetry Protocols]]) uses two numbers in each authenticated message: a count of restarts and the seconds since the last one. Only the first is stored, once per boot. A receiver compares the restart count first and then the time, with a window of 150 seconds (RFC 3414, sections 2.2.2 and 2.2.3).

Its failure rule is worth copying. If the engine cannot find its last boot count, it must set the count to the maximum. At that value every authenticated message is refused until someone reconfigures the engine by hand. It **fails closed**: lost state leads to refusal, not to a guess.

### The receiver's side: replay windows

A receiver remembers which numbers it has seen ([[30 - Cryptography for Protocol Designers]] explains the window). After a restart that memory is gone, and an attacker may send recorded messages again. The options:

| Option | How | Consequence |
|---|---|---|
| New keys | Old messages no longer decrypt | The simplest, when a handshake is possible |
| Challenge | Answer the first message with a fresh value, and accept only a request that repeats it | One extra round trip per peer. RFC 8613, appendix B.1.2 does this with the Echo option (RFC 9175) |
| Refuse for a while | Reject everything until the period covered by the lost memory has passed | TLS 1.3 says that a freshly started server SHOULD reject 0-RTT data (data sent before the handshake is complete) while its recording window overlaps the start time (RFC 9846, section 8.2) |
| Stored ceiling | Never accept a number at or above a stored limit. After a restart, accept only numbers from that limit on | Valid messages are lost until the sender passes the limit |

The last row is the sender's method in reverse. It is derived here and not taken from an RFC.

### Restores and clones

Storage can also go back in time while working perfectly. A virtual machine is reset to a snapshot, a backup is restored, or an image is copied and started twice. Every counter in it returns to an old value, and `fsync` cannot help.

- **Do not put live counters in backups.** Treat a restored node as new: new keys, new identity.
- **Add randomness as a second defence.** Messaging Layer Security ([[32 - Application Security Objects and Group Keys]]) derives its nonces from stored state, and still mixes in four fresh random bytes per message, the "reuse guard", in case that state was lost (RFC 9420, section 6.3.1).
- **Keep the most dangerous state out of storage.** RFC 8554 (section 9.2) recommends, for hierarchical signatures, that the lower-level key exists only in memory. Each start creates a new one, so a crash cannot repeat anything.

Some secrets must do the opposite and *survive*. QUIC's stateless reset lets a restarted server end a connection that it no longer remembers. That works only if the server can compute the same token again, for example from a static key (RFC 9000, section 10.3.2).

## Recovery

### The procedure

```mermaid
flowchart TD
  A["Lock the directory"] --> B["Find the newest valid snapshot"]
  B --> C["Read log records after it, checking each one"]
  C --> D{"First bad record?"}
  D -->|"none, or clean end"| G["Clean the tail and flush"]
  D -->|"torn, at the very end"| G
  D -->|"damaged, or a gap"| X["Stop. Repair from peers"]
  G --> H["Rebuild indexes and memory state"]
  H --> I["Move counters past their stored ceiling"]
  I --> J["Only now open the sockets"]
```

The order of the steps is this file's own synthesis of the practices cited in this file. No standard defines it.

- **Lock first.** Two processes that append to one log destroy it. etcd locks its segment files.
- **Make recovery repeatable.** The machine can crash during recovery too. Every step must be safe to run twice, so do not delete anything before the replacement is flushed.
- **Recovered does not mean committed.** In a replicated log, the last records may never have reached a majority. Load them, but do not apply them until the protocol says that they are committed.
- **Repeat effects safely.** Replay runs some operations a second time. Either make them idempotent, or store with the state the position of the last applied record. etcd stores such an index in its database.
- **Keep the evidence.** Before cutting a file, copy it. etcd saves a `.broken` copy.
- **Bound the time.** Recovery time is roughly the log since the last snapshot divided by the replay speed. Measure the replay speed, then choose the snapshot interval from it.

### Testing recovery

Recovery code runs rarely, and then it runs on the worst day. It needs more testing than the normal path, not less.

| Method | What it finds | What it misses |
|---|---|---|
| Kill the process | Errors in replay and in the order of steps | Missing flushes, because the page cache survives |
| Simulated disk in the test process | Missing flushes, torn and reordered writes, at every step | Wrong beliefs about the real file system |
| File system that forgets unflushed data | Missing flushes in the real binary | Device behaviour |
| Block device that records or drops writes | File system interaction | Your logic errors, unless the workload reaches them |
| Cutting real power | Drives that lie | Slow, and proves only what it happened to hit |

Tools and examples for each level:

- **SQLite** inserts its own file layer in tests. It "randomly reorders and corrupts the unsynchronized write operations", reopens the database, and checks that each transaction is complete or absent. It also injects faults during recovery itself.
- **FoundationDB's** simulator, described in [[54 - Implementing a Protocol]], also damages unflushed writes when a simulated machine restarts.
- **LazyFS** is a user-space file system that writes data through only on request, and can drop the rest on command. etcd's robustness tests use it when they kill a member (`tests/robustness/failpoint/kill.go`).
- **dm-log-writes** and **dm-flakey** are Linux block-device layers for tests. The first records every write and flush, so that any crash point can be replayed. The second fails, drops or damages writes for set periods.
- **CrashMonkey and ACE** (Mohan and others, OSDI 2018) generate small workloads, crash after each flush, and check the result. They found 10 new bugs in mature Linux file systems. The authors had studied 26 older bugs, and most could be reproduced with three or fewer operations.

That last result is good news for a protocol designer. **Small tests, run exhaustively, find most crash bugs.** Worked example 5 does this for a log in about 100 lines.

## Worked examples

### 1. Two etcd records, byte by byte

> [!info] Illustrative
> Built offline in Python from the format in etcd v3.7.5 (`encoder.go`, `record.proto`, `raft.proto`). The same script decodes the test file `TestNew.wal` from the etcd repository, and all checksums there match. The running CRC is assumed to start at 0.

A member votes for member 2 in term 7, with commit index 41. Later it stores log entry 42 of term 7 with the data `x=100`.

```text
10 00 00 00 00 00 00 00   length field: 16 bytes, no padding
08 03                     field 1, type = 3 (state)
10 ca dd bf 9c 0c         field 2, crc  = 0xc38feeca
1a 06                     field 3, data = 6 bytes
   08 07 10 02 18 29      term = 7, vote = 2, commit = 41

16 00 00 00 00 00 00 82   length field: 0x16 = 22 bytes, 0x82 = 2 bytes of padding
08 02                     type = 2 (entry)
10 87 8e fe 5b            crc  = 0x0b7f8707
1a 0d                     data = 13 bytes
   08 00 10 07 18 2a      entry type = 0, term = 7, index = 42
   22 05 78 3d 31 30 30   "x=100"
00 00                     padding
```

- **Entry type bytes.** The example writes the entry type explicitly as `08 00`. That is a legal encoding, but a running etcd may leave a zero entry type out, which makes the entry 2 bytes shorter and changes the length, padding and checksum. Decode a record from a real log before relying on exact bytes. [[47 - State Replication, Consensus and Storage Protocols]] notes the same point for the wire format.
- **Length field.** It is little-endian. The lower 56 bits are the length. If there is padding, the top bit is set and the lowest three bits of the top byte give its size: 0x82 = 1000 0010, so 2.
- **Alignment.** 8 + 16 = 24 and 8 + 22 + 2 = 32, both multiples of 8.
- **Checksum.** The first is CRC-32C over the 6 data bytes. The second continues from the first over the next 13 bytes. If the vote record changes, the entry's CRC no longer matches either.
- **What is not covered.** The bytes `08 03` (the type) and the length are outside the CRC. They are checked only for plausibility.
- **Cost.** 5 bytes of user data need a record of 32 bytes. For small requests the framing dominates, and the flush dominates everything.

### 2. A flush, measured

> [!info] Illustrative
> Measured once for this file on one desktop NVMe drive with a volatile write cache and FUA support, ext4, Linux 6.12, with other programs running. 1500 writes of 4 KiB per row, run twice. The table gives the range of the two medians, rounded. It shows relations between methods. It is not a benchmark of anything.

| Method | Median per operation |
|---|---|
| `write()`, no flush | 4 µs |
| Append to a growing file, `fdatasync` | 310 µs |
| File reserved with `fallocate`, `fdatasync` | 290 to 300 µs |
| File filled with zeros before, `fdatasync` | 140 µs |
| Filled with zeros, `O_DIRECT` without a flush | 15 µs, **not durable** |
| Filled with zeros, `O_DIRECT` and `O_DSYNC` | 100 to 105 µs |
| Filled with zeros, 16 writes and then one `fdatasync` | 195 to 210 µs for all 16 |

- **Durability costs a factor of 25 to 80** over a plain `write()`.
- **`fallocate` hardly helped.** The unwritten blocks still need a metadata change. Filling with zeros halved the time.
- **Grouping won.** 16 records per flush cost about 200 / 16 = 12.5 µs each, against 140 µs alone. That is 11 times more records per second.
- **The tail is a different world.** The 99th percentile of every flushing row lay between 8 and 17 ms, in some rows more than a hundred times the median. A timeout derived from the median would fire all the time.

### 3. Group commit sums

> [!info] Illustrative
> Calculated with the formulas above. The flush times are assumptions: 0.3 ms for a flash drive, and 10 ms for a slow or shared disk.

| Flush time F | Limit without grouping | Records per flush at 20,000 requests/s | Average wait (1.5 F) | Worst wait (2 F) |
|---|---|---|---|---|
| 0.3 ms | 3,333 per second | 6 | 0.45 ms | 0.6 ms |
| 10 ms | 100 per second | 200 | 15 ms | 20 ms |

The slow disk carries the same load as the fast one. It only answers later. That holds until the data itself becomes the limit: 200 records of 1 KiB are about 205 kB, which take only 1 ms more at 200 MB/s.

At 1,000 requests per second and F = 0.3 ms, only 0.3 requests arrive per flush. Most flushes carry one record, and the wait is close to F. Grouping costs nothing when it is not needed.

### 4. Reserving a counter

> [!info] Illustrative
> Calculated from RFC 8613, appendix B.1.1. K, F and the message rate are assumptions.

**A constrained sensor.** K = 1000 and F = 1000. It stored 5000 before using that number, and lost power after using 5,730. It restarts at 5000 + 1000 + 1000 = 7000. Numbers 5731 to 6999 are never used. OSCORE sequence numbers must stay below 2^40. If every restart wastes at most 2,000, the space covers 2^40 / 2000, or about 550 million restarts. Waste does not matter here.

**A fast sender.** 2,000 messages per second with K = 65,536 means one stored write every 65,536 / 2,000 = 32.8 seconds. A flush per message would mean 2,000 per second.

**Why not simply "plus one"?** Suppose the device stores its counter every 1000 messages and continues from the stored value plus one. It would use 5001 to 5730 a second time. That is 730 repeated nonces from one power cut.

### 5. Every crash state of a small log

> [!info] Illustrative
> Written in Python 3.14 for this file and run offline on a simulated disk in memory. Sectors are 512 bytes and are written atomically, in any order.

The workload appends records of 700 bytes, then 700 and 300 together, then 600. It flushes after each group and then acknowledges the group. The disk is the important part:

```python
class Disk:
    def __init__(self, data):
        self.durable, self.view, self.pending = bytearray(data), bytearray(data), {}

    def write(self, off, data):
        self.view[off:off + len(data)] = data
        for s in range(off // 512, (off + len(data) - 1) // 512 + 1):
            self.pending.setdefault(s, []).append(bytes(self.view[s*512:(s+1)*512]))

    def flush(self):
        self.durable[:], self.pending = self.view, {}

    def crash_states(self):
        sectors = sorted(self.pending)
        for pick in itertools.product(*[[None] + self.pending[s] for s in sectors]):
            d = bytearray(self.durable)
            for s, version in zip(sectors, pick):
                if version is not None:
                    d[s*512:(s+1)*512] = version
            yield bytes(d)
```

`crash_states()` returns every image that a power cut could leave: for each sector with unflushed writes, either the old contents or any version written since. Recovery runs on each image. Two checks follow: is every acknowledged record there, and is every recovered record one that belongs there?

| Log design | Crash states | Acknowledged record lost | Wrong record accepted |
|---|---|---|---|
| Length only | 27 | 0 | **6** |
| Length and checksum | 27 | 0 | 0 |
| Same, but acknowledged before the flush | 27 | **20** | 0 |
| Length and checksum, file reused from an earlier log | 27 | 0 | **11** |
| Same, plus a sequence number | 27 | 0 | 0 |
| Checksum and sequence number; crash, recover, append one record | 81 | 0 | **1** |
| Same, but the tail is zeroed in recovery | 81 | 0 | 0 |
| Same, tail not zeroed, but checksums are chained | 81 | 0 | 0 |

The last three rows try three sizes for the new record, so 27 × 3 = 81.

The single failure among 81 is the case from "After recovery, clean the tail". Record 1 occupies bytes 0 to 719, record 2 bytes 720 to 1439, and record 3 bytes 1440 to 1759. The crash stored sectors 2 and 3, but not sector 1. So the beginning of record 2 is missing, while record 3 is whole. Recovery keeps record 1 and appends a new record 2 of exactly the old size. Now the old record 3 follows it, with a good checksum and the right number.

It needs one sector pattern and one record size. Random testing could miss it for a long time. A log in which all records have the same size would meet it far more often.

## Design lessons

**1. State in the specification what must be durable before each message.**
- *Trade-off:* implementers lose freedom, and some messages wait for storage.
- *Evidence:* the Raft paper lists the persistent state next to the messages (figure 2). RFC 8554 (section 5.4.1) makes the order a MUST. If the specification is silent, each implementation decides, and the weakest one breaks the guarantee.

**2. Let the reply say how safe the data is.**
- *Trade-off:* one more field, and clients must handle both answers.
- *Evidence:* an NFSv4.1 write reply says whether the data is stable, and carries a verifier that changes when unsaved data may be lost (RFC 8881, section 18.32). Clients can use fast unstable writes and still never lose data.

**3. Prefer state that you do not need to store.**
- *Trade-off:* a handshake or a round trip after each restart.
- *Evidence:* RFC 8554 (section 9.2) recommends lower-level keys that exist only in memory. RFC 9293 (section 3.4.2) explains how random initial values made the quiet time unnecessary in practice.

**4. Give numbers enough bits to waste.**
- *Trade-off:* longer fields in each message, or a rule for reconstructing omitted bits.
- *Evidence:* reserving ahead skips numbers at each restart. With 40 bits this is harmless (example 4). With 16 bits, 32 restarts that waste 2,000 each would use up nearly all of the 65,536 numbers.

**5. When durable state is lost, fail closed.**
- *Trade-off:* a node is out of service until someone acts.
- *Evidence:* SNMPv3 sets its boot counter to the maximum and refuses all authenticated messages (RFC 3414, section 2.2.2). Compare the silent loss after truncating a damaged log in Alagappan and others (2018).

**6. Bind each record to its place, not only to its contents.**
- *Trade-off:* chained checksums must be verified in order, so one damaged record hides those after it.
- *Evidence:* PostgreSQL's `xl_prev`, SQLite's salts, etcd's chained CRC, and rows 4 to 8 of example 5. The same thought makes a protocol put the connection and the packet number under its integrity check.

**7. Treat a storage error as a crash.**
- *Trade-off:* less availability on one node, for a fault that may have been temporary.
- *Evidence:* Rebello and others (2020), and PostgreSQL's change to stop on a failed flush. A replicated protocol can afford to lose one node. It cannot afford a node that lies.

**8. Allow many requests per flush in the protocol.**
- *Trade-off:* clients must keep several requests open, and replies must identify them.
- *Evidence:* a client that sends one request and waits gets at most 1/F requests per second, however good the server is. With F = 10 ms, that is 100 (example 3). Request identifiers and pipelining belong in the wire format from the start.

**9. Use the same bytes on disk and on the wire where you can.**
- *Trade-off:* the storage format becomes part of the protocol and is hard to change.
- *Evidence:* Kafka uses one record batch format for producers, brokers and consumers. The leader epoch, which the broker fills in, lies outside the checksum for that reason (`DefaultRecordBatch.java`).

**10. Put the disk behind an interface, and test by enumeration.**
- *Trade-off:* the core must express "store, then send" as data.
- *Evidence:* the CrashMonkey study found that most known bugs need three or fewer operations. In example 5, 27 crash states were enough to expose three of the four faulty designs. The fourth needed a second step after the crash, and 81 states.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Two leaders in one term after a power cut | Vote answered before it was flushed | Flush term and vote first |
| Recent acknowledged writes missing after a power cut, but never after a process crash | No flush, `O_DIRECT` without `O_DSYNC`, or a drive or mount that ignores flushes | Check the calls, the mount options and the drive. Test with a file system that forgets |
| A new file is missing after a crash, although it was flushed | Its directory entry was not | `fsync` the directory |
| State file is empty or old after a crash | Rename without flushing the file, or without flushing the directory | The four steps under "Replacing a small file safely" |
| Data readable for hours, then old contents appear | A failed flush was ignored or retried; the page was later dropped from memory | Stop at the first error |
| Old records appear after recovery | Reused file or uncleaned tail, and no generation check | Sequence number plus salt, or chained checksum; clean the tail |
| Node refuses to start: checksum mismatch in the middle of the log | Damaged storage | Replace the member. Do not cut the log |
| Elections or timeouts under disk load | Slow flushes at the 99th percentile | Separate device, larger timeouts, group commit |
| Throughput stuck at a round number such as 100 per second | One flush per request, one request at a time | Group commit and pipelining |
| Peer rejects all messages after a restart as replays | Sender's counter went back | Reserve ahead, or new keys |
| Same nonce seen twice | Counter restored from a backup, or a cloned machine | New keys for each restored or cloned node |
| Restart takes many minutes | Too much log since the last snapshot | More frequent snapshots |
| Disk fills up | Snapshot or a consumer of the log fails, so segments are never released | Alarm on log size. Reserve space for the current segment |

## Debugging

| Question | Where to look |
|---|---|
| Does the program flush at all, and in which order? | A system call trace of writes, flushes and renames |
| How long do flushes take? | A histogram in the program, with the 99th percentile. In etcd, `etcd_disk_wal_fsync_duration_seconds` |
| Did the device report errors? | The kernel log, and on ext4 the file `errors_count` in sysfs |
| Does the kernel think that the drive has a volatile cache? | `/sys/block/<disk>/queue/write_cache` |
| Is the directory on an overlay, or mounted with weaker options? | `findmnt -T <directory>` |
| Which record stopped recovery? | Log the file, the offset, the expected and found checksum, and the reason: length, checksum or position |

```bash
# File operations of a running process, with the time spent in each
strace -f -T -e trace=pwrite64,write,fsync,fdatasync,renameat2,rename,openat -p <pid>
# Write errors reported by the kernel
dmesg --level=err,warn | grep -i "i/o error"
# Mount type and options of the directory that holds the log
findmnt -T /var/lib/myproto
```

In the trace, check three things: every reply is sent after a successful flush, every `rename` has a flush before and a directory flush after it, and no flush follows a failed one on the same file.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Meaning of a successful `fsync` | POSIX.1-2024 leaves the transfer "implementation-defined", and its rationale permits a "null implementation" | Linux flushes the file and the disk cache (`fsync(2)`). A `volatile` overlay mount omits it (`Documentation/filesystems/overlayfs.rst`) | Verify the whole stack, including mounts |
| After a failed `fsync` | POSIX says that outstanding operations "are not guaranteed to have been completed". It does not say what a second call means | Linux reports the error once per open descriptor and does not mark the data for writing again (`Documentation/filesystems/vfs.rst`, `fs/ext4/page-io.c`) | A second success proves nothing. Stop and recover |
| Persistence of a new file's name | `fsync(2)` asks for an explicit `fsync()` on the directory. POSIX calls this unnecessary "for most applications" | Pillai and others observed that most file systems store the entry with the file | Flush the directory anyway |
| What etcd's checksum covers | The package documentation (`wal/doc.go`) says all record protobufs before the current one | The code sums only the data fields, including the current one (`wal/encoder.go`) | A tool that reads the log must follow the code |

## Checklist

What to store
- [ ] For every message, the specification says what must be durable first.
- [ ] Every file is marked as truth or derived.
- [ ] Lost state leads to refusal, not to default values.

Writing
- [ ] Files are flushed before a rename, and directories after.
- [ ] Every return value of `write`, `fsync` and `close` is checked, including short writes.
- [ ] A failed flush stops the process or gives up the replica.
- [ ] Replies wait for the flush that covers their own log position.
- [ ] Log space is reserved in advance.

Format
- [ ] Each record has a length, a checksum over header and data, and a position.
- [ ] Leftovers of a reused file cannot be mistaken for current records.
- [ ] Each file starts with a format version.

Recovery
- [ ] A torn end and a damaged middle are treated differently.
- [ ] The tail is cleaned and flushed before new appends.
- [ ] Recovery can be interrupted and repeated.
- [ ] The snapshot is durable before old segments are deleted.
- [ ] The network opens last.

Security state
- [ ] No nonce or one-time key can repeat after a crash, a restore or a clone.
- [ ] The replay window has a defined state after a restart.

Tests
- [ ] A simulated disk enumerates crash states of small workloads.
- [ ] A test drops unflushed data under the real program.
- [ ] A test injects a write error and checks that no reply is sent.

## Try it yourself

1. **Break the log.** Goal: rebuild the simulator of example 5 and find a record layout for which a crash during recovery itself does harm. Observe which step of the recovery must be flushed.
2. **See the three layers.** Goal: compare a buffered write, a direct write and a direct synchronous write on your own drive. Observe the median and the 99th percentile, and explain the gaps with the diagram of the layers.
3. **Read a real log.** Goal: write a decoder for the etcd format above and run it on a scratch single-member etcd. Observe which records appear for one `put`, and how many flushes the process makes for 100 parallel ones.
4. **Move the ceiling.** Goal: implement the counter with a stored ceiling and raise it in the background. Observe how large K must be so that no message waits, at your message rate and flush time.

## Sources

**Standards** (RFC status checked in the RFC index on 2026-12-25)
- IEEE Std 1003.1-2024 (POSIX.1-2024, The Open Group Base Specifications Issue 8), page `fsync`, read 2026-12-25
- RFC 8613, Object Security for Constrained RESTful Environments (OSCORE): sections 7.2.1 and 7.5, appendix B.1
- RFC 9175, Constrained Application Protocol (CoAP): Echo, Request-Tag, and Token Processing (named only)
- RFC 3414, User-based Security Model (USM) for version 3 of the Simple Network Management Protocol (SNMPv3): sections 2.2 and 3.2
- RFC 8554, Leighton-Micali Hash-Based Signatures (Informational): sections 5.4.1 and 9.2
- RFC 5116, An Interface and Algorithms for Authenticated Encryption: section 3.1
- RFC 9293, Transmission Control Protocol (TCP): sections 3.4.2 and 3.4.3
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3 (obsoletes RFC 8446): section 8.2
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport: section 10.3
- RFC 9420, The Messaging Layer Security (MLS) Protocol: section 6.3.1
- RFC 8881, Network File System (NFS) Version 4 Minor Version 1 Protocol: section 18.32

**Linux**
- Linux man-pages 6.20: `fsync(2)`, `open(2)`, `write(2)`, `readv(2)`, `sync_file_range(2)`, `fallocate(2)`, `rename(2)`, read 2026-12-25
- Linux v7.4 `Documentation/block/writeback_cache_control.rst`, `Documentation/filesystems/vfs.rst`, `Documentation/filesystems/overlayfs.rst`, `Documentation/filesystems/ext4/atomic_writes.rst`, `Documentation/admin-guide/ext4.rst`, `Documentation/admin-guide/device-mapper/dm-flakey.rst` and `log-writes.rst`, `Documentation/ABI/stable/sysfs-block`
- Linux v7.4 `fs/ext4/page-io.c`, `fs/ext4/fsync.c`, `fs/iomap/direct-io.c`, `drivers/net/wireguard/noise.c`

**Papers** (fetched 2026-12-25)
- Rebello and others, "Can Applications Recover from fsync Failures?", USENIX ATC 2020 (sections 1 to 5)
- Pillai and others, "All File Systems Are Not Created Equal: On the Complexity of Crafting Crash-Consistent Applications", OSDI 2014 (sections 1 to 3, and parts of section 4)
- Alagappan and others, "Protocol-Aware Recovery for Consensus-Based Storage", FAST 2018 (sections 1 to 3.3)
- Zheng and others, "Understanding the Robustness of SSDs under Power Fault", FAST 2013 (introduction, background and overall results)
- Mohan and others, "Finding Crash-Consistency Bugs with Bounded Black-Box Crash Testing", OSDI 2018 (introduction)
- Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Extended Version)", 2014 (figure 2 and section 7)
- Zhou and others, "FoundationDB: A Distributed Unbundled Transactional Key Value Store", SIGMOD 2021 (section on simulation testing)

**Project documentation** (read 2026-12-25)
- PostgreSQL 19 documentation: chapter 28 (Reliability and the Write-Ahead Log), and the settings pages for WAL and error handling
- PostgreSQL wiki, "Fsync Errors", last edited 5 July 2023
- SQLite, "Database File Format" (section 4) and "How SQLite Is Tested" (section 3)
- etcd v3.7 documentation, "Hardware recommendations"
- Apache Kafka 4.4 documentation, page "Design"
- README of the GitHub repository `dsrhaslab/lazyfs`, main branch

**Source code**
- The GitHub repository `etcd-io/etcd` at tag v3.7.5: `server/storage/wal/`, `server/storage/storage.go`, `server/etcdserver/raft.go`, `server/etcdserver/bootstrap.go`, `tests/robustness/failpoint/`
- The GitHub repository `etcd-io/raft` at tag v3.7.0: `rawnode.go`, `doc.go`, `raftpb/raft.proto`
- The GitHub repository `apache/kafka` at tag 4.4.0: `DefaultRecordBatch.java`, `LogSegment.java`, `LogLoader.java`, `FileQuorumStateStore.java`, `Utils.java`
- The GitHub repository `postgres/postgres` at tag REL_19_0: `src/include/access/xlogrecord.h`, `src/include/access/xlog_internal.h`, `src/backend/access/transam/xlogreader.c`, `src/backend/access/transam/xlog.c`, `src/backend/storage/file/fd.c`

## Self-check questions

1. You kill your server with `SIGKILL` a thousand times, and it never loses a record. What have you not tested?
2. `fsync` returned an error, and a second call returned 0. Is the data on the disk?
3. Why does a checksum alone not protect a log that reuses its files?
4. A log has a bad checksum in the middle, followed by good records. Why is it wrong to cut the log there, and what should a replica do?
5. Your disk needs 5 ms per flush, and 4,000 requests arrive per second. How many requests can you serve without group commit, how large are the groups with it, and what is the average wait?
6. A device stores its sending counter every 500 messages and has K = 500 and F = 100. The stored value is 12,000. Where does it continue after a restart?
7. Why does etcd write the current term and vote at the start of every log segment?
8. A virtual machine is rolled back to yesterday's snapshot. All flushes worked. What can go wrong in a security protocol, and what prevents it?

> [!success]- Answers
> 1. The flushes. The page cache belongs to the kernel and survives the death of the process. You need a test that drops unflushed data.
> 2. You cannot know, and probably not. Linux reports the error once and leaves the page clean, so the second call had nothing to write.
> 3. Old records from an earlier use are intact, so their checksums are correct. The reader also needs a sequence number, a salt, or a chained checksum to see that they are not current.
> 4. Good records behind it, written after a later flush, show that the damaged one was already durable, so others may rely on it. A replica should stop and be repaired or replaced through the protocol.
> 5. 1 / 0.005 = 200 per second. Groups of 4,000 × 0.005 = 20. Average wait 1.5 × 5 = 7.5 ms, and 10 ms at worst.
> 6. At 12,000 + 500 + 100 = 12,600.
> 7. So that older segments can be deleted without losing the vote, and recovery can start from any segment that is still needed.
> 8. Counters go back, so nonces and sequence numbers repeat under the same keys, and replay windows forget what they saw. New keys and a new identity after every restore prevent it. Fresh randomness in each nonce limits the harm.

**Next:** [[50 - Protocol Design - Principles]]
