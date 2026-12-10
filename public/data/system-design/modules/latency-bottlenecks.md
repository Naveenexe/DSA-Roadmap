## What and why

In the previous lesson, **How a Web Request Travels**, we traced the full path of `GET /users/1` on our current single-server architecture: Browser -> DNS -> TCP/TLS -> Embedded Tomcat -> `DispatcherServlet` -> Spring Boot layers -> HikariCP -> MySQL -> Jackson JSON -> Browser.

The system works, and data comes back. Now the real user problem begins: **"Why did my request take 2 seconds?"**

Users do not care how clean your Spring Boot service layer is. They only notice how long the loading spinner runs. Every single second of delay drops user engagement, causes mobile clients to retry, and wastes server threads holding open connections.

To make a backend fast and scalable, you cannot blindly throw Redis or extra servers at the problem. You first have to measure **latency**, understand **throughput**, and locate the exact **bottleneck** holding the entire chain back.

## Latency, throughput, and why averages lie

Two words get mixed up constantly in interviews and daily engineering:

- **Latency:** How long **one single request** takes from the moment the user clicks until the response arrives (measured in milliseconds, e.g., `300 ms`).
- **Throughput:** How many requests the system can finish **per second** (measured in `req/s` or QPS—Queries Per Second).

Imagine a toll booth on a highway. Latency is how many seconds **one car** spends paying and passing through. Throughput is how many cars pass through the toll plaza **every minute**. Adding a second toll lane increases throughput (more cars per minute), even though each single car still takes 10 seconds to pay. Conversely, switching from cash to an automatic RFID tag cuts latency for each car AND boosts throughput.

### Why average latency hides broken experiences

Suppose 10 users call `GET /orders` (an illustrative example):

- 9 users wait **50 ms** (very fast).
- 1 user hits an unindexed query or GC pause and waits **2,550 ms** (2.5 seconds).

The arithmetic average is `(9 * 50 + 2550) / 10 = 300 ms`. Looking only at the average makes you think everything is healthy, even though **1 out of 10 users** sat staring at a frozen screen for over 2.5 seconds!

That is why production dashboards track **percentiles**:

- **p50 (median):** 50% of requests finish faster than this time (e.g., `50 ms`).
- **p95:** 95% of requests finish faster than this; the slowest 5% are slower.
- **p99:** 99% finish faster than this. A **p99 of 800 ms** means 1 in every 100 requests takes longer than 800 ms—on a site handling 10,000 requests per minute, that is 100 unhappy users every minute!

## Request timeline and where time actually goes

Consider an illustrative slow API call to `GET /users/1` taking **300 ms** end to end:

| Step | Assumed Time | What happens |
| --- | --- | --- |
| Network travel (both ways) | 60 ms | Packets travel between user device and server |
| Application logic | 40 ms | Auth filter, Controller, Service mapping |
| Database query | 190 ms | HikariCP wait + MySQL query execution |
| JSON conversion | 10 ms | Jackson builds JSON text |
| **Total Latency** | **300 ms** | Sum of all sequential hops |

```mermaid
sequenceDiagram
    participant B as "Browser"
    participant A as "Spring Boot (40ms + 10ms)"
    participant D as "MySQL (190ms)"
    B->>A: "Request arrives (+30ms network)"
    A->>D: "SQL Query via HikariCP"
    D-->>A: "Rows returned (+190ms DB)"
    A-->>B: "200 OK JSON (+30ms return)"
```

Look closely at the sequence diagram: **190 ms out of 300 ms (over 63% of total time)** is inside MySQL. Even if you rewrote your Java `@Service` loop to be twice as fast (saving 20 ms), total latency only drops from `300 ms` to `280 ms`—the user cannot even feel the difference. To make a real impact, you must attack the slowest step.

## What is a bottleneck and how capacity breaks

A **bottleneck** is the slowest or tightest component in your request chain—the part that sets the speed limit for everything else.

Think of a highway with 4 wide lanes that suddenly narrows into a 1-lane bridge, and then opens back up to 4 lanes. Even though 90% of the highway is 4 lanes wide, total cars per hour is strictly limited by that 1-lane bridge. Traffic backs up behind it.

Let's walk through small numbers on your Spring Boot + MySQL app (assumed capacities):

```mermaid
flowchart TD
    U["2,000 req/s Incoming Traffic"] --> APP["Spring Boot (Capacity: 10,000 req/s)"]
    APP --> POOL["HikariCP Pool (Default: 10 connections)"]
    POOL --> DB[("MySQL (Capacity: 1,000 req/s)")]
    DB --> LIMIT["Whole System Stuck at 1,000 req/s"]
```

Suppose:
- Your stateless Spring Boot server can handle **10,000 requests/sec**.
- Your single MySQL instance can execute **1,000 queries/sec** cleanly.
- Suddenly **2,000 requests/sec** arrive because of a promotion.

What happens? Your system throughput is **1,000 req/s**—NOT 10,000! Every second, **1,000 excess requests cannot finish**. They sit waiting for HikariCP connections, Tomcat's 200 worker threads fill up in milliseconds, memory usage climbs, and users receive `504 Gateway Timeout` or connection-timeout errors.

Even worse: if someone thinks *"Spring Boot is slow, let's launch 5 more Spring Boot servers!"*, those 5 servers can now push traffic even harder at the exact same `1,000 req/s` MySQL instance—making database locks, CPU, and connection exhaustion **worse**, not better!

## The four common bottlenecks

### 1. Database bottleneck (most frequent in CRUD apps)
Because almost every feature reads or writes persistent state, the database usually hits its limit first. Common causes include:
- **Missing indexes:** Without an index on `orders.user_id`, MySQL scans every single row on disk/buffer pool (`O(N)` instead of `O(log N)`).
- **N+1 queries in Hibernate:** Fetching 100 orders in 1 SQL query, then lazily loading each order's `User` in 100 extra SQL queries (`101` round trips per API call!).
- **Row lock waits:** A slow `@Transactional` method holds a lock on a row while calling an external API, blocking other users waiting to update that same row.
- **Too few DB connections:** Spring Boot's default HikariCP pool has **10 connections**. If each query takes `200 ms`, one connection handles `5 req/s`, so 10 connections cap the app at `50 req/s` even if CPU is idle!

### 2. Network bottleneck (distance and payload size)
A network hop is **not** always slower than reading a local SSD—**distance determines the cost**:
- Inside the **same data center** (Spring Boot calling MySQL or Redis in the same AWS Availability Zone), a network round trip is typically **0.5 to 3 ms**—actually faster than random uncached SSD seeks!
- Across **continents** (a user in Mumbai calling a server in Virginia), the speed of light through fiber cables forces **150 to 250 ms per round trip** before your server does any work.
- **Large payloads:** Returning a 5 MB unpaginated JSON list over mobile 4G takes seconds to download regardless of how fast MySQL ran.

### 3. Application bottleneck (CPU loops, blocking calls, sequential work)
- Doing heavy loops or unindexed sorting in Java (`for (1_000_000 records)` inside a web request) starves CPU and triggers garbage-collection pauses.
- Calling 5 downstream services **one after another** (`100 ms + 100 ms + 100 ms + 100 ms + 100 ms = 500 ms`) instead of running independent calls in parallel (`~100 ms`).

### 4. Disk vs memory bottleneck
Reading from RAM (like Redis or InnoDB Buffer Pool) takes **nanoseconds to microseconds**. Reading random pages from an SSD takes **tens of microseconds to milliseconds**, and spinning HDDs take **10+ ms per seek**. Once your dataset grows larger than RAM, uncached disk reads cause latency spikes—which is why **Caching and Redis** exist later in the course.

Here is the diagnostic order engineers follow before changing architecture:

```mermaid
flowchart TD
    S["High p99 Latency"] --> M{"Where is time spent?"}
    M -->|"App / CPU high"| A["Check Thread Pool, N+1, Sequential Calls"]
    M -->|"DB wait high"| D["Check Slow Query Log, Indexes, HikariCP Pool"]
    M -->|"Network high"| N["Check Payload Size, Region Distance, Retries"]
```

## Spring Boot connection

Never guess where time goes—measure it using **Spring Boot Actuator** and **Micrometer** (built into Spring Boot 3), and inspect SQL + HikariCP behavior.

Add `spring-boot-starter-actuator` in your Maven/Gradle dependencies, then turn on timing metrics and SQL observation in `application.properties`:

```properties
# Expose health and Micrometer HTTP timing metrics (restrict in production)
management.endpoints.web.exposure.include=health,metrics
management.metrics.distribution.percentiles-histogram.http.server.requests=true

# Spot N+1 queries in local development
spring.jpa.show-sql=true
spring.jpa.properties.hibernate.generate_statistics=true

# Tune HikariCP connection pool and detect leaked/slow connections
spring.datasource.hikari.maximum-pool-size=20
spring.datasource.hikari.connection-timeout=3000
```

Line-by-line explanation:
- `management.endpoints.web.exposure.include=health,metrics`: Enables `/actuator/metrics/http.server.requests`, showing real request counts and timing percentiles.
- `percentiles-histogram.http.server.requests=true`: Records latency buckets so monitoring tools (like Prometheus/Grafana) can compute **p95** and **p99**, not just averages.
- `spring.jpa.show-sql=true` + `hibernate.generate_statistics=true`: Prints SQL queries and how many statements ran per request in dev logs—if 1 HTTP call prints 51 `SELECT` statements, you immediately caught an N+1 query!
- `maximum-pool-size=20`: Raises the HikariCP MySQL connection pool from default `10` to `20` (still bounded so you don't overwhelm MySQL).
- `connection-timeout=3000`: Fails fast after `3 seconds` instead of hanging Tomcat threads indefinitely when the pool is full.

To fix **sequential application calls**, run independent I/O calls concurrently:

```java
CompletableFuture<Profile> profileFuture = CompletableFuture.supplyAsync(() -> profileClient.get(id));
CompletableFuture<List<Review>> reviewsFuture = CompletableFuture.supplyAsync(() -> reviewClient.getForUser(id));
CompletableFuture.allOf(profileFuture, reviewsFuture).join();
```

`CompletableFuture.allOf(...).join()` runs both calls at the same time, cutting total latency from `sum` (`T1 + T2`) down to `max(T1, T2)`.

## Real-world example

Imagine opening an e-commerce product page on a marketplace app (illustrative flow). Rendering the page requires 5 backend pieces: product title/price, seller rating, delivery estimate, active coupons, and customer reviews.

If the backend fetches those 5 pieces **sequentially** at `80 ms` each, total wait is `5 * 80 = 400 ms` before even assembling the response. Running independent lookups **in parallel** drops the wait closer to the slowest single call (`~80–100 ms`). Meanwhile, caching popular product prices in memory avoids hitting MySQL on every refresh.

## Trade-offs

- **Advantages of measuring first & optimizing targeted bottlenecks:** Maximum speedup per hour of engineering work; avoids premature distributed complexity and extra hosting bills.
- **Disadvantages of optimizing everything early:** Adds caching, async threads, extra infrastructure, and harder debugging for endpoints that only receive 5 requests/hour.
- **Alternative:** Over-provision larger hardware vertically (`Vertical Scaling`) temporarily for an urgent spike while you profile queries and fix indexes properly.
- **When to choose what:** Always start with **measurement + indexes + N+1 fixes** (zero extra servers needed). Only introduce caches, replicas, or queues once metrics prove a genuine capacity limit.

## Confusion trap

### Mistake 1: "The API is slow, so let's add more Spring Boot servers."
- **Wrong idea:** Slow response time automatically means Tomcat/CPU is full.
- **Correct idea:** If MySQL or a slow third-party payment API is the bottleneck, adding more Spring Boot servers sends even more concurrent load into that same bottleneck, causing connection-pool exhaustion and cascading timeouts.

### Mistake 2: "Average latency is 120 ms, so performance is great."
- **Wrong idea:** Mean latency represents every user's experience.
- **Correct idea:** Averages mask long tails caused by lock waits, cold caches, or deep queries. Always check **p95** and **p99** latency.

### Mistake 3: "Network calls are always slower than SSD reads."
- **Wrong idea:** Disk is local so it always beats the network.
- **Correct idea:** A network hop to a Redis node in the same data center rack (`< 1 ms`) is often faster than uncached random disk seeks or multi-table disk joins—whereas cross-continent network trips take `100+ ms`.

## Interview tip

**Interviewer question:** *"Our checkout API normally responds in 150 ms, but today users are waiting 3 seconds. How would you handle it?"*

**Strong answer:**
Do **not** jump straight to *"Add Redis and 5 microservices."* Follow a structured diagnosis:
1. Check **p95/p99 latency** vs **throughput**—did traffic spike, or did a slow step appear even at normal traffic?
2. Break the request timeline into **Network / App / DB / External API** using Actuator metrics or traces.
3. Inspect the **database** (slow query log, missing indexes, row lock contention, HikariCP active vs pending connections) and **downstream service timeouts**.
4. Only after naming the bottleneck, propose the matching fix (index/query tuning, connection pool fix, caching, or read replicas).

**Common follow-ups:**
- *"How would you reduce latency if 5 independent calls were adding up?"* (Parallelize with `CompletableFuture` or batch endpoints.)
- *"What happens if a database query starts timing out under load?"* (Leads to Timeouts, Retries, and Circuit Breakers later in the curriculum.)

## Key takeaways

1. **Latency** is time for one request (`ms`); **throughput** is requests completed per second (`req/s`).
2. **Averages hide slow tails**—always monitor **p95** and **p99** latency.
3. A **bottleneck** is the tightest component, and total system throughput cannot exceed the bottleneck's capacity.
4. Adding more app servers cannot fix a **database bottleneck**—it often makes it worse.
5. Database slowdowns commonly stem from **missing indexes, N+1 Hibernate queries, lock waits, or HikariCP pool exhaustion** (default `10` connections).
6. Network speed depends on **distance** (`< 3 ms` inside one data center vs `100+ ms` across continents) and **payload size**.
7. Measure with **Spring Boot Actuator & Micrometer** before adding complex infrastructure.
8. Parallelizing independent calls lowers total latency from the **sum** to the **slowest single call**.

## Quick check

### What is the difference between latency and throughput?
Latency is the time it takes to process one single request (e.g., `250 ms`), while throughput is how many total requests the system completes per second (e.g., `1,500 req/s`).

### Why should engineers track p95 and p99 instead of only the average latency?
An average can look low when 95% of requests are fast and 5% hang for several seconds due to lock waits or missing indexes. Percentiles expose how slow the worst user experiences actually are.

### If Spring Boot can handle 10,000 req/s and MySQL handles 1,000 req/s, what happens when you add 2 more Spring Boot servers?
System capacity stays capped at `1,000 req/s` because MySQL is the bottleneck, and the extra servers push even more concurrent queries at MySQL—increasing lock waits and HikariCP timeouts.

### Why does HikariCP's default 10-connection pool matter under slow queries?
If queries take 500 ms each, 10 connections can only run 20 queries per second total. Any extra incoming Tomcat threads block waiting for a free connection and eventually fail with `connection-timeout`.

### Is a network call always slower than reading from an SSD?
No—it depends on distance. A network round trip to Redis or a DB inside the same data center rack takes around `0.5–3 ms`, which can beat complex unindexed disk reads; cross-region internet calls take `100+ ms`.

### How do you cut latency when a controller needs data from 4 independent services?
Instead of calling them sequentially (paying the sum of all 4 latencies), execute the independent I/O calls in parallel using `CompletableFuture.allOf(...)` so you mostly wait for the slowest one.

## Next

**Module 3: API Design** — Before we scale to multiple servers with Load Balancers and Caches, let's design clean HTTP contracts so huge list payloads do not overload the database and network retries never charge a user twice.
