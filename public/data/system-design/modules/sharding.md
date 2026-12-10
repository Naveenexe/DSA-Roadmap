## What and why

Look at our architecture after Module 9 (**Database Replication**):

Browser -> CDN -> Active/Standby Load Balancer -> Stateless Spring Boot Servers -> Redis Cache -> 1 Primary MySQL + Read Replicas.

Replication solved our read bottleneck and removed the single-DB failure point. Yet look closely at two walls that still stop a fast-growing app:

1. **Write capacity ceiling:** Every `INSERT`, `UPDATE`, and `DELETE` still goes to **one single Primary MySQL server**. If our Primary handles `1,500 writes/sec` and traffic jumps to **`6,000 writes/sec`** (millions of chats, orders, or GPS pings), Replication cannot help—adding more replicas actually loads Primary slightly *more*.
2. **Storage & index size ceiling:** Each node still stores **100% of the entire database**. When a table reaches **10 TB** (`10 billion` rows), even a big B+Tree index grows larger than RAM, forcing slow disk reads on every query and multi-hour backups.

Remember our filing cabinet analogy? When 50 clerks write into one `A–Z` cabinet, they collide in line. Adding 3 photocopiers (Replicas) helps people *read* files faster, but everyone still lines up at the **exact same cabinet** to insert new folders.

The solution is **Sharding (Horizontal Partitioning)**: splitting one huge database across multiple independent database servers (**Shards**), where **each shard holds a different subset of the rows**.

## Replication vs Sharding (and how they work together)

Developers constantly mix up Replication and Sharding:
- **Replication:** Every node holds **the same 100% copy** of the data. Scales **reads** and improves **availability**.
- **Sharding:** Each node holds **different disjoint rows** (for example, `33%` of users on Shard 1, `33%` on Shard 2, `33%` on Shard 3). Scales **writes** and **storage**!

In real production clusters, large systems combine **both**: each Shard has its own **Primary** (taking writes for those users) plus **Replicas** (for failover and extra reads)!

```mermaid
flowchart TD
    APP["Spring Boot App / Shard Router"] -->|"hash(userId)"| R{"Which Shard?"}
    R -->|"Users A (1/3)"| S1[("Shard 1 Primary + Replicas")]
    R -->|"Users B (1/3)"| S2[("Shard 2 Primary + Replicas")]
    R -->|"Users C (1/3)"| S3[("Shard 3 Primary + Replicas")]
```

Walk through small numbers: suppose 1 MySQL Primary handles `1,500 writes/sec` and holds `1 TB` comfortably. With **4 Shards**, total write capacity scales to roughly `4 * 1,500 = 6,000 writes/sec`, and `4 TB` of data becomes `1 TB` per shard—fitting smoothly inside memory!

## Sharding strategies: Range vs Hash vs Directory

How does the router know whether `user_id = 42` belongs on Shard 1, Shard 2, or Shard 3? That depends on your **Shard Key** (the column used to split rows) and your partitioning strategy:

### 1. Range-Based Sharding
Split rows by continuous ranges of the shard key—for instance: `user_id 1..1,000,000 -> Shard 1`, `1,000,001..2,000,000 -> Shard 2`, `2,000,001..3,000,000 -> Shard 3`.
- **Example:** Queries like `WHERE user_id BETWEEN 500 AND 800` hit only Shard 1 cleanly.
- **Advantage:** Simple to understand and supports contiguous range scans easily.
- **Disadvantage:** **Hot Shards!** If most active users joined recently (IDs `2,500,000+`), 90% of daily traffic slams **Shard 3** while Shard 1 (old inactive accounts) sits idle!

### 2. Hash-Based Sharding
Compute a hash function on the shard key and pick the shard: `shard_index = hash(user_id) % 3`.
- **Example:** `user_id = 1001` hashes onto Shard 2; `1002` hashes onto Shard 0; `1003` hashes onto Shard 1. Even brand-new signups spread evenly across all 3 shards!
- **Advantage:** Prevents sequential signup hot shards and keeps write load balanced across hardware.
- **Disadvantage:** Breaks multi-user range queries (scanning IDs `1000..1100` hits every shard), and **changing `N` (from `3` shards to `4` shards) remaps most keys**—forcing huge data migrations (which we fix in Module 11: Consistent Hashing!).

### 3. Directory (Lookup Table) Sharding
Maintain a separate fast lookup service/table mapping each `tenant_id` (or `user_id`) explicitly to a `shard_id` (cached in Redis!).
- **Advantage:** Ultra flexible—you can move one giant enterprise customer onto its own dedicated VIP shard without touching anyone else's hash math.
- **Disadvantage:** Extra network lookup on every query (must cache aggressively), and the directory itself becomes a critical dependency that cannot go down.

```mermaid
flowchart TD
    S["Sharding Strategy Choice"] -->|"Sequential IDs / Dates"| RNG["Range: Easy scans, risks Hot Shard"]
    S -->|"Even Write Spread"| HSH["Hash: Balanced load, hard range scans"]
    S -->|"Enterprise VIP Tenants"| DIR["Directory: Flexible moves, lookup dependency"]
```

## Choosing a shard key and handling hot shards

Picking the wrong **Shard Key** ruins a sharded architecture. A good shard key has two traits:
1. **High cardinality & even spread:** Many distinct values so load distributes across shards (e.g., `user_id` or `tenant_id`, NOT `country = India` where 80% of users land on one shard!).
2. **Present in almost every query:** If 95% of endpoints filter by `user_id` (`GET /users/{id}/orders`), sharding both `users` and `orders` by **`user_id`** keeps all of one user's data on **the exact same shard**—avoiding cross-shard queries!

### The Hot Shard (Celebrity) problem
What if you shard `posts` by `author_id`, and a celebrity with 80 million followers posts a photo? Millions of likes and reads pound **that single shard** holding `author_id = celebrity`! Even Hash Sharding puts all keys for one `author_id` on one shard.

To mitigate extreme hot shards: cache the celebrity's post heavily in Redis/CDN, or append a small random suffix to split viral write counters across shards (`celebrity_post_0..9` -> sum reads later).

## What breaks once you shard a database

Sharding unlocks massive write scale—**and breaks four things you took for granted on one MySQL server**:

1. **Cross-shard `JOIN`s break:** You cannot run one fast SQL `JOIN` across `Shard 1` and `Shard 3` on different physical servers. You either co-locate related tables by the same shard key (`user_id`), duplicate small lookup fields, or fetch separately and merge in Spring Boot.
2. **Scatter-gather queries slow everything down:** If `orders` is sharded by `user_id`, what happens when Customer Support runs `SELECT * FROM orders WHERE order_date = '2026-12-10'` (missing `user_id`)? The router must query **ALL 10 shards** in parallel and merge 10 partial lists!
3. **Cross-shard ACID transactions fail or crawl:** Deducting money on `Shard 1` and crediting a merchant on `Shard 3` cannot use a normal single-DB `@Transactional`. Multi-node distributed locks (Two-Phase Commit) are slow and brittle, leading systems toward **Saga patterns** (covered in Stage 2).
4. **Auto-increment primary keys collide:** If both `Shard 1` and `Shard 2` use MySQL `AUTO_INCREMENT`, both generate `order_id = 500`! You need a globally unique ID scheme (UUIDs, Snowflake IDs, or shard-embedded IDs—covered in Stage 2).

```mermaid
flowchart TD
    Q1["Query WITH Shard Key (user_id=42)"] -->|"Direct Route (Fast)"| ONE[("Hits ONLY Shard 2")]
    Q2["Query WITHOUT Shard Key (date=today)"] -->|"Scatter-Gather (Slow)"| ALL1[("Shard 1")]
    Q2 --> ALL2[("Shard 2")]
    Q2 --> ALL3[("Shard 3")]
```

## Spring Boot connection

Spring Data JPA expects **one** logical `DataSource` (or read/write pair), so sharding requires an external routing proxy or a routing library:

1. **External Sharding Proxy (e.g. Vitess for MySQL, Citus for PostgreSQL):** Your Spring Boot app keeps using standard `spring-boot-starter-data-jpa` and connects to the proxy just like a single MySQL host; the proxy parses SQL and routes to the right shard automatically.
2. **Application-side Routing (e.g. Apache ShardingSphere-JDBC or custom `AbstractRoutingDataSource`):** Your Java app hashes the shard key in code and picks the matching shard pool:

```java
public class ShardContext {
    private static final ThreadLocal<String> CURRENT_SHARD = new ThreadLocal<>();
    public static void setShard(String shard) { CURRENT_SHARD.set(shard); }
    public static String getShard() { return CURRENT_SHARD.get(); }
    public static void clear() { CURRENT_SHARD.remove(); }
}

// Inside service or filter before DB call:
String shardKey = "shard_" + (Math.abs(userId.hashCode()) % totalShards);
ShardContext.setShard(shardKey);
try {
    return orderRepository.findByUserId(userId);
} finally {
    ShardContext.clear(); // Always clear ThreadLocal on Tomcat worker threads!
}
```

Line-by-line notes:
- `ThreadLocal<String>`: Holds the chosen shard name for the active HTTP request thread so `AbstractRoutingDataSource.determineCurrentLookupKey()` routes HikariCP to `shard_0`, `shard_1`, or `shard_2`.
- `finally { ShardContext.clear(); }`: **Mandatory!** Embedded Tomcat reuses worker threads across users—forgetting `.clear()` leaks User A's shard onto User B's next request!
- Never rely on `@GeneratedValue(strategy = GenerationType.IDENTITY)` across sharded tables—generate IDs in the application (Snowflake / UUIDv7) before calling `save()`.

## Real-world example

**Instagram engineering** has publicly described sharding PostgreSQL across thousands of logical shards mapped onto physical database servers. To avoid scatter-gather lookups when opening a single photo URL, Instagram embedded the **logical shard ID bits directly inside each generated 64-bit photo ID**—so any app server reading the photo ID immediately computes which shard holds that photo with zero extra directory lookup!

## Trade-offs

- **Advantages:** Scales **writes** (`INSERT`/`UPDATE`/`DELETE`) and **total storage** near-linearly across many commodity DB servers; keeps hot working sets small enough to fit inside each shard's buffer pool RAM; isolates failure blast radius (if Shard 2 goes down, 2/3 of users still work!).
- **Disadvantages:** Huge jump in operational complexity; breaks cross-shard SQL `JOIN`s and normal ACID `@Transactional`; requires distributed unique IDs; scatter-gather queries are slow; resharding live clusters (`4 -> 8` shards) is stressful and risky.
- **Alternative:** Before sharding, exhaust **indexing, query tuning, archiving old rows, Redis caching, Read Replicas, and Vertical Scaling** on one well-tuned Primary—modern single PostgreSQL/MySQL instances easily handle tens of terabytes and thousands of writes/sec!
- **When to choose:** Shard **only** when a single Primary genuinely hits write saturation, storage/backup limits, or maintenance downtime even after caching, indexing, and vertical upgrades.

## Confusion trap

### Mistake 1: "We just passed 1 million rows in MySQL—time to shard!"
- **Wrong idea:** Sharding is needed as soon as tables hit millions of rows.
- **Correct idea:** 1 million rows with proper indexes is tiny (`< 1 GB`) and runs in `< 1 ms` on a single server. Sharding is one of the **last** scaling steps, after indexing, caching, replicas, and vertical scaling.

### Mistake 2: "Sharding and Replication are two names for having multiple databases."
- **Wrong idea:** Adding shards and adding replicas solve the same problem.
- **Correct idea:** **Replication** copies the *same* data across nodes to scale **reads** and add failover. **Sharding** splits *different* subsets of rows across nodes to scale **writes** and **storage**.

### Mistake 3: "After sharding, Spring Boot `@Transactional` still protects updates across two users."
- **Wrong idea:** Hibernate transactions automatically work across Shard 1 and Shard 3.
- **Correct idea:** A local JDBC transaction only runs on **one** database connection/shard. Updating User A on Shard 1 and User B on Shard 3 requires application-level compensation (Sagas) or expensive distributed coordinators.

## Interview tip

**Interviewer question:** *"Our single Primary MySQL server is maxed out on writes at 8,000 inserts/sec and data reached 12 TB. What do you do?"*

**Strong answer:**
*"First confirm we already pruned/archived cold history and tuned indexes. Since writes and storage exceed one primary, introduce **Hash Sharding** across N database shards (each paired with replicas)."*

Immediately address the 3 follow-up checkpoints interviewers look for:
1. **Shard key choice:** State the exact column (e.g., `user_id` or `tenant_id`) and why it keeps common queries on one shard.
2. **Hot shard mitigation:** Explain how viral celebrities/tenants are protected (cache + key salting).
3. **Broken SQL features:** Explicitly mention distributed IDs (no `AUTO_INCREMENT`), avoiding cross-shard joins, and how resharding motivates **Consistent Hashing**.

## Key takeaways

1. **Sharding** splits a single database horizontally so each **shard** stores a distinct subset of rows.
2. **Replication** scales **reads**; **Sharding** scales **writes and storage** (production clusters often use both per shard).
3. **Range sharding** supports range queries easily but suffers **hot shards** on sequential signups.
4. **Hash sharding** spreads writes evenly across shards, though changing shard count (`N`) remaps keys unless managed carefully.
5. **Directory sharding** gives flexible per-tenant placement at the cost of maintaining a highly available lookup map.
6. A strong **shard key** has high cardinality, even distribution, and appears in most queries to avoid slow **scatter-gather** fan-outs.
7. Sharding breaks **cross-shard `JOIN`s**, local **ACID transactions**, and per-table **`AUTO_INCREMENT` IDs**.
8. **Shard late:** Always optimize indexes, queries, caching, replicas, and vertical size before accepting sharding complexity.

## Quick check

### What is the fundamental difference between Database Replication and Sharding?
**Replication** keeps complete copies of the **exact same data** on multiple servers to scale reads and survive crashes. **Sharding** splits **different subsets of rows** across separate database servers to scale writes and storage capacity.

### Why can Range Sharding by `user_id` or `created_at` create a Hot Shard?
Because brand-new users and today's active writes all fall at the top end of the sequence, concentrating 90% of daily traffic onto the newest shard while older shards holding older inactive accounts sit underused.

### What makes a Shard Key a bad choice?
Low cardinality or skew (putting 80% of traffic onto one shard, like `country`), or choosing a column missing from your primary API queries—which forces slow scatter-gather scans across every shard.

### Why do MySQL `AUTO_INCREMENT` IDs break when you shard the `orders` table?
Each shard generates its own independent sequence starting at `1, 2, 3...`, so Shard 1 and Shard 2 will both produce duplicate `order_id = 100` rows, colliding when referenced globally.

### Why must a custom Spring Boot `ThreadLocal` shard context always call `.clear()` in a `finally` block?
Because Embedded Tomcat reuses worker threads across requests. Leaving `shard_2` stuck on a thread after a request finishes causes the next unrelated user on that thread to read or write to the wrong database shard!

### When should you actually introduce Database Sharding in a growing product?
Only as a **late step**—once indexes, query optimization, Redis caching, Read Replicas, archiving old data, and reasonable vertical scaling can no longer keep up with Primary write volume or storage limits.

## Next

**Module 11: Consistent Hashing** — Remember the huge pain we just saw in Hash Sharding (`hash(key) % N`) and distributed Redis caching? When adding or removing a single server changes `N` from `3` to `4`, almost every key moves at once. Let's fix that using a hash ring.
