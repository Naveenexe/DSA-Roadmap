## What and why

In our previous case study (URL Shortener), we relied on a **rate limiter** at the API Gateway to stop bots from flooding `POST /links` and exhausting our database or short-code quota. We also saw how rate limiting protects `POST /login` against credential-stuffing attacks.

Now let's design that **Distributed Rate Limiter** itself! On Day 1 with one Spring Boot server, keeping an `in-memory HashMap` works fine. The moment you run **5 API Gateway instances** behind a Load Balancer, local per-pod memory fails badly: a limit of `100 requests/min` silently becomes **`500 requests/min`** (`100 × 5 pods`), and clients bypassing sticky sessions hit a fresh counter on every pod!

What breaks without an accurate, low-latency distributed rate limiter? Attackers spam APIs into outages, one noisy customer steals all DB threads from paying tenants (**noisy neighbor**), and naive Redis `GET` + `SET` counters suffer race conditions that let bursts slip straight through. All figures below are **illustrative design assumptions**, not any vendor's proprietary specs.

## Functional and non-functional requirements

### Functional requirements
1. **Enforce configurable limits:** Limit requests per `userId`, `IP address`, `API key`, or specific route (e.g., `POST /login`: `5 req/min`, `GET /feed`: `100 req/min`, Free vs Pro tiers).
2. **Clear client feedback:** Reject excess requests with **`HTTP 429 Too Many Requests`**, returning `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers.
3. **Flexible rules:** Support dynamic rule updates without redeploying gateway pods.

### Non-functional requirements
- **Tiny latency overhead:** Rate limit check must add **`< 2–5 ms`** on the hot path since **every single API request** runs through it!
- **Shared state across gateway nodes:** Multiple API Gateway instances must enforce one unified quota per client.
- **Controlled failure behavior:** Decide cleanly per route whether to **fail-open** (allow on Redis outage) or **fail-closed** (block sensitive routes on Redis outage).

## Estimation with arithmetic

Let's size our **assumed** SaaS API platform:
- **Traffic volume:** Assume **5,000 requests/sec** average across all endpoints, peaking at `5x` = **25,000 requests/sec**.
  - Every incoming request triggers **1 atomic rate-limit check** -> **25,000 Redis Lua ops/sec** peak (easily handled by 1–3 Redis primaries, since one Redis shard serves ~80k–100k simple Lua ops/sec!).
- **Memory for counters:**
  - Assume **2 million active users/IP keys** in the current window.
  - Suppose each Redis key (`rl:api:user-991` + hash fields `{tokens, ts}`) uses **`120 bytes`**: `2,000,000 × 120 bytes =` **240 MB** of RAM!
  - Even at **20 million** active keys, total memory stays around **2.4 GB**—fitting easily inside one small Redis Cluster!

## API design

Rate limiters normally intercept inside the **API Gateway filter** rather than requiring clients to call a separate endpoint.

When a request is **allowed (`200 OK`)**, include helpful headers:

```http
HTTP/1.1 200 OK
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 42
```

When **throttled (`429 Too Many Requests`)**:

```http
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 0
Retry-After: 18
Content-Type: application/json

{
  "error": "rate_limit_exceeded",
  "message": "Too many requests. Retry after 18 seconds."
}
```

Internal admin/rule updates use config files (`YAML` / Config Server) or `PUT /internal/rate-limit-rules/{routeId}` cached locally on gateways for `30s`.

## Data model

Rule definitions sit in Config/MySQL (`route_pattern`, `key_type`, `capacity`, `refill_rate_per_sec`), cached inside gateway JVM RAM, while live runtime counters sit strictly in **Redis Cluster** using TTL expiration so stale keys auto-delete:

- **Token Bucket (Hash per key):** `Key = rl:{route}:{userId}`, fields `tokens` (float/int) and `last_refill_ms` (epoch ms), with `EXPIRE` equal to bucket fill time.
- **Sliding Window Counter (2 tiny Integer keys):** `rl:{route}:{userId}:{currentMin}` and `rl:{route}:{userId}:{prevMin}`.

## Simple design

Initially, place the rate limiter straight inside one gateway speaking to one Redis server:

```mermaid
flowchart TD
    C["Client"] --> GW["API Gateway"]
    GW -->|"1. Check & decrement"| R[("Single Redis")]
    GW -->|"Allowed"| Svc["Backend Microservice"]
    GW -->|"Over limit"| E429["Return HTTP 429 + Retry-After"]
```

## What breaks as traffic grows

Four classic bugs break naive rate limiters as concurrency rises:

1. **In-memory counters break horizontal scaling:** With 4 stateless API Gateways keeping local counters, `100 req/min` lets `400 req/min` pass unless shared in Redis.
2. **`GET` then `SET` race condition:** Two concurrent requests from User `42` both read `count = 4` (`limit = 5`), both increment to `5`, and both write `5`—letting `6` or `10` requests sneak past the limit!
3. **Fixed-window boundary burst (2x spike):** If `limit = 100/min`, User `42` sends `100` calls at `12:00:58` and `100` calls at `12:01:02`—**200 requests hit your DB in 4 seconds**, double your intended cap!
4. **Redis hot-key / outage cascade:** If Redis slows to `200 ms`, every single API call across your entire company stalls for `200 ms` unless tightly bounded!

## Final architecture

Use stateless API Gateways caching rate-limit rules in local RAM, calling a sharded **Redis Cluster** executing **atomic Lua scripts**, with graceful **fail-open/fail-closed** fallbacks:

```mermaid
flowchart TD
    C["Clients"] --> LB["Edge Load Balancer"]
    LB --> GW1["API Gateway 1 (Local Rule Cache)"]
    LB --> GW2["API Gateway 2 (Local Rule Cache)"]
    GW1 -->|"Atomic Lua EVALSHA (< 2ms)"| RC[("Redis Cluster (Sharded by client key)")]
    GW2 -->|"Atomic Lua EVALSHA (< 2ms)"| RC
    GW1 -->|"Allowed"| Back["Backend Microservices"]
    GW1 -->|"Rejected"| X429["429 + Retry-After"]
```

Notice why sharding Redis Cluster by `{clientId}` scales linearly: all keys for `user-42` live cleanly on one Redis primary, executing in one single-threaded atomic Lua pass (`1 network round-trip`, ~`1 ms`!).

## Deep dive 1: Comparing the 4 rate-limiting algorithms

Let's walk through all four classic algorithms with concrete small numbers (`limit = 5 requests/minute`):

```mermaid
flowchart TD
    Alg["Choose Rate Limiting Algorithm"] --> Fix["Fixed Window: 2x edge burst possible, tiny RAM"]
    Alg --> SLog["Sliding Window Log: Exact timestamps, high RAM"]
    Alg --> SWC["Sliding Window Counter: Weighted estimate, tiny RAM"]
    Alg --> TB["Token Bucket: Refills steadily, allows burst up to B"]
```

1. **Fixed Window Counter:** Counter resets cleanly on every minute boundary (`12:00`, `12:01`). Tiny memory (`1 integer`), easy `INCR + EXPIRE`, **catch:** `5` requests at `12:00:59` + `5` requests at `12:01:01` lets **`10` requests pass in 2 seconds**!
2. **Sliding Window Log:** Store every allowed timestamp inside a Redis Sorted Set (`ZSET`). When a request arrives at `t = 65s`, remove entries `< 5s` (`ZREMRANGEBYSCORE`), count remaining (`ZCARD < 5?`). **100% exact**, **catch:** storing `1,000` timestamps per user consumes huge RAM at high limits!
3. **Sliding Window Counter (Hybrid):** Keep counts only for `previous minute` and `current minute`. Example at `12:01:15` (25% into the new minute, so 75% overlaps `12:00`): if `12:00` had `4` requests and `12:01` currently has `1`, weighted estimate = `4 × 0.75 + 1 = 4 < 5` -> Allow! Tiny RAM (`2 ints`) and eliminates boundary bursts cleanly!
4. **Token Bucket (industry favorite for APIs):** A bucket holds up to `capacity = 5` tokens and refills at `1 token/sec`. Each allowed call consumes `1` token (calculated lazily using `(now - lastRefill) * rate`, no background timer needed!). Lets healthy users send a short burst up to `5`, then paces them smoothly at `1/sec`. (Compare **Leaky Bucket**: enforces a strict flat output queue rate with zero bursts—great for downstream payment partner webhooks that crash on spikes!)

## Deep dive 2: Atomic Redis Lua scripts (fixing race conditions)

Never run `GET tokens` in Java, calculate new tokens in Java, and call `SET tokens`! Between `GET` and `SET`, 10 parallel requests read the exact same stale value.

Instead, send a tiny **Lua script** to Redis (`EVALSHA`). Because Redis executes each Lua script atomically on its single command thread, zero interleaving is possible:

```mermaid
sequenceDiagram
    participant T1 as Gateway Thread 1
    participant T2 as Gateway Thread 2
    participant R as Redis (Single-Threaded Lua)
    T1->>R: EVALSHA TokenBucket(user-42, now)
    T2->>R: EVALSHA TokenBucket(user-42, now)
    Note over R: Runs T1 completely: refill, 1 -> 0 tokens, return ALLOWED (0 left)
    R-->>T1: ALLOWED (remaining=0)
    Note over R: Next runs T2: 0 tokens left!
    R-->>T2: REJECTED (429, retryAfter=1s)
```

Notice: `1` network round trip, zero distributed locks, and 100% exact concurrency safety!

## Failure handling: Fail-Open vs Fail-Closed

What happens if a Redis Cluster primary lags past `10 ms` or becomes unreachable? You **must** choose explicitly between **fail-open** and **fail-closed** per endpoint!

```mermaid
flowchart TD
    Err["Redis Timeout (> 5ms) or Down"] --> Route{"Critical auth/payment endpoint?"}
    Route -->|"No (Feed / Search)"| Open["Fail-Open: Local fallback limit or Allow"]
    Route -->|"Yes (/login, /otp, /pay)"| Closed["Fail-Closed: Return 429/503 OR tight local pod limit"]
```

1. **Fail-Open (general browsing/catalog APIs):** If Redis times out in `5 ms`, do NOT crash the whole site because the rate limiter blinked! Log a warning metric, fall back briefly to an approximate local Caffeine/Bucket4j counter on each gateway pod, or let requests pass until Redis recovers.
2. **Fail-Closed (login, OTP SMS, money transfers):** Letting attackers bypass `/otp` or `/login` limits during a Redis blip could rack up thousands of SMS bills or brute-force passwords—so fail closed (`503`/`429`) or enforce ultra-tight local pod limits!

Also watch **stale client keys**: always attach a `TTL` on every Redis bucket/counter so inactive IP keys vanish cleanly without leaking memory.

## How to present it in a 45-minute interview

- **0–5 min:** Clarify where it sits (API Gateway middleware vs standalone sidecar), keys (`IP`, `userId`, `API key`), latency (`< 5 ms`), and fail-open vs fail-closed preference.
- **5–10 min:** Quick math (`25k` checks/sec peak, `~240 MB–2.4 GB` Redis RAM for millions of active keys).
- **10–25 min:** Draw Gateway cluster -> Redis Cluster + local Rule Cache; explain why per-pod JVM maps fail horizontally (`N × limit`).
- **25–38 min:** Compare **Token Bucket** vs **Sliding Window Counter** vs **Fixed Window**, and trace **atomic Redis Lua (`EVALSHA`)** eliminating `GET`/`SET` race conditions.
- **38–45 min:** Discuss `5 ms` Redis timeouts, **fail-open vs fail-closed**, `429` + `Retry-After`, and protecting internal downstream services against noisy neighbors.

## Spring Boot connection

In Spring Boot microservices, you have two clean options: **Spring Cloud Gateway's built-in `RedisRateLimiter`** (which implements Token Bucket via Redis Lua automatically!), OR a custom **`OncePerRequestFilter` / Bucket4j** filter using `StringRedisTemplate`.

First, **Spring Cloud Gateway (`RequestRateLimiter` Token Bucket)** in `application.yml`:

```yaml
spring:
  cloud:
    gateway:
      routes:
        - id: api-limited-route
          uri: lb://order-service
          predicates:
            - Path=/api/**
          filters:
            - name: RequestRateLimiter
              args:
                redis-rate-limiter.replenishRate: 10
                redis-rate-limiter.burstCapacity: 20
                redis-rate-limiter.requestedTokens: 1
                key-resolver: "#{@userKeyResolver}"
```

```java
@Configuration
public class RateLimitKeyConfig {

    @Bean
    public KeyResolver userKeyResolver() {
        // Limit per authenticated X-User-Id header, falling back to client IP.
        return exchange -> Mono.justOrEmpty(
            exchange.getRequest().getHeaders().getFirst("X-User-Id")
        ).defaultIfEmpty(
            Objects.requireNonNull(exchange.getRequest().getRemoteAddress()).getAddress().getHostAddress()
        );
    }
}
```

Line by line:
- `replenishRate: 10` adds `10` tokens/sec continuously to each user's bucket.
- `burstCapacity: 20` allows short legitimate bursts up to `20` requests before throttling.
- `KeyResolver` picks the rate-limit partition key (`userId` when signed in, else client IP—making sure edge Load Balancers pass trusted `X-Forwarded-For`!).
- Behind the scenes, Spring Cloud Gateway executes its built-in **Redis Lua script** atomically and injects `X-RateLimit-Remaining` and `429 Too Many Requests` headers automatically. (Always verify Spring Cloud version compatibility and wrap with a strict `spring.data.redis.timeout: 50ms` so Redis blips fail-open cleanly!)

## Real-world example

Public API platforms such as **GitHub**, **Stripe**, and **Cloudflare** enforce multi-tier rate limits (`per-second burst` + `per-hour quota`) at their API gateways and return standard `429` + `Retry-After` + `X-RateLimit-Remaining` headers so well-behaved SDKs back off automatically. Internally, distributed Token Bucket / Sliding Window counters backed by sharded in-memory stores (such as Redis Lua scripts, Envoy rate limit services, or Bucket4j with Redis) keep one noisy client from degrading shared databases for everyone else.

## Trade-offs

| Algorithm / Choice | Advantages | Disadvantages | Best Fit |
| :--- | :--- | :--- | :--- |
| **Token Bucket (Redis Lua)** | Tiny RAM (2 fields/key); handles legitimate user bursts (`burstCapacity`) smoothly; steady average rate | Slightly trickier Lua math than fixed `INCR` | General public APIs, API Gateways, Spring Cloud Gateway |
| **Sliding Window Counter** | Tiny RAM (2 ints/key); stops 2x edge boundary bursts | Approximate weight on prior window rather than exact per-ms log | Strict steady request quotas without needing explicit burst tuning |
| **Sliding Window Log (`ZSET`)** | 100% exact down to millisecond | High Redis RAM (stores every request timestamp in window) | Low-volume ultra-strict endpoints (`/otp` `5/hr`, `/password-reset`) |
| **Fail-Open vs Fail-Closed** | Fail-open preserves uptime on Redis blink; Fail-closed preserves strict security | Fail-open temporarily lowers protection; Fail-closed causes user errors if Redis dies | Fail-open for feeds/catalog; Fail-closed (or local fallback) for `/login`, payments |

## Confusion trap

### Mistake 1: Keeping rate-limit counters in each server's local Java `Map`
**Wrong idea:** "A `ConcurrentHashMap<String, AtomicInteger>` inside my Spring Boot filter enforces 100 req/min."
**Correct idea:** Behind a Load Balancer with 6 Spring Boot pods, 100 per pod lets **`600 req/min`** pass if round-robined! Always centralize distributed counters in Redis (or accept explicit approximate `limit / N` local-pod division during fallbacks).

### Mistake 2: Running `GET` then `SET` from Java instead of an atomic Redis Lua script
**Wrong idea:** "Read token count from Redis, subtract 1 in Java, and call `redis.set(...)`."
**Correct idea:** Concurrent threads race between `GET` and `SET`, reading identical old counts and letting bursts pass! Always execute read-calculate-write atomically inside Redis via Lua (`EVALSHA`).

### Mistake 3: Forgetting Fixed-Window 2x boundary spikes (and forgetting Redis timeouts)
**Wrong idea:** "Fixed window `100/min` guarantees at most 100 requests hit my backend in any 2-second burst."
**Correct idea:** `100` calls at `12:00:59` plus `100` calls at `12:01:00` pushes **200 requests in 2 seconds**! Use **Token Bucket** or **Sliding Window Counter**, and enforce tiny `5–20 ms` Redis timeouts with explicit fail-open/fail-closed behavior.

## Interview tip

Stand out immediately by mentioning **atomic execution**, **algorithm choice**, and **failure policy**:
> I place the rate limiter inside the **API Gateway** (caching rules in gateway RAM and sharing live state in a **Redis Cluster** sharded by `clientId`). My default algorithm is **Token Bucket** executed inside an **atomic Redis Lua script** (`1` round-trip, zero `GET/SET` race conditions, supports controlled bursts without 2x fixed-window boundary spikes), returning `429 Too Many Requests` with `Retry-After`. Crucially, I configure strict `5–10 ms` Redis timeouts and state explicitly whether each route **fails-open** (catalog/feed uptime first) or **fails-closed** (`/login` and payments security first).

Follow-up question to expect:
- *"What if a proxy puts 10,000 office users behind one corporate NAT IP?"* Rate-limit authenticated traffic by `userId` or `apiKey`, reserving `IP` limits primarily for unauthenticated `/login` endpoints!

## Key takeaways

1. In-memory rate limiters fail horizontally behind load balancers because each pod counts independently; share counters in **Redis Cluster**.
2. Rate limits must run **fast (`< 2–5 ms`)** at the **API Gateway**, returning **`HTTP 429`** with `X-RateLimit-Remaining` and `Retry-After` headers.
3. **Fixed Window** allows **2x bursts** across minute boundaries; **Sliding Window Log** eats lots of RAM; **Token Bucket** and **Sliding Window Counter** give the best production balance.
4. Always run rate-limit read + update atomically inside **Redis Lua scripts (`EVALSHA`)**—never `GET` then `SET` in Java.
5. Decide **fail-open** (keep feeds/catalog alive on Redis timeout) vs **fail-closed** (protect `/login` and payments) intentionally per route.
6. Set TTLs on every Redis counter key so idle keys never leak memory.
7. Spring Boot integrates rate limiting cleanly via **Spring Cloud Gateway `RequestRateLimiter`** (`RedisRateLimiter`) or **Bucket4j + Redis**.

## Quick check

### Which rate-limiting algorithm allows controlled bursts up to a capacity while refilling at a steady rate?
**Token Bucket** — tokens accumulate at a fixed refill rate up to a maximum `burstCapacity`, allowing brief bursts without letting clients exceed the sustained average rate.

### Which HTTP status code and headers signal that a client is rate-limited?
**`HTTP 429 Too Many Requests`**, paired with headers such as **`Retry-After`**, `X-RateLimit-Limit`, and `X-RateLimit-Remaining: 0`.

### Why do in-memory per-server counters fail behind a Load Balancer?
Because each gateway instance tracks only the requests that happen to land on it—`100 req/min` across `5` stateless pods effectively allows up to `500 req/min`.

### Why must Redis rate-limit updates run inside a Lua script instead of `GET` followed by `SET`?
Without atomic execution, concurrent threads read the same stale count simultaneously during `GET` and overwrite each other during `SET`, allowing extra requests past the limit.

### What is the boundary burst flaw in Fixed Window rate limiting?
With a `100/min` fixed window, a client can send `100` calls at `12:00:59` and `100` calls at `12:01:01`, pushing `200` requests in 2 seconds across the boundary.

### When should a rate limiter fail-open vs fail-closed during a Redis outage?
Fail-open (allow or fall back to approximate local pod limits) for general browsing/feed routes where availability matters most; fail-closed for sensitive routes like `/login`, `/otp`, or fund transfers.

## Next

Next: **Pastebin** — we know how to shorten links (`URL Shortener`) and throttle abusers (`Rate Limiter`). Now what changes when each short link points not to a tiny redirect URL, but to **up to 10 MB of uploaded text or logs** that must be stored cheaply, cached fast, and expired cleanly?
