## What and why

Look at our architecture after Module 8 (**Database Indexing**):

Browser -> CDN -> Active/Standby Load Balancer -> Stateless Spring Boot Servers -> Redis Cache + 1 Indexed MySQL Database.

We have tuned our SQL queries with proper B+Tree indexes and cached repeated lookups in Redis. Yet two critical problems still threaten our **single MySQL server** as traffic scales from 10,000 to 1,000,000 users:

1. **Read overload beyond caching:** Not every request can hit Redis (remember cache misses, personalized filters, paginated SQL queries, and fresh reads). Suppose our single MySQL instance handles **`1,000 queries/sec`**, while fresh uncached read traffic hits **`3,000 reads/sec`**. Even with B+Tree indexes, CPU climbs to 100%, queries queue, and HikariCP times out.
2. **Single point of failure (SPOF):** Everything else in our stack is redundant (standby Load Balancer, 3 Spring Boot instances, CDN edges)—except our **one** MySQL machine! If its disk dies or its cloud zone goes offline, the entire business stops.

Our naive solution is **Vertical Scaling** (upgrading to a giant 64-CPU database machine). That buys breathing room early on, **but** giant servers get astronomically expensive, hit hardware limits, and still leave **one** single point of failure.

The better solution is **Database Replication**: keeping identical copies of our MySQL database on multiple machines, separating **writes** (to the Primary) from **reads** (to Replicas).

## Primary-Replica architecture and how replication works

In **Primary-Replica replication** (also called Leader-Follower):
- **One Primary database** accepts **writes** (`INSERT`, `UPDATE`, `DELETE`).
- **Multiple Replica databases** keep copies of the Primary and serve **read** queries (`SELECT`).

```mermaid
flowchart TD
    APP["Spring Boot App"] -->|"Writes (INSERT/UPDATE/DELETE)"| P[("Primary MySQL")]
    APP -->|"Reads (SELECT)"| R1[("Read Replica 1")]
    APP -->|"Reads (SELECT)"| R2[("Read Replica 2")]
    P -.->|"Streams Binlog Changes"| R1
    P -.->|"Streams Binlog Changes"| R2
```

Notice what happens inside MySQL step by step when a user updates their name:

1. Spring Boot sends `UPDATE users SET name = 'Rahul' WHERE id = 1` to the **Primary**.
2. Primary updates row `1` locally and appends the change event to its **Binary Log (`binlog`)** (or WAL in PostgreSQL).
3. Primary ships/streams those log events over the internal network to **Replica 1** and **Replica 2**.
4. Each Replica reads the log events in order and replays the exact same `UPDATE` onto its own copy.

### Important reality check on read capacity
Be careful with naive math: having `1 Primary + 3 Replicas` (each rated at `1,000 queries/sec`) does **not** automatically give you a neat `4,000 reads/sec`!
- The **Primary** still spends CPU, disk I/O, and network bandwidth executing all **writes** and streaming `binlog` updates to every replica.
- You must keep **headroom** across replicas—if `3` replicas run at `95%` capacity and Replica 3 dies (or gets promoted), the surviving replicas would collapse under redirected traffic. Always budget safe headroom (e.g., target <= 60–70% utilization per replica).

## Synchronous vs Asynchronous replication (and Replication Lag)

Should the Primary wait for Replicas to apply every write before telling Spring Boot *"Saved!"*? That creates a core trade-off:

### 1. Asynchronous Replication (Default in MySQL/AWS RDS Read Replicas)
Primary commits the write locally and immediately returns `200 OK` to Spring Boot. Replicas pull and replay the `binlog` milliseconds later in the background.
- **Advantage:** Fast write latency (no waiting on slow networks or sluggish replicas); stays available even if a replica is temporarily unreachable.
- **Disadvantage:** Creates **Replication Lag** (replicas are briefly behind Primary), and if Primary's disk burns permanently right before shipping its latest second of `binlog`, those newest writes can be lost during failover.

### 2. Synchronous (or Semi-Synchronous) Replication
Primary writes locally **and waits** until at least one Replica confirms receiving/applying the change before returning `200 OK` to Spring Boot.
- **Advantage:** Zero data loss if Primary crashes right after commit; replicas stay strictly fresh.
- **Disadvantage:** Every `INSERT`/`UPDATE` gets slower (waiting on extra network + disk acks), and if the synchronous replica hangs, writes stall too! *(Semi-synchronous waits only for one replica to persist the log, not replay the full table, reducing latency slightly.)*

### Walking through Replication Lag (and Read-Your-Writes)
Watch how **Eventual Consistency** appears in real user sessions under asynchronous replication:

```mermaid
sequenceDiagram
    participant U as "User (Rahul)"
    participant P as "Primary DB"
    participant R as "Read Replica (500ms lag)"
    U->>P: "1. UPDATE name = 'Rahul'"
    P-->>U: "2. 200 OK Saved!"
    P--)R: "3. Binlog change in transit..."
    U->>R: "4. Refresh Profile (SELECT)"
    R-->>U: "5. Returns old name 'John'!"
    Note over P,R: "500ms later: Replica catches up -> 'Rahul'"
```

At millisecond 50, User Rahul sees his **old name `'John'`** right after hitting Save! He thinks your app lost his update and hits Save three more times.

How do engineers fix this **Read-Your-Writes** issue?
1. Route **critical post-write reads** (like fetching a user's own profile right after editing, or checking payment status right after checkout) to the **Primary** instead of a Replica (or track a brief 2-second `"recentlyWritten"` token/cookie per user).
2. Or store the updated profile directly into **Redis** (or cache write-through) for immediate self-reads while replicas catch up.

## Failover: surviving a Primary crash (and why Replicas are NOT backups!)

What happens if the **Primary** database machine crashes or loses power at 3 AM?
With Replication, **Replica 1** already holds almost all recent data. An automated health monitor (or managed RDS orchestrator) detects that Primary stopped responding, stops writes briefly, promotes **Replica 1 -> New Primary**, and reconfigures **Replica 2** and Spring Boot's write connection to point to the new Primary!

```mermaid
flowchart TD
    DEAD["Old Primary (Crashed)"] -. "Failover monitor promotes R1" .-> NEW["Replica 1 -> New Primary (Takes Writes)"]
    NEW -.->|"Streams Binlog"| R2["Replica 2 (Reads)"]
    APP["Spring Boot Write Pool"] --> NEW
```

*(Watch out: with asynchronous replication, if Old Primary had 200 ms of unshipped writes when it exploded, those last few writes can be lost or conflict if Old Primary accidentally wakes back up—known as split-brain prevention / fencing.)*

**CRITICAL RULE — Replicas are NOT Backups!**
Suppose an engineer accidentally runs `DELETE FROM orders;` without a `WHERE` clause (or drops a table, or pushes a bug that corrupts rows) on the Primary. What does Primary immediately do? **It faithfully ships `DELETE FROM orders;` in the `binlog` to every Replica**, wiping every copy in under 1 second! Always run scheduled **point-in-time backups** (snapshots + archived binlogs in S3/Object Storage) separately from live replicas.

## Spring Boot connection

**Critical mistake to avoid:** In Spring Boot, writing `@Transactional(readOnly = true)` does **NOT** magically send queries to Read Replicas! Without explicit routing configuration, Spring sends **both** reads and writes to your single default `DataSource` (Primary)!

To split reads and writes cleanly in Spring Boot 3, configure **two `DataSource` beans** (`writeDataSource` -> Primary, `readDataSource` -> Replica load balancer) wrapped inside **`AbstractRoutingDataSource`** and **`LazyConnectionDataSourceProxy`**:

```java
public class ReadWriteRoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
                ? "READ"
                : "WRITE";
    }
}
```

Line-by-line wiring explanation:
- `ReadWriteRoutingDataSource extends AbstractRoutingDataSource`: Spring asks `determineCurrentLookupKey()` right before borrowing a JDBC connection from HikariCP.
- `TransactionSynchronizationManager.isCurrentTransactionReadOnly()`: Returns `true` ONLY when inside `@Transactional(readOnly = true)`, returning `"READ"` (picking the Replica HikariCP pool); otherwise returns `"WRITE"` (picking Primary).
- **`LazyConnectionDataSourceProxy` (Required!):** Normally, Spring borrows a database connection from HikariCP *at the start* of `@Transactional` **before** JPA checks `readOnly` flags or prepares queries—wrapping your routing DataSource in `LazyConnectionDataSourceProxy` delays picking the physical pool until the first SQL statement actually runs!

*(Note: Managed proxies like Amazon RDS Proxy, ProxySQL, or MySQL Router can alternatively split reads/writes at the SQL network layer, though explicit routing in Spring Boot gives you direct control over Read-Your-Writes.)*

## Real-world example

Large content platforms and social feeds see **90% to 99% read traffic** (`GET /profile`, `GET /posts`, `GET /comments`) compared to writes (`POST /post`). Sending all public visitor reads across 3–5 Read Replicas protects the single Primary database so write transactions (`@PostMapping`) remain fast and never starve behind heavy analytics or feed queries.

## Trade-offs

- **Advantages:** Scales read throughput significantly; removes the database single point of failure via replica promotion/failover; isolates heavy reporting or search queries onto dedicated replicas so checkout writes stay unaffected.
- **Disadvantages:** **Replication lag** causes temporary stale reads; **does NOT scale writes** (every `INSERT`, `UPDATE`, `DELETE` must still run on the single Primary—plus every replica must replay those exact same writes too!); higher cloud costs; extra complexity configuring Spring Boot routing and handling failover lag.
- **Alternative:** **Caching in Redis** (Module 5) absorbs identical repeated key lookups far cheaper (`< 1 ms` RAM) than adding SQL replicas—use Redis first for hot keys, and use Read Replicas for diverse SQL queries, joins, and high availability.
- **When to choose:** Add at least **1 Replica (Multi-AZ / Standby)** early whenever downtime is unacceptable, and add **Read Replicas** once Redis + proper indexes are in place yet fresh SQL reads still saturate Primary CPU.

## Confusion trap

### Mistake 1: "Marking methods `@Transactional(readOnly = true)` sends reads to my replica automatically."
- **Wrong idea:** Spring Boot detects read replicas out of the box from `readOnly = true`.
- **Correct idea:** By default `readOnly = true` only skips dirty-checking in Hibernate and sets a JDBC hint—all SQL still hits Primary unless you wire `AbstractRoutingDataSource` + `LazyConnectionDataSourceProxy` (or an external SQL proxy).

### Mistake 2: "We have 2 Read Replicas, so we do not need database backups."
- **Wrong idea:** Replicas protect against accidental `DELETE` or bad migrations.
- **Correct idea:** Replicas copy mistakes too! Dropping a table or running a buggy update wipes every replica immediately. You still need **offline/object-storage backups with point-in-time recovery**.

### Mistake 3: "Adding 4 Replicas gives 4x write capacity too."
- **Wrong idea:** Replicas scale the whole database evenly.
- **Correct idea:** **Replication scales READS only.** Every write goes to the **one Primary**, and every replica must also spend I/O applying that write. If writes exceed Primary capacity, you need **Sharding**.

## Interview tip

**Interviewer question:** *"Our MySQL read CPU is pegged at 100% even after adding Redis and indexes. What next?"*

**Strong answer:**
*"Add **MySQL Read Replicas** with **read/write separation** (`AbstractRoutingDataSource` + `LazyConnectionDataSourceProxy` or SQL proxy)."*

Then immediately bring up three signals of real production depth:
1. **Replication lag & Read-Your-Writes:** Explain how a user editing their profile might immediately see stale data from a lagging replica unless post-write self-reads hit Primary.
2. **Replication != Backup:** Mention separate point-in-time snapshots.
3. **Write ceiling:** Remind the interviewer that if **writes** grow past what Primary handles, replication cannot help—that requires **Sharding** (Module 10).

## Key takeaways

1. **Database Replication** keeps copies of a database across machines: **one Primary** accepts writes, while **Replicas** serve reads.
2. Primary records changes in a **Binary Log (`binlog`)**, which replicas fetch and replay in order.
3. **Asynchronous replication** is fast for writes but causes **Replication Lag** (brief stale reads); **synchronous** keeps replicas fresh at the cost of slower writes.
4. Solve **Read-Your-Writes** lag bugs by reading a user's own immediate updates from **Primary** (or updating cache).
5. Replication improves availability via **failover** (promoting a replica when Primary crashes).
6. Read capacity does **not** scale cleanly 1:1 per replica because writes still consume CPU on every node and failover needs headroom.
7. **Replicas are NOT backups**—accidental `DELETE`/`DROP` commands replicate everywhere, so keep separate snapshots.
8. In Spring Boot, `@Transactional(readOnly = true)` needs **`AbstractRoutingDataSource` + `LazyConnectionDataSourceProxy`** to actually route reads to replicas.

## Quick check

### Which node accepts `INSERT`, `UPDATE`, and `DELETE` writes in Primary-Replica replication?
The **Primary** node only. Replicas are read-only copies that replay changes shipped from the Primary's `binlog`; sending writes directly to replicas would cause conflicting divergent data across nodes.

### Does setting `@Transactional(readOnly = true)` in Spring Boot automatically route queries to a Read Replica?
No. Without explicit routing—such as `AbstractRoutingDataSource` wrapped in `LazyConnectionDataSourceProxy` checking `TransactionSynchronizationManager.isCurrentTransactionReadOnly()`, or a proxy like RDS Proxy—every query still hits your Primary DataSource.

### Why are Read Replicas NOT a replacement for database backups?
Any destructive mistake on the Primary—such as running `DELETE FROM users` without a `WHERE` clause or dropping a table—gets written to the `binlog` and immediately replicated to all replicas, destroying every copy simultaneously.

### What is Replication Lag, and what user bug does it cause?
**Replication lag** is the millisecond-to-second delay between Primary committing a write and a Replica applying it. If a user updates their profile and immediately refreshes against a lagging replica, they see old data (**Read-Your-Writes** violation).

### If Primary handles 1,000 queries/sec, why don't 1 Primary + 3 Replicas always provide 4,000 read queries/sec?
Because the Primary still spends CPU/I/O executing writes and shipping `binlog` streams to replicas, every replica also spends I/O replaying those writes, and you must reserve spare capacity across replicas in case one dies during failover.

### Does adding more Read Replicas solve a write bottleneck (e.g., 10,000 `INSERT`s/sec)?
No. Every write still goes to the single Primary database, and adding more replicas actually increases binlog replication overhead on Primary. Scaling writes beyond one Primary requires **Sharding**.

## Next

**Module 10: Sharding** — Replication solved our read traffic bottleneck and single-DB failure risk, but all `INSERT`, `UPDATE`, and `DELETE` writes still hit **one** Primary MySQL machine. What happens when write traffic or total data size grows far beyond what one Primary server can hold?
