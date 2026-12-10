## What and why

Look at where our architecture stands after Module 4:

Browser -> Active/Standby Load Balancer -> 3 Stateless Spring Boot Servers -> 1 Shared MySQL Database.

We solved single-server crashes and scaled our Spring Boot application tier from `1,000 req/s` to **`10,000 req/s`**. Yet remember our bottleneck warning from Modules 2 and 4: **our single MySQL instance still caps out at `1,000 queries/sec`**.

Imagine 10,000 users open the homepage or call `GET /products/42` in the same second. Even though Product #42 rarely changes, all 3 Spring Boot servers forward 10,000 `SELECT * FROM products WHERE id = 42` queries directly to MySQL. MySQL reads pages, burns CPU, exhausts HikariCP connection pools, and crashes or stalls.

Why force the database to recompute or fetch the exact same answer 10,000 times when it already answered 1 second ago?

Think of a chef in a busy restaurant. If 500 guests ask for the soup ingredients list today, the chef does not walk down to the basement filing cabinet every single time—they tape one copy on the kitchen counter right in front of them.

A **cache** is that kitchen counter: a high-speed storage layer (almost always **RAM**, such as **Redis**) sitting in front of your database. Memory reads take **under 1 millisecond**—often 10 to 100 times faster than running SQL queries and disk reads on MySQL—lifting massive read load off your database.

## How Cache-Aside works step by step

There are several caching patterns, and **Cache-Aside (Lazy Loading)** is the default in 90% of Spring Boot apps. Your Spring Boot application coordinates both Redis and MySQL:

```mermaid
sequenceDiagram
    participant C as "Client"
    participant A as "Spring Boot"
    participant R as "Redis (RAM)"
    participant D as "MySQL (Disk)"
    C->>A: "GET /products/42"
    A->>R: "GET product:42"
    alt Cache Hit (90% of reads)
        R-->>A: "JSON value (< 1 ms)"
        A-->>C: "200 OK (MySQL untouched!)"
    else Cache Miss (First read / Expired)
        R-->>A: "nil (Miss)"
        A->>D: "SELECT * FROM products WHERE id=42"
        D-->>A: "Product row"
        A->>R: "SET product:42 = JSON EX 600 (10m TTL)"
        A-->>C: "200 OK"
    end
```

Let's walk through small numbers to feel why this transforms scale:
- Suppose **10,000 req/s** ask for popular products.
- Assume a **90% cache hit ratio** (9,000 requests find the key in Redis).
- Redis serves **9,000 req/s** in `< 1 ms` each.
- Only **1,000 req/s** (the 10% misses) reach MySQL! MySQL stays healthy inside its `1,000 req/s` limit while the system serves **10x the traffic**.

Every cached entry is stored with a **TTL (Time To Live)**—for example, `600 seconds` (10 minutes). Once the TTL expires, Redis deletes the key automatically so stale data cannot live forever even if an invalidation message is ever missed.

## Write strategies: Cache-Aside vs Write-Through vs Write-Behind

Reading from cache is half the story. How do updates (`PUT /products/42`) keep Redis and MySQL in sync?

```mermaid
flowchart TD
    APP["Spring Boot Write"] --> T{"Write Strategy"}
    T -->|"Cache-Aside Invalidate"| CA["Write MySQL, then DEL key in Redis"]
    T -->|"Write-Through"| WT["Write Redis + MySQL synchronously"]
    T -->|"Write-Behind"| WB["Write Redis now, flush MySQL async later"]
```

### 1. Cache-Aside with Invalidation (Delete on Write)
When `updateProduct(42)` runs, update MySQL first and **delete** `product:42` from Redis (`@CacheEvict`). The next reader sees a miss, loads fresh data from MySQL, and refills Redis.
- **Why delete instead of updating Redis directly?** If two concurrent updates finish in slightly different orders across Redis and MySQL, updating both leaves stale data stuck in Redis until TTL expires. Deleting the key is simpler and safer.
- **Advantage:** Only data people actually read consumes Redis RAM; resilient to write ordering races.
- **Disadvantage:** First read after every update pays one cache miss.

### 2. Write-Through
Every write updates Redis **and** MySQL in the same request before returning `200 OK`.
- **Advantage:** Cache is always up to date right after a write; zero cold miss after updates.
- **Disadvantage:** Every write is slower (pays two network writes), and rarely-read data wastes expensive Redis memory unless paired with TTLs.

### 3. Write-Behind (Write-Back)
The app writes **only** to Redis and replies `200 OK` immediately. A background worker flushes batches of changes into MySQL asynchronously seconds later.
- **Advantage:** Extremely fast writes and absorbs sudden write bursts (good for view counters or analytics).
- **Disadvantage:** **Risk of data loss!** If the Redis node crashes before flushing to MySQL, recent writes disappear forever. Never use write-behind for bank balances or orders.

## Local in-memory cache vs distributed Redis

Beginners often ask: *"Why run a separate Redis server when I can just put a `ConcurrentHashMap` or `Caffeine` cache inside Spring Boot RAM?"*

Remember Module 4! We have `S1`, `S2`, and `S3` behind a Load Balancer:
1. User updates Product 42 on `S1`. `S1` updates/clears its own JVM cache, **but `S2` and `S3` still hold the old price in their RAM!**
2. Each instance wastes RAM duplicating the exact same 100,000 keys, and deploying new code wipes every instance's cache cold.

A **shared Redis server** gives `S1`, `S2`, and `S3` one common source of cached state—which also solves Module 4's **shared login session** problem! *(Local Caffeine caches are still useful as a tiny L1 layer only for static immutable data that never changes.)*

```mermaid
flowchart TD
    LB["Load Balancer"] --> S1["Spring Boot S1"]
    LB --> S2["Spring Boot S2"]
    LB --> S3["Spring Boot S3"]
    S1 --> R[("Shared Redis Cluster")]
    S2 --> R
    S3 --> R
    R -. "10% Misses" .-> DB[("MySQL Database")]
```

Notice how all three stateless Spring Boot servers see the exact same cached price and user sessions inside Redis, while MySQL only handles the 10% cache misses.

## Failure modes you must plan for

Caching fixes database read overload—and introduces four new operational risks:

1. **Stale data:** If you update MySQL directly (say via an admin script) without deleting `product:42` in Redis, users keep seeing old data until TTL expires. **Mitigation:** Always evict keys on updates and pick short TTLs suited to business tolerance (e.g., 30s for stock counts vs 1 hour for movie bios).
2. **Cache stampede (Thundering Herd):** Suppose the homepage key expires at `12:00:00`, and 2,000 requests arrive at `12:00:01`. All 2,000 miss Redis at the same instant and slam MySQL with the exact same heavy query simultaneously! **Mitigation:** Use **TTL jitter** (add random seconds like `600 + random(0..60)` so keys do not expire together), use **single-flight / distributed lock** (`sync = true` in `@Cacheable` per instance or Redis lock across instances) so only 1 caller rebuilds while others wait briefly, or pre-warm hot keys before expiry.
3. **Cache penetration (missing IDs):** An attacker sends `GET /products/-999` 5,000 times/sec. Key `-999` is neither in Redis nor in MySQL, so every request bypasses Redis and hits MySQL! **Mitigation:** Cache `"NOT_FOUND"` nulls with a tiny 30s TTL or use a Bloom Filter to reject non-existent IDs fast.
4. **Memory full & Eviction:** RAM is far smaller and pricier than MySQL disk. If Redis runs out of memory (say 4 GB limit), writes fail unless an **eviction policy** frees space—most commonly **`allkeys-lru`** (Least Recently Used: kick out the keys nobody asked for recently) or **`allkeys-lfu`** (kick out least frequently used keys).

## Spring Boot connection

Spring Boot provides clean caching abstractions backed by Redis via `spring-boot-starter-data-redis` and `spring-boot-starter-cache`.

Add dependencies and configure `application.properties`:

```properties
spring.cache.type=redis
spring.data.redis.host=localhost
spring.data.redis.port=6379
spring.cache.redis.time-to-live=10m
spring.cache.redis.cache-null-values=true
```

Line-by-line explanation:
- `spring.cache.type=redis`: Tells Spring Boot's cache manager to use Redis instead of an in-process JVM map.
- `spring.data.redis.host` / `port`: Points all Spring Boot instances (`S1`, `S2`, `S3`) to the shared Redis node.
- `spring.cache.redis.time-to-live=10m`: Sets a 10-minute default TTL so no stale entry lives indefinitely.
- `spring.cache.redis.cache-null-values=true`: Briefly caches empty/null results to block cache-penetration attacks on missing IDs (adjust TTL carefully if newly created items could appear right away).

Then enable caching on your `@SpringBootApplication` and annotate service methods (remember DTOs should be serializable/JSON-ready):

```java
@SpringBootApplication
@EnableCaching
public class ShopApplication { }

@Service
public class ProductService {

    @Cacheable(value = "products", key = "#id", sync = true)
    public ProductDto getProduct(Long id) {
        // Runs ONLY on a cache miss
        return productRepository.findById(id)
                .map(ProductDto::from)
                .orElseThrow(NotFoundException::new);
    }

    @CacheEvict(value = "products", key = "#id")
    @Transactional
    public ProductDto updatePrice(Long id, BigDecimal newPrice) {
        Product p = productRepository.findById(id).orElseThrow(NotFoundException::new);
        p.setPrice(newPrice);
        return ProductDto.from(productRepository.save(p));
    }
}
```

Note on `@Cacheable(..., sync = true)`: Within a single Spring Boot instance, `sync = true` makes concurrent threads asking for the exact same missing `id` wait on the first thread instead of sending duplicate SQL queries—a built-in guard against local stampedes! *(Note: in Spring Data Redis, configure `GenericJackson2JsonRedisSerializer` in a `RedisCacheConfiguration` bean so keys store clean JSON rather than brittle Java binary serialization.)*

## Real-world example

E-commerce product detail pages, user profiles, trending leaderboards, and API rate-limit counters are classic Redis workloads: they are read **hundreds of times** for every **one update**. Redis is also commonly used by Spring Boot services to store shared session attributes or short-lived OTP codes across multiple load-balanced app instances.

## Trade-offs

- **Advantages:** Cuts read latency from `50–200 ms` SQL queries down to `< 1–3 ms` RAM lookups; slashes read pressure on MySQL by 80–99%; lets stateless app instances share sessions and counters.
- **Disadvantages:** Eventual staleness between DB write and cache eviction; extra Redis infrastructure to operate, monitor, and patch; RAM costs much more per GB than SSD; stampede and eviction edge cases.
- **Alternative:** **MySQL Read Replicas** (covered soon) when you need strongly structured SQL filtering/aggregations across fresh datasets that do not fit easily in key-value cache keys.
- **When to choose Redis:** Best when reads vastly outnumber writes (`10:1` or `100:1`) and data is looked up cleanly by key (`product:42`, `user:9`, `feed:top20`).

## Confusion trap

### Mistake 1: "Redis can replace MySQL as our main database."
- **Wrong idea:** Put everything in Redis because it is 100x faster.
- **Correct idea:** Redis is **not** your source of truth—RAM is expensive and volatile unless carefully persisted, and Redis does not support rich relational joins or complex ACID multi-table constraints. If Redis is wiped completely, your app must still work (more slowly) by falling back to MySQL.

### Mistake 2: "If I cache data with `@Cacheable`, I never need to worry about stale data."
- **Wrong idea:** Spring updates Redis automatically when MySQL rows change.
- **Correct idea:** Spring has zero idea if another endpoint, batch job, or SQL client changed a row unless you explicitly attach `@CacheEvict` or `@CachePut` everywhere that table is updated.

### Mistake 3: "I can cache a static object in a `HashMap` inside my Spring Boot service."
- **Wrong idea:** Local maps are faster than calling Redis over the network.
- **Correct idea:** Across 3 load-balanced servers (`S1`, `S2`, `S3`), updating a `HashMap` on `S1` leaves `S2` and `S3` returning outdated data indefinitely.

## Interview tip

**Interviewer question:** *"Read traffic on product pages just spiked 10x and MySQL CPU is at 100%. What do you add?"*

**Strong answer:**
*"Add a **Redis cache** using the **Cache-Aside** pattern in front of MySQL."*

Immediately state the four specifics interviewers look for—never stop at just saying "use Redis":
1. **What you cache:** Hot read-heavy entities keyed cleanly (`product:{id}` DTO JSON).
2. **TTL:** Concrete expiry time (e.g., `10 minutes` plus slight random jitter).
3. **Invalidation:** Delete (`@CacheEvict`) on every product update, or acceptable staleness window.
4. **Failure safety:** What happens on a **cache miss / cold Redis restart** (MySQL protection via stampede locking + read replicas, since Redis holds only a cache and not source of truth).

## Key takeaways

1. A **cache** stores frequently read data in ultra-fast **RAM** (`< 1 ms`) so repeated reads skip expensive MySQL disk/SQL work.
2. **Cache-Aside** reads Redis first; on a miss, reads MySQL, writes to Redis with a **TTL**, and returns the response.
3. On updates in Cache-Aside, **delete (`@CacheEvict`)** the cached key instead of leaving stale data or racing concurrent updates.
4. **Write-Through** updates cache + DB synchronously (slower writes, warm cache); **Write-Behind** writes DB asynchronously later (fast writes, risks data loss on crash).
5. Across multiple Spring Boot servers, use a shared **Redis** cluster rather than local JVM `HashMap` caches so `S1`, `S2`, and `S3` never disagree.
6. Prevent **cache stampedes** when hot keys expire by adding **TTL jitter** and single-flight locks (`sync = true`).
7. Configure **LRU/LFU eviction** so Redis cleanly drops cold keys when memory fills up.
8. A cache is **never the source of truth**—the app must gracefully fall back to MySQL if Redis restarts empty.

## Quick check

### What happens step by step on a cache miss in the Cache-Aside pattern?
Spring Boot checks Redis first and gets `nil`. It then queries MySQL, stores the returned DTO in Redis with a TTL (expiry time), and returns the response to the client so later requests hit Redis.

### Why is deleting a key (`@CacheEvict`) usually preferred over updating the key on a database write?
Updating both MySQL and Redis separately can race if two concurrent requests arrive slightly out of order, leaving old data stuck in Redis. Deleting the key lets the next reader fetch the clean committed state from MySQL.

### What is a cache stampede, and give two ways to prevent it?
A stampede occurs when a very popular key expires and hundreds of concurrent requests miss Redis at once, slamming MySQL with identical queries. Prevent it with **TTL jitter** (randomizing expiry times) and **locking/single-flight** (`sync = true` or a distributed lock) so only one request rebuilds the key.

### Why is Write-Behind caching risky for order or payment data?
Write-Behind acknowledges the write to the user as soon as it lands in Redis RAM and flushes to MySQL asynchronously later. If Redis crashes or loses power before flushing, committed orders or payments vanish permanently.

### Why does an in-memory `HashMap` cache break behind a Load Balancer?
Each Spring Boot server (`S1`, `S2`, `S3`) has separate JVM memory. Updating or clearing data on `S1` leaves stale copies in `S2` and `S3`, returning inconsistent answers to the user depending on which server the Load Balancer picks.

### What happens if Redis crashes and restarts completely empty?
Your app should **not** crash or lose permanent data: all requests fall back to MySQL (`cache miss`) and rebuild warm keys over time—though you must guard MySQL against the sudden wave of misses (cold-start stampede protection).

## Next

**Module 6: Content Delivery Networks (CDNs)** — Redis now protects MySQL from repeated JSON database queries, but why are user avatars, product images, and 2 MB JavaScript bundles still crossing oceans and clogging Tomcat? Let's move static assets right to the user's doorstep.
