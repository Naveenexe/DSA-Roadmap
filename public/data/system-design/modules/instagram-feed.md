## What and why

In our previous case study (WhatsApp), fanning out one chat message to a `256`-member group took milliseconds. Now imagine designing **Instagram Feed**: when an everyday user with `300` followers posts a photo, showing it in `300` home feeds is easy. What happens when a footballer with **50 million followers** posts **one** photo—and `50 million` users expect to see it near the top of their timeline in `< 200 ms`?

Notice the core tension:
- Fetching posts on the fly (`Fan-out on Read`) runs a massive `WHERE author_id IN (500 followees) ORDER BY created_at DESC` query on every feed open—crushing databases!
- Pushing every new post into every follower's precomputed inbox (`Fan-out on Write`) flies cleanly for normal users (`300` Redis pushes), yet explodes into **50 million async writes** for one celebrity selfie!

Solving this **Celebrity Problem** cleanly—using a **Hybrid Fan-out**, **cursor pagination**, **ID-only Redis timelines**, and **S3 + CDN media**—makes social feeds scale smoothly. All scale numbers below are **illustrative design assumptions**, not any company's internal figures.

## Functional and non-functional requirements

### Functional requirements
1. **Create post:** Upload image/video (`S3` + CDN) with caption and tags.
2. **Follow / Unfollow users:** Maintain social graph (`follower -> followee`).
3. **Read home feed:** Return reverse-chronological (or ranked) posts from followed accounts with smooth **cursor pagination** (`infinite scroll`).
4. **Like / Comment counts (lightweight display):** Show recent likes/comments quickly alongside each post.

### Non-functional requirements
- **Read-heavy & fast:** Feed loads must finish in **`< 200 ms`** (`p95`).
- **AP availability priority:** Slight delay (`2–10 seconds`) before a friend's brand-new photo appears in followers' timelines is totally fine; failing feed loads is not!
- **Memory efficiency:** Caching feeds for millions of users cannot store full post text or image URLs redundantly per follower.

## Estimation with arithmetic

Let's walk through capacity using our **assumed baseline**:
- **Feed reads:** Assume **100 million feed reads per day** (roughly **1,157 reads/sec** -> `~1,200 reads/sec` average; `5x` evening peak ≈ **`6,000 reads/sec`**).
- **New photo posts:** Assume **2 million new posts per day** (`~23 writes/sec` average, `120/sec` peak).
- **Media storage (S3 + CDN):**
  - Assume each post stores resized JPEG/WebP copies totaling **`2 MB`**.
  - Daily media = `2,000,000 × 2 MB =` **`4 TB/day`** (`~1.46 PB/year` in S3 Object Storage, fronted globally by CDN edges!).
- **Feed cache RAM (Redis):**
  - Store **only the latest `500` `post_id`s** (`8 bytes` each!) per active DAU (`assume 20M active daily readers`).
  - `20,000,000 × 500 × 8 bytes =` **`80 GB`** of raw `post_id` data (+ ZSET overhead ≈ **`~160 GB`** across a modest Redis Cluster!). Storing full `1 KB` post JSON inside every follower's feed would bloat that to **`10 TB+`**!

## API design

1. **Pre-sign media upload:** `POST /api/v1/media/upload-url` -> `{ uploadUrl, mediaKey }`.
2. **Publish post:** `POST /api/v1/posts`

```json
// Request
{ "mediaKey": "posts/2026/12/u42-991a.webp", "caption": "Sunset walk!" }
// Response (201 Created)
{ "postId": 982104412, "createdAt": "2026-12-10T18:30:00Z" }
```

3. **Read paginated home feed (Cursor Pagination!):** `GET /api/v1/feed?cursor=982104400&limit=20`

```json
{
  "items": [
    { "postId": 982104390, "authorId": 77, "mediaCdnUrl": "https://cdn.example/...", "caption": "...", "likeCount": 142 }
  ],
  "nextCursor": "982104110"
}
```

## Data model

Separate graph, posts, cached feed IDs, and media cleanly:

```sql
CREATE TABLE posts (
    post_id BIGINT PRIMARY KEY,        -- Time-ordered Snowflake ID
    author_id BIGINT NOT NULL,
    media_key VARCHAR(255) NOT NULL,
    caption VARCHAR(2200),
    created_at TIMESTAMP NOT NULL,
    INDEX idx_author_time (author_id, post_id DESC)
);

CREATE TABLE follows (
    follower_id BIGINT NOT NULL,
    followee_id BIGINT NOT NULL,
    is_celebrity_followee BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (follower_id, followee_id),
    INDEX idx_followee (followee_id)    -- Fan-out workers query "who follows author X?" fast!
);
```

And in **Redis Cluster**:
- **User Feed Cache (`ZSET` storing IDs only):** `feed:{userId}` -> scores = `post_id` (or epoch ms), members = `"982104390"`, capped at top `500` items!
- **Celebrity Outbox (`ZSET` per mega-account):** `celeb:{authorId}` -> recent `100` `post_id`s by that celebrity.
- **Post Hydration Cache (`String`/`Hash`):** `post:{postId}` -> serialized post JSON (caption, CDN URL, author handle).

## Simple design

On Day 1, `GET /feed` runs a SQL `JOIN` / `IN` query across `follows` and `posts`, sorting the latest 20 posts live:

```mermaid
flowchart TD
    R["Reader"] --> App["Spring Boot Feed App"]
    App --> DB[("Single MySQL (posts + follows)")]
    R -.->|"Photos"| S3[("S3 + CDN")]
```

## What breaks as traffic grows

Four scaling walls hit quickly as followers and posts grow:

1. **`IN (500 followees)` query meltdown:** Every single feed scroll runs a massive multi-shard SQL scatter-gather sorting thousands of posts across shards!
2. **Celebrity 50M fan-out storm:** If pure `Fan-out on Write` runs when a celebrity posts (`50M` followers), Kafka workers perform **50 million Redis `ZADD` writes** for ONE photo—lagging ordinary users' posts by 20 minutes!
3. **Offset pagination skips & duplicates:** Calling `GET /feed?page=3&size=20` with `SQL OFFSET 40` skips or repeats photos whenever 3 new posts arrive while the user scrolls! Always use **Cursor Pagination** (`WHERE post_id < lastSeenPostId`).
4. **Full-object duplication bloat:** Copying full captions, avatars, and like counts into `50,000` followers' Redis feeds wastes terabytes of RAM and shows stale captions after edits!

## Final architecture

Use **Kafka asynchronous fan-out**, **Hybrid Push + Pull**, **ID-only Redis Sorted Sets**, **Post Hydration Cache**, and **S3 + CDN**:

```mermaid
flowchart TD
    Post["Author POST /posts"] --> App["Post Service"]
    App -->|"Save metadata"| DB[("Sharded Posts / Follows DB")]
    App -->|"Publish postCreated"| K[("Kafka: posts")]
    K --> FW["Hybrid Fan-out Workers"]
    FW -->|"Normal (< 50k followers): push IDs"| RF[("Redis Feed Cache (IDs only)")]
    FW -->|"Celebrity (>= 50k): 1 write"| RC[("Redis Celebrity Outbox")]
    Reader["Reader GET /feed"] --> FS["Feed Service"]
    FS -->|"Merge Feed IDs + Followed Celebs"| RF
    FS --> RC
    FS -->|"Hydrate 20 Post IDs"| PC[("Redis Post Cache + DB")]
```

## Deep dive 1: Hybrid Fan-out (Solving the Celebrity Problem)

Compare the two pure models and see why **Hybrid** wins cleanly:

1. **Fan-out on Write (Push):** When User A (`300` followers) posts `postId = 982`, Kafka fan-out workers look up User A's `300` followers (`idx_followee`), and push `982` into `feed:{followerId}` in Redis (trimming each list to top `500`). **Result:** `GET /feed` reads `feed:{userId}` in `< 5 ms`! *Weakness:* crashes or lags terribly when User B has **50 million followers**!
2. **Fan-out on Read (Pull):** Keep zero precomputed follower lists; pull each followee's latest posts dynamically when the reader opens the app. *Result:* Zero write amplification for celebrities, **yet** slow `100–500 ms` scatter-gather reads if a normal user follows `800` friends!
3. **Hybrid Fan-out (Best of Both):** Set a follower threshold (for example, `50,000` followers):
   - **Normal accounts (`< 50k` followers):** **Push** `post_id` into active followers' `feed:{userId}` asynchronously via Kafka (`fast 5 ms reads` for 99% of authors!).
   - **Celebrities (`>= 50k` followers):** Write ONLY once into `celeb:{authorId}` (skipping `50M` follower writes!). When Alice opens `GET /feed`, `Feed Service` reads Alice's precomputed `feed:{aliceId}` AND pulls recent IDs from the tiny handful (say `3–5`) of celebrities Alice follows (`celeb:{messi}`, `celeb:{nasa}`), merging & sorting top `20` in memory in `< 10 ms`!

```mermaid
flowchart TD
    Evt["Kafka: New Post by Author X"] --> Check{"Author X followers >= 50,000?"}
    Check -->|"No (Normal user)"| Push["Push post_id to each active follower's feed:{id} ZSET"]
    Check -->|"Yes (Celebrity!)"| Pull["Append 1 entry to celeb:{authorX} ONLY (merge on read!)"]
```

## Deep dive 2: ID-Only Cache, Hydration, and Cursor Pagination

Watch how `GET /feed?cursor=982104400&limit=20` executes cleanly step by step:

```mermaid
sequenceDiagram
    participant R as Reader App
    participant FS as Feed Service
    participant RF as Redis Feed + Celebs
    participant PC as Redis Post Cache
    R->>FS: GET /feed?cursor=982104400&limit=20
    FS->>RF: ZREVRANGEBYSCORE feed:alice (top 20 < cursor)
    FS->>RF: Check 3 followed celeb:{id} ZSETs (< cursor)
    Note over FS: Merge & pick top 20 post_ids
    FS->>PC: MGET post:{id1} ... post:{id20}
    Note over FS: Fetch any missing IDs from Sharded MySQL
    FS-->>R: 20 hydrated posts + nextCursor
```

Notice two huge wins in this flow:
1. **Storing ONLY `post_id`s in `feed:{userId}`** cuts Redis RAM by 95% AND guarantees that if an author edits a caption or deletes a photo, updating/deleting the **single** `post:{postId}` entry updates *every* follower's feed immediately without scanning millions of ZSETs!
2. **Cursor pagination (`cursor = last post_id`):** Using `ZREVRANGEBYSCORE(feedKey, cursor - 1, -inf, 0, 20)` ensures smooth endless scrolling—new incoming posts above `cursor` never shift page 2 rows down or cause duplicate photos!

## Failure handling

```mermaid
flowchart TD
    Issue["Feed Edge Cases"] --> I1["Inactive user opens app after 60 days -> Cache evicted; rebuild lazily from follows + posts DB"]
    Issue --> I2["User unfollows someone -> Filter unfollowed ID or remove on next feed trim"]
    Issue --> I3["Redis Feed Cache down -> Fallback to Fan-out on Read for top 50 recent followees"]
```

1. **Cold/inactive user eviction:** Keeping `feed:{userId}` in Redis for users who haven't opened the app in `90 days` wastes RAM! Only push fan-outs to **recently active users** (say, active in past 14–30 days) with TTL `14 days`; if an inactive user returns after 2 months, build their feed once via a fallback DB pull!
2. **Author deletes a post:** Mark `deleted = true` in MySQL and remove/tombstone `post:{postId}` in Redis; `Feed Service` silently skips any `post_id` whose hydrated post is missing/deleted instead of crashing!
3. **Media resilience:** Upload originals/resized thumbnails directly via S3 pre-signed URLs and deliver images over a **CDN** so image bytes never touch Spring Boot Feed servers!

## How to present it in a 45-minute interview

- **0–5 min:** Scope posting photos, following, reverse-chronological/ranked feed, cursor pagination, and media via S3+CDN.
- **5–10 min:** Quick math (`100M reads/day ≈ 1,200/sec`, `2M posts/day × 2 MB = 4 TB/day` S3 media, `80–160 GB` Redis for ID-only caches).
- **10–25 min:** Explain why pure SQL `IN` melts down -> present **Kafka Hybrid Fan-out -> Redis ID-only ZSETs -> Post Cache Hydration + S3/CDN**.
- **25–38 min:** Raise the **Celebrity Problem yourself** before the interviewer asks! Walk through **Push (`<50k`) vs Pull (`>=50k`)** merge + **Cursor Pagination** + **ID-only storage**.
- **38–45 min:** Cover inactive-user cache eviction (TTL + lazy rebuild), post deletions, ranking hook (swap sort score from timestamp to ML relevance score later), and media CDN fallback.

## Spring Boot connection

In Spring Boot, Kafka fan-out workers write IDs into Redis `ZSET`s (`ZSetOperations`), capped at 500 items so timelines never grow unbounded:

```java
@Component
public class FeedFanoutWorker {

    private final FollowRepository followRepo;
    private final StringRedisTemplate redis;

    public FeedFanoutWorker(FollowRepository followRepo, StringRedisTemplate redis) {
        this.followRepo = followRepo;
        this.redis = redis;
    }

    @KafkaListener(topics = "post-created", groupId = "feed-fanout-workers")
    public void onPostCreated(PostCreatedEvent event) {
        if (event.followerCount() >= 50_000) {
            // Celebrity path: write ONLY to celebrity outbox (merged on read!).
            String celebKey = "celeb:" + event.authorId();
            redis.opsForZSet().add(celebKey, String.valueOf(event.postId()), event.postId());
            redis.opsForZSet().removeRange(celebKey, 0, -101); // Keep newest 100
            return;
        }
        // Normal user path: fan out postId (NOT full post JSON!) to active followers.
        List<Long> activeFollowers = followRepo.findActiveFollowerIds(event.authorId());
        for (Long followerId : activeFollowers) {
            String key = "feed:" + followerId;
            redis.opsForZSet().add(key, String.valueOf(event.postId()), event.postId());
            redis.opsForZSet().removeRange(key, 0, -501); // Cap timeline at 500 IDs
        }
    }
}
```

Line by line:
- Checking `event.followerCount() >= 50_000` avoids issuing millions of Redis `ZADD` calls for a single celebrity upload.
- `redis.opsForZSet().add(key, String.valueOf(event.postId()), event.postId())` uses the chronological Snowflake `postId` as both member and ZSET score—so reverse-chronological cursor queries (`reverseRangeByScore`) work natively in `O(log N)`!
- `removeRange(..., 0, -501)` trims old entries cleanly so each user's Redis timeline never exceeds `500` IDs.

## Real-world example

Large social timelines (including **Instagram**, **X/Twitter**, and **LinkedIn**) have publicly discussed mixing precomputed timeline pushes with on-demand celebrity pulls—plus separating lightweight post ID caches from media CDNs and post-hydration caches. The design above is an **illustrative design** built from standard distributed caching, Kafka fan-out, and cursor-pagination building blocks rather than claiming any specific proprietary production layout.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Timeline strategy | **Hybrid Push + Celebrity Pull** | Pure Push or Pure Pull | Keeps reads `< 10 ms` for 99% of posts without stalling queues on 50M-follower celebrities |
| Feed cache payload | **`post_id`s only + Post Cache hydration** | Full post JSON inside every `feed:{userId}` | Cuts Redis RAM ~95% and keeps edits/deletes instant; adds 1 fast batched `MGET` hydration step |
| Pagination | **Cursor-based (`?cursor=postId`)** | `OFFSET` / `LIMIT` | Zero duplicate/skipped posts when live posts arrive; cannot jump straight to arbitrary "Page 14" |

## Confusion trap

### Mistake 1: Pushing a celebrity's post into 50 million followers' Redis feeds
**Wrong idea:** "Kafka is fast, so pushing 50 million `ZADD` commands per post is fine."
**Correct idea:** A single popular celebrity post triggers `50M` Redis writes and saturates fan-out queues for everyone else! Push only for normal accounts (`< 50k` followers) and **pull-merge** celebrity outboxes at read time.

### Mistake 2: Caching full post JSON (caption, image URLs, likes) inside every follower's feed list
**Wrong idea:** "Avoid the extra `MGET` hydration call by copying the entire `PostDto` into every follower's `feed:{id}` list!"
**Correct idea:** Duplicating `1 KB` post JSON across thousands of followers multiplies Redis RAM by 100x AND makes editing captions or deleting a post require hunting down millions of cached feeds! Store **only `post_id`s** in `feed:{userId}` and hydrate from a single shared `post:{id}` cache.

### Mistake 3: Caching feeds forever for dormant users who haven't logged in for months
**Wrong idea:** "Every registered user gets a permanent `feed:{userId}` kept updated in Redis."
**Correct idea:** On a platform with `200M` registered accounts and `20M` daily users, pushing updates to `180M` dormant feeds wastes `90%` of write CPU and RAM! Expire inactive feed keys (e.g., 14–30 day TTL) and rebuild lazily when dormant users return.

## Interview tip

**Raise the Celebrity Problem yourself** before the interviewer even asks! Walk smoothly through the three options:
> Pure **Fan-out on Read** melts down SQL with `IN (...)` joins; pure **Fan-out on Write** delivers `< 5 ms` reads yet chokes queues when a 50M-follower celebrity posts. So I use **Hybrid Fan-out**: asynchronously push **only `post_id`s** (never full JSON) via Kafka to active followers' Redis `ZSET`s for normal users, pull-merge high-follower celebrity outboxes on `GET /feed?cursor=...`, hydrate posts via a shared `post:{id}` Redis `MGET` cache, and serve all photos/videos through **S3 + CDN**.

Follow-up question to expect:
- *"How would you evolve this from reverse-chronological order to an ML-ranked feed?"* Explain precomputing a slightly wider candidate pool (`e.g. 200` recent IDs), scoring candidates asynchronously or in a Ranking service feature store, and caching the ranked cursor window briefly!

## Key takeaways

1. Social feeds are strongly read-heavy (`~1,200+ reads/sec` vs `23 writes/sec` assumed) and tolerate `1–5s` eventual propagation.
2. **Fan-out on Write** gives fast reads (`< 10 ms`) yet collapses on high-follower **celebrities**; **Fan-out on Read** handles celebrities cleanly yet slows normal feed loads.
3. **Hybrid Fan-out** pushes normal accounts (`< 50k` followers) asynchronously via Kafka and pulls/merges celebrity outboxes at read time.
4. Store **only `post_id`s** in each user's Redis `feed:{userId}` `ZSET` (capped at ~500 entries) and hydrate post bodies via a shared `post:{id}` cache so RAM stays lean and edits/deletes update cleanly.
5. Always use **Cursor Pagination (`?cursor=postId`)** so new arriving posts never duplicate or skip items while scrolling.
6. Skip writing feeds for long-dormant accounts (use TTL + lazy rebuild on login) and store all heavy images/videos in **Object Storage (S3) + CDN**.

## Quick check

### What is the major weakness of pure Fan-out on Write?
**High follower counts (the Celebrity Problem):** when an account with tens of millions of followers makes one post, pushing into every follower's feed cache generates tens of millions of writes and clogs fan-out queues.

### What is kept inside each user's Redis `feed:{userId}` cache, and why?
**Only `post_id`s** (with chronological/score sorting in a ZSET, capped at ~500 items)—never full post payloads—saving huge amounts of Redis RAM and ensuring caption edits or post deletions update in one place.

### How does Hybrid Fan-out merge celebrity posts cleanly?
Normal accounts push `post_id`s asynchronously to followers' `feed:{userId}` caches, while celebrities write once to `celeb:{authorId}`; on `GET /feed`, the Feed Service reads `feed:{userId}` plus the few celebrities that user follows and merges top items in RAM.

### Why use Cursor Pagination instead of `OFFSET`/`LIMIT` on a live social feed?
Because new posts arrive continuously at the top of the feed; `OFFSET` shifts positions and returns duplicate or skipped posts when scrolling to page 2, whereas a `cursor` anchored on `post_id`/timestamp stays exact.

### How do you avoid wasting Redis RAM on 100 million inactive users?
Give `feed:{userId}` keys a TTL (e.g., 14–30 days), skip pushing fan-outs to dormant accounts, and rebuild their timeline lazily from the database when they log back in.

### Where are photos and videos stored and served in Instagram Feed?
Stored as compressed assets in **Object Storage (S3)** and delivered globally through a **CDN**, never inside database rows or Redis feed lists.

## Next

Next: **YouTube** — Instagram Feed served photos (`~2 MB`) from S3 + CDN; what happens when users upload **`1 GB` raw videos** that must be transcoded into multiple resolutions (`360p`, `720p`, `1080p`, `4K`) and streamed smoothly over flaky mobile networks without buffering?
