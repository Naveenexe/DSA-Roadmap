## What and why

In our previous case study (Zomato), we balanced fast restaurant search against strongly consistent payments and rider tracking. Now look back at **YouTube** and compare it with **Netflix**—a classic interview follow-up!

YouTube handles constant unpredictable uploads (`500 hours/day`) from millions of creators. **Netflix** streams a **curated, pre-encoded studio catalog** (`~15,000` movies and episodes) to tens of millions of paying subscribers simultaneously at **tens of terabits/sec**, tracks exact **resume-watching bookmarks** (`34m:12s`) across TVs and phones, and refuses to go down even if personalization servers crash!

Two architectural ideas make subscription streaming work at massive scale:
1. **Cleanly separate Control Plane (accounts, playback URLs, bookmarks) from Data Plane (CDN carrying 100% of video bytes).**
2. **Design for Failure (`Chaos Engineering`):** If the ML recommendation engine crashes at 9 PM Friday, users still press Play cleanly using circuit-breaker fallbacks!

All scale numbers below are **illustrative design assumptions**, not Netflix's private internal specs.

## Functional and non-functional requirements

### Functional requirements
1. **Browse catalog:** Render personalized home rows (`Continue Watching`, `Trending Now`, `Top 10`) in `< 200 ms`.
2. **Stream smoothly:** Authenticate subscription + region rights, pick the optimal nearby CDN node, and play adaptive HD/4K video without buffering.
3. **Resume position:** Save playback timestamps periodically (`PUT /progress/{titleId}`) so pausing on a TV resumes seamlessly on a phone.

### Non-functional requirements
- **Massive egress bandwidth (`25+ Tbps`):** Application servers handle **zero video bytes**; edge CDNs placed close to ISPs carry 99% of bits.
- **High availability (`AP` for browsing & playback UX):** Never fail the whole home screen because one personalization microservice times out!
- **Low start latency:** Playback starts in `< 1–2 seconds`.

## Estimation with arithmetic

Let's walk through capacity using our **assumed baseline**:
- **Concurrent video egress:** Assume **5 million concurrent viewers** watching at **5 Mbps** average bitrate (`~HD/4K mix`).
  - `5,000,000 × 5 Mbps = 25,000,000 Mbps =` **`25 Tbps`**! No cloud backend server tier can push `25 Tbps` cheaply across internet transit—pushing cached chunks straight from ISP-hosted CDN servers is mandatory.
- **Bookmark / Progress writes:**
  - Assume every active viewer checkpoints playback position once every **`60 seconds`**: `5,000,000 / 60 ≈` **`83,333 writes/sec`** continuously! Notice how massive `83k writes/sec` is compared to browse reads—requiring Redis / partitioned wide-column storage rather than single-primary MySQL!
- **Pre-encoded catalog size:**
  - Assume `15,000` titles × `5` audio/subtitle tracks × `5` adaptive bitrates ≈ `~50–100 GB` per title ≈ **`~1.5 PB`** total catalog—small enough that the hottest `20%` of titles can be **pushed to CDN edges off-peak** (`3 AM`)!

## API design

1. **Load home screen:** `GET /api/v1/home` -> returns precomputed rows (with fallback rows if ML times out!).
2. **Start playback (Control Plane decision):** `GET /api/v1/play/{titleId}`

```json
// Response (200 OK)
{
  "titleId": "mov_8812",
  "resumeSeconds": 2052,
  "drmLicenseUrl": "https://drm.example/license",
  "manifestUrl": "https://oca-mum-04.cdn.example/mov_8812/master.m3u8",
  "fallbackManifestUrls": ["https://oca-bom-09.cdn.example/mov_8812/master.m3u8"]
}
```

3. **Save playback position:** `PUT /api/v1/progress/{titleId}` -> `{ "positionSeconds": 2112 }` (`204 No Content`).

## Data model

- **Catalog & Subscriptions (Sharded SQL / Read Replicas + Heavy Redis Cache):** `titles(title_id PK, metadata_json, allowed_regions)`, `subscriptions(user_id PK, plan, status, valid_until)`.
- **Resume Progress (Write-heavy Partitioned Store / Cassandra + Redis Cache):**

```sql
CREATE TABLE watch_progress (
    user_id BIGINT,
    title_id VARCHAR(32),
    position_seconds INT,
    updated_at TIMESTAMP,
    PRIMARY KEY ((user_id), title_id)
);
```

- **Precomputed Home Rows Cache:** `home:{userId}` in distributed Redis / EVCache (`JSON list of title IDs per row`, computed offline/async so `GET /home` avoids slow live ML inference!).

## Simple design

Initially, one backend handles login, lists movies from MySQL, and serves video files straight from a cloud storage origin:

```mermaid
flowchart TD
    V["Viewer App"] --> API["Backend App"]
    API --> DB[("Catalog + Progress DB")]
    API -->|"Proxies 25 Tbps!"| Origin[("Origin Media Server")]
```

## What breaks as traffic grows

At `5 million` concurrent viewers and `83,000 progress updates/sec`:
1. **Origin / Cloud transit collapse:** Serving `25 Tbps` out of one region's cloud buckets exhausts cross-country ISP links and causes constant evening buffering!
2. **Slow ML ranking blocks the home screen:** If `Recommendation Service` stalls at 9:00 PM Friday, `GET /home` hangs for 10 seconds and fails with `504`, locking users out of clicking Play!
3. **`83k/sec` progress writes lock MySQL:** Updating `watch_progress` synchronously in one relational table saturates InnoDB WAL and slows down subscription checks.
4. **Regional AWS outage:** An availability-zone or whole-region failure disconnects millions of viewers unless traffic drains smoothly to healthy backup regions.

## Final architecture

Separate the **Multi-Region Control Plane (Spring Boot APIs + Circuit Breakers + Redis/Cassandra)** from the **Edge Data Plane (CDN / Open Connect Appliances pre-filled off-peak inside ISPs)**:

```mermaid
flowchart TD
    V["Viewer TV / Phone"] -->|"1. Control: /home, /play, /progress"| GW["API Gateway (Multi-Region)"]
    GW --> Play["Playback Steering & Subs"] --> DB[("Catalog / Subs Cache + DB")]
    GW --> Rec["Home Service (Circuit Breaker)"] --> RecCache[("Precomputed Recs Cache")]
    GW --> Prog["Progress Service"] --> Cass[("Redis + Cassandra (83k/s)")]
    Origin[("Encoded Studio Master S3")] -->|"2. Off-peak prefill (3 AM)"| CDN["ISP CDN Edge Racks"]
    V -->|"3. Data: Stream 25 Tbps chunks"| CDN
```

## Deep dive 1: Control Plane steering vs Off-Peak Edge CDN Prefilling

Unlike YouTube (where random videos arrive every second and CDNs cache reactively on first watch), Netflix knows *exact* release dates weeks ahead (`Stranger Things Season 5 drops Friday 12 AM!`).

Trace how **Off-Peak Prefilling** and **Playback Steering** work together cleanly:
1. **Studio Encoding (days before release):** Raw studio masters encode calmly into dozens of adaptive bitrates, HDR/Dolby profiles, and audio tracks (`360p` to `4K`) inside S3 origin buckets.
2. **Off-Peak CDN Push (`2 AM–5 AM`):** Dedicated CDN servers placed **directly inside local Internet Service Providers (ISPs)** download new releases and predicted regional hits at night when ISP fiber links sit quiet—saving expensive daytime transit! Notice that keeping video chunks directly inside the user's local ISP network cuts cross-internet backbone hops completely, eliminates middle-mile congestion during 8 PM prime time, and keeps playback crisp even when national transit links saturate.
3. **Live Playback Steering (`GET /play/{id}`):** When a user in Pune clicks Play, the Spring Boot Control Plane checks `subscriptions` (Redis/DB), looks up which nearby ISP CDN edges currently hold that file with spare CPU/network headroom, and hands the player a ranked list of **CDN URLs** (`Primary Edge` + `Backup Edge`)! All `25 Tbps` of video segments stream straight from the ISP edge rack `15 km` away!

```mermaid
sequenceDiagram
    participant U as Viewer TV
    participant API as Playback Service
    participant E1 as Local ISP Edge 1
    participant E2 as Backup Regional Edge 2
    U->>API: GET /play/mov_8812
    API-->>U: 200 OK (primary=E1, fallback=E2, resume=2052s)
    U->>E1: Stream 4s chunks starting at 2052s
    Note over E1: E1 slows or drops!
    U->>E2: Seamless switch to Backup Edge E2 (zero UI error!)
```

## Deep dive 2: Resilience, Circuit Breakers, and Graceful Fallbacks

Netflix famously runs **Chaos Monkey** (shutting down live production instances randomly during business hours!) to force engineers to verify fallbacks work automatically.

Look at what happens when `GET /home` builds the home screen inside a Spring Boot service using **Resilience4j `@CircuitBreaker` + `@Bulkhead`**:

```mermaid
flowchart TD
    Home["GET /home (userId)"] --> CB{"ML Personalized Service Healthy?"}
    CB -->|"Closed (< 150ms)"| ML["Fresh Personalized Rows"]
    CB -->|"Open / Timeout"| Cache{"Nightly Precomputed Cache?"}
    Cache -->|"Hit"| Night["Slightly Older Personalized Rows"]
    Cache -->|"Miss"| Pop["Global Popular Top-50 Fallback (L1 RAM)"]
```

- **Best case:** Personalized ranking returns fresh dynamic rows in `< 100 ms`.
- **Degraded level 1 (Circuit Breaker Open):** Fall back in `< 2 ms` to yesterday's nightly batch-computed `home:{userId}` cached in Redis.
- **Degraded level 2 (Redis unreachable too):** Fall back in `< 0.1 ms` to an in-process **L1 Caffeine list of Global Top 50 Popular Titles** (`Stranger Things`, `Top Movies`)—so the viewer *always* sees titles and presses Play!

## Failure handling

```mermaid
flowchart TD
    Risk["Production Streaming Risks"] --> R1["ISP Edge Rack A stalls -> Player switches seamlessly to Edge Rack B"]
    Risk --> R2["Bookmark DB lags at 83k/s -> Buffer in Redis & skip if non-critical"]
    Risk --> R3["AWS Region Outage -> Geo-DNS shifts Control Plane to healthy Region"]
```

Notice how each failure path keeps video playing smoothly without kicking paying subscribers off screen:

1. **83k/sec Bookmark (`PUT /progress`) protection:** Write progress immediately to **Redis** (`progress:{userId}:{titleId}`, fast RAM) or partitioned **Cassandra**, and coalesce/debounce updates so writing `10` checkpoints in 10 minutes writes cleanly without choking relational tables. If the bookmark service experiences a brief outage, playback still starts cleanly from `0` instead of returning an error screen!
2. **Multi-region failover:** Keep Control Plane microservices (`Auth`, `Catalog`, `Playback Steering`) stateless across `2+` active cloud regions with replicated account/subscription stores; DNS and edge health routing shift new requests cleanly from an unhealthy AWS region to a healthy neighboring region in seconds.
3. **No cascading dependency bloat:** Keep `/play` completely isolated from Billing history, Recommendations, and Analytics via Resilience4j **Bulkheads** and strict timeouts so Play stays above `99.99%` availability even during heavy Friday-night traffic spikes or auxiliary microservice deployments.
4. **Continuous Chaos Testing:** Regularly test region drain drills and kill individual personalization/telemetry pods during daytime traffic (Chaos Engineering) to confirm Popular Top-50 fallbacks activate cleanly under real production traffic.

## How to present it in a 45-minute interview

- **0–5 min:** Contrast cleanly with YouTube right away (**curated pre-encoded catalog** vs user uploads!), scope browsing, adaptive playback, resume bookmarks, and high availability.
- **5–10 min:** Quick math (`5M concurrent × 5 Mbps = 25 Tbps` video egress via CDN; `83,333/sec` bookmark progress writes in Redis/Cassandra).
- **10–25 min:** Draw **Control Plane** (`API Gateway -> Subs/Playback/Home/Progress Services`) clearly separated from **Data Plane** (`Studio Origin -> Off-peak prefill -> ISP CDN Edges -> Player`).
- **25–38 min:** Deep dive into **Off-Peak CDN Prefill + Playback Steering (with multi-CDN player fallback)** AND **Resilience4j Circuit Breakers + Multi-Tier Fallbacks (`ML -> Precomputed -> Popular Top 50`)**.
- **38–45 min:** Discuss debouncing `83k/s` watch progress, Chaos Monkey failure testing, multi-region Control Plane failover, and DRM token signing.

## Spring Boot connection

Spring Boot control-plane services pair **Resilience4j `@CircuitBreaker` + `@Bulkhead`** with a rock-solid popular-titles fallback:

```java
@Service
public class HomeBrowseService {

    private final RecommendationClient recClient;
    private final StringRedisTemplate redis;
    private final List<TitleCard> popularTop50Fallback;

    public HomeBrowseService(
            RecommendationClient recClient,
            StringRedisTemplate redis,
            List<TitleCard> popularTop50Fallback) {
        this.recClient = recClient;
        this.redis = redis;
        this.popularTop50Fallback = popularTop50Fallback;
    }

    @Bulkhead(name = "homeRecs")
    @CircuitBreaker(name = "homeRecs", fallbackMethod = "fallbackHome")
    public List<TitleCard> getHomeRow(long userId) {
        return recClient.fetchPersonalizedRows(userId);
    }

    public List<TitleCard> fallbackHome(long userId, Throwable ex) {
        // Level 1 fallback: precomputed Redis snapshot; Level 2 fallback: static L1 Top 50!
        String cached = redis.opsForValue().get("home:precomputed:" + userId);
        return cached != null ? TitleCard.parseList(cached) : popularTop50Fallback;
    }
}
```

Line by line:
- `@Bulkhead` + `@CircuitBreaker` protect `GET /home` threads from hanging if the downstream ML ranking engine slows down under Friday evening spikes.
- `fallbackHome` degrades gracefully without returning an HTTP `500`—checking precomputed Redis recommendations first, and falling straight back to in-memory `popularTop50Fallback` if even Redis drops!

## Real-world example

**Netflix** publicly documented two landmark engineering systems mirrored in our architecture: **Open Connect** (placing custom high-capacity video caching appliances directly inside partner ISPs and pre-filling popular releases off-peak to serve massive global bandwidth smoothly) and **Chaos Monkey / Chaos Engineering** (proactively killing instances in production to verify statelessness, circuit breakers, and fallbacks work continuously). The Spring Boot Control Plane + Redis/Cassandra snippet layout above is an **illustrative design** built on standard distributed patterns.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| CDN filling | **Off-peak predictive prefill + reactive cache** | Reactive pull-only CDN | Saves massive daytime ISP transit and cold misses; requires predicting popular regional titles |
| Home degradation | **Circuit Breaker -> Precomputed -> Popular Top 50** | Fail `GET /home` on ML timeout | Keeps subscribers watching even during ML outages; slightly less personalized during fallback |
| Watch progress | **Redis / Cassandra partitioned by `user_id`** | Single MySQL table | Handles `83k+ writes/sec` easily; eventual sync across devices within ~1–2 seconds |

## Confusion trap

### Mistake 1: Letting backend Spring Boot pods stream video chunks
**Wrong idea:** "Netflix backend servers fetch video segments from S3 and pipe them to TVs so auth is enforced on every segment."
**Correct idea:** At `25 Tbps`, piping bytes through app pods collapses everything! Backend **Playback Steering** verifies subscriptions once, issues short-lived signed/tokenized **CDN URLs**, and lets edge CDN appliances deliver `100%` of the video stream.

### Mistake 2: Treating Netflix and YouTube as identical storage problems
**Wrong idea:** "Use the exact same live-upload FFmpeg ingest pipeline as YouTube for Netflix."
**Correct idea:** YouTube optimizes for constant unpredictable user uploads (`long-tail` content watched rarely vs viral bursts), while Netflix encodes a curated studio catalog ahead of launch and **pre-populates ISP CDN edges off-peak** before premiere night!

### Mistake 3: Letting non-critical personalization break Play
**Wrong idea:** "Wait synchronously for `User History`, `Similar Movies`, and `ML Ranker` before rendering the home screen."
**Correct idea:** Wrap auxiliary services in tight timeouts, bulkheads, and circuit breakers—always degrade to precomputed or **Popular Top-50 lists** so viewers keep hitting Play!

## Interview tip

Open immediately by **contrasting Netflix with YouTube** and splitting **Control vs Data Plane**:
> Unlike YouTube's constant unpredictable uploads, Netflix serves a **curated, pre-encoded studio catalog** at `25 Tbps+` by pushing popular titles off-peak onto **ISP edge CDN appliances (`Open Connect`)**. My Spring Boot **Control Plane** never touches video bytes—it checks subscriptions, runs **Playback Steering** (returning primary + backup CDN URLs for seamless player failover), writes `83k/s` watch-progress bookmarks into Redis/Cassandra, and guards `GET /home` personalization with **Resilience4j Circuit Breakers** falling back to **precomputed lists and Popular Top 50**.

Follow-up question to expect:
- *"How does a player recover if Edge Rack A inside an ISP dies mid-movie?"* The player detects chunk download timeouts and seamlessly pulls the next `4s` segment from the backup CDN URL returned in `/play`!

## Key takeaways

1. Contrast with YouTube: Netflix streams a **curated, pre-encoded catalog** rather than continuous random user uploads.
2. Backend application servers handle **zero video bytes**—they act purely as the **Control Plane** (auth, steering, bookmarks, browse UI) while **CDN edges** handle `25+ Tbps`.
3. **Off-peak CDN prefilling** pushes studio releases onto local ISP edge servers at night, avoiding daytime backbone congestion.
4. Return both primary and backup CDN URLs from `/play/{id}` so video players swap seamlessly on edge hiccups.
5. Protect browsing APIs with **Circuit Breakers, Bulkheads, and multi-tier fallbacks** (ML -> Precomputed cache -> Popular Top-50 list), validated with **Chaos Engineering**.
6. Store `83k+/sec` resume-watching bookmarks in **Redis / partitioned Cassandra**, never locking relational primary tables.

## Quick check

### What carries the actual video bytes in a Netflix-scale streaming architecture?
The **CDN** (specifically ISP-embedded edge caching appliances such as Netflix Open Connect), leaving backend application servers exclusively on the lightweight JSON Control Plane.

### What is a good fallback if the personalized Recommendations service goes down?
Fall back through a **Circuit Breaker** to a **nightly precomputed recommendation cache**, and if that misses too, serve a static/L1-cached list of **Popular Top-50 titles** so users keep watching seamlessly.

### How does Netflix differ architecturally from YouTube?
YouTube must handle constant 24/7 user uploads requiring instant parallel transcoding and unpredictable long-tail caching, whereas Netflix encodes a curated studio catalog ahead of release and **prefills ISP CDN edges off-peak**.

### Why shouldn't `83,000` playback resume updates per second write synchronously to one MySQL table?
Continuous `UPDATE` traffic saturates relational locks and WAL I/O; buffering in Redis and persisting in a write-optimized store partitioned by `user_id` (like Cassandra) absorbs bookmarks effortlessly.

### What does the Control Plane return on `GET /play/{titleId}`?
Subscription validation, resume timestamp, DRM license link, and a ranked list of primary + backup **CDN manifest URLs** closest to the viewer's network.

### Why does Chaos Engineering matter in streaming control planes?
Randomly terminating production instances or injecting network latency verifies continuously that statelessness, circuit breakers, and Popular Top-50 fallbacks work in real life rather than only in unit tests.

## Next

Next: **Amazon** — Netflix prioritized AP availability for streaming and browsing; now let's switch to an **online e-commerce store** where browsing catalogs can use caching, yet **checking out the last item in stock MUST NEVER oversell** and historical orders must freeze prices forever!
