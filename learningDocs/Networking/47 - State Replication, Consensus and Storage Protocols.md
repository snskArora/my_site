#networking #l7 #design

# State Replication, Consensus and Storage Protocols

> [!abstract] What you will learn
> - Why keeping copies of state in step is a protocol problem, and which failures you must name before you write a message format.
> - The arithmetic of quorums: why 3 copies survive 1 crash, 5 survive 2, and 4 are no better than 3.
> - How Paxos, Raft, Viewstamped Replication, primary-backup and chain replication commit a write, and what each one costs in messages, delay and disk writes.
> - What the messages carry: a term, a position and a commit point, and why almost every replication protocol has these three numbers.
> - How batching, pipelining, flow control, snapshots and retries can speed a protocol up, or quietly break it.
> - What "exactly once" needs on the wire, with NFS sessions, Kafka producers and Raft clients as three solutions to the same problem.
> - How NFSv4.1, iSCSI, NVMe over TCP, Kafka and etcd frame and move their data.
> - Which of these lessons apply if your own protocol must replicate state.

## Summary

Replication means keeping the same state on several machines so that the loss of one does not lose the state. The copying is easy. The hard part is agreeing on *what was copied, in which order, and who is allowed to say so*, while messages are lost and machines stop and come back.

The usual answer is the **replicated log**. If every copy starts from the same state and applies the same deterministic commands in the same order, every copy ends in the same state. This is called **state machine replication**. The problem of replication then becomes the problem of agreeing on entry 1, entry 2, entry 3 and so on. Agreement on one value among machines that can fail is called **consensus**.

| Design | A write is safe when | Copies needed to survive f crashes | Who picks a new leader | Example |
|---|---|---|---|---|
| Majority log (Paxos, Raft, Viewstamped Replication) | A majority has it | 2f + 1 | The same majority | etcd, Kafka's metadata log |
| Primary-backup | Every live backup has it | f + 1, plus an outside judge | The outside judge | Kafka partitions, in a refined form |
| Chain replication | The last server in the chain has it | f + 1, plus an outside judge | The outside judge | The 2004 paper |
| Read and write quorums without a leader | W of N copies have it | Depends on N, R and W | Nobody | Dynamo |
| Convergent data types (CRDTs) | The local copy has it | 1 for accepting writes; more for durability | Nobody | Offline-first and multi-region data |

Five ideas carry the chapter:

1. **Safety must not depend on time.** Timeouts may decide when to try something. They must not decide whether the result is correct.
2. **Two decisions that must agree need a common witness.** All quorum arithmetic is this one sentence.
3. **Every message says who is in charge.** A growing number (term, view, epoch, ballot) lets a receiver refuse a leader that has been replaced and does not know it.
4. **An acknowledgement is a promise that survives a crash.** What you must store before you answer is part of the protocol.
5. **A retry is a new message that asks an old question.** Unless the protocol can tell the two apart, a retry can execute twice.

The storage protocols in the second half solve a neighbouring problem. They move data between one client and one server, and they show how to frame large transfers, control flow by credit, and survive a lost reply. Framing and RPC basics are in [[37 - RPC, Messaging and Real-Time Protocols]] and [[38 - Serialization and Wire Formats]]. Acknowledgement and retransmission at the transport layer are in [[51 - Protocol Design - Reliability, Performance and Security]].

> [!info] What has authority here
> No standards body defines Raft or Paxos. Their primary papers are the authority, and this file names each with its date. NFS and iSCSI are defined by RFCs, NVMe over TCP by NVM Express, and the Kafka protocol by the Apache Kafka project. Measurements quoted from papers belong to those papers and their hardware.

## Why replication is a protocol problem

### Name the failures first

A protocol can only be correct against a stated set of failures. This is the **failure model**, and it is the first line of the specification.

| Model | What a faulty node may do | Copies needed to survive f faults | Source |
|---|---|---|---|
| Fail-stop | Halt, and others can reliably detect that it halted | f + 1 | Van Renesse and Schneider 2004, section 3 |
| Crash, with an asynchronous network | Halt; nobody can tell a halted node from a slow one | 2f + 1 | Liskov and Cowling 2012, section 2.2 |
| Crash and recover | Halt and return, perhaps with an old memory | 2f + 1, plus rules on what to remember | Same paper, section 4.3 |
| Byzantine | Anything, including lying differently to each peer | 3f + 1 | Castro and Liskov 1999, section 3 |

The word **asynchronous** means there is no upper limit on message delay that you may rely on. The internet is like that, and so is a datacenter during a long garbage collection pause. The network may lose, delay, duplicate and reorder messages. Paxos and Viewstamped Replication assume exactly this, and assume that messages are not corrupted or forged. If an attacker can reach the wire, you need the secure channels of [[30 - Cryptography for Protocol Designers]]. A secure channel keeps outsiders out, but it does not turn a lying member into an honest one.

A **partition** is a failure in which groups of nodes can talk inside the group but not across it. To a node, a partition looks the same as the death of the others. This one ambiguity causes most of the complexity below.

### Two results that limit every design

**Consensus cannot be guaranteed to finish.** Fischer, Lynch and Paterson (1985) proved that in a fully asynchronous system every consensus protocol has a possible run that never ends, even if only one process can crash. This does not say that consensus is useless. It says you cannot have both guaranteed safety and guaranteed progress without some assumption about time. Practical protocols keep safety always, and make progress whenever the network behaves well for long enough. Dwork, Lynch and Stockmeyer (1988) named that middle ground **partial synchrony**: limits on delay exist, but they are unknown or start to hold only at some unknown time.

**During a partition you choose.** The CAP theorem, in the form reviewed by Gilbert and Lynch (2012), is a case of the same trade-off between safety and liveness (liveness means that something good eventually happens). If the network splits, a service can refuse some requests, or it can answer with results that may be out of date. It cannot always give correct answers to everyone. The choice applies to an *operation*, not to a whole product. A system can refuse writes in the minority side and still serve reads that are labelled as possibly old.

### Clocks and order

Wall clocks on different machines disagree, so "the later timestamp wins" can throw away the newer write. How clocks drift and jump is in [[34 - DHCP, NTP and PTP]]. Replication protocols therefore prefer counters.

- **Logical clock** (Lamport 1978). Each process adds one to a counter between events and puts the counter in each message. A receiver moves its own counter past the one it received. If event a could have caused event b, then a has the smaller number. The reverse is not true: a smaller number does not prove a cause.
- **Vector clock.** One counter per node, sent as a list. By comparing two lists you can tell "a came before b" from "neither knew about the other". Dynamo (2007) uses them to detect conflicting versions. The cost is size: the list grows with the number of writers.
- **Term, view or epoch.** A logical clock that advances only when leadership changes. The Raft paper says it directly: terms act as a logical clock and let servers detect stale leaders (section 5.1).

Clocks do have one common use here, the **lease**: a promise that holds for a stated time. A lease saves messages, but its safety depends on a limit on clock *rate* error. That assumption is discussed under reads.

## Quorum arithmetic

A **quorum** is a set of nodes large enough to make a decision. With N nodes, a write quorum of size W and a read quorum of size R:

- Every read quorum meets every write quorum if **R + W > N**.
- Every two write quorums meet if **W + W > N**.

The reason is counting. Two sets with R + W members in total cannot fit into N nodes without sharing at least R + W - N of them.

| N | Majority | Crashes survived | Comment |
|---|---|---|---|
| 1 | 1 | 0 | No replication |
| 2 | 2 | 0 | Worse than 1: either crash stops writes |
| 3 | 2 | 1 | The smallest useful group |
| 4 | 3 | 1 | Survives no more than 3, and needs one more acknowledgement |
| 5 | 3 | 2 | The Raft paper calls five a typical number |
| 7 | 4 | 3 | More copies, more traffic from the leader |

Viewstamped Replication gives the reasoning behind 2f + 1. You must be able to proceed without hearing from f nodes, because they may be dead. But those f may only be slow, and f of the nodes that did answer may die next. At least one survivor must still know the decision. So f + 1 must answer, and f may be silent: 2f + 1 in all.

**The two quorums need not be the same size.** Flexible Paxos (Howard, Malkhi and Spiegelman, 2016) showed that only quorums from *different* phases must meet: each leader election quorum must meet each replication quorum. The paper's example is 10 nodes where 3 take part in replication and 8 in recovery from a leader failure, since 3 + 8 > 10. The bill arrives when the leader dies: with 3 nodes down, only 7 remain and no leader can be elected.

**An overlap is not yet consistency.** R + W > N only says that a reader meets one node that has the last completed write. The reader must still know which of the answers is newest, and a write that was in progress may be seen by one reader and not by the next. Dynamo calls its scheme "quorum-like" for good reason. It also uses a **sloppy quorum**: the first N *healthy* nodes serve the request, even if they are not the usual ones. Then a reader and a writer may meet no common node at all.

## Primary-backup and chain replication

### Primary-backup

One node, the primary, puts all requests in order. It sends each update to the backups, waits for all live backups to acknowledge, and then answers the client. Any backup can take over, because each has every acknowledged write. With f + 1 copies you survive f crashes, which is one copy cheaper than a majority for f = 1 and two cheaper for f = 2.

The saving has a price. Somebody must decide that a backup is dead so that the primary may stop waiting for it. If the primary decides alone, a partition produces two primaries: the old one drops its unreachable backup and continues, while the backup promotes itself. This state is called **split brain**. The decision must come from an outside judge that is itself replicated by consensus. So primary-backup does not remove consensus. It moves it off the data path, where it runs only when membership changes.

### Chain replication

Van Renesse and Schneider (2004) place the servers in a line. Updates enter at the **head** and pass from server to server. The **tail** sends the reply, and the tail also answers all reads.

```mermaid
flowchart LR
  C["Client"] -->|"update"| H["Head"]
  H -->|"forward"| M["Middle"]
  M -->|"forward"| T["Tail"]
  T -->|"reply"| C
  C -->|"query"| T
  T -.->|"ack"| M
  M -.->|"ack"| H
  J["Master (replicated by Paxos)"] -.->|"new chain layout"| H
  J -.-> T
```

Because one server handles all reads and completes all writes, reads are strongly consistent and cheap. Each server sends each update once, so no single link carries N - 1 copies. Three points are useful to a protocol designer:

- **The invariant is a prefix.** Links are reliable and in order, so every server's history is a prefix of its predecessor's history. Recovery after a crash follows from that one sentence.
- **Each server keeps a list of updates it forwarded but the tail has not confirmed.** When a middle server dies, its predecessor asks the successor for the last sequence number it received and resends only the rest. The confirmations that travel back up the chain empty the list.
- **Delay adds up.** With parallel sending, a write waits for the *slowest* backup. In a chain it waits for the *sum* of the hops (section 4 of the paper). One slow server slows every write.

### In-sync sets

Kafka refines primary-backup. The leader keeps a list of **in-sync replicas** (ISR), the copies that are caught up. A record is committed when every member of the list has it, and leaders are chosen from the list. A slow replica is not waited for forever. It is *removed from the list*, and the removal is recorded in cluster metadata, which is itself a majority log.

Two consequences follow, both **Documented** in Kafka's design page:

- With f + 1 replicas a topic survives f failures without losing committed messages, as long as one in-sync replica stays alive.
- The list can shrink to the leader alone. Then "all replicas have it" means "one machine has it". The setting `min.insync.replicas` sets a floor, below which writes with `acks=all` are refused. Its default is 1 in Kafka 4.4.0, which gives no floor at all.

Since the commit point cannot advance while the list is below the floor, a replica that left the list in that period may still hold every committed record. Kafka 4 can remember such replicas as **eligible leader replicas** and elect one if the list is empty. The feature is on by default for new clusters from version 4.1.

## Paxos

Paxos is the root of the family. This section follows Lamport's "Paxos Made Simple" (2001). It decides a single value, using three roles: **proposers** suggest values, **acceptors** vote, and **learners** find out the result. One process usually plays all three.

Every proposal has a number, and no two proposers may use the same number. For example, each of three nodes takes numbers with its own remainder when divided by 3.

| Step | Message | Rule for the receiver |
|---|---|---|
| Phase 1a | `prepare(n)` | If n is higher than any prepare already answered, continue; otherwise ignore |
| Phase 1b | `promise(n, highest accepted proposal)` | "I will accept nothing numbered below n, and here is the newest thing I have accepted" |
| Phase 2a | `accept(n, v)` | Sent after a majority of promises. v must be the value of the highest-numbered proposal reported, or any value if none was |
| Phase 2b | `accepted(n, v)` | Accept, unless a prepare with a number greater than n has been answered |

The value is **chosen** when a majority has accepted the same proposal.

Most of the safety is in the rule for v. Suppose a value was already chosen. Then a majority accepted it, and any later proposer must ask a majority first. The two majorities share a member, that member reports the value, and the proposer is obliged to propose it again. *A new leader must first finish what an old leader may have started.* You will see the same rule in every protocol below.

Two more rules are easy to miss:

- **Acceptors must remember across crashes.** An acceptor records its response in stable storage before it sends it (section 2.5). An acceptor that forgets a promise can help choose a second value.
- **Two proposers can block each other forever.** Each new prepare cancels the other's accept. Safety holds, but nothing is chosen. The cure is a single **distinguished proposer**, elected with the help of timeouts or randomness.

### From one value to a log

Run one instance of Paxos for each log position. A stable leader executes phase 1 once for *all* future positions, with one short message. After that, each command costs only phase 2: one round trip to a majority. This arrangement is usually called **Multi-Paxos**.

The leader may propose position 142 before 141 is chosen, so a crash can leave holes. The new leader fills them with a "no-op" command that changes nothing, because nothing after a hole can be executed. The paper calls the number of commands a leader may run ahead α. It uses the same α to delay a change of membership: the servers for position i + α are set by the state after command i.

## Raft

Raft (Ongaro and Ousterhout, extended version dated 20 May 2014) gives the same guarantees as Multi-Paxos and performs about the same. It was designed to be easier to understand and to implement. Its main simplification is that **the log never has holes and data flows only from the leader to followers**.

### Three numbers

| Number | Meaning | Grows when |
|---|---|---|
| `term` | Which leadership period this is | A server starts an election |
| `index` | Position in the log | An entry is appended |
| `commitIndex` | Highest position known to be safe to apply | A majority stores an entry of the current term |

Every message carries the term. A server that sees a higher term adopts it and becomes a follower. A server that sees a lower term rejects the request. A leader that was cut off and returns is therefore corrected by the first reply it gets.

The same trio appears elsewhere under other names:

| Role | Raft | Viewstamped Replication | Paxos | Kafka partition |
|---|---|---|---|---|
| Who is in charge | term | view-number | proposal number | leader epoch |
| Position | index | op-number | instance number | offset |
| Safe up to | commitIndex | commit-number | (learned per instance) | high watermark |

### Electing a leader

A follower that hears nothing for an **election timeout** becomes a candidate. It increments its term, votes for itself, and sends `RequestVote` to all. A server votes at most once per term, first come first served, and it stores its vote before it answers. A majority of votes makes a leader. Since two majorities share a voter, a term has at most one leader.

Two details do the hard work:

- **Random timeouts.** If all followers wait equally long, they all stand at once and split the vote. The paper picks the timeout at random from an interval such as 150 to 300 ms, so one usually starts first. The authors first tried ranking the servers and dropped it, because each fix produced new corner cases.
- **The log check.** A voter refuses a candidate whose log is less up to date than its own. The log whose last entry has the higher term wins. If the terms are equal, the longer log wins. A committed entry is on a majority, and a winner needs a majority, so the winner must hold every committed entry.

Raft puts the "finish the old leader's work" rule into the *vote*. Paxos puts it into the *promise*. The benefit is that a new Raft leader never has to fetch missing entries.

The timing requirement is `broadcastTime << electionTimeout << MTBF` (MTBF is the mean time between failures of one server). If it is violated you lose availability, not correctness.

### Replicating the log

The leader appends a command to its own log and sends `AppendEntries` to all followers in parallel. The message carries the new entries and the index and term of the entry *just before* them.

```mermaid
sequenceDiagram
  participant C as Client
  participant L as Leader (term 5)
  participant F1 as Follower 1
  participant F2 as Follower 2
  C->>L: set x=1
  Note over L: append at index 101
  par to both followers
    L->>F1: AppendEntries(prev=100/5, [101], commit=100)
    L->>F2: AppendEntries(prev=100/5, [101], commit=100)
  end
  Note over L: write to own disk in parallel
  Note over F1: check prev, write to disk
  F1-->>L: success, match=101
  Note over L: 2 of 3 have it: commit 101, apply
  L-->>C: ok
  F2-->>L: success, match=101
  L->>F1: next message carries commit=101
```

A follower that has no entry with that index and term refuses. The leader then steps back and tries earlier entries until the logs meet, and the follower deletes whatever conflicts after that point. This single check gives the **log matching property**: if two logs agree on the index and term of one entry, they agree on everything before it. It works like a chain of hashes, but needs only two small integers.

The same message with no entries is the heartbeat. The commit point also travels in it, so there is no separate "commit" message in the normal case.

### The commit rule that people get wrong

An entry is committed when a majority stores it *and it belongs to the leader's current term*. An entry from an earlier term must not be counted as committed only because it is now on a majority. Figure 8 of the paper shows such an entry being overwritten later by a leader with a higher last term. Old entries become committed indirectly, as soon as a newer entry above them commits.

This is why a new leader usually appends an empty entry at once. It lets the leader commit everything it inherited, without waiting for a client.

### Changing the members

Switching from old members to new members is dangerous, because servers switch at different moments. For a while, a majority of the old set and a majority of the new set may exist with no common server.

- **Joint consensus** (Raft paper, section 6). First commit a combined configuration in which every decision needs a majority of the old set *and* a majority of the new one. Then commit the new configuration alone.
- **One server at a time** (Ongaro's dissertation, 2014, chapter 4). If two sets differ by one server, their majorities always overlap, so no joint phase is needed.

> [!warning] The published one-at-a-time rule had a safety bug
> The simple version in the dissertation can lose committed entries when two leaders in different terms each start a different change. Ongaro announced it on the raft-dev list on 10 July 2015. The fix is one more rule: a leader may not append a configuration entry until it has committed an entry from its *own* term. The dissertation's repository lists the bug in its errata. The "Worked examples" section replays it. Joint consensus is not affected.

The practical rules around a change matter as much:

- A new server has an empty log. Let it first join as a non-voting **learner**, or it will count in the quorum before it can help. The dissertation copies the log in rounds and adds the server once a round takes less than an election timeout.
- A removed server that has not heard the news stops receiving heartbeats and starts elections with ever higher terms. So servers ignore vote requests while they still hear from a current leader.
- A server that was partitioned does the same harm on its return. The **Pre-Vote** extension (dissertation, section 9.6) makes a candidate ask "would you vote for me?" before it raises its term.

### Snapshots

A log cannot grow forever. Each server writes its state to a **snapshot**, records the index and term of the last entry included, and deletes the log up to there. The index and term are kept so that the consistency check still works for the next entry.

If a follower needs an entry the leader has deleted, the leader sends the snapshot, in chunks, with `InstallSnapshot`. Each chunk also acts as a sign of life. The rest of this subject is arithmetic, and it is in "Worked examples": if a snapshot takes longer to send than the retained log covers, the follower needs another snapshot when it finishes, and never catches up.

## Viewstamped Replication in outline

Viewstamped Replication (VR) was published in the 1980s, at about the same time as Paxos and independently. This section uses the 2012 revision by Liskov and Cowling. In normal operation it looks like Raft: the primary sends `PREPARE` with the view-number, op-number and commit-number, waits for f `PREPAREOK` messages, executes, and replies.

Three differences are instructive:

| Question | Raft | VR (2012) |
|---|---|---|
| Who may lead? | Any server whose log is up to date enough | The next one in a fixed round-robin order, computed from the view-number |
| How does the leader get all committed entries? | It must have them to win votes | It collects logs from f + 1 replicas and takes the best one |
| What must be on disk before answering? | Term, vote and log entries | Nothing |

The last row surprises people. VR relies on the other replicas instead of the disk. A replica that restarts has forgotten its promises, so it must not vote or acknowledge anything. It first runs a **recovery protocol**: it sends `RECOVERY` with a fresh **nonce** (a number used once), and waits for f + 1 answers that repeat the nonce, including one from the primary of the latest view it hears of. The nonce prevents an old answer from an earlier recovery from being accepted. If all replicas lose power together, unsaved state is lost. The paper says so, and suggests separate power or separate sites.

This is a real design choice with two consistent answers: *remember through storage*, or *remember through peers and rejoin carefully*. The mistake is to skip both.

## Reading without lying

A client expects that once a write is acknowledged, every later read shows it. The formal version is **linearizability** (Herlihy and Wing, 1990): each operation appears to take effect at one instant between its call and its return.

Reading from the leader's memory is not enough. The leader may have been replaced a moment ago without knowing it. The options, from the Raft dissertation (section 6.4) unless marked:

| Method | Cost of a read | Relies on clocks | Result |
|---|---|---|---|
| Put the read in the log | A full commit, with disk writes | No | Linearizable |
| **Read index**: note the commit index, confirm leadership with one heartbeat round, wait until applied | One round trip to a majority, shared by many reads | No | Linearizable |
| Read index through a follower | The follower asks the leader for the index, then serves locally | No | Linearizable, and spreads load |
| **Leader lease** | No messages | Yes, on limited drift | Linearizable only while the drift limit holds |
| Tail read in a chain (2004 paper) | One server | No, but relies on correct failure detection | Strongly consistent |
| Local read on any replica | One server | No | May be old, without a limit |

A leader must also commit an entry in its own term before it serves read-index reads. Until then it does not know which inherited entries are committed. The Go library that etcd uses holds such reads back until that has happened.

The dissertation does not recommend leases unless performance requires them, and lists what breaks the drift assumption: scheduling and garbage collection pauses, virtual machine migration, and clock rate adjustment. The library's own comment on its lease option warns that reads are unsafe if clock drift is unbounded.

**Offer the choice in the protocol.** Let the request say which guarantee it needs, and let the reply say which position it reflects. A client that remembers "I have seen index 5012" can then ask any replica for "state at 5012 or later". That gives a client its own writes without a trip to the leader.

> [!tip] A lock or lease does not stop a paused client
> **Rule of thumb.** If a client holds a lease, pauses, and then wakes up after the lease expired, it may still write to a storage system that knows nothing about the lease. Give each holder a growing number, send it with each write, and have the storage refuse lower numbers. This is the term check applied to an outside system. Test it by suspending the holder process for longer than the lease and then resuming it.

## From algorithm to protocol

The papers describe messages as procedure calls and leave the transport open. A real protocol must decide the following.

### What must be stored before you speak

| Message | Must be on stable storage before it is sent | What goes wrong otherwise |
|---|---|---|
| A vote | The new term and the vote | The server restarts, votes again, and one term has two leaders |
| An append acknowledgement | The entries (and term) | A "committed" entry exists on fewer than a majority after a crash |
| A promise (Paxos) | The promised number | A second value can be chosen |
| An append from the leader | Nothing | The leader may write in parallel, and counts itself only when its own write is done |

The last row is a documented speed-up (dissertation, section 10.2.1). It removes one disk write from the path. The leader's commit index may even advance before its own disk has finished, if a majority of followers have. etcd v3.7.5 does this: the leader sends first and saves after, while a follower saves first and answers after. From a reading of the etcd v3.7.3 source (not run), this does not let the leader act early: etcd applies an entry and answers the client only after its own write-ahead log flush for that batch has ended, so a slow leader disk still slows every write.

**Storage can lie.** Rebello and others (USENIX ATC 2020) studied `fsync`, the call that forces data to disk, on ext4, XFS and Btrfs. After a failed `fsync` the pages are marked clean, so calling it again can report success without having stored the data. None of the five applications they studied handled this well enough. A replica whose log write fails should stop, not retry. etcd exits when it fails to save its log.

Kafka makes the opposite choice on purpose. It does not require `fsync` on every write. Its design page says that this would cost two to three orders of magnitude in performance, and that a crashed replica must fully re-sync before it rejoins the in-sync set. That is the VR answer: durability through peers. It fails if all in-sync copies lose power together.

### Batching and pipelining

**Batching** puts many commands in one message and one disk write. **Pipelining** sends the next message before the last is acknowledged. Without either, one follower handles one entry per round trip plus disk write.

A simple scheme gives batching with no timer: keep one request outstanding per follower, and when it returns, send everything that has gathered. Batches grow under load and shrink when idle. The dissertation (section 10.2.2) reports this from its own implementation. A disk that is busy with one write provides the same natural pause.

Pipelining is safe in Raft because of the `prev` check. A message that overtakes another is refused, since its predecessor is missing, and it is sent again. But a refusal is costly, so use an ordered transport for appends and expect refusals only after a reconnection.

The leader must also know how far to run ahead. The etcd library models each follower as a small state machine:

| State | Meaning | What the leader sends |
|---|---|---|
| Probe | Position unknown, for example after an election or a loss | At most one append per heartbeat interval |
| Replicate | Position known | A stream, advancing `Next` before the acknowledgement arrives |
| Snapshot | The needed entries are gone | Nothing until the snapshot is done |

This is slow start's idea in another form: find out where the peer is, then open up.

### Flow control at three levels

- **To each follower.** Limit the messages or bytes in flight. The library's comment gives the arithmetic: 1 MB in flight at 100 ms round-trip time allows 10 MB/s, whatever the link can do. It is the same window calculation as in [[24 - TCP Reliability and Flow Control]].
- **Into the log.** Limit uncommitted entries. If the majority is slow, the leader must refuse new proposals, or it runs out of memory.
- **From apply to commit.** Commands can be committed faster than the state machine executes them. Limit that queue too, or restarts and failovers become very slow.

A slow *minority* follower must never slow the group. Give each follower its own queue, and drop and re-probe when it is full. etcd's peer transport does this: sending never blocks, a message that finds a full buffer is dropped, and the peer is reported to Raft as unreachable. Dropping is safe because the layer above already tolerates loss.

### Keep heartbeats out of the bulk queue

If heartbeats share one ordered stream with large appends or snapshots, a big transfer delays them and the follower starts an election. etcd uses separate paths: one stream for appends, one for all other messages, and a separate request for a snapshot. The source comment says why: a snapshot may be 1 GB and would block the stream for a long time. If you use QUIC, separate streams serve the same purpose ([[27 - QUIC]]). They still share one congestion window.

### Repairing differences

The basic Raft step back is one entry per round trip. The paper's optional improvement returns the conflicting term and the first index of that term, so the leader skips one term per round trip. The authors doubted that it was needed. On a path with 100 ms round trips it is easy to justify.

## Retries, idempotency and exactly once

A client sends "add 10 to x" and the connection breaks. Did it happen? The client cannot know. RFC 5531 (section 5) states it for RPC over TCP: if no reply arrives, the client "cannot assume that the remote procedure was not executed".

There are three honest answers:

1. **At most once.** Do not retry, and report "unknown". etcd's Go client does this for writes: it retries a `Put` only if no connection had been established, since otherwise it could break "write-at-most-once semantics".
2. **At least once.** Retry, and make operations **idempotent**, which means that doing them twice has the same effect as doing them once.
3. **Exactly once in effect.** Retry, and have the server recognise a duplicate and return the *first* answer.

The third needs four parts. The RIFL paper (Lee and others, 2015) names them: a unique identifier for each request, a durable record of its result, a way for the retry to find that record even if the data moved to another server, and a rule for deleting old records.

| | Raft clients (dissertation, section 6.3) | NFSv4.1 session (RFC 8881, section 2.10.6) | Kafka idempotent producer (4.4.0) |
|---|---|---|---|
| Identifier | Client ID, serial number | Session ID, slot ID, sequence ID | Producer ID, epoch, sequence number per partition |
| Stored result | In the replicated state machine | Reply cache, one entry per slot | Last 5 batches per producer, rebuilt from the log |
| Survives failover | Yes, it is replicated | Only if the server persists the session | Yes, it is in the replicated log |
| When deleted | Agreed expiry of the session, by log order | When the slot is reused with the next sequence ID | When newer batches replace it, or the producer ID expires |
| Limit on requests in flight | One, or a set with a "lowest unanswered" mark | Number of slots | At most 5 per connection |

Four lessons are visible in the table:

- **Record the result in the same atomic step as the effect.** If the two are separate, a crash between them brings the duplicate back.
- **Bound the memory by bounding the requests in flight.** NFS slots are the clearest example, below.
- **Expiry must be deterministic.** If replicas expired sessions by their own clocks, one would execute a duplicate that another filtered, and their states would differ. Put the leader's time in the log entry and let every replica use that.
- **Idempotent does not mean safe to repeat later.** RFC 8881 gives the case. A client sends WRITE A, loses the connection, and resends it. The second copy completes. The client then writes B over the same bytes. Now the *first* copy of A, stuck in a server queue, runs and overwrites B. Each write was idempotent, and the data is still corrupted.

Non-deterministic commands break replication in the same way. If each replica reads its own clock or random source, the copies diverge. The primary must choose the value once and put it in the log (VR, section 4.4).

## Convergence without a leader

Some systems accept a write at any copy, even during a partition, and repair differences later. This is **eventual consistency**: if updates stop, all copies become equal.

**Anti-entropy** is the repair process. Two nodes compare what they hold and exchange the difference. The Xerox work by Demers and others (1987) compared a node *pushing* its updates to a random peer with a node *pulling* from one. When few nodes are still missing an update, pull is far better, as shown in "Worked examples". To compare cheaply, Dynamo keeps a **Merkle tree** for each key range: a tree of hashes in which equal roots mean equal data, so only branches that differ are followed. Gossip for spreading updates is covered in [[39 - Peer-to-Peer and Overlay Networks]].

**Deletes need a record.** If one copy forgets an item while another still has it, anti-entropy brings it back. The Xerox paper used **death certificates**, now often called tombstones. They must be kept until every copy has seen them, including one that was switched off for a month.

**CRDTs** (conflict-free replicated data types) make the merge itself safe. In the survey by Preguiça, Baquero and Shapiro (2018), any two copies that have received the same set of updates reach the same state, without coordination.

| Kind | What is sent | What the network must provide |
|---|---|---|
| State-based | The whole state, merged by a function that does not care about order, grouping or repetition | Only that states eventually arrive; loss and duplicates are harmless |
| Operation-based | Each operation | Every operation reaches every copy, without duplicates and usually in causal order |

This table is a transport decision. A state-based design runs well over an unreliable datagram service, and an operation-based one needs a reliable layer with duplicate removal. The limit of the approach is also clear: a CRDT cannot enforce a rule about the whole, such as "the balance never goes below zero", because each copy decides alone.

## Storage protocols: moving the data

The four protocols below share one job: a client asks a server to read or store a block of bytes. Compare how each answers the same questions.

| | NFSv4.1 | iSCSI | NVMe over TCP | Kafka |
|---|---|---|---|---|
| Defined in | RFC 8881 | RFC 7143 | NVM Express, revision 1.3 (2026) | Apache Kafka 4.4 documentation |
| Unit of access | Files | Disk blocks | Disk blocks | Append-only log |
| Byte order | Big-endian (XDR) | Big-endian | Little-endian | Big-endian |
| Message boundary | 4-byte record mark over TCP | 48-byte header with lengths | 8-byte common header with total length | 4-byte size |
| Matches reply to request | XID, plus session, slot and sequence | Initiator Task Tag | Command identifier | Correlation ID, and order |
| Several TCP connections | Yes, one session can use many | Yes, one session can use many | One connection per queue pair | One per broker is the normal use |
| Who limits commands in flight | Server, by slots | Target, by a command window | Queue size | Broker handles one at a time per connection |
| Who paces write data | Slots and TCP | Target, by R2T | Controller, by R2T | Client, by batch and in-flight limits |
| Integrity beyond TCP | Through RPC security | Optional CRC-32C on header and data | Optional CRC-32C on header and data | CRC-32C on every batch |

(XDR, External Data Representation, is the encoding of RFC 4506. R2T means Ready To Transfer.)

### NFS version 4 over RPC

NFS sends ONC RPC calls (Open Network Computing Remote Procedure Call, RFC 5531). TCP has no message boundaries, so each RPC message is sent as a **record** made of fragments. Each fragment has a 4-byte header: 1 bit for "last fragment" and 31 bits for the length.

Version 4 has essentially one procedure, `COMPOUND`, which carries a list of operations executed in order until one fails. A client can look up, open and read in one round trip. It is a cheap way to remove round trips without inventing a new message for each combination.

**Sessions and slots.** Older NFS kept a duplicate request cache keyed by the RPC transaction identifier (XID). The server could not tell when a reply was no longer needed, so it guessed, and sometimes dropped one too early. NFSv4.1 replaces the guess with a table:

- The server grants a number of **slots**. A request occupies one slot until its reply arrives.
- Each slot has a **sequence ID**. New work on the slot uses the previous value plus one.
- The server compares. Previous plus one means new: execute. Equal means retry: return the stored reply. Anything else is an error.

Using sequence n + 1 on a slot also proves that the client received the reply to n. So one stored reply per slot is always enough, and the cache cannot overflow. The slot count doubles as flow control, because the server can raise or lower it in each reply.

> [!warning] Exactly once may end at a server restart
> The guarantee survives a restart only if the server keeps the reply cache on stable storage. RFC 8881 makes that optional, and the Linux server does not offer it. See "Where standards and implementations differ" in the Debugging section.

The first operation in each request is `SEQUENCE`, which carries the session, slot and sequence IDs. It is 36 bytes of XDR: a 4-byte operation number, a 16-byte session ID and four 4-byte fields.

**A cheap crash detector for writes.** A `WRITE` may ask for `UNSTABLE4`, which allows the server to reply before the data is on disk. Later the client sends `COMMIT`. If the server restarted in between, the data may be gone. Each reply therefore contains a **write verifier** that stays the same for one server instance and changes when unsaved data may have been lost. If the verifier in the `COMMIT` reply differs from the one in the `WRITE` reply, the client sends the data again. One opaque 8-byte value is enough to detect the loss.

**Leases.** Locks and other state belong to a client's lease. Any successful `SEQUENCE` renews it, so an active client sends no extra keepalives. **Delegations** let a client handle opens and cache data locally until the server recalls them over a callback channel.

RFC 8881 also places demands on the transport. UDP by itself MUST NOT be used. A client MUST NOT retry a request unless the connection was lost (section 2.9.2): TCP already retransmits, and a second copy only adds load. Encryption by TLS is defined in RFC 9289.

### iSCSI

iSCSI carries SCSI commands, the command set of disks and tapes, over TCP. Every protocol data unit (PDU) starts with a 48-byte Basic Header Segment that contains a 24-bit data length and a separate length for optional extra headers.

**One session over many connections.** Commands get a session-wide number, `CmdSN`, so the target can put them back in order when they arrive on different TCP connections. Data and status for a command must use the connection that carried the command. RFC 7143 calls this connection allegiance.

**A command window.** Each target reply carries `ExpCmdSN` (next number expected) and `MaxCmdSN` (highest number allowed). The target's queue capacity is `MaxCmdSN - ExpCmdSN + 1`. This is TCP's advertised window counted in commands. It is needed because a small command can stand for a large amount of work, which a byte window does not see.

**Paying a round trip, or not.** By default the target asks for write data with **R2T**, because only it knows when it has buffers. That costs a round trip for each write. So iSCSI lets the two sides agree at login on data that may be sent without asking:

| Key | Default | Effect |
|---|---|---|
| `ImmediateData` | Yes | Data may ride in the command PDU |
| `InitialR2T` | Yes | Yes means that no *separate* data PDUs may be sent before an R2T |
| `FirstBurstLength` | 65,536 bytes | Limit on unsolicited data per command |
| `MaxBurstLength` | 262,144 bytes | Limit on one solicited sequence |
| `MaxRecvDataSegmentLength` | 8,192 bytes | Largest data segment a receiver accepts in one PDU |

**Levels of recovery.** Level 0 restarts the whole session on any error. Level 1 adds recovery from failed digests. Level 2 moves running commands to another connection. The default and the minimum is 0, and RFC 7143 allows simple implementations to use session recovery for everything.

### NVMe over TCP

NVMe is the command set for flash storage, built on pairs of queues: one for submissions and one for completions. The TCP version keeps that model and maps **one queue pair to one TCP connection** (section 3.2). There is no session-wide numbering and no multiplexing. A lost segment stalls one queue and no other. A host usually opens many queues.

After TCP connects, the two sides exchange 128-byte `ICReq` and `ICResp` messages. They agree on the format version, data alignment, digests, how many R2Ts may be outstanding per command, and the largest data PDU (the specification says this should be no less than 4,096 bytes). Then:

| PDU | Type | Direction | Header bytes | Purpose |
|---|---|---|---|---|
| CapsuleCmd | 04h | Host to controller | 72 | A 64-byte command, optionally with data |
| CapsuleResp | 05h | Controller to host | 24 | A 16-byte completion |
| H2CData | 06h | Host to controller | 24 | Write data, only in answer to an R2T |
| C2HData | 07h | Controller to host | 24 | Read data |
| R2T | 09h | Controller to host | 24 | "Send me these bytes" |

```mermaid
sequenceDiagram
  participant H as Host
  participant T as Controller
  Note over H,T: small write, data inside the command
  H->>T: CapsuleCmd + data
  T-->>H: CapsuleResp
  Note over H,T: large write, one more round trip
  H->>T: CapsuleCmd (no data)
  T-->>H: R2T(offset, length, tag)
  H->>T: H2CData ... last bit set
  T-->>H: CapsuleResp
  Note over H,T: read, completion folded into the data
  H->>T: CapsuleCmd (read)
  T-->>H: C2HData, LAST and SUCCESS bits set
```

Several details deserve copying:

- **Offset in every data PDU.** The receiver can place bytes directly into the final buffer.
- **Room for alignment.** A "data offset" field in the header lets each side ask for padding, so data starts on a boundary that suits its hardware.
- **Folding the last message.** If a read succeeds and there is nothing more to report, the `SUCCESS` bit on the last data PDU replaces the completion message.
- **Different treatment for two kinds of corruption.** If a *header* digest fails, the length cannot be trusted, so the byte stream is lost and the connection must close. If a *data* digest fails, the framing is intact, and only that command fails.
- **Error messages with a pointer.** The termination PDU carries an error code, the offset of the bad field, and a copy of the offending header.

NVMe over TCP requires the NVMe keep-alive timer, and the specification recommends setting any TCP keepalive to a longer time, so that two mechanisms do not disagree.

### Kafka

A Kafka request is a 4-byte size, a header (API key, API version, correlation ID, client ID) and a body. The pair of API key and version selects the exact schema, and a client first asks the broker which versions it supports. Newer schema versions also allow **tagged fields**, optional fields that receivers skip if they do not know them.

**The batch is one object from producer to consumer.** A producer groups records into a batch with a 61-byte header, and brokers store and forward that format. The position of each field is deliberate. The checksum starts *after* the base offset and the leader epoch, because the broker fills in those two. It can assign them without recomputing a checksum over the data.

**Followers pull.** A replica sends the same `Fetch` request that a consumer sends, with its own identity. Asking for offset N also *acknowledges* everything before N, so no separate acknowledgement exists. The follower chooses its pace and its batch size. The leader may hold a request until enough bytes are ready (`MinBytes`) or a time passes (`MaxWaitMs`), which avoids busy polling.

The commit point, the **high watermark**, is the smallest end offset among the in-sync replicas. It returns to followers in the next fetch response, so a follower learns that a record is committed one fetch later than the leader does.

**Epochs fence old leaders.** Fetch requests carry the current leader epoch and the epoch of the last record fetched. The first rejects a stale leader or a stale follower. The second finds the point where two logs diverged, like Raft's `prevLogTerm`.

**Who is the judge?** Partition leaders are chosen by a controller, whose own state is a majority log called KRaft. KRaft uses Raft-style elections, but its replication is also pull-based. Its source describes one consequence. In ordinary Raft a new leader announces itself by pushing an empty append. Here followers must first learn whom to fetch from, so an extra message, `BeginQuorumEpoch`, was added.

### etcd's Raft transport

etcd is a useful example of a consensus protocol on a real wire. Peers talk HTTP on port 2380 by default, and a receiver opens long-lived streams from which it reads Raft messages. The general message is a Protocol Buffers structure with type, sender, receiver, term, index, log term, entries, commit and a few more fields.

In the steady state almost all of that is predictable, so the append stream uses three frame types:

| First byte | Contents |
|---|---|
| `00` | Link heartbeat, nothing else |
| `01` | Entry count (8 bytes); each entry as length (8 bytes) plus data; commit index (8 bytes) |
| `02` | Length (8 bytes) plus a complete Raft message |

The `01` frame leaves out sender, receiver, term and previous index. Both ends keep the current term and index and advance them together. If the next message is not the predictable one, the sender uses `02`, which also resets the shared state. This is header compression by context, as in [[08 - Constrained-Device Networking]], and it is safe here because TCP keeps both ends in step.

Defaults in v3.7.5 are a 100 ms heartbeat, a 1,000 ms election timeout, up to 1 MiB of entries per append, and 512 appends in flight per follower. A snapshot is considered every 10,000 applied entries, and 5,000 older entries are kept for slow followers.

## Worked examples

> [!info] How these were made
> All examples are illustrative. Bytes were built offline with a short Python script from the field layouts in Raft library v3.7.0, etcd v3.7.5 and the NVMe over TCP specification 1.3. Nothing was sent or captured. Delays, rates and failure probabilities are assumptions chosen to show the arithmetic.

### 1. Finding the commit index

A leader in term 6 has five members, itself included. Their highest stored indexes are 107 (the leader), 101, 107, 104 and 106.

1. Sort from high to low: 107, 107, **106**, 104, 101.
2. A majority of 5 is 3. The third value is 106, so three servers store everything up to 106.
3. Check the term of entry 106. If it is 6, commit up to 106. If it is 5, commit nothing new and wait.

If entry 107 is the leader's first entry in term 6, the group must wait until a third server stores 107. Then 107 commits, and 106 and everything below commit with it.

### 2. How long does a failover take?

etcd's defaults are a 100 ms tick and an election timeout of 10 ticks. The library adds a random 0 to 9 ticks. So a follower waits about 1.0 to 1.9 s after the last message it heard. Counting in whole ticks can shorten this by up to 0.1 s. The election itself then needs about one round trip and one disk write.

Compare this with TCP. Assume that the path to one follower drops everything for 0.7 s, starting with a heartbeat. Assume also that the retransmission timer is about 200 ms, the Linux minimum, and doubles each time. The retransmissions leave 200, 600 and 1,400 ms after the original. The first two are lost. The path is healthy again at 700 ms, but TCP stays silent until 1,400 ms, and by then the follower may have started an election. A short outage became a long one because two timers did not know about each other. Loss timers are explained in [[24 - TCP Reliability and Flow Control]].

### 3. One append on etcd's wire

The command is `set x=1`, 7 bytes, stored at index 101 in term 5. As a Protocol Buffers entry it takes 15 bytes:

```text
08 00                      field 1, type = 0 (normal entry)
10 05                      field 2, term = 5
18 65                      field 3, index = 101
22 07 73 65 74 20 78 3d 31 field 4, 7 bytes, "set x=1"
```

The type field is written out here to show the full layout. The Raft library at v3.7.0 leaves it unset for an ordinary proposal (`Propose` in `node.go`) and its encoder then omits it, so on etcd's wire the first two bytes are absent and each total below is 2 bytes smaller.

As a predictable append frame:

```text
01                         frame type 1: entries
00 00 00 00 00 00 00 01    one entry
00 00 00 00 00 00 00 0f    15 bytes follow
08 00 10 05 18 65 22 07 73 65 74 20 78 3d 31
00 00 00 00 00 00 00 64    commit index = 100
```

The sum is 1 + 8 + 8 + 15 + 8 = 40 bytes. The same append as a complete message (frame type `02`) takes 58 bytes when the two server IDs are random 64-bit numbers: 9 bytes of framing and a 49-byte message. The two IDs alone cost 22 bytes in this example, because such large numbers need 10 bytes each in this encoding, plus a 1-byte key.

What does a designer learn? The saving is 18 bytes, which matters for 7-byte commands and vanishes for 1 MB ones. And 24 of the 40 bytes are fixed 8-byte counters that could be variable-length integers ([[38 - Serialization and Wire Formats]]). etcd's authors chose simple parsing.

### 4. A solicited write in NVMe over TCP

The specification's own example writes 12,288 bytes. The controller has already received the first 3,000. It now asks for the next 8,192:

```text
09 00 18 00  type R2T, no digest, header length 24, data offset reserved
18 00 00 00  total length 24 (little-endian)
11 00 02 00  command identifier 0x0011, transfer tag 0x0002
b8 0b 00 00  offset 3000
00 20 00 00  length 8192
00 00 00 00  reserved
```

The host answers with one data PDU, copying the tag and offset:

```text
06 04 18 18  type H2CData, flag LAST, header length 24, data starts at 24
18 20 00 00  total length 8216 = 24 + 8192
11 00 02 00  same command, same tag
b8 0b 00 00  offset 3000
00 20 00 00  length 8192
00 00 00 00  reserved, then 8192 bytes of data
```

For a write of 4,096 bytes at a round-trip time of 0.1 ms, compare the two methods, ignoring the time in the device:

| Method | PDUs | Header bytes | Round trips |
|---|---|---|---|
| Data in the command, if the controller allows that size | CapsuleCmd, CapsuleResp | 72 + 24 = 96 | 1, or 0.1 ms |
| Solicited by R2T | CapsuleCmd, R2T, H2CData, CapsuleResp | 72 + 24 + 24 + 24 = 144 | 2, or 0.2 ms |

Forty-eight bytes do not matter. The extra round trip does. In exchange, the controller never receives data that it has no buffer for.

### 5. Replaying the membership bug

This is the first counter-example from the raft-dev post of July 2015. The old configuration is C = {S1, S2, S3, S4}. S1 wants to add S5, giving D = {S1, S2, S3, S4, S5}. S2 wants to remove S1, giving E = {S2, S3, S4}. A server uses a configuration as soon as it is in its log.

| Step | Event | Majority used |
|---|---|---|
| 1 | S1 leads term 1, writes D to its own log and to S5, then goes offline | D is on 2 of 5: not committed |
| 2 | S2 wins term 2 with votes from S2, S3 and S4 | 3 of 4 in C |
| 3 | S2 writes E to itself and S3 and marks it committed | 2 of 3 in E |
| 4 | S1 returns and wins term 3 with votes from S1, S4 and S5 | 3 of 5 in D |
| 5 | S1 replicates D and overwrites the committed E | Safety is broken |

The majorities {S2, S3} and {S1, S4, S5} share nobody. C and D differ by one server, and so do C and E. But **D and E differ by two**.

Now add the fix. Between steps 2 and 3, S2 must commit an entry of term 2 under C. That needs three of C's four servers, and S1 is offline, so the entry must be on S2, S3 and S4. When S1 returns, its last entry is from term 1. S2, S3 and S4 all have a later one and refuse their votes. S1 has two votes, its own and S5's, and needs three in D. It cannot win, so E is safe.

### 6. The snapshot that never catches up

A new member needs 8 GB of state over 1 Gbit/s, which is 125 MB/s. The group commits 10,000 entries per second.

- Transfer time: 8,000 MB / 125 MB/s = 64 s.
- Entries committed meanwhile: 64 x 10,000 = 640,000.
- If the leader kept only the last 5,000 entries, its log covers 5,000 / 10,000 = 0.5 s.

When the snapshot is installed, the next entry is long gone, so the leader sends another snapshot, forever. etcd avoids the loop by pausing log compaction while a snapshot is in flight, and its source gives this reason.

Now catch up from the log. Assume that the new member can absorb 40,000 entries per second. Each round copies what the last round left behind, and takes a quarter of the time:

| Round | Entries | Time | New entries meanwhile |
|---|---|---|---|
| 1 | 640,000 | 16 s | 160,000 |
| 2 | 160,000 | 4 s | 40,000 |
| 3 | 40,000 | 1 s | 10,000 |
| 4 | 10,000 | 0.25 s | 2,500 |

After round 4 the last round was shorter than a 1 s election timeout, so by the dissertation's rule the member may join. The total time is about 64 + 21 = 85 s. If the member could absorb only 10,000 entries per second, the rounds would never shrink, and the leader should give up with an error.

### 7. Window, batch and disk

Three sites have round trips from the leader of 10 ms and 80 ms. Disk writes take 2 ms.

- **Delay.** A majority of three is the leader and the nearer site. Commit takes about 10 + 2 = 12 ms. The 80 ms site has no effect until the nearer one fails. Then every commit takes about 82 ms.
- **Throughput with one append outstanding.** The near follower completes one append per 12 ms. With one entry each, that is 83 entries per second. With 100 entries in each, it is about 8,300.
- **Window for the far site.** With one append of 1 MiB per 80 ms round trip, it receives at most 1,048,576 / 0.080 = 13.1 MB/s. To accept 100 MB/s it needs 8 MB in flight.
- **Memory.** 512 appends of 1 MiB would be 512 MiB for each slow follower. A limit in *messages* is not a limit in *bytes*. The library has a separate byte limit for this reason.

### 8. Four servers against three

Assume that each server is down 1% of the time, independently. The group stops when fewer than a majority are up.

| Servers | Majority | Chance that the group is down | Per year |
|---|---|---|---|
| 1 | 1 | 1% | 87.6 hours |
| 3 | 2 | 0.0298% | 157 minutes |
| 4 | 3 | 0.0592% | 311 minutes |
| 5 | 3 | 0.00099% | 5.2 minutes |

For three servers: 3 x 0.01² x 0.99 + 0.01³ = 0.000298. The fourth server doubles the downtime, because it adds one more thing that can fail and does not raise the number of failures survived. Independence is the weak assumption: a shared rack, switch, power feed or software bug makes the real figures worse.

### 9. Push against pull

After most of 1,000 nodes have an update, 10% still lack it. Demers and others (1987) give the chance of still lacking it after each further round. For pull it is p². For push it is p x (1 - 1/n)^(n(1 - p)).

| Round | Pull | Push |
|---|---|---|
| Start | 0.1 | 0.1 |
| 1 | 0.01 | 0.041 |
| 2 | 0.0001 | 0.016 |
| 3 | 0.00000001 | 0.0058 |

After round 3 the expected number of nodes without the update is 0.00001 for pull and about 6 for push. A node that lacks something is the best one to ask for it.

### 10. A retry through a slot

A client uses slot 3, whose last sequence ID was 41.

| Message | Server's slot 3 before | Server's action |
|---|---|---|
| RENAME a to b, slot 3, sequence 42 | 41 | 42 = 41 + 1: new. Execute, store the reply, set 42 |
| (the reply is lost, the connection breaks, the client reconnects) | 42 | |
| Same request, slot 3, sequence 42 | 42 | Equal: a retry. Return the stored "ok" |
| REMOVE c, slot 3, sequence 43 | 42 | New. The stored reply for 42 may be overwritten |
| Late copy of sequence 42 | 43 | Error: misordered |

Without the slot, the second RENAME would fail with "no such file", and the application would see an error for an operation that succeeded.

## Design lessons

| # | Decision | Trade-off | Evidence |
|---|---|---|---|
| 1 | Write the failure model before the messages | A weaker model is cheaper, and wrong if reality is worse | f + 1, 2f + 1 or 3f + 1 copies, from the three papers in the first table |
| 2 | Put a leadership number in every message, and reject lower ones | 4 to 8 bytes per message | Raft terms, VR views, Kafka leader epochs |
| 3 | Never let a timeout decide correctness | Slower reads than with leases | Raft paper, section 5.6; dissertation, section 6.4.1 |
| 4 | Say what must be durable before each reply | A disk write on the critical path, or a recovery protocol among peers | Paxos section 2.5; VR section 4.3; Kafka's design page |
| 5 | Carry the previous position and its term with each append | A refusal and repair round after a leader change | Raft log matching |
| 6 | Let the new leader finish the old leader's work by rule | A restriction on votes, or an extra collection step | Paxos rule for v; Raft log check; VR view change |
| 7 | Let one acknowledgement cover everything before it | Needs an ordered log without holes | Raft match index; a Kafka fetch offset acts as an acknowledgement |
| 8 | Separate bulk, control and snapshot traffic | More connections or streams to manage | etcd's two streams and separate snapshot request |
| 9 | Give the receiver control of expensive resources | One round trip per grant | NVMe and iSCSI R2T; NFS slots; the iSCSI command window |
| 10 | Allow a small first burst without a grant | The receiver must reserve buffers for it | iSCSI `ImmediateData` and `FirstBurstLength`; NVMe in-capsule data |
| 11 | Design the retry together with the request | State on the server, with a rule for deleting it | RIFL; NFS sessions; Kafka sequence numbers |
| 12 | Give an instance number to anything that can lose memory | One opaque field per reply | NFS write verifier; VR recovery nonce |
| 13 | Protect headers and payload separately | Two checks instead of one | NVMe over TCP section 3.5; RFC 7143 section 7.8 |
| 14 | Move consensus off the data path if volume is high | An extra service, and slower reaction to a slow replica | Chain replication's master; Kafka's in-sync set and KRaft |

Some of these need more words.

**Should you use consensus at all?** Ask what happens if two copies disagree for a minute. If the answer is "the newer one wins and nobody minds", use anti-entropy or a CRDT. If the answer is "money is spent twice", use a log. Many systems need both: a small consensus group for membership, configuration and leadership, and a cheaper scheme for bulk data. Lesson 14 is this split.

**Prefer a proven algorithm, and spend your creativity on the wire.** The one-server membership bug stood in a published dissertation by the algorithm's own author, and came to light only when students tried to formalise it. **Rule of thumb.** Do not change election, commit or membership rules without a model that a checker has explored. Batching, framing, streams and flow control are safe places to be original, because the algorithm already tolerates loss, delay and duplication there. Test the boundary by adding random drops, duplicates and reordering between your transport and your consensus code: nothing except speed should change. Model checking is introduced in [[53 - Specifying, Testing and Deploying a Protocol]].

**Push or pull?** With push, the leader has the lowest delay and must track each follower's state. With pull, followers set their own pace, the read path and the replication path share one message, and acknowledgements are free. The commit point then reaches followers one request later, and a new leader needs an extra message to announce itself.

**What the transport should give you.** Consensus needs little: messages that arrive intact or not at all, and a peer whose identity is verified. Order is a performance feature. Exactly-once delivery by the transport is of no use across a crash, because the memory that enforces it is lost with the connection. This is the end-to-end argument from [[50 - Protocol Design - Principles]] in its purest form.

> [!tip] Seven fields for a first draft
> **Rule of thumb.** A leader-based replication message usually needs: group ID, sender, term, previous index, previous term, commit index, and entries. The first two can live in the connection setup. Start with full fields and compress later, as etcd did. Test the draft by writing down what a receiver does with each field when it is lower than, equal to, or higher than its own value. Any empty cell is a bug.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Leader changes often under load, network looks healthy | Slow disk writes or bulk data delay heartbeats beyond the election timeout | Dedicated log disk; separate heartbeat path; larger election timeout; enable Pre-Vote |
| Leader steps down when one server rejoins | The returning server raised its term while partitioned | Pre-Vote; ignore votes while a leader is active |
| Writes stop although most servers are up | A majority of *voters* is not up, for example after adding members that never worked | Add as learner first; remove dead members one at a time |
| Follower receives snapshots again and again | Snapshot transfer takes longer than the retained log covers | Keep more log; pause compaction during transfer; faster link |
| Two leaders accept writes | Failover decided without a quorum, or an old leader not fenced | Decide by majority; send a growing epoch to storage and reject lower values |
| Reads sometimes go back in time | Reads served by a deposed leader or a lagging replica | Read index; or let the client state the minimum position |
| Acknowledged writes vanish after a crash | Acknowledged before durable; or the in-sync set had shrunk to one | Store before replying; set a minimum in-sync count |
| Replicas differ with the same log | Commands use local time, random numbers or map order | Choose values at the leader and log them |
| An operation runs twice | Client retried after a lost reply | Request identifier with a stored result |
| Deleted data returns | A replica was offline for longer than the deletion record was kept | Keep tombstones longer than the longest outage, or rebuild the replica from scratch |
| Leader memory grows until it dies | No limit on uncommitted entries or on bytes in flight | Limit both, and refuse new proposals |
| Storage writes stall in steps of one round trip | Each write waits for R2T | Allow in-capsule or immediate data; increase queue depth |
| Whole storage session drops on one bad byte | Header digest failure, or recovery level 0 | Expected behaviour; find the source of the corruption |

## Debugging

Start with three questions: is there a leader, is the commit point moving, and which copy is behind?

| Question | Where to look | What it tells you |
|---|---|---|
| Is there a leader, and does it change? (etcd) | Metrics `etcd_server_has_leader`, `etcd_server_leader_changes_seen_total` | A rising count points to slow disks or lost heartbeats |
| Are commands committed but not executed? (etcd) | `etcd_server_proposals_committed_total` minus `etcd_server_proposals_applied_total` | A growing gap means that apply is the bottleneck |
| Is it the disk? (etcd) | `etcd_disk_wal_fsync_duration_seconds` | **Rule of thumb:** the 99th percentile should stay well below the heartbeat interval; test by plotting it beside leader changes |
| Is it the network? (etcd) | `etcd_network_peer_round_trip_time_seconds`, `etcd_network_peer_sent_failures_total` | A rising failure count means full send buffers or broken connections |
| Which Kafka partitions are at risk? | `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `IsrShrinksPerSec` | Shrinking and growing in turns points to a replica at its limit |
| What is an NFS mount waiting for? | `/proc/self/mountstats`, `nfsstat` | Time per operation and queue time |
| What does TCP say? | `ss -tin` for the peer port | Retransmissions, round-trip time and unsent bytes |

In a capture, Wireshark decodes these protocols unless TLS hides them. Fields that exist in version 4.6.0 include `nvme-tcp.type`, `nvme-tcp.flags.pdu.data_success`, `iscsi.cmdsn`, `iscsi.maxcmdsn`, `kafka.api_key` and `kafka.correlation_id`. To see whether the server or the network is slow, measure the time from the last byte of a request to the first byte of its reply. Tools and capture advice are in [[46 - Measuring and Debugging Networks]].

**A method for lost or doubled writes.** Take one affected request identifier and follow it through four places: the client's log, the leader's log entry, the commit point at that time, and the stored result. The first place where it is missing, or appears twice, names the broken rule.

### Where standards and implementations differ

| Topic | What the paper or standard says | What the implementation does | What it means for you |
|---|---|---|---|
| When a new Raft configuration takes effect | As soon as it is in a server's log, committed or not (Raft paper, section 6) | The Go library v3.7.0 switches when the entry is *applied*, so it is committed under the old configuration (`doc.go`). Its authors state that this is equally safe | Do not mix the two rules. The library's documentation warns that removing one member of a two-member group can get stuck |
| Protection against overlapping changes | The leader must first commit an entry of its own term (raft-dev post, 2015) | The library refuses a change while any entry inherited at election, or an earlier change, is not yet applied (`pendingConfIndex` in `raft.go`) | A change can be turned into an empty entry and appear to do nothing. Check the result |
| Direction of replication | The leader pushes `AppendEntries` (Raft paper, section 5.3) | Kafka's KRaft followers pull with `Fetch`, and the leader uses `BeginQuorumEpoch` to announce itself (`KafkaRaftClient.java`, 4.4.0) | "Uses Raft" does not mean compatible messages or the same timing |
| Client retries | Serial numbers in the state machine give exactly-once effect (Raft paper, section 8) | etcd's Go client gives at most once for writes, and reports an error if the outcome is unknown (`client/v3/retry.go`) | Make your etcd writes conditional on a revision, then check after an error |
| Exactly once across a server restart | A server that agrees to a persistent session MUST keep the reply cache (RFC 8881, section 2.10.6.5) | The Linux v7.4 NFS server never agrees: it clears the persistence flag (`fs/nfsd/nfs4state.c`) | The standard allows this. After a server restart, a retried RENAME or REMOVE can report a wrong error |
| Outstanding R2Ts per command | The host states a limit, 1 or more (NVMe over TCP 1.3, section 3.3.2.2) | The Linux v7.4 host always states 1 (`drivers/nvme/host/tcp.c`). The Linux target asks for all remaining data in one R2T | A target that asks for small pieces pays a round trip for each piece with Linux hosts |
| TLS reference | NVMe over TCP 1.3 cites RFC 8446 for TLS 1.3 | RFC 8446 is replaced by RFC 9846 | Read the new RFC; the protocol version is still 1.3 |

## Checklist

- [ ] The failure model is written down, including whether nodes may lose their disk.
- [ ] Every pair of decisions that must agree shares at least one node, and this holds during membership changes too.
- [ ] Every message carries a term or epoch, and the rule for lower, equal and higher values is specified.
- [ ] For every reply, the specification says what must be durable first.
- [ ] A new leader commits an entry of its own term before it serves strong reads or changes members.
- [ ] New members join without a vote and are promoted only when caught up.
- [ ] No safety property depends on a clock, or the assumed drift limit is stated and monitored.
- [ ] Each read states which guarantee it wants, and each reply states its position.
- [ ] Uncommitted entries, bytes in flight and committed but unapplied entries all have limits.
- [ ] A slow or dead minority cannot slow the majority.
- [ ] Heartbeats cannot wait behind bulk data.
- [ ] The retained log covers the time to send a snapshot, or compaction pauses.
- [ ] Every request that changes state has an identifier, a stored result and a deletion rule.
- [ ] Time, randomness and other local values are chosen once and logged.
- [ ] Header corruption closes the connection, and payload corruption fails one request.
- [ ] Peers authenticate each other, because one forged high term can remove a leader.

## Try it yourself

1. **Find the election threshold.** Run a three-member etcd cluster on your own machine, with each member in its own network namespace. Add delay to one namespace, then to two. Observe at which delay leaders begin to change, and compare it with the election timeout.
2. **Watch the slow minority.** In the same setup, add 200 ms of delay to one follower only, then to both. Observe the write latency in each case and explain it with quorum arithmetic.
3. **Break a naive counter.** Write a small TCP server that adds a number on request, and a client that retries after a timeout. Drop some replies on purpose. Observe the final sum, then add a client ID and a sequence number and compare.
4. **Quorums on paper.** For N = 6, list all pairs of election and replication quorum sizes that are safe under the Flexible Paxos rule. Observe how many crashes each pair survives in normal operation and during an election.

## Sources

**Papers** (full text fetched on 2026-12-24; read in full or in the sections used here, except where marked)

- Leslie Lamport, "Time, Clocks, and the Ordering of Events in a Distributed System", Communications of the ACM, July 1978
- Fischer, Lynch and Paterson, "Impossibility of Distributed Consensus with One Faulty Process", Journal of the ACM, April 1985 (abstract)
- Demers and others, "Epidemic Algorithms for Replicated Database Maintenance", 1987 (introduction and section 1)
- Dwork, Lynch and Stockmeyer, "Consensus in the Presence of Partial Synchrony", Journal of the ACM, 1988 (abstract)
- Herlihy and Wing, "Linearizability: A Correctness Condition for Concurrent Objects", 1990 (abstract)
- Castro and Liskov, "Practical Byzantine Fault Tolerance", OSDI 1999 (sections 1 to 3)
- Leslie Lamport, "Paxos Made Simple", 1 November 2001
- Van Renesse and Schneider, "Chain Replication for Supporting High Throughput and Availability", OSDI 2004 (sections 1 to 4)
- DeCandia and others, "Dynamo: Amazon's Highly Available Key-value Store", SOSP 2007 (selected passages of sections 4 and 6)
- Liskov and Cowling, "Viewstamped Replication Revisited", MIT, 2012 (sections 1 to 5)
- Gilbert and Lynch, "Perspectives on the CAP Theorem", 2012 (introduction)
- Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Extended Version)", 20 May 2014
- Diego Ongaro, "Consensus: Bridging Theory and Practice", Stanford University, 2014 (sections 4.2, 6.3, 6.4, 9.6 and 10.2), with the errata in the GitHub repository `ongardie/dissertation`
- Diego Ongaro, "bug in single-server membership changes", raft-dev mailing list, 10 July 2015
- Lee and others, "Implementing Linearizability at Large Scale and Low Latency" (RIFL), SOSP 2015 (sections 1 to 3)
- Howard, Malkhi and Spiegelman, "Flexible Paxos: Quorum Intersection Revisited", arXiv 1608.06696, 24 August 2016 (introduction and section 3)
- Preguiça, Baquero and Shapiro, "Conflict-free Replicated Data Types", arXiv 1805.06358, 16 May 2018 (the overview and the synchronization model)
- Rebello and others, "Can Applications Recover from fsync Failures?", USENIX ATC 2020 (abstract and introduction)

**RFCs** (status checked in the RFC index on 2026-12-24)

- RFC 8881, Network File System (NFS) Version 4 Minor Version 1 Protocol (obsoletes RFC 5661): sections 2.9, 2.10.6, 8.3, 10.4, 18.3, 18.32 and 18.46
- RFC 5531, RPC: Remote Procedure Call Protocol Specification Version 2: sections 5 (retry semantics) and 11 (record marking) (updated by RFC 9289)
- RFC 9289, Towards Remote Procedure Call Encryption by Default; RFC 4506, XDR: External Data Representation Standard
- RFC 7143, Internet Small Computer System Interface (iSCSI) Protocol (Consolidated) (obsoletes RFC 3720): sections 4.2.2, 4.2.5, 7.1, 7.8, 11.2 and 13
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3 (obsoletes RFC 8446)

**Other specifications and project documentation**

- NVM Express, "NVMe over TCP Transport Specification, Revision 1.3", ratified 31 July 2026: sections 3.2 to 3.6
- Apache Kafka 4.4 documentation, pages "Protocol", "Design" and "Eligible Leader Replicas", read 2026-12-24

**Source code**

- The GitHub repository `etcd-io/raft` at tag v3.7.0: `raftpb/raft.proto`, `raft.go`, `node.go`, `doc.go`, `tracker/`, `quorum/majority.go`
- The GitHub repository `etcd-io/etcd` at tag v3.7.5: `server/etcdserver/raft.go`, `server/etcdserver/server.go`, `server/etcdserver/api/rafthttp/`, `server/embed/config.go`, `client/v3/retry.go`
- The GitHub repository `apache/kafka` at tag 4.4.0: the message schemas in `clients/src/main/resources/common/message/`, `DefaultRecordBatch.java`, `Partition.scala`, `KafkaRaftClient.java`, and the default values of the settings named above
- Linux v7.4 `include/linux/nvme-tcp.h`, `drivers/nvme/host/tcp.c`, `drivers/nvme/target/tcp.c`, `fs/nfsd/nfs4state.c`
- The GitHub repository `wireshark/wireshark` at tag v4.6.0: dissectors for NVMe over TCP, iSCSI and Kafka (field names only)

The SCSI and NVMe base command sets were not read. Statements about them come from the transport specifications above.

## Self-check questions

1. Why does a group of four servers survive no more crashes than a group of three?
2. A Raft leader in term 7 sees that an entry from term 5 is stored on a majority. Why may it not treat the entry as committed?
3. Primary-backup needs f + 1 copies and Raft needs 2f + 1. What does primary-backup need that Raft has built in?
4. A replica restarts and its log disk is empty. What could go wrong if it votes at once, and what are the two consistent ways to prevent it?
5. Why does an NFSv4.1 server need to store only one reply per slot?
6. In NVMe over TCP, why does a bad header digest close the connection while a bad data digest does not?
7. A follower fetches from offset 500 in Kafka. What has it just acknowledged?
8. Your protocol uses leader leases for fast reads. Which assumption have you added, and what happens if it is false?

> [!success]- Answers
> 1. A majority of four is three, so only one server may be missing, as with three servers. The extra server adds load and one more thing that can fail.
> 2. A server with a later last term, for example 6, could still win an election and overwrite it. The entry is safe once an entry of term 7 above it is on a majority, because then no such server can win.
> 3. An outside judge that decides which servers are alive and who is primary. The judge must itself be replicated by consensus, or a partition can create two primaries.
> 4. It may have voted or acknowledged entries before the crash, and it has forgotten. It could vote a second time in the same term, or help elect a leader without a committed entry. Either keep the promises on stable storage and treat a lost disk as a new member, or run a recovery protocol that learns the current state from a quorum before taking part.
> 5. The client uses sequence ID n + 1 on a slot only after it has the reply to n. When n + 1 arrives, the reply to n can never be needed again.
> 6. The length field is in the header. If the header is wrong, the receiver cannot find the start of the next PDU. With a good header and bad data, framing is intact, so only that command fails.
> 7. That it has stored every record below offset 500. The leader uses this to compute the high watermark.
> 8. That clocks on different servers run at nearly the same rate, within a stated limit. If a clock is slow or a process pauses, an old leader can serve reads that are arbitrarily out of date. Writes are still protected by the majority.

**Next:** [[48 - Byzantine and Leaderless Consensus and Distributed Transactions]]
