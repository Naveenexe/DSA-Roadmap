## What and why

Stages 1 through 4 gave us every core building block: load balancers, caches, read replicas, sharding, unique IDs, message queues, rate limiters, monitoring, and security. Now we enter **Stage 5: Case Studies**, where we assemble those pieces to design complete production systems from scratch.

Our first case study is a **URL Shortener** (like `tinyurl.com` or `bit.ly`). A user pastes a long link such as `https://shop.example.com/electronics/laptops?utm_source=newsletter&campaign=winter2026` and receives a compact 7-character link `https://sho.rt/a9Km2Qp`. Whenever anyone clicks `sho.rt/a9Km2Qp`, the browser redirects almost instantly to the original page.

Why is this a classic interview design problem? Even though shortening a string sounds tiny, at scale it tests **read-heavy caching (`100:1` ratio)**, **collision-free short code generation**, **cache penetration defense**, and **asynchronous click analytics** without slowing down redirects. All numbers below are **illustrative design assumptions**, not any specific company's internal figures.

## Functional and non-functional requirements

Before drawing boxes, narrow the problem scope in the first 3 minutes:

### Functional requirements
1. **Shorten a URL:** Given a valid `http`/`https` long URL, return a unique short link (with optional custom alias such as `sho.rt/spring-guide` and optional expiration date).
2. **Redirect visitors:** When someone visits `GET /{code}`, redirect them to the stored `long_url` (or return `404 Not Found` if missing or expired).
3. **Click analytics (basic):** Track total click count and recent daily clicks per short link without slowing down redirects.
4. **Delete or expire links:** Allow creators to delete links and automatically reject expired links.

### Non-functional requirements
- **Read-heavy workload:** Assume **100 reads for every 1 write** (`100:1`).
- **Ultra-low redirect latency:** `p99 < 20 ms` at the application/cache tier so links feel instant on mobile networks.
- **High availability (AP for redirects):** Redirects must stay up even during partial DB failovers (a brief 1-second delay showing a newly created link across replicas is fine; failing clicks on popular links is not).
- **Short & non-guessable codes:** `7` alphanumeric characters, hard to iterate (`1, 2, 3`) so competitors cannot scrape every customer URL.

## Estimation with arithmetic

Let's walk through capacity math explicitly using our **assumed baseline**:
- **New links created:** Assume **10 million new links per month**.
  - `10,000,000 / (30 × 86,400) ≈ 10,000,000 / 2,592,000 ≈ 3.86` -> roughly **4 writes/sec** average.
  - Assume `5x` peak bursts -> **20 writes/sec** peak.
- **Redirect traffic (100:1 read-to-write ratio):**
  - `4 writes/sec × 100 =` **400 redirects/sec** average.
  - During viral campaigns or `5x` bursts -> **2,000+ redirects/sec** peak (and easily `20,000/sec` if designing for a giant provider at `100M` links/month).
- **Storage over 5 years:**
  - Total records = `10M/month × 12 months × 5 years =` **600 million URLs**.
  - Assume each row (`short_code`, `long_url`, `user_id`, timestamps) takes **`500 bytes`**: `600,000,000 × 500 bytes =` **300 GB** raw data (+ ~`100 GB` for indexes = **`400 GB`** over 5 years—fits comfortably on a modest sharded MySQL setup or single beefy NVMe shard, though sharding prevents single-host I/O limits).
- **Cache memory (80/20 hot-set assumption):**
  - Assume daily traffic generates `~35M` redirects (`400 × 86,400`), and the **20% hottest active URLs** (say, `5 million` active links × `500 bytes`) take **`2.5 GB` of Redis RAM**—tiny and super cheap to keep 95%+ reads in memory!

## API design

Keep endpoints clean, RESTful, and versioned (except the public short redirect root path `/{code}`):

1. **Create short link:** `POST /api/v1/links` (requires auth or API key, rate-limited)

```json
// Request
{
  "longUrl": "https://docs.spring.io/spring-boot/reference/web/servlet.html",
  "customAlias": "boot-web",
  "expiresAt": "2027-12-31T23:59:59Z"
}

// Response (201 Created)
{
  "shortCode": "boot-web",
  "shortUrl": "https://sho.rt/boot-web",
  "longUrl": "https://docs.spring.io/spring-boot/reference/web/servlet.html",
  "expiresAt": "2027-12-31T23:59:59Z"
}
```

2. **Redirect visitor:** `GET /{code}`
   - Response: **`302 Found`** with header `Location: https://docs.spring.io/...` (or `404 Not Found` / `410 Gone` if expired).
3. **Fetch link analytics:** `GET /api/v1/links/{code}/stats` -> returns `{ "shortCode": "a9Km2Qp", "totalClicks": 14820 }`.

## Data model

Every shortened URL needs fast primary lookup by `short_code`:

```sql
CREATE TABLE short_links (
    id BIGINT PRIMARY KEY,              -- Unique numeric ID (Snowflake or Ticket Range)
    short_code VARCHAR(16) NOT NULL,    -- Base62 encoded code OR custom alias
    long_url VARCHAR(2048) NOT NULL,
    user_id BIGINT NULL,
    expires_at TIMESTAMP NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_short_code (short_code)
);
```

And in **Redis Cluster** (for `< 2 ms` lookups):
- Key: `link:{shortCode}` -> JSON or compact pipe-delimited string `https://...|epochExpiry` (TTL = e.g. `24 hours` or until `expires_at`).
- Negative cache key for nonexistent codes: `link:{badCode}` -> `"__NULL__"` with short `60-second` TTL.

## Simple design

On Day 1, one Spring Boot container plus one MySQL instance handles `4 writes/sec` and `400 reads/sec` easily:

```mermaid
flowchart TD
    U["Visitor / Creator"] --> App["Spring Boot App"]
    App --> DB[("Single MySQL DB")]
```

Step by step: `POST /api/v1/links` inserts a row into `short_links`, and `GET /{code}` runs `SELECT long_url FROM short_links WHERE short_code = ?` and returns `HTTP 302`.

## What breaks as traffic grows

At `20,000+ redirects/sec` during viral social launches or attacker probes, four cracks appear inside the simple design:

1. **MySQL read saturation:** A single hot link shared by a celebrity hits MySQL thousands of times per second on the exact same row, burning disk/CPU while clicks lock rows if we run `UPDATE short_links SET clicks = clicks + 1` synchronously!
2. **Random short code collision race:** Generating random 7-char strings and running `SELECT` before `INSERT` wastes DB round trips and breaks under concurrency when two servers pick the same code between `SELECT` and `INSERT`.
3. **Sequential IDs leak volume:** Using auto-increment `1, 2, 3 -> b, c, d` lets anyone guess every link ever shortened and count your exact daily creation volume!
4. **Cache penetration attack:** Bots requesting millions of random non-existent codes (`/zzz991x`) miss Redis every single time and hammer MySQL with `404` queries!

## Final architecture

To absorb high read bursts cleanly and protect the database, layer **API Gateway rate limiting**, **Redis Cluster caching**, **sharded MySQL**, and **asynchronous Kafka click tracking**:

```mermaid
flowchart TD
    V["Visitors & Creators"] --> GW["API Gateway (Rate Limit + TLS)"]
    GW --> App["Stateless Spring Boot Pods"]
    App -->|"1. Fast lookup (< 2ms)"| RC[("Redis Cluster")]
    App -->|"2. Miss / Write"| DB[("Sharded MySQL (by short_code)")]
    App -->|"3. Async click event"| K[("Kafka Topic: clicks")]
    K --> Worker["Analytics Worker"] --> ADB[("Click / Analytics Store")]
```

Notice how reads and writes stay separated cleanly: `95%+` of `GET /{code}` hits never touch MySQL or wait on analytics writes!

## Deep dive 1: Collision-free 7-character Base62 code generation

Why **7 characters of Base62** (`0–9`, `a–z`, `A–Z`)? Let's do the math:
- `62` characters per slot.
- `62^7 = 3,521,614,606,208` (**~3.52 trillion** unique codes!). Even at `1,000` new links/sec non-stop, 3.52 trillion lasts over **110 years**!

How do we turn a unique number into a Base62 code with **zero DB collision checks**?
Compare three strategies:

1. **Hash (`MD5`/`SHA-256`) + take first 7 Base62 chars:** Two URLs *can* collide on the first 42 bits, forcing DB retries and failing when the same user wants two distinct links for one URL.
2. **Pre-generated Key Service (KGS) or Range Allocation:** A central Ticket DB hands each Spring Boot pod non-overlapping blocks of `10,000` numbers (`1,000,000..1,009,999`) into JVM memory! Zero collisions, zero DB checks per short link!
3. **Scrambling sequential IDs (non-guessable):** Before Base62 encoding `id = 1000042`, scramble its bits with a fixed reversible permutation (a small **Feistel network** / XOR-multiply bijection) OR append `2` random Base62 salt characters. Example Base62 walk-through for `id = 125`:
   - `125 / 62 = 2` remainder `1` (`alphabet[1] = 'b'`)
   - `2 / 62 = 0` remainder `2` (`alphabet[2] = 'c'`) -> Base62 = `"cb"` (pad or offset starting ID at `100,000,000,000` so every generated code starts cleanly at 7 characters!).

```mermaid
flowchart TD
    TDB[("Ticket DB / Range Allocator")] -->|"Lease block [100B..100B+9999]"| Pod["App Pod RAM Counter"]
    Pod -->|"Next unique ID -> Scramble bits"| Enc["Base62 Encode -> 7 chars (e.g. a9Km2Qp)"]
    Enc -->|"Zero collision check needed!"| DB[("Save to Sharded MySQL")]
```

## Deep dive 2: Redirect caching (`301` vs `302`) and async click analytics

Why does the redirect HTTP status code matter so much?

- **`301 Moved Permanently`:** Tells Chrome/Safari *"Cache this redirect forever locally!"* Next time the user clicks `sho.rt/a9Km2Qp`, the browser goes straight to the destination URL **without hitting your servers**. Great for cutting server bills, **bad if you need accurate click analytics or fast link updates**!
- **`302 Found` (Temporary Redirect):** Tells the browser to ask your server every visit so you count **every single click** and honor link deletions/expirations immediately!

And never run `UPDATE short_links SET clicks = clicks + 1` during the `GET /{code}` HTTP request—row locks on one viral link would freeze thousands of concurrent redirects! Instead, check Redis (`< 2 ms`), emit a tiny `ClickEvent` onto **Kafka** asynchronously (or in-memory micro-batch), and return `302` right away:

```mermaid
sequenceDiagram
    participant B as Visitor Browser
    participant App as Spring Boot App
    participant R as Redis Cluster
    participant K as Kafka Click Topic
    B->>App: GET /a9Km2Qp
    App->>R: GET link:a9Km2Qp
    R-->>App: Cache HIT (long_url) in 1ms
    App--)K: Async send ClickEvent(a9Km2Qp, userAgent, ipHash)
    App-->>B: HTTP 302 Found (Location: https://...)
```

## Failure handling

Let's examine four production failure modes cleanly:

```mermaid
flowchart TD
    Req["GET /unknown1"] --> L1["L1 Local Caffeine Cache (hot keys)"]
    L1 -->|"Miss"| Redis["Redis Cluster"]
    Redis -->|"Cached __NULL__ (60s)"| E404["Return 404 Fast (Protects MySQL!)"]
    Redis -->|"Miss"| DB[("MySQL Shard")]
    DB -->|"Not found"| SaveNull["Write __NULL__ TTL 60s to Redis -> 404"]
```

1. **Cache penetration (malicious random 404 floods):** Store a `"__NULL__"` marker in Redis for `60 seconds` (or keep an in-memory **Bloom Filter** front guard) so repeated scans of `/bad999` never hit MySQL!
2. **Viral hot key overwhelming one Redis shard:** Mirror ultra-hot short links for `5 seconds` inside each Spring Boot pod's local **Caffeine L1 cache**, shielding Redis primaries completely during celebrity shares.
3. **Database shard scaling:** Shard `short_links` cleanly by `hash(short_code)` so every redirect knows the exact shard in one step.
4. **Malicious/phishing destinations:** Validate URL schemes (`http`/`https` only—block `javascript:` XSS payloads!), enforce rate limits on `POST /api/v1/links`, and asynchronously screen newly shortened URLs against blocklists (such as Google Safe Browsing).

## How to present it in a 45-minute interview

- **0–5 min:** Clarify requirements (custom alias? expiry? click analytics? `100:1` read-heavy? `301` vs `302` choice!).
- **5–10 min:** Quick math (`4 writes/s`, `400 reads/s`, `600M` rows ≈ `300 GB` in 5 years, `2.5 GB` hot cache).
- **10–25 min:** API + Schema (`UK` on `short_code`), simple design -> final scaled diagram (`Gateway -> App -> Redis -> Sharded MySQL` + `Kafka` analytics).
- **25–38 min:** Deep dive into **Base62 Range Allocation + bit scrambling** (no `SELECT` collision loop!) and **`302` + async Kafka click aggregation**.
- **38–45 min:** Walk through **cache penetration (`__NULL__` / Bloom filter)**, **hot-key L1 caching**, rate limiting link creation, and security (`javascript:` rejection).

## Spring Boot connection

Implementing fast `302` redirect lookup with Redis caching and safe URL scheme validation:

```java
@RestController
public class RedirectController {

    private final LinkLookupService lookupService;
    private final KafkaTemplate<String, ClickEvent> kafkaTemplate;

    public RedirectController(
            LinkLookupService lookupService,
            KafkaTemplate<String, ClickEvent> kafkaTemplate) {
        this.lookupService = lookupService;
        this.kafkaTemplate = kafkaTemplate;
    }

    @GetMapping("/{code:[a-zA-Z0-9_-]{4,16}}")
    public ResponseEntity<Void> redirect(
            @PathVariable String code,
            HttpServletRequest req) {
        String longUrl = lookupService.resolveActiveUrl(code);
        if (longUrl == null) {
            return ResponseEntity.notFound().build();
        }
        // Asynchronous fire-and-forget click event; never block redirect on DB writes.
        kafkaTemplate.send("link-clicks", code, new ClickEvent(code, Instant.now(), req.getRemoteAddr()));
        return ResponseEntity.status(HttpStatus.FOUND)
            .location(URI.create(longUrl))
            .build();
    }
}
```

```java
@Service
public class LinkLookupService {

    private final ShortLinkRepository repo;

    public LinkLookupService(ShortLinkRepository repo) {
        this.repo = repo;
    }

    @Cacheable(value = "shortLinks", key = "#code")
    public String resolveActiveUrl(String code) {
        // Note: configure RedisCacheManager with a short TTL for null/missing entries or return an Optional wrapper.
        return repo.findByShortCode(code)
            .filter(link -> link.getExpiresAt() == null || link.getExpiresAt().isAfter(Instant.now()))
            .map(ShortLink::getLongUrl)
            .orElse(null);
    }
}
```

Line by line:
- Path regex `{code:[a-zA-Z0-9_-]{4,16}}` prevents short-link route conflicts with `/api/...` or `/actuator/...`.
- `HttpStatus.FOUND` (`302`) ensures browsers revisit your service so analytics capture clicks cleanly (swap to `MOVED_PERMANENTLY` `301` only when zero analytics and maximum CDN/browser offloading are desired).
- `@Cacheable(value = "shortLinks", key = "#code")` checks Redis automatically before falling back to MySQL; pair `RedisCacheConfiguration` with null-value caching or explicit `"__NULL__"` sentinels to prevent penetration floods.

## Real-world example

Services like **Bitly** and **TinyURL** shorten long marketing, SMS, and social links into compact 7-character domains while serving massive read-to-write ratios (`50:1` to `100:1+`) and real-time click dashboards. The architecture above is an **illustrative design** built from standard distributed systems primitives (Redis caching, range-allocated Base62 IDs, sharded relational storage, and Kafka event pipelines), rather than claiming proprietary internals of any single vendor.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Redirect code | **`302 Found`** | `301 Moved Permanently` | `302` tracks clicks accurately & honors deletes immediately; `301` saves server hits via browser cache |
| Short code generation | **Range IDs + scramble + Base62** | Random string + DB retry | Range+Base62 guarantees zero collisions in RAM; random retry needs DB round trips |
| Missing codes | **Short-TTL `"__NULL__"` cache / Bloom filter** | Direct DB query on miss | Stops bots from flooding MySQL on fake codes; adds tiny memory/false-positive check |
| Storage | **MySQL sharded by `short_code`** | NoSQL KV (DynamoDB / Cassandra) | Sharded MySQL gives clean SQL/ACID custom aliases; DynamoDB scales writes effortlessly with simple key-value model |

## Confusion trap

### Mistake 1: Checking code uniqueness with `SELECT` then `INSERT` without a UNIQUE constraint
**Wrong idea:** "Generate a random 7-char code, run `existsByCode`, and if false, `save()`!"
**Correct idea:** Two pods generating the same code 1 ms apart both pass `existsByCode == false`, then collide on insert! Either enforce `UNIQUE KEY uk_short_code` with retry handling, or better, use pre-allocated **range counters + Base62** so duplicates are impossible.

### Mistake 2: Updating click counts synchronously inside the MySQL `short_links` row
**Wrong idea:** "Run `UPDATE short_links SET clicks = clicks + 1` inside `GET /{code}` so counts stay 100% live."
**Correct idea:** A viral link getting `5,000` clicks/sec will serialize on one InnoDB row lock and freeze redirects! Push click events onto **Kafka** and batch-aggregate counts asynchronously.

### Mistake 3: Forgetting `301` browser caching breaks click tracking and link edits
**Wrong idea:** "Always return `301` because it means permanent redirect."
**Correct idea:** Browsers cache `301` aggressively on disk; once cached, neither your click analytics nor destination-URL updates will run on repeat clicks from that browser. Use `302` whenever analytics or link mutability matters.

## Interview tip

Lead right away with the **read-heavy ratio (`100:1`)** and **redirect latency goal**:
> Because URL shorteners are dramatically read-heavy (`100:1`), I optimize `GET /{code}` for `< 20 ms` redirects using **Redis Cluster + L1 hot-key caching**, `"__NULL__"` cache-penetration guards, **`302 Found`** for accurate tracking, and asynchronous **Kafka** click events so redirects never touch SQL locks. For writes (`POST /links`), I lease non-overlapping numeric ranges per app pod, scramble IDs to avoid predictable sequential links, and **Base62 encode** into 7 characters (`~3.52 trillion` unique codes) with zero collision retries.

Follow-up question to expect:
- *"What if someone passes `javascript:alert(1)` as `longUrl`?"* Always validate scheme (`http` or `https` only) before storing or redirecting!

## Key takeaways

1. A URL Shortener is an **extremely read-heavy (`~100:1`)** key-value system prioritizing ultra-fast `< 20 ms` redirect reads.
2. **7 characters of Base62** (`0–9`, `a–z`, `A–Z`) yield `~3.52 trillion` unique URLs (`62^7`).
3. Lease numeric **ID ranges per pod + scramble bits + Base62** so short codes generate in RAM with zero DB collision checks and aren't trivially guessable.
4. Keep `95%+` of redirects in **Redis Cluster** (plus short L1 Caffeine cache for viral hot links) and shard MySQL by `short_code` hash for hundreds of millions of rows.
5. Defend against **cache penetration** (fake `/random` 404 scans) using short-TTL `"__NULL__"` cache entries or a Bloom filter.
6. Choose **`302 Found`** when you need click analytics and fast link expiration, or **`301`** only when maximizing browser caching and offloading traffic.
7. Record clicks asynchronously over **Kafka** so `UPDATE clicks = clicks + 1` never creates MySQL row-lock bottlenecks on redirects.

## Quick check

### Why encode IDs in Base62?
Base62 uses `62` URL-safe characters (`0–9`, `a–z`, `A–Z`), packing huge numbers into ultra-short `7`-character strings (`62^7 ≈ 3.52 trillion` unique combinations).

### Should you return `301` or `302` for click analytics?
Return **`302 Found`**, because browsers cache `301` permanently and skip hitting your server on repeat clicks, breaking analytics and immediate deletions.

### Why is generating random codes and checking `SELECT` before `INSERT` flawed?
Even with a `SELECT` check, concurrent pods can pick the same code milliseconds apart and fail—plus DB round trips slow down link creation. Range-allocated counters + Base62 eliminate collisions in RAM.

### How do you stop fake random 404 URLs from overwhelming MySQL?
Cache missing keys as short-TTL `"__NULL__"` entries in Redis (or guard lookups with an in-memory Bloom filter) so invalid probes return `404` without hitting the database.

### Why shouldn't `GET /{code}` run `UPDATE short_links SET clicks = clicks + 1` directly?
Simultaneous clicks on a viral short link contend on the exact same database row lock, stalling redirects; emitting click events asynchronously to Kafka keeps redirects fast.

### Why scramble sequential range IDs before Base62 encoding?
Purely sequential Base62 codes (`1, 2, 3 -> b, c, d`) let outsiders iterate all stored links and inspect your exact daily creation rate.

## Next

Next: **Rate Limiter** — in our URL Shortener, we placed a rate limiter in front of `POST /links` so bots cannot exhaust our short-code space or spam phishing links. Now let's open up that box and design a **Distributed Rate Limiter** handling tens of thousands of checks per second across multiple gateway nodes!
