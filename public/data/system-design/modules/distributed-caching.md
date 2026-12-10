## What and why

In our previous lesson on Message Queues and Kafka, we moved slow background work onto asynchronous brokers so traffic spikes would not stall our Spring Boot APIs. Now look back at the single Redis cache we added in Stage 1 (`Caching and Redis`) and the `Consistent Hashing` algorithm we covered right after `Sharding`.

Until now, our architecture placed **one Redis server** in front of our database shards. That single server works well until data size or request volume outgrows one box:

1. **Memory limit:** Suppose your system needs to cache **180 GB** of sessions, shopping carts, and product data (an assumption), while one Redis machine has **64 GB** of RAM. Keys get evicted constantly, hit rate crashes, and queries flood MySQL.
2. **CPU ceiling:** Redis executes commands on one main event-loop thread, handling roughly 100,000 ops/sec on typical hardware (an assumption). If a flash sale hits **300,000 cache reads/sec**, that single box hits 100% CPU and latency climbs from `1 ms` to `80 ms`.
3. **Single point of failure:** If one standalone Redis server crashes, 100% of requests miss and slam the database at once—a total **thundering herd** outage.

What breaks if we ignore this? Scaling vertically (buying a huge 512 GB machine) hits cost walls and keeps a single point of failure. Running isolated Redis boxes with naive `hash(key) % N` drops most cached keys whenever you add a node.

**Distributed caching (specifically Redis Cluster)** fixes this by spreading the keyspace across several primary nodes, each backed by replicas. What new problem does this create? Multi-key operations fail across different nodes, async replication can drop the newest writes on failover, and a single viral **hot key** can still overload one primary.

## How Redis Cluster splits data across 16,384 hash slots

Remember from **Consistent Hashing** how classic rings place servers along a `0` to `2^32 - 1` circle? Redis Cluster uses a related **fixed-bucket** design: it splits the entire keyspace into **16,384 fixed hash slots**, numbered `0` through `16383`.

Every primary node owns a slice of those slots. In an assumed 3-primary cluster storing **180 GB** total:

- **Primary 1** owns slots `0` to `5460` (`~60 GB`)
- **Primary 2** owns slots `5461` to `10922` (`~60 GB`)
- **Primary 3** owns slots `10923` to `16383` (`~60 GB`)

Each primary pairs with at least one **Replica** node copying its writes asynchronously. If Primary 2 dies, Replica 2 wins promotion from surviving primaries and serves slots `5461` to `10922`.

```mermaid
flowchart TD
    App["Spring Boot App (Lettuce Client)"] -->|"Slot 0..5460"| P1["Primary 1 (0-5460)"]
    App -->|"Slot 5461..10922"| P2["Primary 2 (5461-10922)"]
    App -->|"Slot 10923..16383"| P3["Primary 3 (10923-16383)"]
    P1 -->|"Async sync"| R1["Replica 1"]
    P2 -->|"Async sync"| R2["Replica 2"]
    P3 -->|"Async sync"| R3["Replica 3"]
```

Let's trace `GET product:105` from your Spring Boot app step by step:

1. The Redis client (Lettuce) computes `CRC16("product:105")`.
2. It calculates `slot = CRC16("product:105") % 16384`. Assume the result is `7210`.
3. The client looks up slot `7210` in its locally cached **slot map** and sees `Primary 2`.
4. It sends `GET product:105` straight to `Primary 2` in **1 network hop** (no central proxy needed).

Why exactly `16,384` slots? Cluster nodes send gossip heartbeats to one another every second, including a bitmap showing which slots each node owns. A 16,384-bit bitmap fits inside **2 KB**, keeping heartbeat traffic tiny while dividing keys smoothly across up to ~1,000 nodes.

## Slot resharding, redirects, and hash tags

When 3 primaries fill up and you add **Primary 4**, Redis does not invalidate the whole cache. An operator migrates a range of slots (for instance, ~4,096 slots drawn evenly from Primaries 1, 2, and 3) to Primary 4 while traffic keeps running.

If a Spring Boot client still holds an older slot map, Redis replies with two redirect codes:

- **MOVED redirect:** Slot `7210` moved permanently. Redis answers `-MOVED 7210 10.0.1.14:6379`. The client updates its local slot table and retries on Primary 4.
- **ASK redirect:** Slot `7210` is currently mid-transfer between Source and Target. If that specific key already moved, Source replies `-ASK 7210 10.0.1.14:6379`. The client sends `ASKING` + the command once to Target without updating its permanent map yet.

```mermaid
sequenceDiagram
    participant App as App Client (stale map)
    participant P2 as Primary 2 (old owner)
    participant P4 as Primary 4 (new owner)
    App->>P2: GET product:105 (slot 7210)
    P2-->>App: MOVED 7210 Primary4
    Note over App: Update local slot map
    App->>P4: GET product:105
    P4-->>App: Cached product JSON
```

Now look at multi-key commands such as `MGET user:42:profile user:42:cart` or Lua scripts. Because `user:42:profile` and `user:42:cart` hash differently, they usually land on different primaries. Redis Cluster rejects cross-node multi-key commands with `CROSSSLOT Keys in request don't hash to the same slot`.

Fix this with **hash tags** using curly braces `{...}`. When a key contains `{...}`, Redis hashes **only the substring inside the first braces**:

- `user:{42}:profile` hashes only `"42"`
- `user:{42}:cart` hashes only `"42"`

Both keys land in the exact same hash slot on the exact same primary, so `MGET`, `MULTI`/`EXEC`, and Lua scripts succeed. Avoid broad tags like `{global}` on millions of keys, or every key piles onto one slot and breaks balancing.

## Failure cases: failover loss, hot keys, and cluster outages

Redis Cluster provides horizontal scale and automatic failover, yet four failures still cause incidents.

First, **asynchronous replication loses recent writes on crash**. Primary 2 replies `OK` to Spring Boot *before* Replica 2 receives the write. If Primary 2 loses power `2 ms` later, Replica 2 promotes to Primary missing those `2 ms` of writes. For a cache, a miss loads cleanly from MySQL, so small write loss is usually acceptable—unlike a primary financial ledger.

Second, **a hot key bottlenecks one primary**. If a celebrity shares `product:999` and **250,000 req/sec** hit that one key, even a 10-node cluster sends every single request to the **one primary** owning `product:999`'s slot. Fix hot keys in two ways:
- **L1 local cache (Caffeine):** Cache ultra-hot entries inside each Spring Boot pod's RAM for `1 to 3 seconds`, absorbing 99% of reads locally.
- **Salted key copies:** Store copies `product:999:copy:0` through `copy:9` across different slots and read one at random (best for read-heavy values).

```mermaid
flowchart TD
    Traffic["250,000 req/s for product:999"] --> App["Spring Boot Instances"]
    App -->|"Check 2s L1 Caffeine cache"| Local{"Local Hit?"}
    Local -->|"Yes (99%)"| Fast["Return in 0.05 ms"]
    Local -->|"No (1%, ~100 req/s)"| Redis["Redis Cluster Primary"]
```

Third, **replica reads risk stale data**. Setting `ReadFrom.REPLICA_PREFERRED` spreads read load onto replicas, but async replication lag means reads can return an older value right after a write.

Fourth, **what if a cache cluster goes down?** If a bad deploy or multi-node split takes out slots, the database needs protection from the sudden miss wave. Pair Redis Cluster with short timeouts (`300–500 ms`), circuit breakers, per-instance request coalescing (so 500 concurrent misses make 1 DB query), and edge rate limits.

## Spring Boot connection

Spring Boot configures Redis Cluster cleanly with `spring-boot-starter-data-redis` (backed by the non-blocking Lettuce client).

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-redis</artifactId>
</dependency>
```

Configuration in `application.yml`:

```yaml
spring:
  data:
    redis:
      cluster:
        nodes:
          - redis-node-1:6379
          - redis-node-2:6379
          - redis-node-3:6379
        max-redirects: 3
      timeout: 500ms
      lettuce:
        cluster:
          refresh:
            adaptive: true
            periodic: 30s
```

Line by line:
- `nodes`: initial seed hosts used by Lettuce to fetch the full 16,384-slot topology.
- `max-redirects: 3`: stops infinite redirect loops during cluster failover.
- `timeout: 500ms`: fails fast instead of freezing Spring Tomcat threads on a dead Redis node.
- `refresh.adaptive: true`: updates the client's local slot table immediately when `MOVED` errors or disconnects happen, while `periodic: 30s` refreshes softly in the background.

Co-locating related keys with hash tags in Java:

```java
@Service
public class CartCacheService {

    private final StringRedisTemplate redisTemplate;

    public CartCacheService(StringRedisTemplate redisTemplate) {
        this.redisTemplate = redisTemplate;
    }

    public List<String> getSessionAndCart(long userId) {
        // {userId} hash tag puts both keys on the exact same slot and primary.
        return redisTemplate.opsForValue().multiGet(
            List.of("session:{" + userId + "}", "cart:{" + userId + "}")
        );
    }
}
```

Line by line:
- `{` and `}` around `userId` force `session:{42}` and `cart:{42}` into the same hash slot (`CRC16("42") % 16384`).
- `multiGet` executes a single `MGET` command safely without throwing `CROSSSLOT`.

## Real-world example

Consider an **illustrative design** for a large retail storefront serving **100,000 requests/sec** across user sessions, shopping carts, and product pages. A 6-primary, 6-replica Redis Cluster holds **300 GB** of shared cache data across three availability zones so every Spring Boot app server shares one unified view of user carts and inventory flags.

Per-user keys share `{userId}` hash tags so checkout reads and updates session + cart atomically. For flash-sale items that would create hot keys on one Redis primary, a `2-second` Caffeine L1 cache on each Spring Boot instance cuts Redis reads by ~99%, leaving Redis primaries comfortably under 40% CPU and protecting MySQL replicas during peak sales.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Scales RAM and throughput horizontally across primaries; automatic replica failover; direct 1-hop smart clients |
| Disadvantages | Multi-key ops fail without hash tags; async replication can lose recent writes; hot keys still hit one primary; clients manage slot maps |
| Alternatives | Single Redis + replica (far simpler if cache < 32–64 GB and < 80k ops/sec); Memcached + client consistent hashing (simple key-value cache without rich structures or cluster failover) |
| When to choose | Pick Redis Cluster when cached data exceeds one server's RAM, CPU saturates, or automatic shard failover is needed |

## Confusion trap

### Mistake 1: Assuming Redis Cluster uses classic consistent hashing
**Wrong idea:** "Redis Cluster places nodes and keys on a continuous `0..2^32` consistent hashing ring."
**Correct idea:** Redis Cluster uses **16,384 fixed hash slots** (`CRC16(key) % 16384`), not a continuous ring. Both minimize key movement during scaling, via different mechanics.

### Mistake 2: Thinking `MGET` works on arbitrary keys after clustering
**Wrong idea:** "Switching from standalone Redis to Redis Cluster requires zero changes to multi-key code."
**Correct idea:** Multi-key commands and Lua scripts fail with `CROSSSLOT` unless keys share a slot via `{hashTag}` prefixes.

### Mistake 3: Assuming a clustered cache means the DB never gets hit during cache incidents
**Wrong idea:** "Because Redis Cluster has replicas, we no longer need DB protection on cache misses."
**Correct idea:** Misconfigurations, network splits, or multi-node outages can still trigger massive cache misses. Always keep short timeouts, request coalescing, and fallback limits protecting the database.

## Interview tip

If asked: **"Your single Redis server is full and at 95% CPU. How do you scale it, and what happens if one product goes viral?"**

A crisp answer:
> Move to **Redis Cluster**, which shards data across primaries using **16,384 fixed hash slots** (`CRC16 % 16384`) with replicas for automatic failover. Use **hash tags** like `cart:{42}` whenever keys must stay together for `MGET` or Lua scripts. Because sharding alone leaves a viral **hot key** hitting one primary, add a 1-to-2 second **L1 in-memory cache** (like Caffeine) inside each app server or replicate copies across salted keys. Finally, protect the database against cache outages with short timeouts, single-flight coalescing, and circuit breakers.

Follow-ups to expect:
- *"Why 16,384 slots?"* Fits in a `2 KB` gossip bitmap while dividing smoothly across hundreds of primaries.
- *"Can a Redis Cluster failover lose writes?"* Yes, because primary-to-replica replication is asynchronous by default.

## Key takeaways

1. Redis Cluster scales cache memory and single-thread CPU across multiple primaries while pairing each with replicas for failover.
2. Unlike continuous ring hashing, Redis Cluster uses **16,384 fixed hash slots** (`CRC16(key) % 16384`).
3. Smart clients such as Lettuce cache the slot map for 1-hop reads and adapt via `MOVED` and `ASK` redirects during live resharding.
4. Multi-key operations require keys in the same slot, enforced with curly-brace **hash tags** such as `cart:{42}`.
5. Async replication means failover can drop the last few milliseconds of writes, making Redis better as cache/ephemeral state than a strict financial ledger.
6. Sharding does not prevent **hot keys**, because one key always hashes to one slot; solve hot keys with short L1 local caches or salted copies.
7. Spring Boot enables cluster routing with `spring.data.redis.cluster.nodes`, adaptive refresh, and short timeouts.
8. Always shield databases from cache-cluster outages using timeouts, circuit breakers, and single-flight coalescing.

## Quick check

### How many hash slots does Redis Cluster have?
16,384 fixed hash slots (`0` to `16383`), computed with `CRC16(key) % 16384`.

### Does Redis Cluster use classic ring-based consistent hashing?
No. It uses 16,384 fixed hash slots assigned to primaries rather than a continuous `0..2^32-1` consistent hashing ring.

### What is a hot key and how do you fix it?
A hot key receives far more traffic than other keys and overloads the single primary owning its slot. Fix it with a 1–3 second L1 in-process cache (such as Caffeine) or salted key copies across multiple slots.

### Why do we use hash tags like `cart:{42}`?
Redis rejects multi-key commands (`MGET`, Lua scripts) across different slots with `CROSSSLOT`. Wrapping `42` in `{...}` hashes only `42` so related user keys land in the same slot.

### What is the difference between `MOVED` and `ASK`?
`MOVED` means a slot permanently belongs to a new node (update the client slot map), while `ASK` means a slot is currently migrating so the client sends just one `ASKING` request to the target node.

### Why does Redis Cluster use async replication, and what is the risk?
Async replication keeps write latency near 1 ms without waiting for replicas, at the cost of possibly losing the newest milliseconds of writes if a primary crashes before syncing.

## Next

Next: **CAP Theorem** — now that our databases and Redis Cluster primaries replicate across multiple machines over a network, what happens when the network link between two nodes breaks? Can a distributed system stay both 100% consistent and 100% available?
