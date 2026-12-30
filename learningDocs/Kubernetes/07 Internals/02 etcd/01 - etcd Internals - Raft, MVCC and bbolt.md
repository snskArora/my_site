#kubernetes #internals

# etcd Internals - Raft, MVCC and bbolt

> [!abstract] What you will learn
> - The four layers inside an etcd member, and which goroutine and which file on disk belongs to each.
> - How the Raft library elects a leader, replicates the log, commits entries, changes the membership and confirms reads, with the settings that etcd really gives it.
> - The path of one write and of one linearizable read, function by function.
> - How the write-ahead log, the multi-version store and the bbolt file fit together, and why a crash between them loses nothing.
> - What compaction removes, what it leaves behind, why the database file never shrinks, and what defragmentation does about it.
> - How leases expire, how watchers are fed, and why a slow watcher can slow down writers.
> - What etcd promises, and what happens, in milliseconds, when a leader dies, a disk stalls, a network splits or a member falls behind.

## Summary

etcd is a replicated key-value store. Each etcd process is called a **member**. All members hold all data, and one of them, the **leader**, decides the order of writes. A write is done when a majority of members has it on disk. That majority is called a **quorum**.

Inside one member there are four layers:

1. **Raft** agrees on one ordered log of requests. It knows nothing about keys or values.
2. **etcdserver** turns client calls into log entries, writes the log to disk, sends it to the other members, and executes committed entries in order.
3. **MVCC** (multi-version concurrency control, which means that old versions are kept beside new ones) gives every change a number, the **revision**, and can answer "what was the value at revision N?" and "what changed since N?".
4. **bbolt** is the embedded database file under it, one tree on disk with one writer.

Five facts explain most of etcd's behaviour:

- **Two write paths, two speeds.** A write waits for the write-ahead log to be flushed to disk. It does not wait for the database file, which is committed in the background about ten times per second. After a crash the log fills the gap.
- **One loop does the disk and the network.** The same goroutine flushes the log, sends messages and counts time. A disk that stalls for a second also silences the leader for a second.
- **Every member executes every write itself.** The result comes from the member that the client asked, once that member has applied the entry.
- **Reads need no log entry, but they need the leader.** A linearizable read costs one round of heartbeats, shared by all reads that wait at that moment.
- **Nothing is updated in place.** A change adds a new version, and a delete adds a marker. Compaction removes old versions, and only defragmentation makes the file smaller.

This file describes etcd v3.7.3, the version that kubeadm v1.38 installs by default (`DefaultEtcdVersion` is `3.7.3-0`), with the Raft library `etcd-io/raft` v3.7.0 and `etcd-io/bbolt` v1.5.0, the versions named in its `server/go.mod`. Patch release v3.7.5 was the newest when this was written, and the text says where it matters. How Kubernetes uses etcd (keys, compaction, sizing, operation) is in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

For the theory behind it, read [[47 - State Replication, Consensus and Storage Protocols]] on consensus and [[49 - Durable State - Write-Ahead Logs and Crash Recovery]] on logs and `fsync`. This file repeats only what you need to follow the code.

> [!info] How paths are written here
> Paths that start with `server/`, `client/` or `api/` are in the repository `etcd-io/etcd` at tag v3.7.3. Paths that start with `raft/` or `bbolt/` mean the root of `etcd-io/raft` at v3.7.0 and `etcd-io/bbolt` at v1.5.0. Unless a documentation page or the Raft paper is named, statements about behaviour are derived from the named code. Conclusions that no source states in words are marked as mine.

## The map

```mermaid
flowchart TB
  C["client (gRPC, port 2379)"] --> API["v3rpc: request checks, quota"]
  API --> ES["etcdserver: propose and wait"]
  ES --> N["raft.Node: the state machine, in memory"]
  N -- "Ready" --> RN["raftNode loop: one goroutine"]
  RN --> WAL[("member/wal: write-ahead log")]
  RN --> P["rafthttp: other members, port 2380"]
  P --> N
  RN -- "committed entries" --> AP["apply loop: one goroutine"]
  AP --> MV["mvcc: key index in memory, watchers"]
  AP --> LE["lessor: leases"]
  MV --> BE["backend: batches and read buffer"]
  LE --> BE
  BE --> DB[("member/snap/db: bbolt file")]
```

| Goroutine | Started in | Job | What blocks it |
|---|---|---|---|
| Raft state machine | `node.run`, `raft/node.go` | Handles every Raft message and tick, one at a time. Never touches a disk. | Almost nothing |
| Raft loop | `raftNode.start`, `server/etcdserver/raft.go` | Takes a `Ready` batch: sends messages, writes the log, passes on committed entries. Also calls the tick. | A slow log disk |
| Apply loop | `EtcdServer.run` with a first-in, first-out scheduler, `server/etcdserver/server.go` | Executes committed entries in order | A slow request, a lock in mvcc or the backend, defragmentation |
| Backend commit | `backend.run`, `server/storage/backend/backend.go` | Commits the open bbolt transaction every 100 ms | A slow database disk |
| Read loop | `Read.LinearizableReadLoop`, `server/etcdserver/read/read.go` | Confirms the read index for all waiting reads | Loss of the leader, a lagging apply loop |
| Watch loops | `syncWatchersLoop` and `syncVictimsLoop`, `server/storage/mvcc/watchable_store.go` | Feed watchers that are behind | Slow clients |
| Lease loop | `lessor.runLoop`, `server/lease/lessor.go` | Finds expired leases every 500 ms, on the leader only | - |

The data directory contains:

| Path under `member/` | Content |
|---|---|
| `wal/<seq>-<index>.wal` | The write-ahead log, in segments of about 64 MB. Both numbers are 16 hexadecimal digits: a counter, and the first Raft index in the segment. |
| `wal/0.tmp` or `wal/1.tmp` | The next segment, already allocated |
| `snap/db` | The bbolt file: all keys, leases, membership, authentication data |
| `snap/<term>-<index>.snap` | A small Raft snapshot record. It holds the membership, not the keys. |
| `snap/<index>.snap.db` | A complete database received from the leader, until it replaces `db` |

## Raft as etcd runs it

The algorithm is from Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Extended Version)". I read the version of 20 May 2014, and section numbers below refer to it. The library follows it and Ongaro's later dissertation, with the differences noted here.

### The library does no input or output

The package `raft` is a pure state machine. It has no timers, sockets or files. The surrounding program does the following:

- calls `Tick` at a fixed interval;
- hands in messages from other members with `Step`, and new requests with `Propose`;
- reads a `Ready` struct, which lists what must now be stored, sent and applied;
- calls `Advance` when that is done.

Everything passes through one function, `raft.Step` in `raft/raft.go`. It first compares terms, and then calls `stepLeader`, `stepCandidate` or `stepFollower`, depending on the role.

The reason for this split is testing: a program that is only a function of its inputs can be driven through any order of messages and crashes. The price is a contract that the caller must keep. The most important clause is that votes and append acknowledgements may leave only after the state that they promise is on disk.

### The settings etcd chooses

`raftConfig` in `server/etcdserver/bootstrap.go` fills in the library's configuration:

| Setting | Value in etcd | Effect |
|---|---|---|
| Tick | `--heartbeat-interval`, 100 ms | The unit of all Raft time |
| `HeartbeatTick` | 1 | A heartbeat every 100 ms |
| `ElectionTick` | `--election-timeout` divided by the tick: 1000 / 100 = 10 | Base election timeout |
| `CheckQuorum` | true, fixed | A leader without contact to a quorum steps down |
| `PreVote` | `--pre-vote`, true | A trial vote before a real election |
| `MaxSizePerMsg` | 1 MiB | Entries per append message. Also limits the committed entries per `Ready`. |
| `MaxInflightMsgs` | 512 | Unacknowledged append messages per follower |
| `ReadOnlyOption` | not set, so `ReadOnlySafe` | Reads are confirmed by a quorum, not by a clock |
| `MaxUncommittedEntriesSize` | not set, so no limit | The library never refuses a proposal for size. etcd has its own limit, described below. |
| `AsyncStorageWrites` | not set, so off | One `Ready` at a time |

`Config.Validate` in `server/embed/config.go` refuses an election timeout below 5 times the heartbeat interval or above 50 seconds. The Tuning page asks for a heartbeat interval near the round-trip time between members, an election timeout of at least 10 round trips, and the same values on every member.

### Roles and terms

There are four roles in the code: `StateFollower`, `StatePreCandidate`, `StateCandidate` and `StateLeader`. A **term** is a number that grows with every election, and at most one leader exists per term. A message with a higher term usually makes the receiver a follower of that term. A message with a lower term is usually ignored. Because `CheckQuorum` or `PreVote` is on, there is one useful exception: a stale leader's append or heartbeat is answered, and the answer carries the higher term, so the stale leader steps down.

A **learner** is a member that receives the log but does not count. It is not a role in the state machine but a flag on the member's progress record.

### Electing a leader

1. A follower counts ticks since the last append, heartbeat or snapshot from the leader (`tickElection`). Its limit is random, from 10 to 19 ticks (`resetRandomizedElectionTimeout`), so that members rarely stand at the same moment.
2. At the limit it becomes a pre-candidate and sends `MsgPreVote` for the *next* term. It has not changed its own term, and it has written nothing.
3. Each receiver checks two things. If it heard from a leader within the last 10 ticks, it ignores the request (the **leader lease** check). Otherwise it agrees only if the candidate's log is at least as up to date as its own: a higher last term, or the same last term and at least the same length (`isUpToDate` in `raft/log.go`).
4. With a quorum of pre-votes the member becomes a candidate: it raises its term, votes for itself, and sends `MsgVote`. The term and the vote are flushed to disk before the message leaves, and each voter flushes its vote before it answers.
5. With a quorum of votes it becomes leader (`becomeLeader`) and immediately appends an **empty entry** in its new term.

Why the empty entry? A leader may count replicas only for entries of its own term (section 5.4.2). Older entries become committed when a newer one above them does. Without the empty entry, a new leader could not commit what it inherited until a client wrote something. The function is `maybeCommit`: it computes the index that a quorum has stored, and advances only if the entry there has the leader's term.

Why the pre-vote? A member that was cut off for an hour would otherwise return with a term that grew at every failed election, and force a healthy leader out. With pre-vote its term does not grow while it is alone. The lease check protects against the same disturbance from removed members that do not know they were removed.

### Check-quorum: when a leader gives up

Every 10 ticks the leader asks itself whether a quorum has sent it anything since the last check (`MsgCheckQuorum`, `QuorumActive`). If not, it becomes a follower without a leader. So a cut-off leader stops on its own after about 1 to 2 seconds. It could not commit anything in that time either way. Stepping down makes its clients fail over instead of waiting.

### Replicating the log

The leader keeps a `Progress` record per member (`raft/tracker/progress.go`): `Match` is the highest index known to be stored there, and `Next` is the next one to send. It has three states:

| State | When | What the leader sends |
|---|---|---|
| `StateProbe` | After an election or a lost message | One append, then it waits for an answer or a heartbeat response |
| `StateReplicate` | The position is known | A stream of appends, up to 512 in flight, without waiting |
| `StateSnapshot` | The needed entries are no longer in memory | Nothing, until the snapshot has arrived |

An append (`MsgApp`) names the index and term of the entry just before the new ones. A follower whose log differs there refuses, with a hint. Both sides use the hint to skip whole terms at a time (`findConflictByTerm`), instead of stepping back one entry per round trip.

Heartbeats are a separate message, `MsgHeartbeat`, not an empty append as in the paper. They carry a commit index, limited to what this follower is known to have, and the context for read requests.

Peer messages are sent without waiting. If a send buffer is full, the message is dropped and the member is reported as unreachable (`peer.send` in `server/etcdserver/api/rafthttp/peer.go`). This is safe because Raft tolerates loss.

### The Raft loop, and why a leader waits for its own disk

`raftNode.start` handles one `Ready` at a time. The order differs by role:

| Step | Leader | Follower |
|---|---|---|
| 1 | Hand committed entries to the apply loop | The same |
| 2 | **Send** messages, including the new entries | - |
| 3 | Write the entries and state to the log, and flush | The same |
| 4 | Add the entries to the in-memory log (`MemoryStorage`) | The same |
| 5 | - | **Send** messages, including acknowledgements |
| 6 | `Advance` | `Advance` |

The leader may send first, because an append promises nothing about the leader's own disk (dissertation, section 10.2.1). It adds its own acknowledgement only after the flush.

By the algorithm, two followers of three could commit an entry before the leader's disk is done. etcd gains little from that. The library hands out no new `Ready` until `Advance` has been called for the last one (`node.run`), and `Advance` comes after the flush. So the leader learns of the commit, but cannot act on it, before its own flush ends. **A slow disk on the leader slows down every write, even if all followers are fast.** This conclusion is mine, from the two functions. Moving leadership to a member with a healthy disk therefore helps at once.

### Leader transfer

`MoveLeader` asks the leader to hand over. The leader first brings the target's log up to date, then sends `MsgTimeoutNow`. The target starts a real election at once. It skips the pre-vote, and it marks its vote requests so that the lease check does not block them. While a transfer runs, the leader drops new proposals. If the transfer is not finished within one election timeout, the leader gives up on it and continues.

A leader that is stopped normally does this by itself (`TryTransferLeadershipOnShutdown`), to the voting member with the longest active connection. That is why a planned restart does not cost an election timeout.

### Changing the members

A membership change is a log entry of type `EntryConfChange`. Three rules keep it safe:

- **One at a time.** The leader replaces a change with an empty entry if an earlier one may not have been applied yet. If two sets of voters differ by one member, any quorum of one overlaps any quorum of the other.
- **It takes effect when it is applied**, not when it is appended. This differs from the paper, where a server uses the newest configuration in its log at once. The library's `doc.go` says that the two are equally safe, because old and new configurations overlap.
- **A member with a committed but unapplied change does not campaign** (`hasUnappliedConfChanges`).

The library also implements **joint consensus** (section 6), in which every decision needs a quorum of the old *and* of the new set (`raft/quorum/joint.go`). This allows several changes at once. It is used only for entries of type `EntryConfChangeV2`. etcd never proposes them, and its apply loop panics on any entry type other than the normal one and `EntryConfChange`. So if you read about joint consensus in the library, remember that etcd changes one member at a time.

etcd adds its own checks. Those on quorum are made before the proposal and can be turned off with `--strict-reconfig-check` (on by default):

| Operation | Refused when |
|---|---|
| Add a voting member | Too few members have started, or the members connected for at least 5 seconds would not be a quorum of the *larger* cluster. The new member counts as unavailable. |
| Remove a voting member | The remaining started members, or the remaining connected ones, would not be a quorum. A member that is already down may be removed. |
| Add a learner | There is already one (`--max-learners`, default 1), or the connection check fails |
| Promote a learner | Its `Match` is below 90% of the leader's |

A learner answers only serializable reads and status calls, plus the snapshot stream. It cannot become leader. The learner design page explains the purpose: a new empty member that counts at once makes the quorum larger before it can help.

> [!tip] The 90% rule is a ratio of indexes
> At log index 1,000,000, a learner that is 99,000 entries behind passes the check, since 901,000 / 1,000,000 is 90.1%. **Rule of thumb:** compare the raft indexes in `etcdctl endpoint status` yourself, and promote when the difference stays small. To test it, watch the difference while the cluster takes its normal load.

### Linearizable reads: ReadIndex

A read is **linearizable** if it reflects every write that finished before the read began. The leader's local data is not enough, because it may have been replaced without knowing. The library offers two ways:

- **`ReadOnlySafe`**: the leader notes its commit index, sends a heartbeat round, and answers with that index when a quorum has replied. etcd uses this one.
- **`ReadOnlyLeaseBased`**: the leader trusts its clock and answers without messages. The library comments that this is unsafe if clock drift is unbounded. etcd has no setting for it.

Two details matter. A new leader holds these requests until it has committed an entry in its own term, because before that it does not know the true commit index. And since Raft v3.7.0 the heartbeat context is a position in the queue of waiting reads (`raft/read_only.go`), so one heartbeat round confirms all reads that were queued before it.

### Snapshots and log compaction in memory

etcd keeps the recent log in memory (`raft.MemoryStorage`) to serve slow followers. After each applied batch, `snapshotIfNeededAndCompactRaftLog` decides:

| Trigger | Action |
|---|---|
| More than 100 entries applied since the last in-memory snapshot | Record a new snapshot position in memory, and drop log entries older than the applied index minus 5,000 (`--snapshot-catchup-entries`) |
| More than 10,000 entries applied since the last snapshot on disk (`--snapshot-count`) | The same, and also commit bbolt, write a `.snap` file and a snapshot record in the log, and release old log segments |

So a leader can serve a follower from memory only if it is at most about 5,000 to 5,100 entries behind. Beyond that, it must send its whole database. This is a smaller window than you may expect from `--snapshot-count`, and the last worked example shows how short it is in seconds.

## etcdserver: propose, commit, apply

### Before the proposal

A `Put` or a transaction that writes passes these checks on the member that received it:

1. `quotaKVServer` compares the size of the database file plus the estimated cost of the request with the quota (2 GiB unless set). If it does not fit, the member raises the `NOSPACE` alarm and refuses.
2. `kvServer` checks the form: a non-empty key, no overlapping writes in one transaction, at most 128 operations (`--max-txn-ops`).
3. `processInternalRaftRequestOnce` in `server/etcdserver/v3_server.go` applies **backpressure**: if the commit index is more than 5,000 ahead of the applied index, it returns `etcdserver: too many requests`.
4. It adds a header with a unique request ID and, if authentication is on, the user name and the authentication revision. Then it checks the encoded size (`--max-request-bytes`, 1.5 MiB).
5. It registers the ID in a wait table and calls `Propose` with a time limit of 5 seconds plus twice the election timeout: 7 seconds by default.

The limit of 5,000 exists because commit and apply run at different speeds. Commit is limited by disks and network, and apply by the execution of requests. Without a limit, the queue between them could grow as long as clients keep writing.

### The apply loop

`EtcdServer.run` receives batches of committed entries and puts them on a scheduler that runs one job at a time. The job is `applyAll`:

1. `applySnapshot`, if the batch contains one;
2. `applyEntries`, which calls `apply` for each entry in order;
3. `applyWait.Trigger`, which wakes the reads that were waiting for this index;
4. a wait until the Raft loop has flushed the same batch;
5. the snapshot decision from the previous section, and the sending of a database snapshot if one was requested.

For a normal entry, `applyEntryNormal` decodes the request and passes it down a chain of appliers (`server/etcdserver/apply/uber_applier.go`), from the outside in:

| Applier | Role |
|---|---|
| Corrupt | Active only with a `CORRUPT` alarm |
| Capped | Active only with a `NOSPACE` alarm. Refuses puts, transactions that contain a put, and new leases. Deletes pass. |
| Auth | Checks permissions |
| Quota | Checks the size again. The write still happens, but the answer is an error and the alarm is raised. |
| Backend | Executes the request |

Every member runs this chain for every entry, and must reach the same result. That is why the rules are strict: writes run in one order, a revoked lease deletes its keys in sorted order, and an unexpected error in the middle of a writing transaction makes the process panic. A member that silently skipped half a transaction would differ from the others for ever.

The Quota row has a consequence that the Maintenance page also documents: a client can receive `etcdserver: mvcc: database space exceeded` although its write was stored.

### Authentication in outline

The user is identified on the receiving member. The permission is checked **in the apply path**, on every member, with the user name and the authentication revision from the entry's header. If roles changed between proposal and apply, the revision is too old and the request fails. So a permission check and the write it allows are atomic. Reads that bypass the log do the same check locally and compare the revision again after reading (`doSerialize`). kubeadm does not rely on this feature: it starts etcd with `--client-cert-auth`, so that a client must present a certificate ([[12 - Cluster Hardening and Benchmarks]]).

### The consistent index: exactly once across two disks

The log and the database are two files that are flushed at different times. After a crash the database may be behind. etcd therefore stores the Raft index of the last applied entry, the key `consistent_index` in the bucket `meta`, **in the same bbolt transaction as the data**. The hook `OnPreCommitUnsafe` in `server/storage/hooks.go` writes it at each commit.

After a restart, Raft offers all committed entries since the last snapshot record again. `apply` compares each index with the consistent index and skips the effect on the database if it is already there. Each entry takes effect exactly once.

## Storage on disk: the write-ahead log and snap

### Records and segments

A **write-ahead log** (WAL) is a file to which changes are appended and flushed before they count. The code is in `server/storage/wal`. Each record is a frame:

```text
+-----------------------+-----------------------------+---------+
| length field, 8 bytes | record (type, crc, data)    | padding |
+-----------------------+-----------------------------+---------+
  low 56 bits: length     protobuf                      0-7 bytes
  top byte: padding info
```

The padding makes every frame a multiple of 8 bytes, so that a length field never crosses a sector boundary and cannot be half written. The checksum is a CRC-32 (Castagnoli) over the data of *all* records so far, and it is carried from segment to segment.

| Type | Content |
|---|---|
| Metadata | Member ID and cluster ID, at the start of each segment |
| Entry | One Raft entry: term, index, data |
| State | The Raft **hard state**: term, vote, commit index |
| CRC | The running checksum, at the start of each segment |
| Snapshot | Index, term and membership of a snapshot. No data. |

The log is append-only. If a new leader replaces an uncommitted entry, the new entry with the same index is appended, and the reader lets the later one win (`WAL.ReadAll`).

When a segment passes 64,000,000 bytes, `cut` flushes it, opens the segment that a background goroutine has already allocated, writes the header records, flushes again, renames the file and flushes the directory. Every 30 seconds etcd deletes the oldest segments beyond `--max-wals` (5), but only those that are unlocked. A segment stays locked until a snapshot on disk covers it.

### When exactly etcd flushes

`raft.MustSync` decides whether `WAL.Save` calls `fdatasync`: yes if there are entries, or if the term or the vote changed. **A changed commit index alone is not flushed.** It may be lost in a crash, and that is safe, because the next leader's messages supply it again.

| Moment | What is flushed | Who waits |
|---|---|---|
| New entries, in one batch per `Ready` | WAL | The write itself |
| Vote or new term | WAL | The election |
| Segment change | Old and new segment, directory | The write that caused it |
| Snapshot record | `.snap` file, then WAL | The apply loop, every 10,000 entries |
| bbolt commit | Data pages, then the meta page | The apply loop, if it needs the lock at that moment |
| Snapshot received from the leader | `.snap.db` file, directory | The lagging member |

If writing the log fails, etcd exits. It does not retry, for the reasons given in [[49 - Durable State - Write-Ahead Logs and Crash Recovery]]. A flush that takes longer than 1 second logs `slow fdatasync`.

Because entries are flushed once per batch, throughput under load comes from batching. Requests that arrive during one flush share the next one.

### Starting again after a crash

`bootstrap` in `server/etcdserver/bootstrap.go` does this:

1. Open `snap/db`. bbolt picks its newest valid state.
2. Scan the WAL for snapshot records that are not above the last stored commit index, and take the newest.
3. Compare. The consistent index in the database must not be below that snapshot. If it is, look for a matching `.snap.db` and use it. If there is none, refuse to start.
4. Read the WAL from the snapshot on. If the last record is torn, copy the file to `.broken` and cut the tail off, once. Any other damage is fatal.
5. Load the entries into memory and start Raft as a follower.
6. Rebuild the key index by reading the whole `key` bucket, and re-attach keys to leases.

Step 6 is why start-up time grows with the number of stored versions.

Since v3.7 the member starts from the database and the WAL alone. The `.snap` files are still written for compatibility, and the v3.7 announcement says that they and `--snapshot-count` will go in v3.8.

## MVCC: revisions, the index and tombstones

### Two numbers per change

A **revision** has two parts (`Revision` in `server/storage/mvcc/revision.go`):

- **main** grows by 1 for each transaction that changes anything. It is one counter for the whole store. An empty store is at revision 1.
- **sub** numbers the changes inside one transaction, from 0.

When people say "the revision", they mean main. All changes of one transaction share it, which is how a watcher can see them as one unit.

Each stored version also carries `create_revision` (when this life of the key began), `mod_revision` (this change), `version` (1, 2, 3 and so on since creation) and the lease ID.

> [!warning] A revision is not a Raft index
> The Raft index grows with every log entry, including lease grants, membership changes and empty entries. The revision grows only when keys change. The two numbers drift apart, and neither can be computed from the other.

### Two structures

| | Key index (`treeIndex`) | `key` bucket in bbolt |
|---|---|---|
| Where | Memory only | Disk, memory-mapped |
| Sorted by | User key | Revision |
| Key | `/registry/...` | 8 bytes main, `_`, 8 bytes sub, and `t` for a delete |
| Value | The list of revisions of this key | The key, value and metadata of that version |
| Good for | "Which version of this key, or of this range, was valid at N?" | "Give me version N", and "everything since N" |

Why is the disk sorted by revision and not by key? New versions always go to the right end of the tree, so writes are nearly sequential, and pages can be filled to 90% (`FillPercent = 0.9` in `UnsafeSeqPut`). Watchers that need history read one continuous range. The price is the in-memory index: every key and all its uncompacted revisions occupy memory, and a range over keys becomes one index scan plus one lookup in bbolt per result.

### Generations and tombstones

A `keyIndex` stores a key's revisions in **generations**, one per life of the key. A delete appends a **tombstone** (a marker revision whose bbolt key ends in `t`) and opens an empty generation. If the key is created again, the new generation starts with version 1.

To find the version at revision N, `findGeneration` picks the generation that was alive at N. If N falls after a tombstone and before the next creation, the key did not exist.

### How a put runs

`storeTxnWrite.put` in `server/storage/mvcc/kvstore_txn.go`:

1. The new revision is (current + 1, number of changes so far in this transaction).
2. Look up the key in the index, to get its creation revision and version.
3. Write the new record to the bbolt write transaction, and also to a write buffer.
4. Add the revision to the index.
5. Update the lease attachment if it changed.

`End` then publishes the result: it increases the current revision, and copies the write buffer to the read buffer. A delete does the same with a tombstone. It removes nothing.

### How a range runs

`storeTxnCommon.rangeKeys`:

1. Revision 0 means "now". A revision above the current one gives `ErrFutureRev`, and one **below** the compaction revision gives `ErrCompacted`. The compaction revision itself can still be read.
2. Count-only requests are answered from the index.
3. Keys-only requests are answered from the index too, unless they are sorted by value. This is new in v3.7.
4. Otherwise the index gives the list of revisions, and each is fetched from the read buffer or from bbolt.

A plain read does not block writers for its whole duration. `ConcurrentReadTx` takes a copy of the read buffer and a reference to the open bbolt read transaction. Then the locks are free again.

A unary `Range` builds the complete answer in memory. `RangeStream`, also new in v3.7, sends the result in chunks. All chunks come from one revision, which is fixed at the start.

## Compaction: what it removes

Compaction at revision C makes history before C unreadable, and removes every version that is no longer needed to answer a read at C or later. It is a normal log entry, so every member compacts at the same point. Three kinds of version remain:

- versions newer than C;
- for each key alive at C, the newest version at or below C;
- a tombstone exactly at C. It goes with the next compaction.

The third rule means that a watcher that starts exactly at C still sees the delete at C (my reading of `keyIndex.compact` together with the watch code).

It happens in two steps:

1. **In the apply loop, immediately:** record C as `scheduledCompactRev` in the `meta` bucket, commit bbolt, and set the new limit. From now on older reads fail.
2. **In the background:** `scheduleCompaction` first cleans the index, taking the index lock per key. Then it walks the `key` bucket from the beginning up to C, 1,000 records at a time (`--compaction-batch-limit`), deletes those that are not kept, commits, and sleeps 10 ms (`--compaction-sleep-interval`). At the end it writes `finishedCompactRev`.

If the process dies in between, the start-up code sees that the two markers differ, and resumes. A client that sets `physical` in the request waits for step 2. Otherwise the answer comes after step 1.

Two consequences:

- The walk covers *all* records up to C, including those that stay. So its cost depends on the size of the store, and not only on the amount of garbage.
- During the walk each batch holds the write lock of the backend. The pause between batches is there to let normal writes through.

While it walks, compaction also computes a hash of the records. With the feature gate `CompactHashCheck` (alpha, off by default), the leader compares these hashes between members every minute to detect divergence.

etcd can start compactions itself (`--auto-compaction-retention`), but this is off by default. Who does it in Kubernetes is covered in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

## bbolt: the file underneath

### Pages and the tree

bbolt stores everything in one file, which is divided into pages of the operating system's page size, usually 4 KiB. The file is mapped into memory for reading, and written with ordinary writes. There are four page types (`bbolt/internal/common/page.go`):

| Type | Content |
|---|---|
| Meta | Two of them, pages 0 and 1: root of the tree, first unused page number, transaction ID, checksum |
| Branch | Keys and page numbers of children |
| Leaf | Keys and values. A large value makes the page overflow into the following pages. |
| Freelist | The numbers of free pages. etcd does not store it on Linux. |

This is a **B+tree**: values are only in the leaves, and all leaves are at the same depth. A **bucket** is a named tree inside the tree. etcd uses ten, including `key`, `meta`, `lease`, `alarm`, `members` and `auth`.

### Copy-on-write, and the two-flush commit

A changed page is never overwritten. `Tx.Commit` in `bbolt/tx.go`:

1. Merges leaves that became too empty, and splits those that are too full.
2. Writes the changed leaves to *free* pages. The parent must now point elsewhere, so it is copied too, and so on up to the root.
3. Grows the file if there were not enough free pages.
4. Writes these pages and calls `fdatasync`.
5. Writes one meta page, page 0 or page 1 in turn, and calls `fdatasync` again.

Step 5 is the commit point. If the machine fails before it, the other meta page still describes the old, complete tree. The first flush must come first, or the new meta page could point to pages that never arrived. No separate log is needed. This is why bbolt can be small, and also why each commit costs at least two flushes.

### One writer, many readers

There is one write transaction at a time. Readers are not blocked by it: each keeps the tree that was current when it began.

But the pages of that old tree cannot be reused while the reader lives. They stay **pending**, and are released only when no open read transaction can still see them (`ReleasePendingPages` in `bbolt/internal/freelist/shared.go`). A long read, such as streaming a snapshot for a backup or a lagging member, therefore makes the file grow under a write load.

### Batching in the backend

A commit per request would be too slow. The package `server/storage/backend` keeps one bbolt write transaction open and commits it when one of these is true:

- 100 ms have passed (`--backend-batch-interval`);
- 10,000 operations are pending (`--backend-batch-limit`);
- the transaction contains a bbolt *deletion*.

Until then, readers find the new data in the read buffer. The third rule exists because the buffer can hold additions but not deletions. A source comment explains that etcd could otherwise read stale data. A key deleted by a client does not trigger it, because that is a tombstone, an addition. Removing a lease record does. So each lease revocation costs a bbolt commit of its own (my conclusion from `Revoke` and `batchTxBuffered.Unlock`).

Losing up to 100 ms of uncommitted database changes is harmless. The entries are in the WAL.

### Why the file does not shrink

Compaction deletes records. Pages that become empty go to the freelist, and later writes use them. bbolt never truncates the file and never moves pages from the end into gaps. A page that is half empty stays half empty until it falls below a merge threshold.

Two metrics show the difference:

- `etcd_mvcc_db_total_size_in_bytes` is the file. The quota is compared with this one.
- `etcd_mvcc_db_total_size_in_use_in_bytes` is the file minus free pages.

On Linux etcd opens bbolt with `NoFreelistSync`. The freelist lives in memory and is rebuilt by scanning the tree at start. This saves writing a long list at each commit.

### What defragmentation does

`backend.defrag` in `server/storage/backend/backend.go`:

1. Takes the write lock, the database lock and the read lock, so nothing else can use the backend.
2. Commits the open transaction.
3. Creates `db.tmp.*` in the same directory and copies all buckets into it in key order, with pages filled to 90%, in transactions of 10,000 records.
4. Closes both, renames the new file over the old one, and opens it.

Properties that follow:

- It is local. It does not go through Raft, and each member needs its own.
- It blocks reads and writes on that member for its whole duration. The Maintenance page says so too.
- It needs free disk space for a second copy of the data in use.
- The Raft loop does not use the backend, so a leader keeps sending heartbeats, and keeps its role, while it cannot apply anything (my conclusion). Its clients wait. After 5,000 unapplied entries it refuses writes. So move the leadership away first.

> [!warning] A crash just after defragmentation, before v3.7.5
> In v3.7.3 the rename is not followed by a flush of the directory. The v3.7.5 source adds that flush, with the comment that a crash could otherwise bring back the old file without the writes made after the defragmentation. Take a snapshot before you defragment, and do one member at a time.

## Leases

A **lease** is a time limit to which keys can be attached. When it ends, its keys are deleted. The code is the `lessor` in `server/lease/lessor.go`.

| Operation | Through the log? | What happens |
|---|---|---|
| Grant | Yes | Every member stores ID and time to live (TTL). The minimum is 1.5 election timeouts, rounded up: 2 seconds. |
| Attach a key | Yes, as part of the put | The lease ID is in the key's record. The list of keys per lease exists only in memory. |
| Keepalive | **No** | Only the leader keeps expiry times, in memory. Other members forward the call to the leader over the peer port. |
| Revoke | Yes | Every member deletes the attached keys and the lease in one transaction. Watchers see normal delete events. |

**Expiry** is a decision of the leader, but the deletion goes through the log. Every 500 ms the leader looks for expired leases, at most 500 per round. For each it proposes a revoke, at most 16 at a time. Before that, it checks that it is still the leader, if its Raft loop has not ticked for 300 ms. A leader that was frozen on its disk must not act on its old view.

On all other members the expiry is "never". When a member becomes leader and has applied its empty entry, `Promote` gives every lease its full TTL again, plus one election timeout. This is safe in one direction: **a lease can live longer than its TTL, but a leader change does not make it end early**. The Failure modes page gives the same guarantee.

The weak point is a lease with a long TTL. With a leader change every 50 minutes, a one-hour lease that nobody renews never ends. The feature gate `LeaseCheckpoint` (alpha, off by default) lets the leader record the remaining time through the log every 5 minutes, for leases that have more than 5 minutes left.

> [!warning] A lease is not a lock
> The client and the server measure time separately, so a client may believe that it holds a lease that is already gone. The etcd documentation says that the lease alone does not guarantee mutual exclusion. Protect the write itself, with a transaction that compares a revision.

The gate `FastLeaseKeepAlive` (beta, on by default in v3.7.3) lets the leader renew a lease that it knows without first waiting for the apply loop. The v3.7.5 release notes also list a fix for leases that were revoked too early. The problem (etcd issue 22847) was that keepalives sent to a stuck old leader did not reach the new one in time.

## Watch

A **watch** streams every change to a key or a range from a given revision on. It is served by the member that the client is connected to, from its local store, without Raft.

### Two groups and the victims

`watchableStore` in `server/storage/mvcc/watchable_store.go` keeps each watcher in one place:

| Place | Meaning | How it gets events |
|---|---|---|
| `synced` | Has everything up to the current revision | Directly from the write: `notify` |
| `unsynced` | Must catch up from its `minRev` | `syncWatchers`, every 100 ms, reads history from bbolt |
| `victims` | An event was ready, but the stream's channel was full | `syncVictimsLoop` retries every 10 ms |

```mermaid
stateDiagram-v2
  state "synced" as S
  state "unsynced" as U
  state "victim" as V
  [*] --> S: "start revision 0 or in the future"
  [*] --> U: "start revision in the past"
  U --> S: "caught up"
  S --> V: "channel full"
  U --> V: "channel full"
  V --> U: "delivered, but behind"
  V --> S: "delivered, up to date"
  U --> [*]: "minRev below compaction: canceled"
  S --> U: "database replaced by a snapshot"
```

For a synced watcher the event is created at the end of the write transaction (`watchableStoreTxnWrite.End`). The matching watchers are found through a map for single keys and an interval tree for ranges. All watchers of one client stream share one channel of 128 responses. The send never blocks: the apply loop does not wait for clients.

For unsynced watchers, one round takes up to 512 of them, finds the smallest `minRev`, reads *all* records from there to now, and gives each watcher its matches, up to 1,000 revisions per round.

> [!warning] A watcher far in the past costs everyone on that member
> `syncWatchers` holds the watch lock while it reads and decodes that history. `End` of every write needs the same lock. So a watcher that starts far back, even on a rare key, delays the apply loop of that member. This is my conclusion from the two functions. The metric `etcd_debugging_mvcc_slow_watcher_total` counts unsynced watchers and victims.

### Compaction and watchers

A synced watcher never notices a compaction. An unsynced one whose `minRev` is **below** the compaction revision has lost history. It receives a last response with `canceled` and `compact_revision`, and is removed. The client must read the present state again and start a new watch from there. A watch that starts exactly at the compaction revision is still valid.

### Progress notifications

A watcher on a quiet range does not know whether nothing happened or its member is behind. A **progress notification** is a response without events, whose header revision says: you have seen everything up to here. It is sent:

- periodically, if the watch was created with `progress_notify`: every 10 minutes by default plus up to 10% random delay (`--watch-progress-notify-interval`), and skipped if an event was sent meanwhile;
- on request (`WatchProgressRequest`), for the whole stream, but only if all its watchers are synced. Otherwise there is no answer, and the client must ask again.

Kubernetes depends on these notifications for consistent reads from its cache ([[03 - Storage, Resource Versions and the Watch Cache]]). kubeadm sets the interval to 5 seconds.

### A watch on a cut-off member

A member without a leader still accepts ordinary watches, which then stay silent. A client can ask for more by sending the `hasleader` metadata (`WithRequireLeader` in the Go client). The member then refuses new streams with `etcdserver: no leader`, and cancels existing ones after three election timeouts without a leader, about 3 seconds.

## What etcd guarantees

From the page "etcd API guarantees", with the mechanism that provides each:

| Guarantee | Meaning | Mechanism |
|---|---|---|
| Durability | A completed operation is not lost, and a read never returns data that is not durable | A quorum has flushed the entry before it is committed, and only committed entries are applied |
| Strict serializability of key-value operations | All operations behave as if they ran one at a time, in an order that agrees with real time | One log, one apply loop, ReadIndex |
| Atomicity | A transaction happens completely or not at all | One log entry, one bbolt transaction, one main revision |
| Watch: ordered, unique, reliable, atomic, resumable | Events come in revision order, once, without gaps inside the available history, and a revision is never split | `minRev` per watcher, and batches that end only between revisions |
| Watch: bookmarkable | A progress notification means that everything before it was delivered | Same channel as the events |

And what it does not promise:

- **Watches are not linearizable.** There is no limit on how late an event may be.
- **Serializable reads may be old.** They skip ReadIndex and return what this member has. A cut-off member answers them with old data for as long as it runs.
- **A timeout is not a failure.** The entry may still be committed later. The client does not know. Make writes conditional, so that a retry is harmless.

The last point is why a transaction with a comparison is the normal way to write: "store this only if `mod_revision` is still 4711". A repeated attempt then fails visibly instead of overwriting someone else.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the source code of the versions named at the top, with default settings. Nothing here was run or captured. Network and disk times are assumptions, chosen to show the arithmetic.

### Example 1: one write, step by step

Three members: A is the leader, and the client is connected to follower B. The client puts key `k`.

```mermaid
sequenceDiagram
  participant C as Client
  participant B as "Member B (follower)"
  participant A as "Member A (leader)"
  participant D as "Member D (follower)"
  C->>B: "Put k"
  B->>A: "MsgProp"
  A->>B: "MsgApp (entry 901)"
  A->>D: "MsgApp (entry 901)"
  Note over A: "flush WAL"
  Note over B: "flush WAL"
  B-->>A: "MsgAppResp 901"
  Note over A: "quorum: commit 901, apply"
  A->>B: "MsgApp (commit 901)"
  Note over B: "apply 901"
  B-->>C: "OK, revision 57"
```

1. **B, gRPC.** `quotaKVServer.Put`, then `kvServer.Put`, then `EtcdServer.Put`, `raftRequest` and `processInternalRaftRequestOnce`. The request ID is registered, and `node.Propose` is called.
2. **B, Raft.** `stepFollower` sees a `MsgProp` and forwards it to the leader.
3. **A, Raft.** `EtcdServer.Process` hands the message to `node.Step`. `stepLeader` calls `appendEntry`, which assigns term and index 901, and `bcastAppend`, which creates a `MsgApp` per member.
4. **A, Raft loop.** The next `Ready` holds the entry and the messages. `transport.Send` goes first, then `storage.Save`, which is `WAL.Save` with `fdatasync`. Then `Advance`, which delivers A's own acknowledgement.
5. **B and D.** `handleAppendEntries` checks the previous index and term and appends. Their Raft loops flush, and then send `MsgAppResp`.
6. **A, commit.** `stepLeader` updates `Match`, and `maybeCommit` finds that a quorum has 901. `bcastAppend` announces the new commit index at once.
7. **A, apply.** The next `Ready` lists 901 as committed. `applyAll`, `applyEntries`, `apply`, `applyEntryNormal`, `apply.Apply`, then the applier chain down to `applierV3backend.Put` and `txn.Put`.
8. **A, mvcc.** `storeTxnWrite.put` stores revision (57, 0). `watchableStoreTxnWrite.End` notifies A's watchers and publishes the revision.
9. **B, apply.** B learns the commit index and does steps 7 and 8 itself. Then `w.Trigger` finds the ID from step 1, the waiting call returns, and the client gets revision 57.
10. **Later.** Within about 100 ms, each member's `backend.run` commits bbolt, including `consistent_index` = 901.

**The time.** Assume a round trip of 1 ms between members, and flush times of 2 ms on A, 4 ms on B and 40 ms on D. A's flush ends at 2 ms. B's acknowledgement arrives after 1 + 4 = 5 ms. The commit is at max(2, 5) = 5 ms, and D's slow disk does not matter. B adds half a round trip for the forwarded request and half for the commit message: about 6 ms in all, plus execution.

Now exchange the disks of A and D. B still acknowledges after 5 ms, and D after 1 + 2 = 3 ms. But A cannot act before its own flush ends: 40 ms. That is the point about the leader's disk.

**Under load.** A request that arrives while a flush is running waits for the next `Ready`, and then for that flush. So the leader's part is between one and two flush times. With 5 ms per flush there are at most 200 batches per second, and the number of writes per second is 200 times the batch size.

### Example 2: one linearizable read

The client asks member B, a follower, for `k`.

1. **B.** `EtcdServer.Range` sees that `Serializable` is false and calls `LinearizableReadNotify`, which wakes the read loop and waits.
2. **B, read loop.** `LinearizableReadLoop` swaps the notifier, so that all reads waiting now share this round. `requestCurrentIndex` creates an ID and calls `ReadIndex`.
3. **B, Raft.** `stepFollower` forwards `MsgReadIndex` to A.
4. **A, Raft.** `stepLeader` checks that it has committed an entry in its term. `sendMsgReadIndexResponse` stores the request with the commit index, say 901, and sends heartbeats whose context is the queue position.
5. **Members.** `handleHeartbeat` answers with the same context.
6. **A.** `recvAck` and `maybeAdvance` find a quorum: A itself and one more. A sends `MsgReadIndexResp` with 901 to B.
7. **B.** The value travels through `Ready.ReadStates` to `requestCurrentIndex`. If B has applied less than 901, the loop waits for `applyWait`. Then it wakes all readers of this round.
8. **B, mvcc.** `txn.Range` opens a `ConcurrentReadTx`. `rangeKeys` finds the revision in the index and the value in the buffer or in bbolt.

Nothing was written to a log. The cost is two round trips when asking a follower (B to A and back, A to a quorum and back), and one when asking the leader. But heartbeats are sent by the same loop that flushes the WAL, so a read can also wait for a flush in progress, on the leader and on the follower that answers.

If no answer comes, B repeats the request every 500 ms, and gives up after 7 seconds with `etcdserver: request timed out`. If a new leader appears meanwhile, the read fails with `etcdserver: leader changed`, and the client may retry.

### Example 3: revisions, an index and two compactions

A new store is at revision 1. The operations are:

| Operation | Record in the `key` bucket |
|---|---|
| put `a` | (2, 0) |
| put `b` | (3, 0) |
| transaction: put `a`, put `b` | (4, 0) for `a`, (4, 1) for `b` |
| delete `a` | (5, 0) `t` |
| put `a` | (6, 0) |

The index now holds two generations for `a`: {2, 4, 5t} and {6}. For `b` it holds one: {3, 4}.

- Read `a` at revision 4: version 2, created at 2.
- Read `a` at revision 5: does not exist.
- Read `a` at revision 6: version **1**, created at 6. It is a new life.

**Compact at 4.** Keep the newest version of each key at or below 4, and everything newer. (2, 0) and (3, 0) are removed. A read at 3 now fails with `etcdserver: mvcc: required revision has been compacted`. A read at 4 works, and so does a watch from 4.

**Compact at 5.** For `a`, the newest at or below 5 is the tombstone (5, 0), which is kept because it is exactly at 5. (4, 0) is removed. For `b`, (4, 1) stays: it is still the value of `b`, and stays for as long as nobody changes `b`.

A compaction at 6 would then remove the tombstone, too.

### Example 4: the leader dies

The leader loses power at time 0. Three members, healthy network.

| Step | Time | Why |
|---|---|---|
| Last heartbeat received | between -0.1 s and 0 | One every 100 ms |
| A follower with draw D reaches its limit | between D × 0.1 - 0.2 s and D × 0.1 s | Counting whole ticks can shorten it by one tick |
| Earliest, D = 10 | 0.8 to 1.0 s | |
| Latest, D = 19 for both | 1.7 to 1.9 s | |

What is typical? Two followers draw independently, and the smaller draw starts the election. The expected minimum of two draws from 10 to 19 is 10 + (0.9² + 0.8² + ... + 0.1²) = 10 + 2.85 = 12.85 ticks, so about 1.2 s. With four surviving followers of a five-member cluster it is 11.5 ticks, about 1.1 s.

The election adds little: with a 1 ms round trip and 5 ms per flush, about 1 ms for the pre-vote, 5 + 1 + 5 = 11 ms for the vote, and about 6 ms to commit the empty entry. It costs another waiting period if both followers draw the same number and split the vote (1 chance in 10), or if the second follower's lease check is not over yet when the first one asks.

What a client sees depends on the moment:

- A write sent **before** its member noticed the loss is forwarded to the dead leader and vanishes. The client waits the full 7 seconds, and then gets `etcdserver: request timed out, possibly due to previous leader failure` or a similar timeout. A shorter client timeout with a safe retry helps here.
- A write sent **after** its member noticed waits inside `Propose` until there is a leader, and then succeeds, normally within a second.

If the leader is *stopped* instead, it transfers leadership first, and the gap is a few round trips and flushes.

### Example 5: a disk that stalls

The leader's `fdatasync` hangs for S seconds. The Raft loop hangs with it: no messages leave, and no ticks are counted. Followers see silence for between S and S + 0.1 s.

| Stall S | Result |
|---|---|
| Above 0.1 to 0.2 s | The leader logs `leader failed to send out heartbeat on time; took too long, leader is overloaded likely from slow disk`, because more than two heartbeat intervals have passed |
| Below 0.8 s | No election: the shortest draw ends after at least 0.9 s of silence |
| 0.8 to 1.9 s | An election is possible, and more likely the longer it lasts |
| Above 1 s | Also logs `slow fdatasync` |
| Above 1.9 s | Every healthy follower has reached its limit, and a new leader is elected |

The frozen leader does not know. When its disk returns, it finds messages with a higher term and becomes a follower. Entries it had appended but not committed may be overwritten. No acknowledged write is lost, because an acknowledged write was on a quorum.

A stalled **follower** disk is different. That follower stops acknowledging, and the other two still form a quorum. Writes continue at full speed. But there is no reserve left: a second slow member stops all writes.

### Example 6: a network partition

Five members split into 2 and 3, and the leader is on the side of 2. The quorum is 3.

| Time | Side with 2 | Side with 3 |
|---|---|---|
| 0 | The leader still accepts proposals, but cannot commit | Silence |
| 0.8 to 1.9 s | | One member wins 3 of 5 votes. Writes work again. |
| 1 to 2 s | `CheckQuorum` fails, and the leader steps down | |
| After that | Writes and linearizable reads time out. Serializable reads return old data. Pre-votes never succeed, so the term does not grow. | Normal operation |

For a moment there may be two leaders, in different terms. That is harmless: the old one can neither commit a write nor confirm a read, since both need 3 answers.

When the network heals, the first message from the new leader carries the higher term. The two members follow it, uncommitted entries on their side are overwritten, and the missing entries are sent, from memory or as a snapshot. Nobody has to intervene.

If the leader had been on the side of 3, nothing would have happened there. A 2-2-1 split would leave no quorum anywhere, and all writes would stop until two parts reconnect.

### Example 7: a member that falls behind

A follower is restarted for maintenance. The cluster writes 200 entries per second. The leader keeps about 5,000 entries for slow followers.

- Down for 20 s: 200 × 20 = 4,000 entries. They are still in memory, and are sent as normal appends.
- Down for 60 s: 12,000 entries. The leader finds that the entry it needs is gone (`maybeSendAppend` gets an error from `term`) and switches to `StateSnapshot`.

The window is 5,000 / 200 = 25 seconds.

Then:

1. The leader's apply loop commits bbolt, opens a read transaction, and streams the whole database file to the follower (`createMergedSnapshotMessage`, `snapshotSender.send`). With a 2 GiB file and 100 MiB/s this takes 2,048 / 100 = about 20 s.
2. Meanwhile 200 × 20 = 4,000 more entries arrive. The leader does not compact its in-memory log while a snapshot is in flight, or for 30 seconds after it was delivered. Otherwise the follower could need another snapshot when the first one is done, and so on without end.
3. The follower stores `<index>.snap.db`, flushes it, writes the snapshot record to its WAL, renames the file to `db`, and rebuilds leases, index, authentication and membership (`applySnapshot`). Its watchers move to `unsynced`.
4. It acknowledges the snapshot index, and the leader resumes normal appends.

The database file is sent as it is, with its free pages. So a file that needs defragmentation also makes recovery slower.

### Example 8: a lease across a leader change

A key has a lease with a TTL of 10 s. The client renews it at -3 s and then dies. The leader dies at 0.

- Without the leader's death, the lease would expire at 7 s, and be revoked by about 7.5 s.
- The new leader applies its empty entry at about 1.3 s. `Promote` sets the expiry to 1.3 + 1 + 10 = 12.3 s. The next check is at most 0.5 s later. The key disappears at about 12.3 to 12.8 s.

The lease lived about 5 seconds longer than asked. A program that relies on "gone after 10 seconds" is wrong. One that relies on "not gone before 10 seconds" is right.

## Good practice

- **Give the WAL a fast and quiet disk.** Documented: the Hardware page calls fast disks the most critical factor, and the Tuning page warns that disk activity of other processes can cause missed heartbeats. `--wal-dir` can place the log on its own device.
- **Judge a disk by its worst flush, not its average.** Rule of thumb: one flush of 2 s causes an election, whatever the average is. To test it, plot the 99th percentile of `etcd_disk_wal_fsync_duration_seconds` beside `etcd_server_leader_changes_seen_total`.
- **Use 3 or 5 voting members.** Documented: an even number adds no failure tolerance (FAQ). The quorum of 4 is 3, so 4 members survive one failure, like 3.
- **Set the election timeout to at least 10 round trips, and use equal values on all members.** Documented (Tuning).
- **Remove a dead member before you add its replacement, and add the new one as a learner.** Documented (FAQ, learner design).
- **Move the leader before planned work on its machine, and defragment followers first.** Rule of thumb, from the lock analysis above. To test it, compare request latency with and without the move, on a test cluster.
- **Write with comparisons.** Documented as the correct basis for exclusion ("etcd versus other key-value stores", notes on lock and lease). It also makes a retry after a timeout safe.
- **Resume watches from the last revision, and be ready for `compact_revision`.** Documented (API guarantees): a watch can be resumed only while the revision is in the available history.
- **Stay on the newest patch release that your Kubernetes installer supports.** Rule of thumb. v3.7.4 and v3.7.5 fix bugs in recovery, leases, connection deadlines, role-based authorization and bbolt (release notes of 2026-11-17 and 2026-12-15). Test an upgrade by replacing one member at a time and checking its health.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Leader changes again and again | Slow flushes or a slow network between members | Find the slow disk or link. Raise the timeouts only if the round-trip time is really that high. |
| `etcdserver: request timed out` | No commit within 7 s: no leader, no quorum, or a very slow quorum | Check `etcd_server_has_leader`, then the disks of all members |
| `etcdserver: request timed out, possibly due to previous leader failure` | The proposal was in flight when the leader changed | Read the key, then retry. The write may have happened. |
| `etcdserver: leader changed` | A read was waiting when a new leader appeared | Retry |
| `etcdserver: too many requests` | More than 5,000 committed entries are not applied yet | Look for what blocks the apply loop: huge ranges in transactions, defragmentation, old watchers, a slow database disk |
| `etcdserver: mvcc: database space exceeded` | The file is larger than the quota | Compact, defragment, clear the alarm ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]) |
| `etcdserver: mvcc: required revision has been compacted` | The requested history is gone | List again, and watch from the new revision |
| The file stays large after compaction | Free pages are inside the file | Normal. Defragment if you need the space. |
| The file grows although little is stored | A long read transaction, such as a slow snapshot, holds old pages | Check `etcd_mvcc_db_open_read_transactions`, and finish or speed up the snapshot |
| A restarted member always needs a full snapshot | It was away for longer than 5,000 entries | Expected. Shorten the outage, or raise `--snapshot-catchup-entries` at the cost of memory. |
| `etcdserver: can only promote a learner member which is in sync with leader` | The learner's log is below 90% | Wait |
| A removed member exits: `the member has been permanently removed from the cluster` | It applied its own removal | Expected. Delete its data directory before you add it again. |
| Start fails: `failed to recover v3 backend from snapshot` | `db` is older than the snapshot record in the WAL, and no matching `.snap.db` exists, for example after files were copied separately | Restore the member from its peers: remove it, clear the directory, add it again |
| `failed to read WAL, cannot be repaired` | Damage that is not a torn last record | The same |

## Debugging

### Which layer is slow?

Work from the disk upwards.

| Question | Metric | Reading |
|---|---|---|
| Is there a leader, and is it stable? | `etcd_server_has_leader`, `etcd_server_leader_changes_seen_total` | 1, and no growth |
| Is the log disk slow? | `etcd_disk_wal_fsync_duration_seconds` | Compare the slowest values with the 100 ms heartbeat |
| Is the database disk slow? | `etcd_disk_backend_commit_duration_seconds` | High values delay apply, not commit |
| Is the leader late? | `etcd_server_heartbeat_send_failures_total` | Growth means that the Raft loop was blocked |
| Are proposals stuck? | `etcd_server_proposals_pending`, `etcd_server_proposals_failed_total` | Pending but not failing: waiting for a quorum |
| Is apply behind? | `etcd_server_proposals_committed_total` minus `etcd_server_proposals_applied_total` | Near 0 normally, refusal at 5,000 |
| Are reads waiting? | `etcd_server_slow_read_indexes_total`, `etcd_server_read_indexes_failed_total` | Growth points to the leader or the network |
| Is the network slow? | `etcd_network_peer_round_trip_time_seconds` | Must be far below the election timeout |
| Are watchers behind? | `etcd_debugging_mvcc_slow_watcher_total`, `etcd_debugging_mvcc_pending_events_total` | Slow clients, or old start revisions |
| Is a database snapshot in flight? | `etcd_network_snapshot_send_inflights_total`, `etcd_server_snapshot_apply_in_progress_total` | A member is being rebuilt |

Metrics that begin with `etcd_debugging_` can change between releases.

> [!info] A silent partition can look healthy
> From v3.5.0 until the fix in v3.7.5, a peer stream had no read deadline. If packets are dropped without a reset, `etcd_network_active_peers` can stay at 1 for minutes (etcd issue 22638). Trust leader changes and round-trip times more than this gauge.

`etcdctl endpoint status --cluster -w table` shows leader, term, raft index and applied index per member side by side. That is often enough to see who is behind.

### Reading the code

Start at these functions, in this order: `EtcdServer.Put`, `processInternalRaftRequestOnce`, `raftNode.start`, `raft.stepLeader`, `EtcdServer.applyAll`, `uberApplier.dispatch`, `storeTxnWrite.put`, `batchTxBuffered.Unlock`. For the read path: `EtcdServer.Range`, `LinearizableReadLoop`, `rangeKeys`. The raft repository also has scripted scenarios under `testdata/`, which show message by message what an election or a snapshot looks like.

The etcd repository contains two offline tools for a *copy* of a data directory: `tools/etcd-dump-logs` prints WAL entries, and `tools/etcd-dump-db` lists buckets and records.

### Where the docs and the code differ

This file explains the code, so the text above follows v3.7.3 where the two disagree. The pages are from the etcd v3.7 documentation.

| Topic | What the docs say | What v3.7.3 does | What it means for you |
|---|---|---|---|
| Default of `--snapshot-count` | Maintenance and "Persistent storage files": 100,000. Configuration options and Tuning: 10,000. | 10,000 (`DefaultSnapshotCount`), plus an in-memory snapshot every 100 entries | The leader keeps about 5,000 entries for slow followers, not up to 100,000 |
| Corruption check flags | "Data Corruption" uses `--experimental-initial-corrupt-check` and similar flags | All `--experimental-*` flags are removed. The upgrade guide says that etcd fails to start with them. | Use `--feature-gates=InitialCorruptCheck=true,CompactHashCheck=true` and `--corrupt-check-time` |
| Meaning of two gates | "Feature Gates" has the descriptions of `CompactHashCheck` and `InitialCorruptCheck` exchanged. "Configuration options" has them right. | `InitialCorruptCheck` checks before serving. `CompactHashCheck` compares hashes periodically (`server/features/etcd_features.go`). | Read the second page |
| Missing gates | "Feature Gates" lists seven | Also `FastLeaseKeepAlive` (beta, on) and `PriorityRequest` (alpha, off) | Check `etcd --help` |
| Priority of lease revocation | The v3.7.0 announcement says that `LeaseRevoke` requests are now prioritized under overload | Only with `PriorityRequest`, which is off by default (`exceedsRequestLimit`) | At 5,000 unapplied entries, lease revocations are refused like other writes |
| When a learner can be promoted | "etcd learner design": for example, if fewer entries are missing than 1/10 of the snapshot count | `Match` of at least 90% of the leader's (`readyPercentThreshold`) | On an old cluster the check passes with a large gap |
| WAL frame and checksum | "Persistent storage files" lists the padding before the record. The package comment in `wal/doc.go` says that the CRC covers the records before the present one. | Padding follows the record. The CRC includes the present record's data (`encoder.go`). | Matters if you write a parser |
| bbolt version | The v3.7.0 announcement says v1.5.1 | v1.5.0 in `server/go.mod`. v1.5.1 came with etcd v3.7.5, according to its release notes. | The bbolt fixes of v1.5.1 are not in v3.7.3 |

> [!warning] Old corruption-check flags stop the server
> If you copy the commands from the "Data Corruption" page into a v3.7 configuration, the member does not start. Do not do this to all members at once.

## Checklist

- [ ] I can name the goroutine that flushes the WAL, and say what else stops when it hangs.
- [ ] I can explain why a write waits for the leader's disk and for one follower, but not for bbolt.
- [ ] I can follow a put from `EtcdServer.Put` to `storeTxnWrite.put`.
- [ ] I know why a linearizable read needs a heartbeat round, and what a serializable read gives up.
- [ ] I can tell a Raft index from a revision, and main from sub.
- [ ] I can say which versions survive a compaction at revision C.
- [ ] I know why the file does not shrink, and what defragmentation blocks.
- [ ] I can estimate the write outage after a leader crash from the two timing flags.
- [ ] I know how many seconds a member of my cluster may be away before it needs a full snapshot.
- [ ] My clients treat a timeout as "unknown", and a compacted watch as "list again".

## Try it yourself

These need a throwaway etcd or cluster that you can afford to break. Never use the etcd of a cluster that you care about.

1. **See the two lives of a key.** Goal: connect the index to what clients see. Put, change, delete and re-create one key, and read it at each revision with the full metadata. Observe `create_revision`, `mod_revision` and `version`, and then what a compaction in the middle changes.
2. **Compare two outages.** Goal: feel the difference between a stop and a crash. Write in a loop with timestamps, and end the leader once with a normal stop and once with a kill. Observe the gap in both cases, and compare it with example 4.
3. **Find the snapshot window.** Goal: check the 5,000-entry rule. Pause one follower for different times under a steady write load. Observe at which number of missed entries the leader's log mentions a database snapshot.
4. **Watch the file and its content separate.** Goal: understand the two size metrics. Overwrite the same keys many times, compact, write again, and defragment. Observe both metrics at each step.

## Sources

etcd documentation, version 3.7 (etcd.io, the GitHub repository `etcd-io/website` at commit d9d123f, 2026-12-16):

- etcd API guarantees: `/docs/v3.7/learning/api_guarantees/`
- Data model: `/docs/v3.7/learning/data_model/`
- etcd persistent storage files: `/docs/v3.7/learning/persistent-storage-files/`
- etcd learner design: `/docs/v3.7/learning/design-learner/`
- etcd API: `/docs/v3.7/learning/api/`
- etcd versus other key-value stores: `/docs/v3.7/learning/why/`
- Tuning: `/docs/v3.7/tuning/`
- Configuration options, Maintenance, Failure modes, Hardware recommendations, Data Corruption, Design of runtime reconfiguration: `/docs/v3.7/op-guide/`
- Feature Gates: `/docs/v3.7/feature-gates/`
- FAQ: `/docs/v3.7/faq/`
- Upgrade etcd from v3.6 to v3.7: `/docs/v3.7/upgrades/upgrade_3_7/`
- Blog: "Announcing etcd v3.7.0" (2026-07-08), and the patch release notes of 2026-11-17 (v3.7.4) and 2026-12-15 (v3.7.5)

Paper:

- Diego Ongaro and John Ousterhout, "In Search of an Understandable Consensus Algorithm (Extended Version)", 20 May 2014, from raft.github.io. Read: sections 5 to 8. The dissertation (Ongaro, 2014) is cited here only for points that the library's source refers to.

Source code, the GitHub repository `etcd-io/etcd` at tag v3.7.3:

- `server/etcdserver/raft.go`, `server.go`, `v3_server.go`, `bootstrap.go`, `util.go`, `snapshot_merge.go`, `read/read.go`, `cindex/cindex.go`
- `server/etcdserver/apply/` (`apply.go`, `uber_applier.go`, `auth.go`, `quota.go`, `capped.go`, `backend.go`) and `server/etcdserver/txn/` (`put.go`, `range.go`, `txn.go`)
- `server/etcdserver/api/v3rpc/` (`key.go`, `quota.go`, `watch.go`, `interceptor.go`, `util.go`), `server/etcdserver/api/rafthttp/` (`peer.go`, `snapshot_sender.go`, `http.go`), `server/etcdserver/api/membership/cluster.go`, `server/etcdserver/api/snap/` (`snapshotter.go`, `db.go`)
- `server/storage/wal/` (`wal.go`, `encoder.go`, `decoder.go`, `repair.go`, `file_pipeline.go`, `doc.go`), `server/storage/storage.go`, `server/storage/hooks.go`, `server/storage/quota.go`, `server/storage/backend.go`
- `server/storage/mvcc/` (`revision.go`, `key_index.go`, `index.go`, `kvstore.go`, `kvstore_txn.go`, `kvstore_compaction.go`, `watchable_store.go`, `watchable_store_txn.go`, `watcher_group.go`, `watcher.go`)
- `server/storage/backend/` (`backend.go`, `batch_tx.go`, `read_tx.go`, `tx_buffer.go`, `config_linux.go`), `server/lease/` (`lessor.go`, `lease.go`), `server/embed/config.go`, `server/features/etcd_features.go`
- For later fixes: the differences between tags v3.7.3 and v3.7.5, and issues 22638 and 22847

Other repositories:

- The GitHub repository `etcd-io/raft` at tag v3.7.0: `raft.go`, `node.go`, `rawnode.go`, `log.go`, `read_only.go`, `storage.go`, `doc.go`, `tracker/`, `quorum/`, `confchange/`, `raftpb/confchange.go`
- The GitHub repository `etcd-io/bbolt` at tag v1.5.0: `db.go`, `tx.go`, `node.go`, `internal/common/` (`page.go`, `meta.go`, `types.go`), `internal/freelist/shared.go`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `cmd/kubeadm/app/constants/constants.go` (default etcd version), `cmd/kubeadm/app/phases/etcd/local.go` (flags)

## Self-check questions

1. A write was acknowledged, and one second later all members lose power. bbolt had not committed it on any member. Why is it not lost?
2. Two followers have flushed an entry, but the leader's own disk is still busy. Is the entry committed? Does the client get its answer?
3. Why does a new leader append an empty entry, and which client requests wait for it?
4. A client deletes 100,000 keys, and the database file gets larger. Explain.
5. After a compaction at revision 5,000, a key that was last changed at revision 12 is still readable. Why? And what happens to a watcher that asks to start at revision 4,999?
6. The leader's disk hangs for 1.5 seconds. What can happen, and what is certain?
7. A member is cut off alone. Which of these still work on it: a put, a linearizable read, a serializable read, a watch?
8. Your cluster writes 500 entries per second. How long may a member be down before it needs a full database snapshot?

> [!success]- Answers
> 1. A quorum had flushed the entry to its WAL before it was committed. After the restart, the entry is replayed, because `consistent_index` in the database is lower than its index.
> 2. By the algorithm it is committed, since two of three members have stored it. But the leader handles one `Ready` at a time, and applies the entry only after its own flush has ended. The client waits for that.
> 3. It may count replicas only for entries of its own term. Committing the empty entry also commits everything it inherited. Linearizable reads wait for it, because until then the leader does not know the true commit index.
> 4. A delete writes a tombstone, so 100,000 new records are added. The old versions stay until a compaction, and the freed pages stay in the file until a defragmentation.
> 5. Compaction keeps the newest version of each key at or below the compaction revision. The watcher is canceled with `compact_revision` set to 5,000, because its start revision is below it.
> 6. Followers hear nothing for about 1.5 s. An election is possible, because the limits are random between 1.0 and 1.9 s, but it is not certain. It is certain that the leader logs a slow flush and late heartbeats, and that no acknowledged write is lost.
> 7. The put and the linearizable read time out, since both need a quorum. The serializable read returns old data. The watch stays open but silent, unless the client asked for a member with a leader.
> 8. About 5,000 / 500 = 10 seconds.

**Next:** [[02 - etcd for Kubernetes - Data, Sizing and Operations]]
