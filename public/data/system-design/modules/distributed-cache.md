## What and why

Across Stages 1 through 5 (`URL Shortener`, `Rate Limiter`, `Instagram Feed`, `Uber`, `Netflix`, `Amazon`), we kept placing a **Distributed Cache** (like Redis or Memcached) in front of databases to deliver `< 2 ms` reads and absorb traffic spikes.

Now flip the question: **design the Distributed In-Memory Cache itself from scratch!**
- On a single machine, a `HashMap` plus a doubly linked list gives an `O(1)` **LRU (Least Recently Used)** cache—just like the classic coding interview problem!
- Yet one machine maxes out at `64 GB` of RAM and `~100,000 req/sec`. If you hold **`1 TB` of hot data** or serve **`400,000+ ops/sec`**, one box fails on memory, CPU, and availability.

How do we spread an in-memory key-value cache cleanly across `20+` machines with `O(1)` eviction, automatic TTL expiration, high availability on crashes, minimal resharding churn, and defense against cache stampedes? All numbers below are **illustrative design assumptions**, not Redis or Memcached's exact internal figures.

## Functional and non-functional requirements

### Functional requirements
1. **`GET key`:** Return stored value if present and not expired, otherwise return Cache Miss (`null`).
2. **`SET key value [ttlSeconds]`:** Insert or overwrite value with optional expiration timer; if shard RAM is full, evict an entry automatically (`LRU` or `LFU`).
3. **`DELETE key`:** Remove a key explicitly upon database mutation/invalidation.

### Non-functional requirements
- **Sub-millisecond node speed (`< 1–2 ms` total round trip):** RAM lookups only; never wait on synchronous disk writes during reads.
- **Horizontal scaling:** Add or remove nodes smoothly without invalidating the whole cache (`Consistent Hashing` or `Hash Slots`).
- **High availability:** Replicate shards so a single node crash triggers automatic failover without slamming the origin database.
- **Tuned memory efficiency:** Clean up expired TTL keys steadily without blocking client commands.

## Estimation with arithmetic

Let's size our **assumed** distributed cache cluster:
- **Total working dataset:** Assume **`1 TB` (`1,000 GB`)** of hot application keys and values.
- **Per-server capacity:** Assume each cache server has **`64 GB` RAM**. Reserve ~`20%` (`14 GB`) for OS buffers, heap overhead, fragmentation, and replication output buffers -> **`50 GB` usable cache storage per node**.
- **Primary shard count:**
  - `1,000 GB / 50 GB per node =` **`20 primary nodes`**.
- **High availability replicas (1 replica per primary):**
  - `20 primaries + 20 replicas =` **`40 machines total`** (`~2.5 TB` raw cluster RAM).
- **Throughput capacity:**
  - Assume each shard serves `25,000 ops/sec` conservatively (`80k+` max): `20 × 25,000 =` **`500,000 ops/sec`** across the cluster!

## API design

Cache servers usually speak a compact TCP binary/text protocol (`RESP` in Redis or Memcached protocol) exposed to backend app servers via a **smart client library**. Below is the logical REST/gateway view alongside what the smart client sends:

1. **Read entry:** `GET /cache/v1/items/{key}` -> `200 OK { "value": "...", "remainingTtlSec": 240 }` or `404 Cache Miss`.
2. **Write entry:** `PUT /cache/v1/items/{key}` -> `{ "value": "...", "ttlSeconds": 300 }` -> `200 OK`.
3. **Delete entry:** `DELETE /cache/v1/items/{key}` -> `204 No Content`.

In real deployments, Spring Boot apps use a **smart TCP client library** talking directly over persistent TCP sockets to the owning cache node (`1` network hop, zero HTTP header bloat!).

## Data model

Inside **each individual shard's RAM**, every key lives inside a classic **`HashMap + Doubly Linked List`** (exact **O(1) LRU Cache** structure!):

- **Hash Table (`HashMap<String, CacheEntryNode>`):** Maps `key -> pointer` in **`O(1)`** average time.
- **Doubly Linked List (`head <-> ... <-> tail`):**
  - **Head = Most Recently Used (MRU).** Every `GET` hit or `SET` moves the node straight to `head` in `O(1)`.
  - **Tail = Least Recently Used (LRU).** When shard RAM reaches `50 GB`, evict `tail` in `O(1)`!
- **Node Fields:** `{ String key; byte[] value; long expiresAtMillis; Node prev; Node next; }`.

## Simple design

On Day 1, one server holds one `HashMap + Doubly Linked List` in RAM serving all application pods:

```mermaid
flowchart TD
    Apps["App Servers"] -->|"GET / SET / DEL"| Cache["Single 64GB Cache Node (HashMap + DLL)"]
```

## What breaks as traffic grows

At `1 TB` and `500,000 ops/sec`, five critical problems crash the single-node setup:

1. **Memory ceiling:** `1 TB` will never fit inside `64 GB` RAM.
2. **Naive `hash(key) % N` resharding storm:** Moving from `20` to `21` nodes remaps ~95% of keys simultaneously, triggering millions of cache misses straight onto MySQL!
3. **Global mutex lock contention:** If 16 worker threads update one shared `HashMap + LinkedList` under one coarse lock, CPU threads stall waiting on each other (`mutex contention`).
4. **Zombie expired keys eating RAM:** Setting `TTL = 60s` on keys nobody reads again leaves millions of expired blobs wasting GBs of RAM unless actively swept!
5. **Single point of failure & hot keys:** Losing 1 node drops 5% of all keys straight onto the DB, and one viral key (`product:999`) still melts whichever single shard owns it!

## Final architecture

Combine **Consistent Hashing (or Fixed Hash Slots)** inside smart client libraries, **`20` Partitioned Primary Shards**, **`20` Asynchronous Replicas**, **Per-Shard Event Loops / Striped Locks**, and **L1 + Single-Flight Stampede Defense**:

```mermaid
flowchart TD
    App["Spring Boot Apps (Smart Client + L1 Hot Cache)"] -->|"hash(key) via Consistent Hash Ring"| P1["Primary 1 (HashMap + DLL)"]
    App --> P2["Primary 2 (HashMap + DLL)"]
    App --> P20["Primary 20 (HashMap + DLL)"]
    P1 -->|"Async sync"| R1["Replica 1"]
    P2 -->|"Async sync"| R2["Replica 2"]
    P20 -->|"Async sync"| R20["Replica 20"]
```

## Deep dive 1: Inside one node — O(1) LRU eviction and dual TTL cleanup

Walk step by step through what happens inside **Primary 1** when a command arrives:

```mermaid
flowchart TD
    Get["GET(key)"] --> Map{"In HashMap?"}
    Map -->|"No"| Miss["Return MISS"]
    Map -->|"Yes"| Exp{"now > expiresAt?"}
    Exp -->|"Yes (Lazy Expire!)"| Del["Remove from HashMap + DLL -> Return MISS"]
    Exp -->|"No"| Promote["Move node to Head (MRU) -> Return Value"]
```

Look closely at how **eviction** and **TTL expiration** stay fast (`O(1)`) without stalling incoming requests:

1. **Capacity eviction (`LRU`):** On `SET`, if key exists, update value and move node to **Head**. If key is new and memory equals `50 GB`, remove **Tail (LRU)** from both the Doubly Linked List and the HashMap in `O(1)`, freeing memory instantly before inserting the new node at **Head**. *(Tip: for skewed workloads where one full scan evicts hot items, upgrade from LRU to **LFU — Least Frequently Used**, keeping frequently hit items safe!)*
2. **Dual TTL Expiration (`Lazy` + `Active Sampling`):** Checking every single key every second freezes the node. Instead, combine two cheap tricks (used by Redis!):
   - **Lazy expiration on `GET`:** Check `now > node.expiresAt` right when someone asks for `key`; delete on the spot if expired.
   - **Active randomized sampling:** Every `100 ms`, a tiny background loop picks `20` random keys carrying TTLs, deletes any expired ones, and repeats *only if* `> 25%` were expired! Zero full-table scans, steady RAM reclamation!

## Deep dive 2: Consistent hashing ring, virtual nodes, and lock-free sharding

How does a smart client pick `Primary 1`..`Primary 20` without remapping everything when Node 21 joins—and how do we avoid lock contention *inside* a node?

1. **Consistent Hashing with Virtual Nodes (Client Library):**
   - Hash each cache server multiple times (`Node1#v0..v99`) onto a `0..2^32 - 1` ring stored in a sorted `TreeMap` inside every Spring Boot app!
   - When adding `Node 21`, only `~1/21` (`~4.7%`) of keys move from neighboring nodes onto Node 21—the other `95%` stay cached and untouched! (Alternatively, use **Fixed Hash Slots** like Redis Cluster's `16,384` slots.)
2. **Avoiding lock contention inside each machine:**
   - **Design A (Single-Threaded Event Loop, like Redis):** Run 1 fast single thread per CPU-bound Redis process using non-blocking I/O (`epoll`). Zero locks, zero race conditions, zero context switches! Scale across cores by running multiple cache shards per host.
   - **Design B (Segmented / Striped Sharding, like Caffeine / Concurrent caches):** Split each `50 GB` node internally into `64` tiny independent `LRU` buckets (`hash(key) % 64`). Thread 1 updating bucket `4` never blocks Thread 2 updating bucket `19`!

```mermaid
flowchart TD
    Key["Key: 'user:42'"] -->|"1. Consistent Hash Ring"| Node["Primary Node 7"]
    Node -->|"2. Internal Bucket Hash (% 64)"| Seg["Bucket 19: Dedicated Lock + HashMap + DLL"]
```

## Failure handling

```mermaid
sequenceDiagram
    participant A1 as App Thread 1 (Viral Miss)
    participant A2 as App Thread 2 (Same Key)
    participant SF as Single-Flight Coalescer
    participant DB as MySQL DB
    A1->>SF: Miss on product:999 -> Acquires single DB fetch lock
    A2->>SF: Miss on product:999 -> Waits on A1's in-flight Future!
    SF->>DB: Executes ONLY ONE SELECT * FROM products WHERE id=999
    DB-->>SF: Returns Product JSON
    Note over SF: Repopulates Cache & resolves BOTH A1 and A2 cleanly!
```

1. **Cache Stampede (Thundering Herd) on miss/reboot:** If `product:999` expires at `12:00:00` while `1,000` threads request it concurrently, **Single-Flight Request Coalescing** ensures only **1 thread** queries MySQL and updates the cache while the other `999` await that single `CompletableFuture`!
2. **Primary Node Crash + Replica Promotion:** Replicas copy writes asynchronously (`0.5 ms` fast writes, accepting rare sub-millisecond loss on abrupt power off). Heartbeats/ZooKeeper/Cluster gossip promote `Replica 3 -> Primary 3` within seconds, keeping 95%+ cache warmth intact.
3. **Hot Key Protection:** Remember from **Distributed Caching**: even with 20 primaries, 1 viral key always lands on 1 node. Mirror ultra-hot keys briefly (`1–2 seconds`) in a small in-process **L1 Caffeine cache** inside each app pod, or store salted copies `key#0..key#9` across 10 shards!

## How to present it in a 45-minute interview

- **0–5 min:** Clarify API (`GET/SET/DEL`), eviction (`LRU` + TTL), target latency (`< 2 ms`), HA replication, and consistency preference (eventual/best-effort cache vs durable DB).
- **5–10 min:** Quick math (`1 TB` on `50 GB` usable/node -> **`20 primaries + 20 replicas = 40 nodes`**, `~500k ops/sec`).
- **10–25 min:** Draw Smart Client (`Consistent Hashing + VNodes`) -> `20` Primary/Replica pairs -> Per-Node `HashMap + Doubly Linked List`.
- **25–38 min:** Deep dive straight into **`O(1)` LRU (`HashMap + DLL`, just like LeetCode 146!) + Lazy/Active TTL** AND **Lockless Event Loop vs Bucket Striping + Consistent Hashing VNodes**.
- **38–45 min:** Discuss **Async Replication vs Write-Loss trade-off**, **Single-Flight stampede defense**, **L1 Caffeine hot-key shielding**, and **LRU vs LFU**.

## Spring Boot connection

Implementing an exact **`O(1)` LRU structure** in Java (mirroring LeetCode #146 directly using `LinkedHashMap` in access-order mode, or custom doubly linked list for lock-striped shards):

```java
public class LruMemorySegment<K, V> {

    private record Entry<V>(V value, long expiresAtMillis) {}

    private final Map<K, Entry<V>> map;

    public LruMemorySegment(int maxCapacity) {
        // accessOrder = true turns LinkedHashMap into an O(1) HashMap + Doubly Linked List!
        this.map = new LinkedHashMap<>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<K, Entry<V>> eldest) {
                return size() > maxCapacity;
            }
        };
    }

    public synchronized V get(K key) {
        Entry<V> entry = map.get(key);
        if (entry == null) return null;
        if (System.currentTimeMillis() > entry.expiresAtMillis()) {
            map.remove(key); // Lazy TTL expiration on access!
            return null;
        }
        return entry.value();
    }

    public synchronized void set(K key, V value, long ttlMillis) {
        map.put(key, new Entry<>(value, System.currentTimeMillis() + ttlMillis));
    }
}
```

Line by line:
- `new LinkedHashMap<>(16, 0.75f, true)` uses Java's built-in hash table + doubly linked list in **access order**—every `get` moves the entry to the MRU tail/end automatically!
- `removeEldestEntry` triggers automatic `O(1)` LRU eviction the instant size crosses `maxCapacity`.
- `get` verifies `System.currentTimeMillis() > entry.expiresAtMillis()` for instant lazy TTL expiry—and in production Spring Boot apps, partition across `64` such segments (or connect directly to Redis via `StringRedisTemplate`).

## Real-world example

- **Redis vs Memcached:** Real systems illustrate both concurrency models cleanly: **Redis** uses a **single-threaded event loop** per shard (eliminating locks while offering rich Sets/ZSETs, fixed `16,384` slots, replicas, and optional AOF/RDB snapshots), whereas **Memcached** uses **multi-threaded slab allocators** with locks per slab + pure client-side consistent hashing for ultra-fast plain key-value caching. The design above is an **illustrative synthesis** combining standard industry patterns with Java LRU fundamentals.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Key placement | **Consistent Hashing + Virtual Nodes** | Fixed Slots (`16,384`) or Modulo `% N` | VNodes balance smoothly with ~5% churn; fixed slots keep migration tables tiny (`2 KB`) |
| Replication | **Async Primary -> Replica** | Sync quorum wait (`W=2`) | Keeps `SET` ultra-fast (`0.5 ms`); risks losing newest `ms` on abrupt primary crash |
| Eviction policy | **LRU (HashMap + DLL)** | **LFU** (Least Frequently Used) | LRU is `O(1)` and easy to code; LFU resists one-off table scans flushing hot keys |

## Confusion trap

### Mistake 1: Running `O(N)` scans to evict LRU or expired keys
**Wrong idea:** "When RAM fills up, loop over every entry in the `HashMap` to find the oldest timestamp and delete it."
**Correct idea:** Looping across 10 million entries inside a `50 GB` node freezes the cache for seconds! Maintain a **Doubly Linked List** (`O(1)` eviction) and pair **Lazy TTL deletion** with **20-key random active sampling** every 100 ms.

### Mistake 2: Putting one global `synchronized` lock around the entire 50 GB node (in multi-threaded caches)
**Wrong idea:** "Make one giant `synchronized` `LruMemoryCache` for 16 worker threads."
**Correct idea:** A single global lock turns 16 CPU cores into 1 serialized bottleneck! Either adopt **Redis's lock-free single-threaded event loop per shard**, OR partition each node internally into `64+` lock-striped segments.

### Mistake 3: Losing a cache node without stampede protection
**Wrong idea:** "Caches are non-authoritative anyway, so if one primary node dies, the database handles misses."
**Correct idea:** If one `50 GB` cache node holding 5% of hot keys vanishes suddenly without a replica (or expires keys simultaneously), `25,000` misses/sec hit MySQL immediately and knock out the database! Pair replicas with **Single-Flight request coalescing** and **Circuit Breakers**.

## Interview tip

Connect your coding interview practice straight into distributed architecture right from minute one:
> At the single-node level, an `O(1)` cache is the classic **HashMap + Doubly Linked List** (`LRU`) paired with **Lazy + Randomized Active TTL expiration** (just like LeetCode #146!). To scale that to `1 TB` across `20` `64 GB` machines (`+20` async replicas), smart clients map keys via **Consistent Hashing with Virtual Nodes** (moving only ~`1/N` keys on resize) into **lock-free event loops** or lock-striped memory buckets. Finally, guard the origin DB against node losses and viral hot keys with **L1 Caffeine caches** and **Single-Flight coalescing**.

Follow-up question to expect:
- *"When would LRU make a bad eviction choice, and what fixes it?"* One big batch scan touches `50 GB` of cold records once and flushes all genuinely popular keys out of LRU—switching to **LFU (`Least Frequently Used`)** or segmented LRU fixes scan pollution!

## Key takeaways

1. A single cache node achieves `O(1)` `GET`, `SET`, and eviction via a **`HashMap` + Doubly Linked List** (head = MRU, tail = LRU).
2. Scale to `1 TB+` across `20` primaries (`~50 GB` usable each) + `20` async replicas using **Consistent Hashing with Virtual Nodes** (or fixed hash slots).
3. Avoid multi-core mutex bottlenecks with either **single-threaded event loops per shard (Redis)** or **internal striped lock buckets**.
4. Combine **Lazy TTL expiry** (check on `GET`) with **Active random sampling** (`20` random keys every `100 ms`) so expired entries reclaim RAM without blocking.
5. Defend origin databases against missing-node floods and viral hot keys with **async replicas**, **Single-Flight coalescing**, and **1–2s L1 local caches**.
6. Consider **LFU** over LRU when one-time batch scans could flush popular items out of cache.

## Quick check

### Which two data structures give O(1) LRU cache operations?
A **`HashMap`** (mapping `key -> node` for `O(1)` lookup) paired with a **Doubly Linked List** (keeping Most Recently Used at head and Least Recently Used at tail for `O(1)` move and eviction).

### How are keys placed across multiple cache nodes with minimal disruption on resize?
Using **Consistent Hashing with Virtual Nodes** (or fixed hash slots like Redis Cluster's 16,384 slots), so adding or removing 1 node only moves roughly `1/N` of keys rather than flushing the entire cluster.

### How does a distributed cache expire millions of TTL keys without scanning the whole HashMap?
By combining **Lazy expiration** (checking `expiresAt` when a key is read) with **Active random sampling** (testing small random batches like 20 keys every `100 ms`).

### Why does losing one cache node risk knocking down the primary database?
A sudden jump of tens of thousands of cache misses hitting SQL concurrently (**cache stampede**) can exhaust DB connections and CPU unless mitigated by replicas, **Single-Flight coalescing**, and L1 caches.

### Why does async primary-to-replica replication fit caching better than synchronous quorum commits?
Sync replication adds round-trip wait to every `SET`, hurting sub-millisecond speed; caches prioritize low latency and reload rare missed items cleanly from the database.

### When does LFU outperform LRU in a cache?
When a batch job scans millions of one-off cold items—LRU evicts truly hot keys to make room for scan items, whereas **LFU (Least Frequently Used)** keeps high-frequency keys safe.

## Next

Next: **Docker** — wrapping up Stage 5 Case Studies and entering **Stage 6: Deployment and Cloud**! We designed everything from caches and Kafka to microservices; now how do we package any Spring Boot app reliably into an immutable **container** so it runs identically on your laptop, staging, and production servers?
