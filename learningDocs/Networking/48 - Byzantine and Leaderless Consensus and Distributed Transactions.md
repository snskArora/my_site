#networking #l7 #design

# Byzantine and Leaderless Consensus and Distributed Transactions

> [!abstract] What you will learn
> - What changes when a member may lie: why you need 3f + 1 copies, and why votes must be provable to others.
> - How PBFT commits a request in three phases, why its view change is expensive, and how HotStuff makes it cheap by adding a phase.
> - When Byzantine fault tolerance is worth its price, and when checksums and a crash-tolerant protocol are the better answer.
> - How EPaxos works without a leader, what its fast path costs in complexity, and what later papers corrected.
> - How hybrid logical clocks and bounded-error clocks put events in order across groups that share no leader, with the waiting time worked out.
> - Why two-phase commit blocks, and how running it over consensus groups removes that problem.
> - How Spanner, Percolator, Calvin and sagas differ in round trips, lock time and guarantees.
> - What all of this means on the wire: message counts, timeouts, retries and transaction identifiers.

## Summary

[[47 - State Replication, Consensus and Storage Protocols]] covers one group of replicas, one leader, and members that crash but never lie. This file relaxes each of those three assumptions in turn:

1. **Members may lie.** This is Byzantine consensus.
2. **There is no single leader.** This is leaderless or multi-leader consensus, and ordering by clocks.
3. **There is more than one group.** A transaction that touches several groups must commit in all of them or in none.

| Problem | Classic answer | What it costs compared with a Raft-style group |
|---|---|---|
| A member may lie | PBFT, HotStuff, Tendermint | 3f + 1 members instead of 2f + 1, signatures, more rounds |
| Clients are far from the leader | EPaxos and its descendants | Dependency tracking, a slow path on conflict, hard recovery |
| Events in different groups need one order | Hybrid logical clocks, TrueTime, a timestamp server | A clock assumption, or a wait, or an extra round trip |
| One change spans several groups | Two-phase commit over consensus groups | A second replicated write, and locks held across it |
| The change lasts hours, or crosses companies | Sagas | No isolation; every step needs an undo |

Five ideas carry the chapter:

- **A quorum must overlap in a member you can believe.** With crashes, one shared member is enough. With liars, f + 1 shared members are needed.
- **Removing the leader moves the ordering problem; it does not remove it.** The order then lives in dependencies, timestamps or a deterministic rule.
- **Phases exist for recovery.** Almost every extra round in these protocols is there so that a successor can find out what may already have been decided.
- **Reduce a distributed decision to one atomic write.** The designs that recover well can all name the exact write that commits.
- **Between "prepared" and "decided" a participant is not free.** Everything that shortens this window helps throughput.

> [!info] What has authority here
> No standards body defines most of these protocols. Their papers are the authority, named with dates and with what was read in "Sources". Measurements quoted from a paper belong to that paper and its hardware. The one IETF document used for the transaction part is RFC 2371.

## When members can lie

### The fault model

A **Byzantine** fault is any behaviour at all. A faulty member may stay silent, send wrong data, or tell one peer "yes" and another "no". The name comes from Lamport, Shostak and Pease (1982). They describe generals who must agree on a plan by messenger while some of them are traitors.

That paper has two results that still shape designs:

- With **oral messages**, whose content is fully under the sender's control, agreement needs more than two thirds of the generals to be loyal. Three generals cannot cope with one traitor.
- With **unforgeable signed messages**, the problem can be solved for any number of traitors.

The second result seems to make 3f + 1 unnecessary. It does not, because that paper assumes that the *absence* of a message can be detected (its assumption A3). On a real network a missing message may only be late. Once you drop the time assumption, the bound of 3f + 1 returns even with signatures; the HotStuff paper states it for the partially synchronous model.

### Why 3f + 1

Castro and Liskov (1999, section 3) give the argument, and it extends the one for crashes:

1. You must be able to proceed after hearing from n - f members, since f may be silent.
2. The silent ones may be honest but slow. So f of those who *did* answer may be liars.
3. The honest answers must still outnumber the false ones: n - 2f > f. So **n > 3f**.

The same result follows from quorum overlap. Two quorums of size q share at least 2q - n members. For safety, at least one shared member must be honest, so the overlap must be at least f + 1. For progress, q cannot be larger than n - f. The table applies these two rules to several group sizes. It is this file's own derivation: the paper works with n = 3f + 1 only.

| Members n | Liars survived f | Quorum q | Smallest overlap 2q - n | Comment |
|---|---|---|---|---|
| 3 | 0 | 2 | 1 | One liar can be the whole overlap |
| 4 | 1 | 3 | 2 | The smallest useful group |
| 5 | 1 | 4 | 3 | More traffic, no more tolerance |
| 6 | 1 | 4 | 2 | The same |
| 7 | 2 | 5 | 3 | |
| 10 | 3 | 7 | 4 | |
| 100 | 33 | 67 | 34 | A size seen in blockchain settings |

> [!warning] A group sized for crashes has no margin for one liar
> In a three-member Raft group, any two quorums may share only one member. If that member reports different histories to two leaders, both can commit. Encryption between members does not change this, because the liar holds valid keys.

### What agreement does not give you

- **Independent failures are an assumption.** The PBFT paper says that, for it to hold under attack, each node should run different implementations of the service and operating system, with different administrators. Four copies of one binary with one bug are one fault.
- **It does not judge the content.** If an authorised client writes garbage, honest replicas agree on the garbage. PBFT section 3 relies on access control for this.
- **It does not keep secrets.** Each replica sees the state in clear, and a faulty one may leak it (same section).
- **More liars than f means no guarantee**, not a reduced one.

## PBFT

Practical Byzantine Fault Tolerance (Castro and Liskov, OSDI 1999) is the reference design. It is a replicated state machine for n = 3f + 1 members in an asynchronous network. Safety never depends on timing. Progress needs message delays not to grow forever faster than the timeouts.

Members move through numbered **views**. The **primary** of view v is member v mod n. Everyone can therefore compute who leads, and a faulty member leads at most f views in a row.

### The three phases

```mermaid
sequenceDiagram
  participant C as Client
  participant P as Primary (0)
  participant B1 as Backup 1
  participant B2 as Backup 2
  participant B3 as Backup 3 (faulty)
  C->>P: REQUEST(op, timestamp)
  par pre-prepare
    P->>B1: PRE-PREPARE(view, seq, digest) + request
    P->>B2: same
    P->>B3: same
  end
  Note over P,B2: PREPARE: every backup sends to all others
  B1->>B2: PREPARE(view, seq, digest)
  B2->>B1: PREPARE(view, seq, digest)
  B1->>P: PREPARE
  B2->>P: PREPARE
  Note over P,B2: COMMIT: every replica sends to all others
  P->>B1: COMMIT(view, seq, digest)
  B1->>B2: COMMIT
  B2->>P: COMMIT
  P-->>C: REPLY
  B1-->>C: REPLY
  B2-->>C: REPLY
  Note over C: accept after f+1 equal replies
```

(The diagram shows only some of the all-to-all messages.)

| Phase | A replica moves on when it holds | What this proves |
|---|---|---|
| Pre-prepare | One signed proposal from the primary for (view, sequence, digest) | The primary said this *to me* |
| Prepare | The proposal and 2f matching prepares from different backups. It is now **prepared** | No other request can prepare at this position *in this view* |
| Commit | 2f + 1 matching commits, its own included, and it is prepared. It is now **committed-local** | At least f + 1 honest replicas are prepared, so *later views* will find out |

Compare this with Raft, which needs one round. Raft has no prepare phase because its leader never sends two different entries for the same position. In PBFT the leader may do exactly that, so the backups must first compare what they were told. That is the job of prepare. Commit then does the job of Raft's majority acknowledgement: it makes the decision survive a change of leader.

The client accepts a result after **f + 1** equal replies, because at least one of them is honest. A single reply from the leader is worth nothing here. It is a common mistake to keep a Raft-style client in front of a Byzantine protocol.

### Details worth copying

- **Order digests, not data.** The request itself is not part of the pre-prepare message. The paper gives two reasons: the message stays small when it is used later as proof, and bulk data can use a different transport from small ordering messages.
- **A window on sequence numbers.** Backups refuse numbers outside a low and a high mark. Otherwise a faulty primary could use up the number space with one very large value.
- **Checkpoints with proof.** Every so many requests (100 in the paper's example), replicas exchange a digest of their state. 2f + 1 equal signed digests make the checkpoint **stable**, and older log entries can go. The proof is needed because a new replica cannot believe one peer's snapshot.
- **The leader's clock is not trusted.** When the primary picks a value such as a time, replicas must be able to check it by a deterministic rule.
- **Replicas remember the last reply per client.** The client's timestamp orders its requests, so a retransmission gets the stored reply and does not execute twice.

### Changing the view

When a backup has waited too long for a request to execute, it stops accepting normal messages and multicasts `VIEW-CHANGE`. This message carries its last stable checkpoint with the 2f + 1 proofs. It also carries, for each later request that prepared, the pre-prepare and 2f prepares. The next primary collects 2f + 1 such messages and sends `NEW-VIEW`, which *contains them all*. It re-proposes every prepared request at its old number and fills gaps with a null request.

Each backup repeats the primary's calculation before it accepts. This is the Paxos rule "finish what your predecessor may have started", with one addition: **the new leader must prove that it followed the rule**. The size of that proof is the cost. HotStuff's authors count it as O(n³) signatures or authentication codes in total. "Worked examples" puts numbers on it.

Three timer rules keep the group moving (section 4.5.2):

- The timeout doubles for each failed view, so honest replicas eventually overlap in one view for long enough.
- A replica joins a view change when f + 1 others ask for higher views, even if its own timer still runs. At least one of the f + 1 is honest.
- Fewer than f + 1 requests do nothing, so liars cannot force view changes by asking.

### Signatures or authentication codes

A **message authentication code** (MAC) proves origin to someone who shares the key. A **signature** proves it to everybody, so it can be forwarded as evidence. PBFT uses vectors of MACs for normal messages, with one entry per receiver, and signatures only for view changes. The 1999 paper measured MACs as about three orders of magnitude faster than the RSA signatures of its time. Primitives are compared in [[30 - Cryptography for Protocol Designers]].

The price appeared later. A faulty client can send a vector that is valid for some replicas and invalid for others. Clement and others (NSDI 2009) tested several fast Byzantine protocols against one faulty client. PBFT went from 61,710 requests per second to zero. Their own design, Aardvark, kept 38,667 in both cases. It uses signatures again, changes views regularly, and avoids optimisations that a faulty member can turn against the group.

## HotStuff and linear view change

PBFT was designed for groups such as 4 or 7. HotStuff (Yin and others; arXiv version 6 of 23 July 2019 was read) targets hundreds of members. It makes three changes.

**Star instead of mesh.** Replicas send votes only to the leader. The leader combines n - f of them into a **quorum certificate** (QC) and broadcasts that. With a **threshold signature**, in which k partial signatures combine into one normal-sized signature, a QC has a constant size. Each phase then costs O(n) instead of O(n²).

**One more phase.** PBFT has two voting rounds after the proposal. HotStuff has three: prepare, pre-commit and commit, followed by a decide message.

**A leader change is an ordinary phase.** Replicas send their highest prepare QC to the next leader. The leader takes the highest it receives, extends it, and attaches that single QC. No collection of proofs is forwarded.

Why does the extra phase help? In a two-phase design a replica may be **locked** on a value that the new leader has not heard about. The leader's proposal is then refused, and the paper (section 4.4) shows a schedule in which this repeats forever. You can avoid it by waiting for the maximum network delay after each leader change, so that every honest replica is heard. Tendermint does this. Or you can add a phase, so that whenever one replica is locked, at least f + 1 honest replicas already hold the matching certificate. Any n - f answers then include it. HotStuff chose the phase.

| | PBFT | Tendermint | HotStuff |
|---|---|---|---|
| Voting rounds after the proposal | 2, all-to-all | 2, by gossip | 3, through the leader |
| Total authenticators, correct leader (HotStuff paper, table 1) | O(n²) | O(n²) | O(n) |
| Total authenticators, one leader change | O(n³) | O(n²) | O(n) |
| Proceeds at actual network speed after a leader change | Yes | No, waits for a timeout | Yes |
| Leader changes | On suspicion | Every round, by weighted rotation | Every view is possible |

The property in the fourth row is called **optimistic responsiveness**. It matters when the worst-case delay you must configure is far above the usual delay, as on the internet.

**Chained HotStuff** uses the fact that the phases look the same. Each new proposal carries the QC of the previous one, so one vote counts as prepare for block k, pre-commit for block k - 1, and commit for block k - 2. The delay for one block stays the same, but one block completes per round. This is pipelining, as in Raft, applied to the phases themselves.

**Tendermint** (Buchman, Kwon and Milosevic, arXiv version 3, 2019) is of interest for its network. Members are not all connected to each other, so votes travel by gossip ([[39 - Peer-to-Peer and Overlay Networks]]). Votes are weighted: "2f + 1" means more than two thirds of total voting power, not of heads. There is only one mode of operation, with no separate view-change protocol, which means less rarely tested code.

## When Byzantine tolerance is worth it

| Situation | Suggested model | Reason |
|---|---|---|
| One operator, one datacenter, own software | Crash faults, with checksums | One administrator and one binary break the independence assumption |
| Corrupt memory, disk or messages | Crash faults, with end-to-end checksums and hash chains | These errors are random, not adversarial; detect them and stop the member |
| Outside attacker on the network | Crash faults, with mutual authentication | Keys keep the attacker from being a member at all |
| Several organisations, none trusted to run the leader | Byzantine | No one else can be the judge |
| Open membership | Byzantine, plus a defence against fake identities | Counting votes needs a cost per identity; see [[39 - Peer-to-Peer and Overlay Networks]] |
| Readers must verify results without trusting any server | Byzantine agreement, or a signed log | A QC is evidence that can be checked offline |

The suggestions are a **Rule of thumb**, derived from the assumptions in the papers above. Test yours by listing who could cause f + 1 members to misbehave at the same time. If the list contains "one bad release" or "one stolen administrator account", Byzantine consensus alone will not save you.

Not every strange failure is Byzantine. In November 2020 a partly failed switch at Cloudflare left etcd members with different views of who was reachable. One member kept calling elections, and the cluster refused writes until the switch recovered. The public report first called this a Byzantine failure. A later note on the page says that it is better described as an **omission fault**: messages were lost, and no member lied. The remedies are different. For omissions, look at election rules such as Pre-Vote and at redundant paths, not at 3f + 1 members.

> [!tip] Cheaper steps before Byzantine consensus
> **Rule of thumb.** Checksum each log entry from the client to the disk. Put a hash of the previous entry in each entry, so replicas can compare history with one value. Compare state digests at agreed log positions, as PBFT checkpoints do, and stop a member that differs. Test this by flipping a bit in one replica's stored state and checking that the group notices before a client does.

## Consensus without a single leader

A single leader has three costs. Clients far from it pay an extra wide-area trip. It handles more traffic than the others. When it fails, everything stops until an election ends.

### Taking turns: Mencius

Mencius (Mao, Junqueira and Marzullo, OSDI 2008) divides the log in advance: with three members, member 0 owns positions 0, 3, 6, and so on. Each member leads its own positions, so load is shared and clients use a nearby member. A member with nothing to propose must **skip** its turn, because the log cannot be executed past a hole. The group therefore runs at the pace of its slowest member, and a crash stalls everybody until another member fills the holes.

The lesson: a fixed order needs no negotiation, but it needs to hear from everyone.

### Ordering only what conflicts: EPaxos

Egalitarian Paxos (Moraru, Andersen and Kaminsky, SOSP 2013) starts from another observation. Two commands that touch different keys can be executed in any order. So agree on an order *only between commands that interfere*. Membership is n = 2f + 1 and failures are crashes, not lies.

Any replica may act as **command leader** for a client's command:

1. **PreAccept.** It sends the command with the list of interfering commands it knows (`deps`) and a sequence number higher than theirs (`seq`).
2. Each receiver adds interfering commands that it knows, and answers.
3. **Fast path.** If a fast quorum answers and all answers agree, the command is committed after one round trip.
4. **Slow path.** If the answers differ, the leader takes the union of the dependencies and runs a normal Paxos accept round with a majority. That is a second round trip.
5. **Execution** is separate. A replica builds the graph of dependencies, finds cycles (strongly connected components), executes components in dependency order, and uses `seq` to order commands inside a cycle.

| Replicas n | f | Fast quorum, leader included | Majority (slow path) |
|---|---|---|---|
| 3 | 1 | 2 | 2 |
| 5 | 2 | 3 | 3 |
| 7 | 3 | 5 | 4 |
| 9 | 4 | 6 | 5 |

The fast quorum is f + floor((f + 1) / 2). For three and five replicas it is no larger than a majority, which is the main attraction. With three replicas the leader needs one answer, so there is nothing to disagree with and every command commits in one round trip.

Quorum sizes that differ by phase are explained under Flexible Paxos in [[47 - State Replication, Consensus and Storage Protocols]]. A fast path is the same trade. The easy case uses a certain quorum, and recovery pays for it, because recovery must work out from partial answers whether the fast path *might* have succeeded.

### Published corrections

EPaxos is a good warning for protocol designers, because the common case is simple and the recovery is not.

| Year | Source | Finding |
|---|---|---|
| 2019 | Sutra, arXiv 1906.10917 | The TLA+ specification and the Go implementation keep one ballot number per command where two are needed. Replicas can commit different dependencies for one command |
| 2021 | Tollman, Park and Ousterhout, NSDI 2021 | The original tests measured *commit* latency. Execution must also wait for dependencies. Under conflict, latency could be more than 4 times that of Multi-Paxos, and dependency chains could grow without limit |
| 2025 | Ryabinin, Gotsman and Sutra, OPODIS 2025 | The version with small fast quorums was only sketched, and its recovery can also deadlock. They give a simpler protocol, EPaxos*, with proofs |

The first error is easy to repeat. A replica has to remember two different facts: the highest ballot it has **joined**, and the ballot in which it last **voted**. If joining overwrites the voting number, an old vote looks new, and recovery chooses the wrong value.

> [!warning] Do not implement EPaxos from the 2013 paper or its original code
> The published implementation still uses one ballot variable (see "Where standards and implementations differ" under Debugging). Start from the 2025 paper.

### Descendants

The approach is moving into databases. Accord, described in a draft whitepaper for Apache Cassandra (CEP-15), orders transactions across shards by proposed timestamps instead of dependency graphs alone. It lets the set of replicas that may vote on the fast path be reconfigured after a failure. It also holds messages in a short **reorder buffer** so that replicas see conflicting transactions in the same order. On 2026-12-25 the newest Cassandra 6.0 tag was `cassandra-6.0-alpha2`, and the project's download page listed 5.0.9 as the latest generally available release. Treat it as a design to study, not yet as evidence from long production use.

The NSDI 2021 paper reports a related result: delaying messages with the help of synchronized clocks, so that replicas process them at the same moment, reduced conflicts by at least 50%. **Clocks can improve a fast path without being trusted for safety.** If the clock is wrong, you lose speed, not correctness.

## One order without one leader: clocks

Two consensus groups have no common log. Suppose transaction T1 commits in group A, its client telephones a colleague, and the colleague starts T2 in group B. Everyone would say that T1 came first. No message inside the system records this. The guarantee that such real-time order is respected is called **external consistency** (for single objects, the similar term is linearizability).

There are four usual ways to number events across groups:

| Method | Cost | Gives real-time order across groups? | Depends on |
|---|---|---|---|
| Timestamp server | One round trip per timestamp, batched | Yes | That server's availability, and distance to it |
| Lamport clock | A few bytes per message | No, only cause and effect inside the system | Nothing |
| Hybrid logical clock (HLC) | 8 to 12 bytes per message | No, only cause and effect, but close to wall time | Clock error only for how close it stays |
| Bounded clock with commit wait | A wait of about twice the error bound | Yes | The error bound being *true* |

How clocks drift, step and are disciplined is in [[34 - DHCP, NTP and PTP]].

### Hybrid logical clocks

A Lamport clock orders cause and effect but says nothing about real time, so you cannot ask for "the state at 12:00". A physical clock can be asked that, but may run behind a message it has just received. The hybrid logical clock (Kulkarni and others, University at Buffalo technical report 2014-04) combines the two. A timestamp is a pair (l, c):

- `l` is the highest physical time this node has *seen*, its own or in a message.
- `c` is a counter that breaks ties while `l` does not move.

| Event | New l | New c |
|---|---|---|
| Local or send | max(l, own clock) | c + 1 if l did not change, otherwise 0 |
| Receive (lm, cm) | max(l, lm, own clock) | If l is unchanged and equals lm: max(c, cm) + 1. If only the old l wins: c + 1. If only lm wins: cm + 1. If the own clock wins: 0 |

The paper proves two properties. If e happened before f, then the pair of e is smaller than the pair of f. And `l` is never behind the local clock, and never ahead of it by more than the synchronisation error. So `c` stays small and returns to 0 whenever physical time catches up.

The algorithm only *reads* the system clock. It never adjusts it, so a node with a bad clock cannot drag the real clocks of others with it. It can still push their `l` values forward. The paper therefore tells receivers to ignore a message whose time is too far ahead, and to log it.

**On the wire.** The paper proposes 64 bits: 48 for `l`, which it calls microsecond granularity, and 16 for `c`. CockroachDB uses a 64-bit count of nanoseconds and a 32-bit counter. If your protocol already carries a 64-bit timestamp, an HLC may fit in the same field.

### Waiting out the uncertainty

An HLC cannot see the telephone call. If T1 ran on a node whose clock is fast, T2 may get a *smaller* timestamp. Spanner (Corbett and others, OSDI 2012) solves this with clocks that state their own error. `TT.now()` returns an interval [earliest, latest] that contains true time. The half width is ε. Two rules give external consistency:

1. **Start.** The commit timestamp s is at least `TT.now().latest`, taken after the commit request arrived.
2. **Commit wait.** Nobody may see the result until `TT.now().earliest` is greater than s.

After the wait, s is in the past for *every* correct clock. A transaction that starts later takes a timestamp no earlier than true time, so its number is higher. No message between the groups is needed. The wait is about 2ε, and usually overlaps with the replication round trip.

The paper reports ε from about 1 to 7 ms, a sawtooth caused by polling time masters every 30 seconds while assuming a drift of 200 µs per second. These are figures from 2012 for Google's hardware.

**Or let the reader pay.** CockroachDB uses commit wait only for a special kind of range that serves global reads. Otherwise a reader treats every value with a timestamp inside its **uncertainty interval**, from its own timestamp up to the maximum clock offset, as possibly earlier in real time. If it meets such a value, it restarts at a higher timestamp. The configured maximum offset is 500 ms by default. Writers do not wait, and readers of recently written data sometimes do.

> [!danger] A wrong error bound breaks correctness silently
> In these designs the bound is part of the safety argument. AWS documents a trap (page read 2026-12-25): with a direct connection to an EC2 instance's PTP hardware clock, a daemon such as chrony assumes an error bound of 0, because that clock does not pass the bound on. The real bound must be read separately from the network driver. AWS also states that its NTP service smears leap seconds and the PTP hardware clock does not, so mixing them during a leap second gives two different times.

A node must also react when its clock goes bad. Spanner evicts machines whose clocks drift too much. A CockroachDB node stops itself if it is out of step with at least half of the others by more than 80% of the maximum offset. Stopping turns a safety problem into an availability problem, which is the right direction.

### Asking one server

The simplest answer is often good enough. A **timestamp oracle** hands out increasing numbers. Percolator's oracle (Peng and Dabek, OSDI 2010) reserves a range by writing the upper end to stable storage and then answers from memory. After a crash it jumps to the end of the range, so numbers may be skipped but never repeated. Each worker keeps only one request in flight and lets others join it. The paper reports about 2 million timestamps per second from one machine.

This is a leader again, but a tiny one: it orders numbers and never touches data. The cost is a round trip to wherever it lives, which rules it out for clients on several continents.

## Transactions across groups

One consensus group makes one log safe. To scale, systems split data into many groups (shards, ranges, partitions), each with its own leader and log. Moving money from an account in group A to one in group B then needs **atomic commit**: both change or neither does.

This is not the same problem as consensus. In consensus a majority is enough. In atomic commit **every** participant must agree, and any one may refuse.

### Two-phase commit, and why it blocks

In **two-phase commit** (2PC) a **coordinator** asks all **participants** to prepare. A participant that answers "prepared" has stored everything it needs, holds its locks, and gives up the right to abort by itself. If all are prepared, the coordinator records "commit" and tells everyone.

```mermaid
sequenceDiagram
  participant T as Coordinator
  participant A as Participant A
  participant B as Participant B
  T->>A: PREPARE
  T->>B: PREPARE
  Note over A: write prepared record, keep locks
  Note over B: write prepared record, keep locks
  A-->>T: PREPARED
  B-->>T: PREPARED
  Note over T: write COMMIT record (the decision)
  T->>A: COMMIT
  T-xB: COMMIT (lost, or coordinator crashes)
  Note over B: in doubt, locks still held
  B->>T: QUERY outcome
  T-->>B: COMMIT
```

| Participant state | On timeout or lost connection |
|---|---|
| Working, not yet prepared | May abort alone |
| Prepared | Must **not** abort or commit. Must keep asking |
| Decided | Repeat the answer to anyone who asks |

The middle row is the famous weakness. If the coordinator fails after all have prepared, the participants cannot find out the result even by talking to each other, unless one of them has already received it. They are **in doubt**, and their locks block every other transaction that needs the same data. The coordinator is a single point of failure for data it does not own.

Older "three-phase" designs elect a new coordinator. Gray and Lamport ("Consensus on Transaction Commit", 2006) note that they knew of none with a complete algorithm proven correct, and that the usual descriptions do not say what to do when two processes both claim to be the coordinator. That is a consensus problem, so it needs a consensus protocol.

### RFC 2371: an IETF commit protocol

The Transaction Internet Protocol (TIP, RFC 2371, 1998) is a small text protocol for 2PC over TCP, port 3372. It is instructive because it specifies the failure behaviour *per state*:

- A connection lost in state Begun or Enlisted aborts the transaction, provided that COMMIT has not been sent.
- A connection lost in state Prepared does **not** abort it.
- The coordinator must eventually reconnect if the decision was to commit. If the decision was to abort, it may skip this.
- The participant keeps sending `QUERY`. If the coordinator answers `QUERIEDNOTFOUND`, the participant aborts.

The last two rules together are **presumed abort**: "I have no record" *means* abort. The coordinator then needs no durable record of transactions that failed. It works only if the commit record is written before the first COMMIT is sent, and kept until all participants have confirmed.

The security section applies to every commit protocol. An unauthenticated peer could reconnect to a prepared transaction and commit half of it. It could also open many transactions, prepare them and disconnect, so that the server must remember them all. Protect the commit channel at least as well as the data channel.

### Put the state in consensus groups

There are two ways to remove the blocking.

**Replicate the decision: Paxos Commit** (Gray and Lamport). Each participant's "prepared" vote is its own instance of Paxos, stored on 2F + 1 acceptors. If the coordinator dies, any other leader can read the votes from a majority of the acceptors and finish. Participants send their votes directly to the acceptors, so this takes the same number of storage delays as 2PC. The paper shows that ordinary 2PC is the case F = 0.

**Replicate every party: Spanner's way.** Each participant is a whole consensus group, and so is the coordinator. A "participant" then fails only if a majority of its members fail. The protocol is still plain 2PC, but each "write to disk" is now a replicated log entry. The Spanner paper states the opinion behind it: it is better for programmers to deal with slow transactions where they arise than to code around having none, and running 2PC over Paxos "mitigates the availability problems".

### Spanner's commit

1. The client reads under locks and buffers its writes. It then picks a coordinator group and sends the commit request with the writes to every participant's leader. Having the client drive this avoids sending the data across the wide area twice.
2. Each participant other than the coordinator takes write locks, chooses a **prepare timestamp** higher than any it has used, logs it through Paxos, and reports it.
3. The coordinator chooses the commit timestamp s: at least every prepare timestamp, greater than `TT.now().latest` at arrival, and higher than its own earlier ones. It logs the commit through Paxos.
4. It waits until s has passed (commit wait), then answers the client and tells the participants.
5. Participants log the outcome, apply at s, and release locks.

The benefit appears on the read side. Every version has a timestamp that respects real time. A read-only transaction picks one timestamp and reads from any replica that is sufficiently up to date, **without locks**. A replica knows this from its **safe time**, which a prepared but undecided transaction holds back. So even here, a long in-doubt window hurts others.

### Percolator: a client-driven commit

Percolator (OSDI 2010) adds transactions to a store that only offers atomic operations on a single row. There is no coordinator process. The client drives the commit, and the state lives in the rows.

1. Get a start timestamp and read the snapshot at that time. Buffer writes.
2. **Prewrite.** For each cell, in one atomic row operation: abort if there is a newer write or any lock, otherwise write the data and a lock. One lock is the **primary**. All others contain its location.
3. Get a commit timestamp.
4. **Commit the primary**: in one atomic row operation, check that the lock still exists, replace it with a write record. *This single write is the commit point.*
5. Do the same for the other cells, at leisure.

If the client dies, the next transaction that meets a lock looks at the primary. If the primary shows a write record, roll forward. If its lock is still there and the owner seems dead, erase the primary lock first, then roll back. The race between a slow client and an impatient cleaner is decided by the atomic operation on the primary row. Wrong suspicion of a live client costs an abort, never consistency.

TiKV implements this model. It adds a detail that any protocol with delayed messages needs. A rollback leaves a **rollback record** instead of only deleting the lock. A prewrite that was delayed in the network arrives later, finds the record and is refused. Without it, a dead transaction could lock the row again.

Percolator gives **snapshot isolation**, which is weaker than serializable order. Two transactions may each read what the other writes and both commit (**write skew**).

### One replicated round instead of two

In the designs above, the prepare round is replicated and then the decision is replicated. The second round can leave the critical path if the decision can be *derived* from the first:

- **CockroachDB, parallel commits.** The transaction record is written in state `STAGING` at the same time as the last writes, and lists them. The transaction counts as committed if the record is staging *and* every listed write succeeded at or below its timestamp. The client gets its answer after one round, and the record changes to `COMMITTED` in the background.
- **TiKV, async commit.** The primary lock lists all other keys, and each prewrite returns a minimum commit timestamp. Once all prewrites succeed, the transaction is committed, and the commit timestamp is the maximum of those values.

Both move work from the normal path into recovery. Whoever finds an unfinished transaction must now check *every* listed write, and must prevent a missing one from appearing later. TiKV's client library limits the number and total size of keys for this mode, so that recovery stays bounded.

### Calvin: agree on the input, not the outcome

Calvin (Thomson and others, SIGMOD 2012) turns the problem round. Commit protocols exist because a participant might fail or refuse in the middle. If all replicas agree *beforehand* on the exact list of transactions and their order, and execute it deterministically, no participant can refuse for a random reason. A crashed node recovers by replaying the list or by copying a replica.

- Sequencers collect requests for 10 ms, replicate the batch (through Paxos in the strict mode), and pass it on.
- Every scheduler interleaves the batches in the same fixed order and requests locks in that order. Since every node uses the same order, transactions cannot wait for each other in a circle.
- Participants exchange the values that others need. There is no vote.

Locks are not held during agreement, so transactions on popular records interfere much less. The price is that the full set of keys must be known in advance. A transaction that must read first to learn what it will write needs a trial read, a check and possibly a restart.

### Sagas: when no lock can be held

A **saga** (Garcia-Molina and Salem, 1987) is a sequence of ordinary local transactions T1 ... Tn. Each step except the last has a **compensating transaction** Ci that undoes its meaning. If step 3 fails, the system runs C2 and then C1.

Compensation is not rollback. The paper's example is a seat reservation. C must subtract one from the *current* count, not restore the old count, because others have booked in between. Others may already have acted on the intermediate state. A saga is therefore atomic in outcome but **not isolated**.

| Question for each step | Why it matters |
|---|---|
| Can it be compensated? | Sent mail and shipped goods cannot; put such steps last |
| Can the compensation fail? | It must be retried until it succeeds, so it must be idempotent |
| What if the compensation arrives before the step? | Record it, and refuse the late step (the rollback record again) |
| Where is the progress stored? | In a durable log; see [[49 - Durable State - Write-Ahead Logs and Crash Recovery]] |

The first row is a **Rule of thumb** that follows from the definition; test it by injecting a failure after every step. A saga is the right tool across companies, across products without a prepare operation, or for work that lasts minutes to days.

## What it means on the wire

### Messages and delays per commit

One **delay** is one message in one direction. The counts are for the fault-free case and exclude the client's request and reply, except where stated. N is the group size, and S the number of groups in a transaction. The two-phase commit and Paxos Commit rows are Gray and Lamport's own counts (their figure 4). The other rows are this file's own derivation, counted from the message flows in the papers; the first worked example shows the sums.

| Protocol | Delays until decided | Messages between servers | Notes |
|---|---|---|---|
| Raft or Multi-Paxos, one group | 2 | 2(N - 1) | From the leader |
| EPaxos, fast path | 2 | About 2 per contacted replica, plus commit notices | From any replica |
| EPaxos, slow path | 4 | Twice that | On conflict |
| PBFT | 3 | 2N(N - 1) | At the replicas; plus digests or signatures |
| HotStuff, stable leader | 7 | 7(N - 1), plus N - 1 new-view messages | Until replicas learn the decision |
| Two-phase commit, unreplicated | 4 | 3S - 1 | Gray and Lamport's count with S participants; until participants know |
| Paxos Commit, F = 1 | 5, or 4 in the faster form | 4S, or 5S - 1 | Same paper, no co-location |
| 2PC over groups (Spanner style) | Two replicated writes until the client knows, a third until participants release locks | (3S - 1) + 2(N - 1)(2S - 1) | Derived in "Worked examples"; includes the client's S commit requests and the one reply to it |
| Parallel or async commit | One replicated write | As above, but the decision is written in the background | Recovery checks all keys |

The numbers tell you which cost dominates. Inside a datacenter a delay is well under a millisecond, so messages, signatures and disk writes matter. Between regions, only the number of **sequential replicated writes** matters. For how to measure this, see [[46 - Measuring and Debugging Networks]].

### Timeouts

| Timer | If too short | If too long | Safe design |
|---|---|---|---|
| Leader or view timeout | Needless view changes, no progress | Slow failover | Grow it on each failure |
| Fast-path wait | Slow path although answers were coming | Added delay for conflicts | Fall back; never decide by the timer |
| Participant waiting for the decision | None if it only asks again. *Wrong results* if it decides alone | Locks held longer | After prepare, a timer may only trigger a question |
| Lock lifetime of a client-driven commit | Live transactions are aborted | A dead client blocks others | Heartbeat, and one atomic arbiter |
| Clock error bound | Order violations | Longer waits or more restarts | Measure it; stop when exceeded |

The "Safe design" column is a **Rule of thumb**, drawn from the designs described above and not from one source. Test each row by setting the timer far too short and far too long in a test group and checking that only speed changes, never the result.

CometBFT v1.0.1, a fork of Tendermint Core that runs the same algorithm, shows the first row in numbers. It waits 3 s for a proposal and adds 0.5 s for each further round. TiKV's Go client gives small transactions a lock lifetime of 3 s and refreshes locks of long ones, with a managed lifetime of 20 s renewed every 10 s.

### Retries and identifiers

Everything about idempotency in [[47 - State Replication, Consensus and Storage Protocols]] applies. Transactions add four rules:

- **One identifier for the whole transaction, created by the initiator**, and present in every message. Gray and Lamport's descriptor also lists the coordinator processes, so that a recovering participant knows whom to ask.
- **An unknown commit result is a normal outcome.** If the connection fails after the commit request, the client must *ask about that identifier*. Running the transaction again under a new one may apply it twice.
- **Votes and decisions are final and repeatable.** The same question gets the same answer, for as long as anyone may ask. State when a record may be deleted.
- **In Byzantine settings, sign the context.** A vote must cover protocol name or chain, height, view, phase and value. Otherwise a valid vote can be replayed in another place. "Worked examples" decodes one.

A Byzantine voter must also never sign two values for one position, even after a crash. CometBFT stores the height, round and step of its last signature, refuses to go backwards, and returns the *old* signature if asked for the same vote again. This is the general rule "store before you speak", with a stronger reason: a second vote is evidence of fraud. See [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

## Worked examples

> [!info] How these were made
> All examples are illustrative. The arithmetic and the bytes come from a short offline Python script that uses the formulas and field layouts of the papers and of CometBFT v1.0.1. Hashes, times, delays and rates are chosen for the example. Nothing was sent or captured.

### 1. Messages for one decision, by group size

PBFT: the primary sends n - 1 proposals, n - 1 backups each send n - 1 prepares, and n replicas each send n - 1 commits. The sum is (n - 1)(1 + n - 1 + n) = 2n(n - 1). HotStuff: eight one-way steps between the leader and n - 1 replicas (new-view, then proposal, vote, pre-commit, vote, commit, vote, decide), so 8(n - 1).

| n | f | PBFT messages | HotStuff messages |
|---|---|---|---|
| 4 | 1 | 24 | 24 |
| 7 | 2 | 84 | 48 |
| 10 | 3 | 180 | 72 |
| 31 | 10 | 1,860 | 240 |
| 100 | 33 | 19,800 | 792 |

For four members the counts are equal, and PBFT needs 3 delays where HotStuff needs 7. A linear protocol is not better at every size. On a wide-area path with 40 ms per direction, 3 delays are 120 ms and 7 are 280 ms.

### 2. The size of a PBFT view change

Assume that every message is signed with a 64-byte signature, and that 200 requests have prepared since the last stable checkpoint. Count signatures only.

- One `VIEW-CHANGE`: 1 own + (2f + 1) checkpoint proofs + 200 x (1 pre-prepare + 2f prepares).
- One `NEW-VIEW` contains 2f + 1 of these.

| n | f | Signatures per VIEW-CHANGE | Signatures in NEW-VIEW | Bytes of signatures | Sent to |
|---|---|---|---|---|---|
| 4 | 1 | 1 + 3 + 600 = 604 | 1,812 | 116 kB | 3 replicas |
| 100 | 33 | 1 + 67 + 13,400 = 13,468 | 902,356 | 57.8 MB | 99 replicas |

With 100 members the new primary would have to send 57.8 MB to each of 99 peers, about 5.7 GB in total, at the moment when the group is stalled. In HotStuff the new leader attaches one certificate. As a list of 67 signatures it is 67 x 64 = 4,288 bytes plus a 13-byte bitmap of signers. As one combined signature it is a constant size: 48 or 96 bytes in the CFRG draft for BLS signatures (draft-irtf-cfrg-bls-signature-07, a draft and not a standard), depending on the variant.

### 3. The bytes that a validator signs

CometBFT signs a "canonical" Protocol Buffers form of each vote. This is a precommit for height 100, round 1, on a chain named `example-1`:

```text
77                          length of what follows = 119
08 02                       type = 2 (precommit)
11 64 00 00 00 00 00 00 00  height = 100, fixed 8 bytes, little-endian
19 01 00 00 00 00 00 00 00  round = 1, fixed 8 bytes
22 48                       block id, 72 bytes:
   0a 20 49 6a .. 6d ee        32-byte block hash
   12 24 08 01 12 20 d8 .. ea  1 part, 32-byte hash of the part set
2a 0c                       timestamp, 12 bytes:
   08 80 fd b1 ca 06           seconds
   10 80 ca b5 ee 01           nanoseconds = 500,000,000
32 09 65 78 61 6d 70 6c 65 2d 31   chain id "example-1"
```

The sum is 2 + 9 + 9 + 74 + 14 + 11 = 119 bytes, plus 1 for the length. Each field stops one attack or error:

| Field | Without it |
|---|---|
| Type | A first-round vote (prevote) could be presented as a precommit |
| Height, round | An old vote could be used again for a new decision |
| Block hash | The vote would not say what it is for |
| Chain id | A vote from a test network with the same keys would count in production |

Height and round use fixed-size integers, although varints would be shorter. The source comment gives the reason: canonicalisation needs a fixed encoding. Every verifier must rebuild exactly the same bytes ([[38 - Serialization and Wire Formats]]).

### 4. A conflict in EPaxos

There are five replicas R1 to R5 and f = 2, so the fast quorum is 3: the leader and two others. R1 receives command A (`x = 1`) and R5 receives command B (`x = 2`) at the same time. Both ask R3.

| Step | R3 knows | Answer |
|---|---|---|
| 1. B arrives at R3 from R5 | nothing about x | deps {}, seq 1 |
| 2. A arrives at R3 from R1 | B | deps {B}, seq 2 |
| 3. A arrives at R2 | nothing | deps {}, seq 1 |
| 4. B arrives at R4 | nothing | deps {}, seq 1 |

- R5 hears {} from R3 and R4. The answers agree with its proposal, so B commits in **one** round trip.
- R1 hears {} from R2 and {B} from R3. They differ. R1 takes the union {B}, seq 2, and runs the accept round. A commits in **two** round trips.
- Every replica executes B, then A. The final value is 1 everywhere.

If the two commands also meet at another replica in the opposite order, each gets the other as a dependency. This is a cycle. Replicas then sort inside the cycle by `seq`, and need a fixed rule for ties, for example the replica number (EPaxos Revisited, section 2). Cycles are legal. They are the reason for execution being a graph algorithm.

With an 80 ms round trip to the fast quorum, and a share p of commands in conflict, the mean *commit* time is 80 x (1 + p) ms: 80 ms at p = 0, 88 ms at 10%, and 108 ms at 35%. The mean looks harmless. The conflicting commands themselves take 160 ms plus the wait for their dependencies to execute, which shows only in the tail.

### 5. A hybrid logical clock with a fast node

Node A's clock is 10 ms ahead. Values are in milliseconds.

| Event | Own clock | Message | Result (l, c) | Rule |
|---|---|---|---|---|
| A sends m1 | 110 | | (110, 0) | Own clock wins |
| B receives m1 | 101 | (110, 0) | (110, 1) | Message wins: 0 + 1 |
| B sends m2 | 102 | | (110, 2) | l unchanged: c + 1 |
| C receives m2 | 100 | (110, 2) | (110, 3) | Message wins: 2 + 1 |
| C, local event | 105 | | (110, 4) | l unchanged |
| C, local event | 111 | | (111, 0) | Own clock has caught up, c returns to 0 |

The order of cause and effect is kept although C's clock (100) is behind A's (110). Now take a node D that has heard from nobody. A client reads A's result, telephones D's user, and D writes at its clock time 103. It gets (103, 0), which is *smaller* than (110, 0), although it happened later. The information travelled outside the protocol. There are three cures: wait (Spanner), let readers treat nearby timestamps as uncertain (CockroachDB), or have the client carry A's timestamp to D.

### 6. Commit wait

Take ε = 4 ms. At true time 100.000 s, the coordinator's clock reads 2 ms fast, so `TT.now()` = [99.998, 100.006].

1. It chooses s = 100.006 (the `latest` value).
2. It waits until `earliest` > 100.006, so its clock must pass 100.010. The clock is 2 ms fast, so true time is then 100.008.
3. The wait was 8 ms = 2ε. At its end s is 2 ms in the past, and it would be in the past for any correct clock.

What this means for throughput and latency:

| ε | Wait 2ε | Most commits per second on one locked row, if only the wait counted | With a 10 ms replication round in parallel |
|---|---|---|---|
| 7 ms | 14 ms | 71 | The wait dominates |
| 4 ms | 8 ms | 125 | Hidden |
| 0.05 ms | 0.1 ms | 10,000 | Hidden |

Where does ε come from? With a poll every 30 s and an assumed drift of 200 µs/s, the bound grows by 30 x 0.0002 = 6 ms between polls. Add about 1 ms of delay to the time master, and you get the paper's 1 to 7 ms. **Polling every 3 s would give 0.6 ms of growth.** The error bound is a protocol parameter, not only a property of the hardware.

### 7. Two-phase commit over groups

S groups of N members each. Count messages between servers and with the client, in Spanner's order:

| Step | Messages |
|---|---|
| Client sends commit to S leaders | S |
| S - 1 participants replicate "prepared" | (S - 1) x 2(N - 1) |
| They report to the coordinator | S - 1 |
| The coordinator replicates "commit" | 2(N - 1) |
| Outcome to the client and S - 1 participants | S |
| S - 1 participants replicate the outcome | (S - 1) x 2(N - 1) |

The total is (3S - 1) + 2(N - 1)(2S - 1). For S = 2 and N = 3 this is 5 + 12 = **17**. For S = 5 and N = 3 it is 14 + 36 = **50**. A write inside one group costs 2(N - 1) = 4, plus request and reply.

Now the time. All leaders are in the client's region, and a majority needs a 60 ms round trip to another region:

| Design | Replicated rounds before the client is told | Time | Locks at participants released after |
|---|---|---|---|
| One group | 1 | 60 ms | 60 ms |
| 2PC over groups | 2 | 120 ms | 180 ms (a third round) |
| Parallel or async commit | 1 | 60 ms | Background resolution, one more round or longer |
| Calvin, synchronous mode | 1, plus up to 10 ms of batching | 60 to 70 ms plus execution | Execution time only |

A popular row that is locked for 180 ms allows about 5 or 6 transactions per second. **That is why data placement matters more than protocol tuning.** Keep what changes together in one group, and most transactions never need this section.

### 8. Four members that share one bug

Assume that each member is Byzantine with probability 1% in a year, independently. A group of four fails if two or more are faulty: 6 x 0.01² x 0.99² + 4 x 0.01³ x 0.99 + 0.01⁴ = 0.00059, or 0.06%. Now assume that there is also a 0.5% chance per year of a fault that hits all members at once, such as a bad release or a stolen administrator key. The total is about 0.56%. The shared cause is about 90% of the risk, and going to seven members does not touch it.

## Design lessons

| # | Decision | Trade-off | Evidence |
|---|---|---|---|
| 1 | Decide whether members can lie before you count copies | 3f + 1 members, signatures and extra rounds, for protection against independent liars only | Castro and Liskov, sections 2 and 3 |
| 2 | Put evidence, not claims, into messages that a successor will rely on | Larger messages | PBFT's checkpoint and prepared proofs; the quorum certificate in HotStuff |
| 3 | Make leader change use the normal path | One more phase for every decision | HotStuff's linear view change; Tendermint's single mode |
| 4 | Measure with a faulty member, not only without | Lower peak numbers | Clement and others: a fast protocol dropped to zero with one faulty client |
| 5 | Keep "joined" and "voted" as separate fields | A few bytes | Sutra 2019: one variable for both broke EPaxos |
| 6 | Specify and prove recovery before you optimise the fast path | Slower design work | Six years from EPaxos to the first published safety bug, twelve to a proven fix |
| 7 | Order only what conflicts | You need a definition of conflict, dependency state, and a graph at execution | EPaxos, section 4 |
| 8 | Use clocks for speed freely, and for safety only with a stated error bound and a stop rule | A wait or restarts; nodes that shut down | HLC and TrueTime papers; CockroachDB's 80% rule; AWS on PTP error bounds |
| 9 | Name the one atomic write that commits | Recovery must visit that place | Percolator's primary lock |
| 10 | Let no participant decide alone after it has promised | Locks stay until somebody answers | RFC 2371, section 15; Gray and Lamport, section 3 |
| 11 | Give the absence of a record a defined meaning | The commit record must be durable first and kept long enough | RFC 2371: `QUERIEDNOTFOUND` means abort |
| 12 | Leave a tombstone when you cancel | Storage, and a rule for deleting it | TiKV's rollback record |
| 13 | Move non-determinism before agreement | The input must be complete in advance | Calvin's sequencer; PBFT section 4.6 |
| 14 | Bind every signed vote to its whole context | A fixed encoding, about 120 bytes to sign | CometBFT's canonical vote |
| 15 | Avoid the problem by placement | Limits on the data model | Spanner's directories; its measurements rise with the number of participants |

**Which one do you need?** Start with one crash-tolerant group per unit of data that changes together. Add two-phase commit *over* those groups when a transaction must span them. Choose leaderless consensus only if clients are spread over continents, conflicts are rare, and you can afford the recovery logic. Choose Byzantine consensus only if separate parties run the members. This order is a **Rule of thumb**. It follows the number of extra states each step adds. Test it by writing down the recovery procedure for each choice and comparing their lengths.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Rows stay locked for hours, and no client is active | A prepared transaction whose coordinator is gone | Recover the coordinator from its log; replicate it; alert on the age of prepared transactions |
| Two shards disagree about one transaction | A participant decided alone after a timeout, or an operator forced it by hand | Never decide after prepare; ask by identifier; document manual resolution |
| A payment is made twice after a network error | The client retried an unknown commit under a new identifier | Ask for the outcome of the old identifier; keep results long enough |
| Byzantine group commits nothing, views climb | View timeout below the real delay, or it does not grow | Exponential or linear growth; check the slowest member's delay |
| Byzantine group stalls when one member restarts | The group was already at its limit f | Watch the number of live members against 2f + 1, not only against n |
| Two signed votes from one member for one position | A key was used on two machines, or state was lost in a restore | Store the last signed position durably; one signer per key |
| Good median, very bad 99th percentile in a leaderless system | Conflicting commands take the slow path and wait for dependencies | Measure execution, not commit; split hot keys; limit dependency chains |
| Replicas of a leaderless system differ after a crash | Error in recovery ballots | Use a corrected protocol; compare state digests |
| Reads miss a write that a user has just made elsewhere | HLC without wait or uncertainty handling, or offset beyond the limit | Carry the timestamp with the client; monitor offsets; stop bad nodes |
| Many restarts on recently written rows | Large uncertainty interval | Better clocks and a smaller configured maximum, after measurement |
| Write latency rises everywhere for some minutes | Time servers lost, so the error bound grows and commit wait with it | Several time sources; alert on the bound itself |
| Transactions abort at random under load | Lock lifetime shorter than the commit | Heartbeats; smaller transactions |
| Totals are wrong while a saga runs | Sagas are not isolated | Show pending states explicitly; reserve before you confirm |

## Debugging

**Step 1: find out which layer is stuck.** One stuck transaction is a commit problem. All writes to one shard stuck is a consensus problem in that group ([[47 - State Replication, Consensus and Storage Protocols]]). Slow everywhere but correct suggests clocks or the network.

**Step 2: split the latency.** A commit across groups is a sum. Record each part separately: reads, lock wait, prepare replication, coordinator replication, commit wait, reply. Compare each with the round-trip time on that path ([[46 - Measuring and Debugging Networks]]). A value near a multiple of the round-trip time is a protocol step. A value near a timer default is a loss.

**Step 3: look at these signals.** A new protocol should export them from the first version ([[54 - Implementing a Protocol]]).

| Signal | What it tells you |
|---|---|
| Current view or round, and its rate of change | A healthy leader-based group rarely changes it, except in rotating designs |
| Voters seen in the last decision | How close you are to losing the quorum |
| Fast-path share, and dependency count per command | Whether a leaderless design pays off |
| Number and age of prepared transactions | In-doubt state; age matters more than number |
| Clock error bound and offset to each peer | Distance to a safety limit |
| Transactions finished by someone other than their owner | Client crashes, or lock lifetimes that are too short |
| Restarts by reason: conflict, uncertainty, expiry | Three different problems with one symptom |

**Prepared transactions in PostgreSQL** are listed in the view `pg_prepared_xacts`. The documentation (version 19) warns that they keep their locks and hinder `VACUUM`. It advises setting `max_prepared_transactions` to zero if no external transaction manager is in place.

```text
SELECT gid, prepared, owner, database FROM pg_prepared_xacts ORDER BY prepared;
```

**Clock error on Linux with chrony.** `chronyc tracking` prints the parts, and the chronyc manual gives the bound, provided that the stratum 1 server is right:

```text
clock_error <= |system_time_offset| + root_dispersion + (0.5 * root_delay)
```

Remember the exception for directly attached PTP hardware clocks described above.

**Checking correctness, not only health.** Record operations with start and end times from several clients, inject faults, and check the history against the promised guarantee. For protocol logic, write a model first. The EPaxos ballot error was shown with a TLA+ counter-example, but its author notes that the state space was too large to find it by plain exploration. A model check that finds nothing is weak evidence for recovery code. See [[53 - Specifying, Testing and Deploying a Protocol]].

### Where standards and implementations differ

There is no standards body for these designs, so the papers stand in the second column.

| Topic | What the paper says | What the implementation does | What it means for you |
|---|---|---|---|
| EPaxos recovery | A replica answers a prepare with the ballot it last *accepted* (SOSP 2013, figure 3) | `handlePrepare` overwrites the single `ballot` field with the new ballot and returns that (GitHub repository `efficient/epaxos` at commit 791b115, `src/epaxos/epaxos.go`) | Replicas can diverge, as Sutra 2019 shows. Do not reuse this code |
| PBFT measurements | The protocol includes view changes and retransmission (section 4) | The measured library did not implement either (section 6.1 says so) | The 1999 numbers are for the fault-free path only |
| HLC with bad timestamps | Ignore messages whose time is too far ahead (section 4.1) | CockroachDB v26.2.15 has two calls: `Update` accepts any value, and `UpdateAndCheckMaxOffset` refuses values beyond the maximum offset (`pkg/util/hlc/hlc.go`) | If you write an HLC library, make the checked form the default |
| Percolator lock liveness | A token in the Chubby lock service, plus a wall time in the lock (section 2.2) | TiKV's client uses a lifetime in the lock: 3 s by default, longer for large transactions (GitHub repository `tikv/client-go` at tag v2.0.7, `txnkv/transaction/2pc.go`) | One dependency fewer; lifetimes must cover the slowest commit |
| Percolator commit point | The write that replaces the primary lock (section 2.2) | With async commit, the last successful prewrite (TiKV design page) | Recovery must check all keys, not only the primary |
| Speed after a commit | Tendermint decides as soon as the votes are there (2019 paper) | CometBFT v1.0.1 then waits `timeout_commit`, 1 s by default, to collect late votes (`config/config.go`) | Block time is set by a timer, not by the network |

## Checklist

- [ ] The fault model is written down: crash, omission or Byzantine, and how many.
- [ ] For Byzantine faults, the members differ in operator, software or both.
- [ ] Quorum sizes are derived from overlap, and even or odd group sizes were checked by hand.
- [ ] Clients of a Byzantine group wait for f + 1 equal replies or verify a certificate.
- [ ] Signed messages bind protocol, chain or group, position, phase and value.
- [ ] A successor can prove or recompute why its first proposal is safe.
- [ ] Highest ballot joined and highest ballot voted are stored separately, before answering.
- [ ] Every participant state has a defined action for "connection lost".
- [ ] The write that commits a transaction can be named in one sentence.
- [ ] The coordinator's state is replicated, or its loss is accepted in writing.
- [ ] A cancelled transaction leaves a record that stops late messages.
- [ ] Transaction identifiers are created by the initiator, and outcomes can be queried.
- [ ] If clocks affect correctness: the error bound is measured, alarmed on, and a node stops when it is exceeded.
- [ ] Latency was measured under conflict, with a faulty member, and at execution rather than at commit.

## Try it yourself

1. **Feel the in-doubt window.** On one machine, run two small databases that support prepared transactions. Goal: leave a transaction prepared in both, stop your "coordinator", and observe which other statements block and for how long.
2. **Watch a hybrid clock absorb skew.** Write the HLC rules in about 20 lines and run three processes over loopback, each with an artificial clock offset. Observe how far `l` runs ahead of the slowest clock and how large `c` becomes. Then add a side channel that carries no timestamp, and find an ordering error.
3. **Count rounds under delay.** Use network namespaces with an added delay of 40 ms per direction between three nodes of a replicated database of your choice. Compare a transaction on one shard with one on two shards. Express both in round trips.

## Sources

**Papers.** "Full text" means that the whole document was fetched; the sections named are the ones read closely.

- L. Lamport, R. Shostak, M. Pease, "The Byzantine Generals Problem", ACM TOPLAS 4(3), July 1982. Full text; abstract, introduction, and the assumptions on signed messages.
- M. Castro, B. Liskov, "Practical Byzantine Fault Tolerance", OSDI, February 1999. Full text; sections 2 to 6.
- A. Clement and others, "Making Byzantine Fault Tolerant Systems Tolerate Byzantine Faults", NSDI 2009. Full text fetched; introduction and parts of section 3.
- M. Yin and others, "HotStuff: BFT Consensus in the Lens of Blockchain", arXiv 1803.05069v6, 23 July 2019. Full text; sections 1 to 5.
- E. Buchman, J. Kwon, Z. Milosevic, "The latest gossip on BFT consensus", arXiv 1807.04938v3, 22 November 2019. Full text; sections I to III.
- Y. Mao, F. Junqueira, K. Marzullo, "Mencius: Building Efficient Replicated State Machines for WANs", OSDI 2008. Full text fetched; abstract and rules in section 4.
- I. Moraru, D. Andersen, M. Kaminsky, "There Is More Consensus in Egalitarian Parliaments", SOSP 2013. Full text; sections 3 and 4.
- P. Sutra, "On the correctness of Egalitarian Paxos", arXiv 1906.10917v2, 30 July 2019. Full text.
- S. Tollman, S. J. Park, J. Ousterhout, "EPaxos Revisited", NSDI, April 2021. Full text fetched; sections 1 and 2, parts of 3 and 5.
- F. Ryabinin, A. Gotsman, P. Sutra, "Making Democracy Work: Fixing and Simplifying Egalitarian Paxos", OPODIS 2025; extended version arXiv 2511.02743v3, 4 May 2026. Full text fetched; sections 1 and 2.
- B. Elliott Smith and others, "CEP-15: Fast General Purpose Transactions", draft whitepaper for Apache Cassandra, undated. Full text fetched; sections 1 and 2.
- S. Kulkarni and others, "Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases", University at Buffalo technical report 2014-04. Full text; sections 3, 4 and 6.
- J. Corbett and others, "Spanner: Google's Globally-Distributed Database", OSDI 2012. Full text; sections 3 to 5.
- D. Peng, F. Dabek, "Large-scale Incremental Processing Using Distributed Transactions and Notifications", OSDI 2010. Full text; section 2.
- J. Gray, L. Lamport, "Consensus on Transaction Commit", ACM TODS 31(1), March 2006; Microsoft Research version revised 5 July 2017. Full text; sections 1 to 7.
- A. Thomson and others, "Calvin: Fast Distributed Transactions for Partitioned Database Systems", SIGMOD 2012. Full text fetched; sections 1 and 2, parts of 3.
- H. Garcia-Molina, K. Salem, "Sagas", SIGMOD 1987. Full text fetched; section 1, parts of 4 and 5.

**IETF and IRTF.** RFC 2371, "Transaction Internet Protocol Version 3.0" (Proposed Standard, July 1998), sections 9, 13, 15 and 16. draft-irtf-cfrg-bls-signature-07 (Internet-Draft, July 2026; page read 2026-12-25), for signature sizes only.

**Source code.** The GitHub repository `cockroachdb/cockroach` at tag v26.2.15 (`pkg/util/hlc/hlc.go`, `pkg/util/hlc/timestamp.proto`, `pkg/base/constants.go`, `pkg/rpc/clock_offset.go`, `pkg/kv/kvclient/kvcoord/txn_interceptor_committer.go`). The GitHub repository `cometbft/cometbft` at tag v1.0.1 (`config/config.go`, `types/vote.go`, `privval/file.go`, `proto/cometbft/types/v1/canonical.proto`). The GitHub repository `tikv/client-go` at tag v2.0.7 (`txnkv/transaction/2pc.go`). The GitHub repository `efficient/epaxos` at commit 791b115 (`src/epaxos/epaxos.go`).

**Documentation pages**, all read 2026-12-25: CockroachDB "Transaction Layer" (v26.4) and "cockroach start"; TiKV "Percolator" deep dive and the "Async commit" design page; PostgreSQL 19 "PREPARE TRANSACTION"; the chronyc manual page; Amazon EC2 User Guide "Precision clock and time synchronization" and "Compare timestamps for your Linux instances"; Apache Cassandra downloads; Cloudflare blog, "A Byzantine failure in the real world" (27 November 2020, for the incident only).

## Self-check questions

1. A five-member group must survive one lying member. Which quorum size do you need, and why is 3 not enough?
2. PBFT has a prepare phase and a commit phase. What goes wrong if you drop each one?
3. HotStuff uses one more phase than PBFT. What does the group get for it?
4. Why can EPaxos commit every command in one round trip with three replicas, but not with five?
5. An HLC timestamp of T2 is smaller than that of T1, although T2 started after T1 finished. Is the clock broken?
6. In two-phase commit a participant has answered "prepared" and has heard nothing for a minute. What may it do?
7. In Percolator, a client is paused after prewrite, and another transaction cleans up its locks. The client then wakes up and commits. Why is the data still correct?
8. Why does Calvin need no vote at the end of a transaction?

> [!success]- Answers
> 1. Two quorums must share at least f + 1 = 2 members, so 2q - 5 >= 2 and q = 4. With q = 3 the overlap can be a single member, and that one may be the liar.
> 2. Without prepare, a faulty primary could give the same position to two different requests, and honest replicas would commit different ones. Without commit, a replica may execute a request that too few others know to be prepared, so a later view could put another request in its place.
> 3. A new leader needs only the highest certificate from n - f members, with no forwarded proofs, and does not have to wait for the maximum delay. The cost of a leader change becomes linear.
> 4. With three replicas the fast quorum is the leader and one other, so there is only one answer and nothing to disagree with. With five there are two answers, and they may list different dependencies.
> 5. No. An HLC orders only events linked by messages that carry timestamps. If the link was outside the system, you need commit wait, an uncertainty rule, or a timestamp carried by the client.
> 6. Ask the coordinator, or other participants, for the outcome, and keep its locks. It may not commit or abort on its own.
> 7. Commit and clean-up both need the primary lock, and each changes it in one atomic row operation. The clean-up erased it first, so the client's commit finds no lock and fails.
> 8. All replicas agree on the input and its order before execution, and execution is deterministic. Node failure is handled by replay or another replica, so there is no participant that could refuse for an unpredictable reason.

**Next:** [[49 - Durable State - Write-Ahead Logs and Crash Recovery]]
