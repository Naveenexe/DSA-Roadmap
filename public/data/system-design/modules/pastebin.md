## What and why

In our previous two case studies, we built a **URL Shortener** (short code -> redirect link) and a **Rate Limiter** (protecting endpoints at scale). Now let's design **Pastebin**: users paste blocks of text—logs, stack traces, JSON snippets, or scripts up to **10 MB**—pick an optional expiration (`1 hour`, `7 days`, `never`) and visibility (`Public`, `Unlisted`, `Private`), and share a compact link like `paste.dev/k8Qm2Lp`.

At first glance, Pastebin looks identical to a URL Shortener! Spot the **one massive difference** right away: a short link stores a `100-byte` URL string, whereas a paste stores **kilobytes to 10 MB of raw text**.

What breaks if we copy the URL Shortener schema blindly and dump multi-megabyte text blobs straight into a MySQL `TEXT` column? Within months, terabytes of cold text blobs crush InnoDB RAM caches, slow MySQL backups to a crawl, and bloat storage bills 10x! Following our **Object Storage** rule—**metadata in the database, bytes in object storage**—keeps the system fast, cheap, and clean. All numbers below are **illustrative design assumptions**, not any specific site's internal metrics.

## Functional and non-functional requirements

### Functional requirements
1. **Create a paste:** Accept text (`1 byte` up to `10 MB` max), optional title/language, visibility (`PUBLIC`, `UNLISTED`, `PRIVATE`), and optional expiry (`10m`, `1h`, `7d`, `never`), returning a short URL `https://paste.dev/{key}`.
2. **Read a paste:** `GET /api/v1/pastes/{key}` returns the text if valid and permitted (`404` if missing or expired; `403` if private to another user).
3. **Delete & Auto-Expire:** Creators can delete pastes anytime, and expired pastes disappear cleanly without leaking storage forever.

### Non-functional requirements
- **Read-heavy (smaller ratio than URL shortener):** Assume **10:1 read-to-write** ratio (`10` reads per paste created).
- **Low read latency:** `< 100 ms` for popular pastes via cache/CDN.
- **High durability:** Once a paste returns `201 Created`, text must not disappear before its `expires_at` timestamp.
- **Abuse & cost safety:** Rate-limit creation and bound max paste size (`<= 10 MB`) so bots cannot fill buckets with spam.

## Estimation with arithmetic

Let's calculate storage and traffic carefully using our **assumed baseline**:
- **Write traffic:** Assume **1 million new pastes per day**.
  - `1,000,000 / 86,400 ≈` **12 writes/sec** average (`5x` peak ≈ **60 writes/sec**).
- **Read traffic (10:1 read-to-write ratio):**
  - `12 × 10 =` **120 reads/sec** average (`5x` peak ≈ **600 reads/sec**, or higher when viral snippets hit Hacker News / Reddit!).
- **Storage growth (the real bottleneck!):**
  - Assume average paste size = **`10 KB`** (some `500 B` stack traces, some `500 KB` logs).
  - Daily bytes = `1,000,000 × 10 KB =` **`10 GB / day`**.
  - Yearly bytes = `10 GB × 365 ≈` **`3.65 TB / year`**.
  - **5-year total = `18.25 TB`** raw text! Storing `18 TB` in MySQL OLTP rows is expensive and slow; storing `18 TB` compressed (`~3x` gzip shrink -> **`~6 TB`**) in Amazon S3 Object Storage costs pennies per GB!
- **Metadata DB size (5 years):**
  - `365M pastes/year × 5 = 1.825 billion rows` × `200 bytes` metadata each ≈ **`365 GB`** (comfortably sharded across a few MySQL shards, completely free of heavy text blobs!).
- **Cache memory (hot 20% small pastes):**
  - Cache popular pastes under `64 KB` in Redis (`~500K` active hot keys × `10 KB` = **`5 GB` RAM**).

## API design

1. **Create paste:** `POST /api/v1/pastes`

```json
// Request
{
  "title": "Spring Boot Hikari timeout log",
  "content": "2026-12-10 ERROR HikariPool-1 - Connection is not available...",
  "visibility": "UNLISTED",
  "ttlSeconds": 604800
}

// Response (201 Created)
{
  "key": "k8Qm2Lp",
  "url": "https://paste.dev/k8Qm2Lp",
  "sizeBytes": 4280,
  "expiresAt": "2026-12-17T18:00:00Z"
}
```

2. **Read paste:** `GET /api/v1/pastes/{key}` -> returns JSON metadata + content (or redirects/streams raw text from CDN/S3 for huge pastes!).
3. **Delete paste:** `DELETE /api/v1/pastes/{key}` (requires owner authentication; returns `204 No Content`).

## Data model

Keep relational metadata compact and push text bytes to Object Storage:

```sql
CREATE TABLE pastes (
    short_key VARCHAR(16) PRIMARY KEY,     -- Base62 key (from range-allocated ID)
    storage_path VARCHAR(255) NOT NULL,    -- S3 object key: "pastes/2026/12/k8Qm2Lp.txt.gz"
    size_bytes INT NOT NULL,
    visibility VARCHAR(16) NOT NULL,       -- PUBLIC, UNLISTED, PRIVATE
    owner_id BIGINT NULL,                  -- For delete & PRIVATE ownership check
    expires_at TIMESTAMP NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_expires_at (expires_at)      -- Fast batch lookup for cleanup sweeper!
);
```

Notice `INDEX idx_expires_at (expires_at)`—we need this index specifically so the background expiration cleaner finds expired rows in milliseconds without full-table scans across 1.8 billion rows!

## Simple design

Initially, one Spring Boot app accepts the paste, saves text to Object Storage, records metadata in MySQL, and caches small reads in Redis:

```mermaid
flowchart TD
    U["User"] --> App["Spring Boot Paste App"]
    App --> C[("Redis Cache (hot small pastes)")]
    App --> DB[("Metadata DB (key, path, expiry)")]
    App --> S3[("Object Storage (raw text bytes)")]
```

## What breaks as traffic grows

At `1 million pastes/day` and `18 TB` over 5 years, four problems emerge quickly:

1. **Double lookup latency on reads:** Every cache miss must check `Metadata DB` first (for `expires_at` and `visibility` permissions), *then* fetch the payload from `S3` (`+30 ms`).
2. **`10 MB` payloads stall app server threads:** Reading and forwarding hundreds of concurrent `10 MB` pastes through Spring Boot Tomcat pods consumes gigabytes of JVM heap and network bandwidth!
3. **Orphaned S3 files bleed storage money:** When pastes expire or a user hits `DELETE`, deleting *only* the MySQL `pastes` row leaves `10 TB` of dead text files sitting inside S3 paying monthly storage fees forever!
4. **Abuse & malicious scraping:** Bots spam `POST /pastes` to host phishing pages or stolen password dumps, or scrape sequential keys (`1, 2, 3`) for unlisted pastes.

## Final architecture

Add **API Gateway rate limiting**, **CDN caching** for large popular public/unlisted snippets, **sharded Metadata DB**, **compressed Object Storage**, and a two-stage **Cleanup Pipeline**:

```mermaid
flowchart TD
    U["Users"] --> GW["API Gateway (Rate Limit + 10MB cap)"]
    GW --> App["Stateless Spring Boot Pods"]
    App -->|"AuthZ + Hot <64KB hit"| RC[("Redis Cluster")]
    App -->|"Metadata + Expiry check"| DB[("Sharded MySQL (by short_key)")]
    App -->|"Gzipped text / Large pre-signed URL"| S3[("Object Storage (S3)")]
    S3 -->|"Public/Unlisted reads"| CDN["CDN Edge Cache"]
    Cleaner["@Scheduled Sweeper / Lifecycle"] -->|"Delete expired S3 + DB rows"| S3
    Cleaner --> DB
```

## Deep dive 1: Write & Read pipeline (avoiding missing blobs and caching smartly)

Notice the **ordering** when creating a paste (`POST /api/v1/pastes`): **ALWAYS upload compressed bytes to S3 BEFORE inserting the metadata row in MySQL!**

Why? Suppose we reversed the order: MySQL commits first, then S3 times out 5 ms later—now `paste.dev/k8Qm2Lp` exists in the DB pointing to a **non-existent S3 file** (`500` errors on every read!). Uploading to S3 first means if DB commit fails, we leave an unreferenced temp object that S3 Lifecycle sweeps cleanly in 24 hours—users never see broken links!

Also handle sizes smartly on **read**:
- **Small hot pastes (`<= 64 KB`, ~90% of snippets):** Gzip-compress (`~3x` smaller!) and cache the body straight in **Redis** alongside metadata (`1` hop, `< 3 ms`!).
- **Huge pastes (`1 MB–10 MB`):** Do *not* shove 10 MB strings into Redis (it evicts thousands of hot `5 KB` pastes!). Instead, cache only metadata in Redis and either return a **short-lived S3/CDN pre-signed GET URL** (`PRIVATE`) or redirect/stream via CDN (`PUBLIC`/`UNLISTED`).

```mermaid
sequenceDiagram
    participant C as Reader Browser
    participant App as Paste Service
    participant R as Redis Cluster
    participant DB as Sharded MySQL
    participant S3 as Object Storage
    C->>App: GET /api/v1/pastes/k8Qm2Lp
    App->>R: Check cached metadata + body
    alt Cache Miss
        App->>DB: SELECT * FROM pastes WHERE short_key = ?
        DB-->>App: metadata (path, expires_at, visibility)
        Note over App: Verify not expired & owner if PRIVATE
        App->>S3: Fetch gzipped text object
        S3-->>App: Decompressed text
        App->>R: Cache if size <= 64 KB
    end
    App-->>C: 200 OK (paste content)
```

## Deep dive 2: Expiration and orphan cleanup without leaks

How do we enforce `expires_at` strictly while preventing `18 TB` of expired files from lingering forever?

Use **two complementary layers**:

1. **Lazy enforcement on read (instant accuracy):** Whenever `GET /{key}` reads metadata (from Redis or MySQL), check **`if (expiresAt != null && now > expiresAt)`**! Immediately return **`404 Not Found` (or `410 Gone`)** so an expired paste is **never readable** even one second past expiry, and optionally emit a `PasteExpired` cleanup event!
2. **Active background sweeper (cost reclamation):** A `@Scheduled` batch job queries `SELECT short_key, storage_path FROM pastes WHERE expires_at < NOW() LIMIT 500` using `idx_expires_at`! Look closely at the **deletion order**:
   - **Delete from S3 FIRST (`deleteObjects` batch)!**
   - **Then delete from MySQL** (and evict Redis)!
   - Why S3 first? Because if MySQL deletes first and the cleaner crashes before deleting S3, the S3 file becomes an invisible **orphan** costing money forever! If S3 deletes first and MySQL delete crashes, the cleaner sees the same `expires_at < NOW()` row on its next run and finishes cleanly (`S3 DELETE` is idempotent!).

```mermaid
flowchart TD
    Read["GET /pastes/k8Q"] --> Check{"expires_at < NOW()?"}
    Check -->|"Yes (Lazy Guard)"| Gone["Return 404 immediately!"]
    Job["@Scheduled Batch Sweeper"] --> Query["Select 500 rows WHERE expires_at < NOW()"]
    Query --> DelS3["1. Batch Delete S3 Objects (idempotent)"]
    DelS3 --> DelDB["2. Delete DB Rows + Evict Redis"]
```

For large fixed buckets (e.g., all `7-day` pastes placed under prefix `ttl-7d/...`), you can even offload deletion entirely to **S3 Lifecycle Rules** so S3 purges objects automatically at zero compute cost!

## Failure handling

```mermaid
flowchart TD
    Risk["Production Failure Scenarios"] --> F1["S3 writes OK, MySQL insert crashes -> 24h Lifecycle sweeps unlinked object"]
    Risk --> F2["Random invalid /pastes/xyz flood -> Cache __NULL__ 60s in Redis"]
    Risk --> F3["Paste > 10MB or spam burst -> Reject 413 Payload Too Large & 429 at Gateway"]
```

1. **S3 succeeds, DB fails:** Tag initial writes or keep a nightly reconciliation / S3 lifecycle check so orphaned unconfirmed blobs auto-expire.
2. **Private paste leak (`IDOR`):** For `visibility == PRIVATE`, verify `paste.ownerId == currentUserId` before returning data or generating a GET pre-signed URL—**never** serve `PRIVATE` pastes on public unauthenticated CDN URLs!
3. **Cache penetration:** Cache missing keys as `"__NULL__"` in Redis for `60s` so invalid key scans never slam Sharded MySQL.
4. **Payload abuse:** Enforce `spring.servlet.multipart.max-file-size` / `10 MB` cap at the API Gateway (`413 Payload Too Large`) and rate limit creation per user/IP (`429`).

## How to present it in a 45-minute interview

- **0–5 min:** Highlight immediately how Pastebin differs from URL Shortener (`10 KB–10 MB` payloads vs `100 B` URLs, `10:1` vs `100:1`, visibility/expiry rules).
- **5–10 min:** Show the `18.25 TB` 5-year storage math (`1M/day × 10 KB`) proving **why MySQL BLOBs fail** and why Object Storage + gzip compression wins.
- **10–25 min:** API + compact MySQL `pastes` metadata table (`idx_expires_at`), simple design -> scaled diagram (`Gateway -> App -> Redis (<64KB) -> Sharded MySQL + S3 + CDN`).
- **25–38 min:** Deep dive into **S3-before-DB write order**, **hybrid small-paste Redis cache vs large-paste S3/CDN**, and **lazy read expiry + S3-first `@Scheduled` orphan sweeper**.
- **38–45 min:** Discuss `PRIVATE` authorization checks (no public CDN for private pastes!), `10 MB` size limits, rate limiting, and random/scrambled Base62 keys.

## Spring Boot connection

Using AWS SDK v2 `S3Client` for paste bytes plus a `@Scheduled` cleaner that deletes S3 objects **before** metadata rows:

```java
@Service
public class PasteExpirationCleaner {

    private final PasteRepository pasteRepo;
    private final S3Client s3Client;
    private final String bucket = "pastebin-blobs-prod";

    public PasteExpirationCleaner(PasteRepository pasteRepo, S3Client s3Client) {
        this.pasteRepo = pasteRepo;
        this.s3Client = s3Client;
    }

    @Scheduled(fixedDelay = 60_000)
    public void purgeExpiredPastes() {
        List<PasteEntity> expired = pasteRepo.findTop500ByExpiresAtBefore(Instant.now());
        for (PasteEntity paste : expired) {
            // 1. Delete S3 object FIRST (idempotent; retryable if DB delete fails next).
            s3Client.deleteObject(DeleteObjectRequest.builder()
                .bucket(bucket)
                .key(paste.getStoragePath())
                .build());
            // 2. Now safely delete metadata row (also evict Redis cache!).
            pasteRepo.deleteById(paste.getShortKey());
        }
    }
}
```

Line by line:
- `@Scheduled(fixedDelay = 60_000)` waits 60 seconds after the previous sweep completes, querying batches of `500` expired pastes via `idx_expires_at` (in multi-pod production, wrap with **ShedLock** from Stage 2 so only 1 pod sweeps at a time!).
- `s3Client.deleteObject(...)` runs **before** `pasteRepo.deleteById(...)`: S3 returns success even if an object was already removed, guaranteeing zero permanent orphan blobs on crashes.
- For high-throughput deletion (`500` objects at once), upgrade single `deleteObject` calls to S3's batch `deleteObjects` (up to `1,000` keys per HTTP call!).

## Real-world example

Developers routinely use **Pastebin**, **GitHub Gist**, and internal engineering snippet portals to share crash stack traces, Dockerfiles, and JSON logs via short URLs without pasting 500-line walls of text into chat rooms. The architecture above is an **illustrative design** applying standard object storage (`S3`), Base62 range keys, Redis metadata/small-blob caching, and scheduled batch expiration rather than proprietary details of Pastebin.com.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Text byte storage | **Object Storage (S3) + gzip** | MySQL `LONGTEXT` BLOBs | S3 keeps DB tiny, fast, and 10x cheaper; adds a second network lookup on cache miss |
| Cleanup strategy | **Lazy read check + `@Scheduled` S3-first sweeper** | Lazy read check only | Lazy + sweeper blocks expired reads at second 0 *and* stops orphaned terabytes from billing forever |
| Large paste reads (`> 1 MB`) | **CDN / S3 pre-signed URL** | Cache everything in Redis | Preserves precious Redis RAM for hot `< 64 KB` snippets |
| Key generation | **Scrambled Base62 range IDs** | Incremental `1, 2, 3` | Prevents outsiders from enumerating unlisted pastes sequentially |

## Confusion trap

### Mistake 1: Deleting the MySQL metadata row *before* deleting the S3 file
**Wrong idea:** "`pasteRepo.deleteById(key)` first, then delete the S3 object afterward."
**Correct idea:** If the cleaner pod crashes between MySQL delete and S3 delete, **no DB record remembers that S3 file anymore**—creating a permanent paid orphan! Always delete the S3 object first (or enqueue an explicit delete outbox task), then delete DB metadata.

### Mistake 2: Putting `10 MB` pastes straight into MySQL or Redis
**Wrong idea:** "Store paste text in a MySQL `LONGTEXT` column and `@Cacheable` the entire entity in Redis."
**Correct idea:** `18 TB` of raw text destroys MySQL backups and InnoDB buffer efficiency, while caching a few thousand `5 MB` blobs evicts hot items from Redis! Keep text in **Object Storage** and cache only small (`<= 64 KB`) popular pastes in Redis.

### Mistake 3: Serving `PRIVATE` pastes through open public CDN URLs
**Wrong idea:** "Put all S3 pastes behind a public CloudFront distribution for speed."
**Correct idea:** Public CDN URLs allow anyone who guesses or receives the CDN path to bypass authentication! Only serve `PUBLIC`/`UNLISTED` pastes via public CDN (or enforce signed CDN cookies/short-lived GET pre-signed URLs after Spring Security ownership checks for `PRIVATE` pastes).

## Interview tip

Start by explicitly connecting **URL Shortener** and **Pastebin**, then call out what changes:
> Pastebin reuses the **URL Shortener's** scrambled Base62 key generation, Redis read caching, and gateway rate limiting—yet **one requirement changes the storage architecture completely**: storing up to `10 MB` of text (`~18 TB` over 5 years at `1M pastes/day`). So I split **metadata in sharded MySQL** (`short_key`, `storage_path`, `visibility`, `expires_at` with an expiry index) from **gzipped text bytes in Object Storage (S3)**. On writes, upload to S3 **before** committing MySQL; on reads, enforce lazy `expires_at` checks and cache hot `< 64 KB` pastes in Redis; on expiration, delete S3 objects **before** deleting DB rows so zero orphan files leak storage budget.

Follow-up question to expect:
- *"What if multiple pods run your `@Scheduled` cleanup job simultaneously?"* Wrap the sweeper with **ShedLock** (or `FOR UPDATE SKIP LOCKED`) so two pods don't sweep identical batches!

## Key takeaways

1. Pastebin shares URL Shortener key generation (`Base62` range IDs) and read caching, yet differs drastically because payloads reach **`10 KB–10 MB`** (`~18 TB` over 5 years).
2. Store **metadata in sharded MySQL** and **gzipped paste content in Object Storage (S3)**—never bloat OLTP SQL tables with multi-megabyte text blobs.
3. Upload to **S3 before committing MySQL** so a failed upload never leaves a broken link in the database.
4. Keep Redis RAM lean by caching only small hot pastes (`<= 64 KB`), serving large reads via CDN or short-lived pre-signed URLs.
5. Enforce expiration cleanly with **two layers**: instant **lazy check on read** (`404` if `now > expires_at`) plus a **`@Scheduled` batch sweeper** (with `idx_expires_at` and ShedLock).
6. **Delete S3 objects BEFORE deleting MySQL metadata** (and evicting Redis) so crashes never strand invisible orphan files in S3.
7. Protect `PRIVATE` pastes with Spring Security ownership verification and short-lived pre-signed URLs rather than public CDN URLs.

## Quick check

### Why should you NOT store large paste text directly inside the main MySQL `pastes` table?
Millions of multi-kilobyte/megabyte text rows (`~18 TB` over 5 years) push hot index pages out of InnoDB RAM, bloat replication and backup windows, and cost far more per GB than Object Storage.

### How is paste expiration enforced accurately without permanent orphan files?
Combine a **lazy `expires_at` check on every read** (returning `404` immediately once expired) with a **`@Scheduled` batch sweeper** (indexed on `expires_at`) that deletes expired S3 objects **before** removing the MySQL metadata row.

### What goes wrong if you delete the MySQL metadata row before deleting the S3 object?
If the process crashes right after deleting the database row, no metadata remains pointing to the S3 file—leaving an orphaned file in Object Storage that accrues storage bills forever.

### Why upload text bytes to S3 *before* inserting the metadata row in MySQL?
If S3 upload fails, no broken metadata row exists for users to click; if MySQL fails after S3 succeeds, a lifecycle policy cleans up the unreferenced blob cleanly.

### How do you keep Redis from filling up with a few 10 MB pastes?
Cache only metadata and small hot pastes (`<= 64 KB`) in Redis, while routing huge (`> 1 MB`) pastes via CDN or short-lived S3 pre-signed URLs.

### Can `PRIVATE` pastes use unrestricted public CDN links?
No. `PRIVATE` pastes must pass backend authentication and `ownerId` authorization checks first, then return content directly or via a very short-lived (`~60s`) pre-signed URL.

## Next

Next: **Notification Service** — after designing read-heavy URL shorteners, fast Redis rate limiters, and S3-backed pastebins, how do we design a high-throughput **Notification Service** delivering millions of push notifications, SMS messages, and emails reliably without spamming users or blocking callers?
