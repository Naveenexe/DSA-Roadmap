## What and why

In our previous lesson on Distributed Transactions and Saga, we saw how Saga orchestrators, Kafka partition leaders, Redis Cluster primaries, and MySQL primary databases coordinate work. Notice one assumption hiding inside almost every one of them: **someone is in charge as the single leader.**

Now suppose you run a 5-node cluster of metadata servers (or storage controllers), and Node 1 is the leader. Suddenly, a network switch freezes for 15 seconds and Node 1 disappears from the view of Nodes 2, 3, 4, and 5.

What breaks if we have no strict rule for choosing a new leader? Two terrible bugs happen right away:
1. Two isolated groups elect **two separate leaders** at the same time (**split brain**), and both overwrite the same data with conflicting updates.
2. When old Node 1 wakes up from a garbage-collection pause, it still believes it is the leader and issues stale writes that corrupt fresh data.

**Consensus algorithms** (such as **Raft** and **Paxos**) solve this by making distributed nodes agree cleanly on **one leader** and **one ordered log of values**, even while machines crash or network links break. What new problem does consensus create? Every decision needs network round trips with a majority, so consensus is slower than local memory and stalls completely if fewer than half the nodes stay reachable.

## Why naive leader election creates split brain

Think of five board members trying to pick one chairperson during a faulty conference call. If Alice and Bob cannot hear Carol, Dave, and Eve, imagine what goes wrong without a majority rule:

- Naive rule: *"Whoever stops hearing the leader becomes leader!"*
- Result: Alice cannot hear anyone, so Alice declares herself Leader. Carol cannot hear Alice, so Carol declares herself Leader too. Now two chairpersons sign opposing checks (**split brain**).

How do we guarantee mathematically that two separate leaders **cannot** be elected at once? By requiring a **majority quorum**: strictly more than half of all nodes (`floor(N / 2) + 1`).

Two groups of size greater than `N / 2` can **never** be disjoint—they must overlap by at least one voter, and each voter casts only **one vote per election round (term)**. Let's check small cluster sizes:

| Cluster Size (`N`) | Majority Needed (`floor(N/2) + 1`) | Failures Tolerated | Why |
| :---: | :---: | :---: | :--- |
| 1 node | 1 | 0 | Single point of failure |
| 2 nodes | 2 | 0 | Losing 1 leaves 1 node (`1 < 2`, cluster halts!) |
| 3 nodes | 2 | **1** | 2 survivors still elect a leader |
| 4 nodes | 3 | **1** | Losing 2 leaves 2 (`2 < 3`, halts! Same tolerance as 3 nodes!) |
| 5 nodes | 3 | **2** | 3 survivors form a majority against 2 failed nodes |

Look closely at row `4 nodes`! Adding a 4th node to a 3-node cluster makes the cluster **less resilient** to tie splits without gaining failure tolerance: both 3 and 4 nodes survive at most **1 failure**, which is why consensus clusters almost always run an **odd number** of nodes (`3`, `5`, or `7`).

## How Raft elects leaders and replicates logs step by step

**Raft** was created to make consensus easier to understand and implement than Paxos while offering the same safety guarantees. Every node in Raft sits in one of three states: **Follower**, **Candidate**, or **Leader**. Time moves forward in numbered election epochs called **terms** (Term 1, Term 2, Term 3...).

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: Election timeout (leader silent)
    Candidate --> Leader: Wins majority votes
    Candidate --> Follower: Sees valid leader or higher term
    Leader --> Follower: Discovers higher term
```

Let's trace an election with 5 nodes (`N = 5`, majority = `3`) step by step:

1. **Healthy steady state:** Node 1 is Leader in Term `4`, sending tiny heartbeats every `50 ms` to Followers 2, 3, 4, and 5.
2. **Leader fails:** Node 1 crashes. Each Follower starts a **randomized election timer** (for example, `150 ms` to `300 ms`) so everyone does not start campaigning at the exact same millisecond.
3. **Campaigning:** Node 3's timer hits `170 ms` first. Node 3 increments the term to Term `5`, turns into a **Candidate**, votes for itself (`1 vote`), and sends `RequestVote(term=5)` to all peers.
4. **Winning majority:** Nodes 2 and 4 have not voted in Term `5` yet (and Node 3's log is at least as up to date as theirs), so they reply `Yes`. With `3` out of `5` votes, Node 3 becomes **Leader for Term 5** and begins sending heartbeats immediately so other nodes cancel elections.

Once elected, how does Leader Node 3 safely replicate a state change (for example, `set config.rate = 500`)?

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Leader (Term 5)
    participant F1 as Follower 1
    participant F2 as Follower 2
    C->>L: 1. Propose (set rate = 500)
    L->>L: 2. Append uncommitted entry
    L->>F1: 3. AppendEntries RPC
    L->>F2: 3. AppendEntries RPC
    F1-->>L: 4. Ack (written to disk)
    Note over L: 5. Majority reached (Leader + F1 = 2/3) -> COMMIT!
    L-->>C: 6. Success (Committed)
    L->>F2: 7. Heartbeat shares commitIndex
```

Notice that Node 3 only confirms `Success` to the client after a **majority** (`Leader + F1 = 2 of 3`, or `3 of 5`) writes the log entry to durable storage. Even if Node 3 crashes one millisecond after replying `Success`, any future leader elected by a majority is guaranteed to have that committed entry because it must gain votes from at least one node in the winning majority!

## Fencing tokens: stopping zombie leaders

Elected leaders can still cause subtle bugs without extra protection! Walk through this dangerous timeline:

1. **Server 1** acquires a distributed lock / leader lease with Lease ID (`fencing token`) = `33`.
2. Right before Server 1 writes a file to Shared Storage, **Server 1's JVM hits a 12-second stop-the-world Garbage Collection (GC) pause** (no network error—its CPU literally froze!).
3. After `5 seconds`, the lease expires. The consensus cluster elects **Server 2** as the new Leader with fencing token = `34`.
4. **Server 2** writes `"invoice = PAID"` with token `34` to Shared Storage.
5. At second 12, **Server 1 wakes up from GC**, still thinking its lock is valid, and sends a stale overwrite `"invoice = PENDING"` to Shared Storage!

```mermaid
sequenceDiagram
    participant C as Lock Service (Raft)
    participant S1 as Old Leader (GC pause)
    participant S2 as New Leader
    participant DB as Storage Server
    C-->>S1: Lease + Token 33
    Note over S1: JVM freezes in 12s GC pause!
    Note over C: Lease expires
    C-->>S2: Lease + Token 34
    S2->>DB: Write (token = 34) -> OK
    Note over S1: Wakes up unaware of timeout!
    S1->>DB: Stale Write (token = 33)
    DB-->>S1: REJECT! (33 < last seen 34)
```

How do we prevent zombie Leader 1 from overwriting Leader 2? **Fencing tokens.** Every time consensus grants leadership or a lock, it issues a strictly increasing number (`33`, `34`, `35`). The database or storage server records the highest token seen (`34`) and rejects any write carrying a smaller token (`33 < 34`).

## Spring Boot connection

In everyday Spring Boot projects, **you never write Raft or Paxos yourself.** Writing bug-free consensus takes years of formal verification. Instead, you connect to consensus-backed tools (Kubernetes `etcd`, Kafka KRaft, ZooKeeper, Consul) or use a small coordination library for specific application locks.

The most common Java need is ensuring a `@Scheduled` cron job runs on **only 1 of your 10 Spring Boot pods**. **ShedLock** solves this cleanly using your existing MySQL/PostgreSQL/Redis without running Raft inside Spring:

```xml
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-spring</artifactId>
    <version>5.13.0</version>
</dependency>
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-provider-jdbc-template</artifactId>
    <version>5.13.0</version>
</dependency>
```

Java configuration and locked job:

```java
@Configuration
@EnableSchedulerLock(defaultLockAtMostFor = "PT5M")
public class SchedulerConfig {

    @Bean
    public LockProvider lockProvider(DataSource dataSource) {
        // Uses a tiny `shedlock` table with PRIMARY KEY(name) across all pods.
        return new JdbcTemplateLockProvider(dataSource);
    }
}
```

```java
@Component
public class DailyBillingJob {

    @Scheduled(cron = "0 0 2 * * *")
    @SchedulerLock(
        name = "dailyBillingSweep",
        lockAtLeastFor = "PT1M",
        lockAtMostFor = "PT10M"
    )
    public void runBilling() {
        // Only the single pod that wins the atomic lock row runs this job.
        processPendingInvoices();
    }
}
```

Line by line:
- `@EnableSchedulerLock(defaultLockAtMostFor = "PT5M")` turns on ShedLock interception and ensures no crashed pod holds a lock forever.
- `JdbcTemplateLockProvider` uses an atomic SQL `INSERT / UPDATE ... WHERE lock_until <= now()` on a shared `shedlock` table so all 10 pods race safely and **exactly one** wins.
- `lockAtLeastFor = "PT1M"` holds the lock for at least 1 minute so clock differences or ultra-fast execution cannot let a second pod re-run the 2:00 AM cron job seconds later.

Note: check Maven Central / Spring Boot BOM versions before upgrading `shedlock-spring` in an active Spring Boot 3.x project, as no Java build file exists in this repo to compile against. And remember: ShedLock is a **lease** for advisory cron deduplication; for strict correctness against long GC pauses, pair critical writes with database-level versioning or fencing tokens.

## Real-world example

- **Kubernetes & etcd:** Kubernetes runs your containers across dozens or hundreds of worker nodes, yet its cluster brain (**who is running where, ConfigMaps, Secrets, node leases**) sits inside **etcd**, a strongly consistent key-value store powered by **Raft**. Running 3 or 5 `etcd` nodes keeps Kubernetes scheduling safe even when a control-plane machine crashes.
- **Apache Kafka (KRaft mode):** Older Kafka clusters relied on Apache ZooKeeper (which uses ZAB, a Raft/Paxos cousin) to pick partition leaders. Modern Kafka replaces ZooKeeper with **KRaft**, running Raft directly inside dedicated Kafka controller nodes so metadata consensus stays built in.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Guarantees a single leader and consistent log despite machine crashes or network splits; prevents split-brain metadata corruption |
| Disadvantages | Every committed write waits on a majority round trip over the network; zero progress if quorum is lost; scales poorly for high-throughput bulk writes |
| Alternatives | Primary-backup with manual failover (fine for non-critical workloads, dangerous if two admins promote two primaries); gossip protocols (eventual, great for large membership lists, not strong locking) |
| When to choose | Use consensus strictly for **small, high-stakes control state**: leader election, cluster membership, distributed locks, configuration registries, shard maps—never for raw user feeds or 100k writes/sec tables |

## Confusion trap

### Mistake 1: "Adding a 4th node to a 3-node cluster increases fault tolerance"
**Wrong idea:** "3 nodes handle 1 crash, so 4 nodes handle 2 crashes."
**Correct idea:** A 3-node quorum is `2` (survives `1` crash). A 4-node quorum is `3` (`4/2 + 1 = 3`), which **still survives only 1 crash** because losing 2 leaves 2 nodes (`2 < 3`) and stalls elections! Move from `3` directly to `5` (quorum `3`, survives `2` crashes).

### Mistake 2: "A time-based lease alone guarantees only one writer at a time"
**Wrong idea:** "Once my server acquires a 10-second Redis/DB lease, nobody else can possibly overwrite the same record."
**Correct idea:** A long JVM GC pause or network delay can hold a request in flight *after* its 10-second lease expired and another leader already took over. Without **fencing tokens** verified by storage, the stale zombie writer can still corrupt data.

### Mistake 3: "Use Raft for all application databases"
**Wrong idea:** "Consensus is safest, so I will replicate every clickstream and analytics table via Raft across 3 regions."
**Correct idea:** Waiting for cross-region majority quorums on every write adds `50–150 ms` latency and caps throughput. Reserve consensus for metadata, locks, financial coordination, and cluster topology—not bulk application traffic.

## Interview tip

If asked: **"How do distributed systems prevent two nodes from thinking they are the leader at the same time?"**

Give a concise, crisp explanation covering all three pillars:
> First, use a consensus algorithm like **Raft** with an odd-sized cluster (`3` or `5` nodes), where a candidate must win a strict **majority quorum** (`floor(N/2) + 1`) in an increasing **term** number; two disjoint majorities cannot exist simultaneously. Second, require a majority ack before committing any state change. Third, attach strictly increasing **fencing tokens** to leader writes so that if a slow or GC-paused old leader wakes up like a zombie, the storage layer rejects its lower token. Keep consensus strictly for small critical control state like shard maps, locks, and cluster metadata.

Follow-up question to expect:
- *"Why 5 nodes instead of 4?"* Explain quorum math (`3 of 5` survives 2 failures; `3 of 4` survives only 1).

## Key takeaways

1. Consensus algorithms (**Raft**, **Paxos**) allow distributed nodes to agree safely on **one leader** and **one ordered log** despite crashes and partitions.
2. Requiring a **majority quorum** (`floor(N / 2) + 1`) guarantees two competing leaders can never both hold a majority in the same term.
3. Always use **odd cluster sizes** (`3`, `5`, `7`): moving from `3` to `4` nodes adds zero extra fault tolerance while raising quorum size to `3`.
4. In **Raft**, nodes rotate between `Follower`, `Candidate`, and `Leader`, advancing **terms** and using randomized election timeouts (`150–300 ms`) to prevent ties.
5. Writes in Raft become committed only after a **majority** persists the log entry to disk.
6. **Fencing tokens** (monotonically increasing lease/term numbers checked by storage) block zombie leaders returning from GC pauses or slow networks.
7. Tools like **etcd** (Kubernetes) and **Kafka KRaft** embed Raft internally; Spring Boot apps use libraries like **ShedLock** for scheduled job locks instead of implementing consensus by hand.
8. Reserve consensus for small critical metadata and locks—not high-volume bulk application rows.

## Quick check

### How many node failures can a 5-node consensus cluster tolerate?
Two failures. Majority quorum is `3` (`floor(5/2) + 1 = 3`), so the cluster keeps running as long as at least `3` of the `5` nodes stay reachable.

### Why do consensus algorithms require a strict majority?
Because any two sets larger than half of the cluster (`> N/2`) must overlap by at least one shared voter, making it impossible for two separate groups to elect two leaders in the same term.

### Why choose 5 nodes instead of 4?
With 4 nodes, majority is `3`, so losing 2 nodes leaves only 2—meaning a 4-node cluster still tolerates only **1 failure**, the exact same tolerance as 3 nodes.

### What problem do fencing tokens solve?
They prevent a "zombie" old leader (for example, one returning late from a long JVM garbage-collection pause after its lease expired) from overwriting newer updates written by the new leader, because storage rejects any lower token.

### When does a Raft Follower start an election?
When its randomized election timer expires without receiving a heartbeat from the current Leader; it increments the term, becomes a Candidate, votes for itself, and requests votes from peers.

### Should you use consensus for every table in your application?
No. Majority network round trips add latency and limit write throughput; use consensus for small critical state such as leader election, shard maps, configuration registries, and distributed locks.

## Next

Next: **Unique ID Generation** — consensus handles small control state safely, yet our Spring Boot servers and database shards create tens of thousands of orders, users, and messages every second. Why does `AUTO_INCREMENT` break across shards, and how do **UUID v7**, **Snowflake**, and **range allocation** generate unique, fast-indexing IDs without a central lock?
