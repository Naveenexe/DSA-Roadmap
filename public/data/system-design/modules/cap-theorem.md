## What and why

So far, we have learned how to scale systems using Load Balancers, Caching and Redis Cluster, Replication, Sharding, and Message Queues. All of these work smoothly on one machine or across healthy servers that can talk to one another.

Now a harder problem appears. Suppose your application and data live across multiple servers or data centers, each with its own memory, CPU, and network card. What happens when a broken switch, fiber cut, or stalled router stops those machines from communicating with each other?

This is where the **CAP Theorem** comes in. CAP Theorem is a core law of distributed systems. It states that **during a network partition, a distributed data store cannot simultaneously guarantee both perfect consistency and full availability.**

What breaks if we ignore CAP? Teams assume distributed nodes always agree *and* always reply cleanly during network splits—leading to corrupted balances, split-brain writes, or surprise outages. Knowing CAP forces us to make that choice intentionally up front.

## What a distributed system is and why partitions hurt

A **distributed system** is a set of separate computers working together over a network to provide one shared service. Instead of one computer doing everything, multiple machines share the load—just like Netflix, Amazon, Google, and Instagram.

```mermaid
flowchart TD
    Users["Users"] --> LB["Load Balancer"]
    LB --> S1["App Server 1"]
    LB --> S2["App Server 2"]
    S1 --> DBA[("Database A (Zone 1)")]
    S2 --> DBB[("Database B (Zone 2)")]
    DBA <-->|"Replication Link"| DBB
```

Now trace step by step why two databases create a problem when the network link between them breaks:

1. Initially, both `Database A` and `Database B` store the same record: `Name = John`.
2. A user updates the name (`John -> Rahul`), and the write reaches `Database A`. Now `Database A` has `Name = Rahul`.
3. Before `Database A` sends that update across the network to `Database B`, the network cable breaks.
4. Now `Database A` holds `Rahul` while `Database B` still holds `John`, and neither node can talk to the other.
5. Next, another user connects to `Database B` and runs `Read Profile`.

```mermaid
sequenceDiagram
    participant U1 as User 1 (Write)
    participant DBA as Database A
    participant DBB as Database B
    participant U2 as User 2 (Read)
    Note over DBA,DBB: Initially Name = John on both nodes
    U1->>DBA: Update Name = Rahul
    Note over DBA,DBB: Network cable breaks (Partition!)
    DBA--xDBB: Sync blocked
    U2->>DBB: Read Name?
    Note over DBB: Answer stale "John" (AP) OR refuse with error (CP)?
```

What should `Database B` do? If it answers `John`, the user sees stale data. If it refuses the request with an error so no stale data leaks, the user cannot view their profile. That exact fork is what CAP Theorem explains.

## C, A, and P explained one by one

CAP stands for three exact properties:

- **C — Consistency:** Every read returns the **most recent write** (or an error). Every user reading from any non-failing node sees the exact same latest value (`Rahul`), as if only one copy existed.
- **A — Availability:** Every request received by a **non-failing (working) node** gets a **non-error response**, without guaranteeing that it holds the newest write. Read this carefully: returning `500` or `503 Service Unavailable` does **not** count as "available" in CAP! Refusing a request with an error sacrifices Availability (`A`) to protect Consistency (`C`).
- **P — Partition Tolerance:** The system keeps operating even when network messages between nodes are dropped or delayed. Whenever `Database A` and `Database B` cannot reach each other, that split is a **network partition**.

In real distributed systems, switches fail, cables get cut, and packets drop. Therefore, **Partition Tolerance (`P`) is not optional—it is mandatory.**

## Why you cannot pick any two: CP vs AP

People often draw a triangle (`C`, `A`, `P`) and repeat the shortcut: *"Pick any two."*

That phrase is misleading because you cannot opt out of network failures (`P`). Whenever there is **no partition** (healthy network), a system can offer both consistency and availability—though even in healthy times it balances **latency vs consistency** (**PACELC**: *if Partition, trade Availability vs Consistency; Else, trade Latency vs Consistency*).

The real CAP trade-off strikes **when a network partition occurs**:

```mermaid
flowchart TD
    Req["Incoming Request"] --> P{"Network partition active?"}
    P -->|"No (healthy network)"| E["PACELC: Balance Latency vs Consistency"]
    P -->|"Yes (link broken)"| Choice{"What matters more?"}
    Choice -->|"Correct data (CP)"| CP["CP: Refuse requests on isolated side (error)"]
    Choice -->|"Always respond (AP)"| AP["AP: Reply with possibly stale data"]
```

Let's walk through both choices using our split `Database A` / `Database B` scenario:

### Option 1 — Choose Consistency (CP)

A user sends `Read Profile` to `Database B`. Because `Database B` cannot reach `Database A` (or a majority quorum) to verify if its data is fresh, it **returns an error** (`503 Service Unavailable`) instead of stale `John`.

- **Advantage:** Always guarantees accurate data and prevents conflicting updates.
- **Disadvantage:** Isolated working nodes reject requests—**availability is sacrificed**.

### Option 2 — Choose Availability (AP)

In the same split, `Database B` answers `Read Profile` right away with its local copy: `Name = John`.

- **Advantage:** Every working node keeps serving real non-error responses.
- **Disadvantage:** Users may see outdated values (`John` instead of `Rahul`) until the network heals—**consistency is sacrificed**.

## How CAP connects back to replication lag

Remember **Database Replication** from Stage 1?

Writes hit the **Primary** (`Rahul`) and reach the **Replica** (`John`) slightly later. That delay is **Replication Lag**. During those milliseconds—or during a link drop—reading profiles from the Replica already demonstrates **AP** (eventual consistency): faster reads and uptime, with brief staleness. Routing critical reads strictly to the Primary (and requiring quorum acks) moves you toward **CP**. CAP explains why replication creates this exact trade-off.

## Spring Boot connection

CAP barely affects a single standalone MySQL server because one node holds all the state. CAP takes center stage as soon as your Spring Boot app uses read replicas, Redis Cluster, multiple microservices, or multi-zone databases.

When a partition breaks communication between your Spring Boot tier and a database or cache node, your code decides per endpoint whether to behave **CP** (return an error) or **AP** (return cached/fallback data):

```java
@Service
public class CapAwareService {

    private final AccountRepository primaryAccountRepo;
    private final ProductCache localFallbackCache;
    private final StringRedisTemplate redisCluster;

    public CapAwareService(
            AccountRepository primaryAccountRepo,
            ProductCache localFallbackCache,
            StringRedisTemplate redisCluster) {
        this.primaryAccountRepo = primaryAccountRepo;
        this.localFallbackCache = localFallbackCache;
        this.redisCluster = redisCluster;
    }

    // CP behavior: money transfer balance check must never return stale data.
    public BigDecimal getAccountBalance(long accountId) {
        // If partitioned from Primary DB, exception maps to 503 Service Unavailable.
        return primaryAccountRepo.findBalanceFromPrimary(accountId);
    }

    // AP behavior: product catalog stays readable even if a Redis shard splits.
    public ProductDto getProductCatalogItem(long productId) {
        try {
            String json = redisCluster.opsForValue().get("product:" + productId);
            if (json != null) {
                return ProductDto.fromJson(json);
            }
        } catch (RedisConnectionFailureException ex) {
            // Partition to Redis? Serve slightly older local copy instead of failing.
            return localFallbackCache.getLastKnownCopy(productId);
        }
        return localFallbackCache.loadOrFallback(productId);
    }
}
```

Line by line:
- `getAccountBalance(...)` insists on talking to the primary source of truth. If partitioned, failing throws an error (`CP`).
- `getProductCatalogItem(...)` catches `RedisConnectionFailureException` during a split and returns `localFallbackCache.getLastKnownCopy(...)`, returning non-error stale data (`AP`).

## Real-world example

People often summarize CAP as *"Bank is CP, Instagram is AP."* Remember: **that is a handy simplification that actually applies per feature, not to the whole product.**

### Banking app (CP for transfers, AP for secondary screens)

Assume your account holds **₹1,000** and you transfer **₹500** away. Should another user checking during a network split still see **₹1,000** and spend **₹800**? No. For **money transfers and ledger balances**, banks pick **CP**: better to reject a transfer during a split than allow double spending. Inside the very same banking app, however, **branch hours, card reward offers, or cached older statements** can safely use **AP** fallbacks so the app stays responsive.

### Social media like Instagram (AP for likes/feeds, CP for accounts)

You tap Like on a post. A friend checking a second later may briefly see **99 Likes** instead of **100 Likes**, and a few seconds later **100 Likes** shows up. For **likes and feeds**, **AP** keeps billions of users browsing smoothly even across partial network glitches. Yet inside the same app, **unique `@username` signups, password resets, and creator payouts** still lean **CP** so two people cannot claim the exact same handle during a partition.

## Trade-offs

| Option | Advantages | Disadvantages | Best fit (per feature) |
| :--- | :--- | :--- | :--- |
| **CP** | Always returns fresh, consistent data; prevents conflicting updates | Isolated working nodes must fail requests with errors during splits | Money transfers, seat reservations, inventory locks, auth (`ZooKeeper`, `etcd`) |
| **AP** | Working nodes always answer with non-error data; higher uptime | Stale reads during splits; concurrent writes require later conflict resolution | Social timelines, like/view counters, shopping carts, caches (`Cassandra`, Dynamo-style stores) |

When the network is **healthy** (**PACELC**), you still choose between lower **Latency** (async replication) and stronger **Consistency** (waiting for synchronous cross-zone commits).

## Confusion trap

### Mistake 1: "CAP means pick any two of C, A, and P"
**Wrong idea:** "We can build a distributed CA system and skip Partition Tolerance."
**Correct idea:** Network splits are unavoidable across servers. `P` is always required; the choice during a partition is **CP vs AP**.

### Mistake 2: "Returning a 503 error counts as Available"
**Wrong idea:** "As long as a node replies quickly with `503 Service Unavailable`, it meets CAP Availability."
**Correct idea:** CAP Availability demands a **non-error response** from every non-failing node. Returning `503` to prevent stale reads is **CP** (sacrificing Availability).

### Mistake 3: "CAP Consistency equals ACID Consistency"
**Wrong idea:** "ACID transactions on MySQL mean the same thing as CAP's C."
**Correct idea:** **ACID C** protects database constraints (foreign keys, non-negative balance). **CAP C** (linearizability) means every distributed node immediately reflects the newest write.

### Mistake 4: "An entire company is strictly CP or AP"
**Wrong idea:** "Every endpoint at a bank is CP, and every endpoint at Instagram is AP."
**Correct idea:** Engineers choose CP or AP **per feature**: banks use CP for transfers and AP for marketing/static content; social apps use AP for likes/feeds and CP for unique handles and passwords.

## Interview tip

If asked: **"What is CAP Theorem?"**

Deliver a crisp, structured answer:
> CAP Theorem says that in a distributed system, **during a network partition**, we must choose between **Consistency** (every read sees the latest write) and **Availability** (every request to a working node returns a non-error response, even if stale). Because network splits are unavoidable, distributed features choose **CP** or **AP** per use case—not per entire company. For example, a bank favors CP for ledger transfers so balances stay exact, while a social app favors AP for like counts (showing 99 briefly before 100) yet uses strong consistency for unique usernames and logins.

Follow-ups to prepare for:
- *"What trade-off exists when there is no partition?"* Introduce **PACELC**: even with a healthy network, synchronous cross-region writes trade latency for consistency.
- *"How do AP systems merge conflicting writes once a split heals?"* Mention timestamps (Last-Write-Wins) or CRDTs, leading into our next module.

## Key takeaways

1. CAP Theorem applies to **distributed systems** where multiple nodes coordinate over a network that can break.
2. **C (Consistency)** in CAP means every read returns the newest write (different from ACID constraint rules).
3. **A (Availability)** in CAP means every request to a non-failing node gets a **non-error** response; returning `503` sacrifices Availability.
4. **P (Partition Tolerance)** means surviving dropped or split network links—mandatory in distributed systems.
5. During a partition, systems trade between **CP** (refuse stale reads with errors) and **AP** (serve potentially stale non-error responses).
6. When the network is healthy, **PACELC** adds the trade-off between **Latency** and **Consistency**.
7. Replication lag is a built-in example of choosing speed and availability over instant global consistency.
8. Real systems pick **CP or AP per feature** (money transfers -> CP; likes/feeds -> AP), not for an entire company.
9. In Spring Boot, primary-only reads yield CP behavior on failure, while local/stale cache fallbacks yield AP behavior.

## Quick check

### What must you choose between during a network partition?
Consistency (every read sees the latest write, returning an error when unsure) or Availability (every working node returns a non-error response, even if stale).

### Why is "pick any two of C, A, P" inaccurate?
Because network failures cannot be avoided across distributed servers, so `P` is always necessary; the real decision during a partition is **CP** vs **AP**.

### If a partitioned node returns `503 Service Unavailable`, is it CAP-available?
No. CAP Availability requires every working node to return a **non-error** response. Returning `503` rather than serving stale data is a **CP** decision.

### Is CAP's C the same as ACID's C?
No. ACID's C ensures transactions keep database rules valid (foreign keys, non-negative balances), whereas CAP's C means linearizable reads where every replica returns the latest write.

### Why is "Bank is CP, Instagram is AP" only a simplification?
Because CAP decisions apply **per feature**: banks pick CP for fund transfers and AP for promotions or cached previews, while social apps pick AP for likes/feeds and CP for unique usernames and security.

### What does PACELC explain beyond CAP?
CAP describes behavior *during* a network partition (`P -> A vs C`). PACELC adds the normal non-partitioned state (`E -> L vs C`), showing we still trade latency against consistency when the network is healthy.

## Next

Next: **Consistency Models** — we just saw AP systems trade instant agreement for uptime and speed, and replication lag creates brief staleness. Beyond "strong" and "eventual," what guarantees exist—Read-Your-Writes, Monotonic Reads, and Causal Consistency—and how do real systems balance correctness with performance?
