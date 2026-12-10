## What and why
A cache keeps frequently read data somewhere fast, usually memory, so the database does less work.

## How it works
**Cache-aside** is the most common pattern: read the cache; on a miss, read the database and store the result with an expiry time (TTL).

```mermaid
flowchart TD
    R[Request] --> A[Spring Boot]
    A --> C{In Redis?}
    C -->|Hit| H[Return cached value]
    C -->|Miss| D[(MySQL)]
    D --> S[Store in Redis with TTL]
    S --> V[Return value]
```

Other patterns: **write-through** updates cache and database together; **write-behind** writes the cache first and the database later, which risks losing data.

Problems to plan for:

- **Stale data:** delete the cached key after updating the database.
- **Stampede:** a popular key expires and many requests hit the database at once. Let one request rebuild it and vary TTLs.
- **Eviction:** when memory is full, a policy such as least recently used removes keys.

## Spring Boot connection
Add `spring-boot-starter-data-redis`, enable caching with `@EnableCaching`, use `@Cacheable` for reads and `@CacheEvict` on updates, and set `spring.cache.redis.time-to-live`.

## Real-world example
Product details and user profiles are good candidates: read often, changed rarely.

## Trade-offs
Much faster reads, in exchange for possibly stale data, memory cost and another system to run.

## Confusion trap
A cache is not the source of truth. The app must still work, more slowly, when the cache is empty.

## Interview tip
Always state what you cache, the TTL and how it is invalidated.

## Quick check
### What happens on a cache miss in cache-aside?
The app reads the database, stores the value in the cache and returns it.
### What is a cache stampede?
Many requests rebuilding the same expired key at the same time.
