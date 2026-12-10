## What and why

In our previous case study (Instagram Feed), we stored compressed `2 MB` photos in Object Storage and served them globally via CDN. Now multiply file sizes by 500x and design **YouTube**: creators upload **`1 GB` raw videos** (`1080p` / `4K`), and tens of millions of viewers press Play expecting instant start-up and zero buffering—whether on home fiber or a bumpy 3G subway connection.

Two huge traps sink naive video designs:
1. **Serving video bytes through Spring Boot:** Routing thousands of `50 Mbps` video streams through Java application servers melts Tomcat threads and network cards immediately!
2. **Shipping one fixed MP4 file:** Sending a giant `1080p` file to a mobile user on `2 Mbps` 3G buffers every 3 seconds; sending only `360p` looks blurry on a `65-inch` living-room TV!

Splitting cleanly into an asynchronous **Upload + Parallel Transcoding Path** and a **CDN-driven Adaptive Streaming Watch Path** solves both. All metrics and architecture specifics below are **illustrative design assumptions**, not any company's internal production layout.

## Functional and non-functional requirements

### Functional requirements
1. **Upload videos:** Creators upload large video files (up to several GBs), title, description, and visibility (`PUBLIC`, `UNLISTED`, `PRIVATE`).
2. **Multi-resolution transcoding:** Convert raw uploads into multiple qualities (`360p`, `480p`, `720p`, `1080p`, `4K`) plus thumbnails and segmented streaming manifests.
3. **Adaptive playback:** Stream video smoothly while switching quality up or down mid-watch as bandwidth changes.
4. **Metadata & View Counts:** Search/load video details (`title`, `channel`, `duration`) and track view counts accurately enough at scale.

### Non-functional requirements
- **Heavily read-biased bandwidth:** Massive download egress compared to uploads; **95%+ of video bytes must come straight from CDN edges**, never backend servers.
- **Fast video start time:** First frame plays in **`< 1–2 seconds`** (`p95`).
- **High upload durability & resumability:** Dropping Wi-Fi at `75%` of a `2 GB` upload must resume from `75%`, never restart from `0%`.
- **Eventual consistency for views & feed visibility:** Waiting 30 seconds for newly transcoded `4K` quality or batched view counters is totally acceptable.

## Estimation with arithmetic

Let's size our **assumed** platform baseline:
- **Video uploads:** Assume **500 hours of raw video uploaded per day** (roughly `~20 hours` every hour; ~`3,000` 10-minute videos/day).
  - Assume raw `1080p` video averages **`2 GB per hour`**: `500 × 2 GB =` **`1 TB/day`** of raw uploads.
  - After transcoding into `360p`, `480p`, `720p`, `1080p` + audio + thumbnails (assume `~2.5x` total size across formats): **`2.5 TB/day`** processed -> `3.5 TB/day` total -> **`~1.28 PB/year`** in S3 Object Storage!
- **Video watching (bandwidth dominates!):**
  - Assume **100 million views/day** averaging **`50 MB` streamed per view**: `100,000,000 × 50 MB =` **`5,000 TB = 5 PB/day`** egress!
  - Convert to average bits/sec: `5 × 10^15 bytes × 8 bits / 86,400 sec ≈` **`463 Gbps`** average—and **`1.5+ Tbps`** at evening prime time!
  - Without a **CDN** absorbing `95%+` of that traffic near viewers, origin bandwidth bills and cross-ocean latency would make playback impossible!

## API design

1. **Start upload (get Multipart Pre-signed URLs):** `POST /api/v1/videos`

```json
// Request
{ "title": "Spring Boot Kafka Guide", "fileSizeBytes": 1073741824, "contentType": "video/mp4" }

// Response (201 Created)
{
  "videoId": "vid_9a82kLp",
  "uploadId": "mpu_771x",
  "partUrls": [
    { "partNumber": 1, "putUrl": "https://s3.../raw/vid_9a82kLp?partNumber=1&sig=..." }
  ]
}
```

2. **Complete upload:** `POST /api/v1/videos/{videoId}/complete` (marks status `PROCESSING`, emits transcoding job).
3. **Watch video metadata:** `GET /api/v1/videos/{videoId}` -> returns `{ "title": "...", "status": "READY", "hlsManifestUrl": "https://cdn.example/vid_9a82kLp/master.m3u8", "views": 148200 }`.
4. **View heartbeat (async):** `POST /api/v1/videos/{videoId}/views` -> queues a lightweight view event.

## Data model

Separate small SQL/Vitess metadata from gigantic media objects in S3:

```sql
CREATE TABLE videos (
    video_id VARCHAR(32) PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    title VARCHAR(255) NOT NULL,
    status VARCHAR(24) NOT NULL,          -- UPLOADING, PROCESSING, READY, FAILED
    manifest_url VARCHAR(512) NULL,       -- CDN path to master.m3u8
    duration_seconds INT NULL,
    view_count BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE video_renditions (
    id BIGINT PRIMARY KEY,
    video_id VARCHAR(32) NOT NULL,
    resolution VARCHAR(16) NOT NULL,      -- 360p, 720p, 1080p, 4K
    storage_prefix VARCHAR(255) NOT NULL,
    INDEX idx_video (video_id)
);
```

And in **Object Storage (S3)**:
- `raw-videos/{videoId}/source.mp4` (lifecycle rule optionally archives/deletes raw huge upload after 30 days once processed!).
- `processed-videos/{videoId}/master.m3u8`, `720p/seg_0001.ts`, `720p/seg_0002.ts`, `thumb.webp`.

## Simple design

Initially, a single server receives the video file, runs FFmpeg synchronously on one machine, stores the output, and serves HTTP ranges:

```mermaid
flowchart TD
    U["Creator"] --> App["Spring Boot App"]
    App -->|"Sync FFmpeg (hours!)"| Raw[("Disk / S3")]
    App -->|"Streams MBs through Tomcat"| Viewer["Viewer"]
```

## What breaks as traffic grows

At `500 hours/day` uploaded and `1.5 Tbps` watched, four walls crash the simple design:

1. **Tomcat upload & playback saturation:** Streaming `1 GB` uploads and `1080p` downloads through Java app servers destroys server bandwidth and pins request threads.
2. **Serial transcoding latency:** Encoding one `60-minute` `4K` upload on a single FFmpeg CPU takes `2–4 hours`—creators stare at `"Processing..."` forever!
3. **Fixed-bitrate buffering:** One giant `1.5 GB` MP4 forces users on flaky train cellular networks to download high-bitrate frames endlessly, stalling playback.
4. **Synchronous view counter lock:** Running `UPDATE videos SET view_count = view_count + 1` on a trending viral video receiving `10,000` plays/sec freezes MySQL on row locks!

## Final architecture

Cleanly divide into **Upload & Parallel Transcode Pipeline** and **CDN-Backed Watch & Async Views Pipeline**:

```mermaid
flowchart TD
    Up["Creator Browser"] -->|"1. Direct Multipart PUT"| RawS3[("Raw S3 Bucket")]
    Up -->|"2. Notify complete"| API["Spring Boot Video API"]
    API -->|"Metadata"| DB[("Sharded MySQL (e.g. Vitess)")]
    API -->|"3. Transcode job"| Q[("Kafka Queue")]
    Q --> Trans["Parallel FFmpeg Workers"]
    Trans -->|"Write HLS/DASH chunks"| ProcS3[("Processed S3")]
    ProcS3 --> CDN["Global Edge CDN"]
    CDN -->|"Streams .m3u8 & 4s chunks"| View["Viewer Player"]
```

## Deep dive 1: Parallel chunked transcoding (turning hours into minutes)

How do platforms make a `1-hour` `4K` upload playable in `2–3 minutes` instead of waiting 3 hours?

1. **Pre-signed Multipart Upload:** The browser uploads `1 GB` in parallel `10 MB` parts straight to `Raw S3` (so Spring Boot handles zero video bytes and dropped parts retry cleanly).
2. **GOP splitting + Parallel DAG:** Once upload completes, a **Splitter Worker** breaks the video at clean **Group of Pictures (GOP)** keyframe boundaries into `360` tiny **`10-second` raw chunks** (`chunk_001` to `chunk_360`).
3. **Parallel FFmpeg fleet:** A job scheduler fans those `360` chunks across `50` stateless FFmpeg transcoding pods simultaneously—each pod encoding `360p`, `720p`, and `1080p` segments (`4s` long) in parallel!
4. **Prioritize lower resolutions first:** Encode and publish `360p` / `720p` segments immediately so the video transitions to `READY` in ~2 minutes while `4K` finishes quietly in the background!

```mermaid
flowchart TD
    Raw["Raw 60-min Video in S3"] --> Split["Keyframe GOP Splitter (360 x 10s chunks)"]
    Split --> W1["Worker Pool: 360p & 720p (Fast READY)"]
    Split --> W2["Worker Pool: 1080p & 4K"]
    W1 --> Join["Manifest Builder (master.m3u8) -> Processed S3"]
    W2 --> Join
```

## Deep dive 2: Adaptive Bitrate Streaming (HLS / DASH) and async view counts

Why do platforms chop videos into tiny **4-second `.ts` / `.m4s` chunks** listed inside a text playlist (**`master.m3u8`** for HLS or `.mpd` for MPEG-DASH)?

Because your video player checks download speed after **every single chunk**:

```mermaid
sequenceDiagram
    participant P as Video Player
    participant CDN as Edge CDN
    participant API as Video API + Kafka
    P->>CDN: GET /vid_9a8/master.m3u8
    CDN-->>P: Lists 360p, 720p, 1080p playlists
    P->>CDN: GET /vid_9a8/1080p/seg_001.ts (fast Wi-Fi!)
    CDN-->>P: 1080p Chunk 1 (hit in Edge RAM)
    Note over P: User enters subway tunnel (bandwidth drops 80%!)
    P->>CDN: GET /vid_9a8/480p/seg_002.ts (seamless switch!)
    CDN-->>P: 480p Chunk 2 (zero buffering!)
    P--)API: Async ViewEvent -> Kafka -> Batch DB Flush
```

Trace the smooth magic here:
- Chunk 1 downloads in crisp `1080p`. Between Chunk 1 and Chunk 2, bandwidth drops on the train; the player switches cleanly to Chunk 2 from the `480p` playlist—playback continues with **zero freeze**!
- Only the next `15–30 seconds` of chunks are buffered ahead, saving huge bandwidth when users abandon a video after 10 seconds!
- Meanwhile, `POST /videos/{id}/views` fires a lightweight event to **Kafka** (deduplicated/sampled against bot refresh spam in Redis HyperLogLog or Flink/Kafka Streams), flushing aggregated `+5,200` increments to MySQL every `10 seconds` instead of running 10,000 individual row locks per second!

## Failure handling

```mermaid
flowchart TD
    Err["Failure Scenarios"] --> E1["Upload drops at 70% -> Client retries failed 10MB S3 part only"]
    Err --> E2["FFmpeg crashes on corrupt file -> 2 retries -> Mark FAILED + notify creator"]
    Err --> E3["CDN Edge Miss on viral video -> Origin Shield collapses 1000 requests into 1 S3 read"]
```

1. **CDN Origin Shield:** If a brand-new creator drops a viral video watched by `50,000` users simultaneously in `10` cities, `10` CDN PoPs miss at second `0`. Placing an **Origin Shield** cache tier in front of S3 collapses duplicate PoP fetches cleanly into `1` S3 read!
2. **Corrupt upload / poison video:** Wrap FFmpeg transcode jobs with timeouts and dead-letter alerts; after 2 failed tries on an invalid codec, mark `videos.status = FAILED` so the UI shows an honest error instead of spinning `"Processing"` forever.
3. **Metadata cache:** Keep hot `videos` rows in **Redis Cluster** (`TTL = 10 min`) and protect metadata DB writes with sharded MySQL / Vitess.

## How to present it in a 45-minute interview

- **0–5 min:** Clarify upload limit, playback adaptive resolutions, read-heavy CDN ratio, view-count accuracy, and search scope.
- **5–10 min:** Quick math (`500 hrs/day × 2 GB = 1 TB/day raw`, `~1.3 PB/yr` with renditions, `~463 Gbps` to `1.5+ Tbps` watch bandwidth proving CDN dominance!).
- **10–25 min:** Split diagram sharply into **Upload Path** (`Direct Multipart S3 -> Kafka -> Parallel FFmpeg -> Processed S3`) and **Watch Path** (`Player -> Edge CDN -> HLS Segments` + `API/Redis metadata`).
- **25–38 min:** Deep dive into **GOP Chunk Parallel Transcoding** and **HLS/DASH Adaptive Bitrate chunk switching** + batched **Kafka View Counters**.
- **38–45 min:** Cover CDN Origin Shield, multipart resume on failed mobile uploads, failed-codec handling, and Vitess/MySQL sharding.

## Spring Boot connection

In Spring Boot, the API never streams video files itself—it generates Multipart S3 Pre-signed URLs for creators, triggers Kafka jobs upon completion, and serves lightweight CDN manifest metadata to viewers:

```java
@RestController
@RequestMapping("/api/v1/videos")
public class VideoController {

    private final VideoRepository videoRepo;
    private final S3PresignService s3Presign;
    private final KafkaTemplate<String, String> kafka;

    public VideoController(
            VideoRepository videoRepo,
            S3PresignService s3Presign,
            KafkaTemplate<String, String> kafka) {
        this.videoRepo = videoRepo;
        this.s3Presign = s3Presign;
        this.kafka = kafka;
    }

    @PostMapping("/{videoId}/complete")
    @Transactional
    public ResponseEntity<Void> markUploadComplete(@PathVariable String videoId) {
        videoRepo.updateStatus(videoId, "PROCESSING");
        // FFmpeg worker fleet picks this up asynchronously via Kafka.
        kafka.send("video-transcode-jobs", videoId, videoId);
        return ResponseEntity.accepted().build();
    }

    @GetMapping("/{videoId}")
    @Cacheable(value = "videoMeta", key = "#videoId")
    public VideoWatchDto getVideoForPlayback(@PathVariable String videoId) {
        // Returns lightweight JSON + CDN manifest URL (.m3u8); CDN streams all video bytes!
        return videoRepo.findActiveDto(videoId)
            .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }
}
```

Line by line:
- `markUploadComplete` updates SQL status to `PROCESSING` and emits a job onto `video-transcode-jobs` (use the Transactional Outbox in production!) so Spring Boot stays fast while stateless FFmpeg workers run asynchronously.
- `getVideoForPlayback` is `@Cacheable` in Redis and hands back the CDN `.m3u8` URL—so zero video bytes ever pass through Tomcat!

## Real-world example

**YouTube** famously created **Vitess** (an open-source MySQL clustering and sharding system) to scale relational video metadata across massive fleets of MySQL shards. Globally, video platforms rely on **Edge CDNs** and **HLS / MPEG-DASH** segmented adaptive streaming to serve terabits per second smoothly. The end-to-end Spring Boot + S3 + Kafka + FFmpeg DAG blueprint above is an **illustrative design** built from standard distributed primitives rather than proprietary YouTube code.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Streaming protocol | **HLS / DASH segmented chunks (`4s`)** | Single progressive MP4 file | Enables seamless mid-stream quality switches (`1080p -> 480p`) & high CDN caching; adds manifest/segment storage overhead |
| Transcoding | **GOP-split parallel FFmpeg fleet** | Single-worker linear encode | Drops 1-hour encoding from hours to minutes; needs GOP chunk splitter + segment stitcher |
| Video delivery | **Edge CDN in front of S3** | Serving directly from API or S3 | Cuts cross-region latency and origin load by 95%+; costs CDN egress fees & needs Origin Shield |

## Confusion trap

### Mistake 1: Streaming video files through Spring Boot controllers
**Wrong idea:** "Read the video stream from S3 in Spring Boot and copy bytes into `HttpServletResponse` so we track views easily."
**Correct idea:** At even `10,000` concurrent `5 Mbps` viewers (`50 Gbps`), proxying video bytes saturates dozens of app servers instantly! Let the **CDN** stream chunks directly from S3 and report lightweight async view beacons to your API/Kafka.

### Mistake 2: Encoding only one 1080p MP4 file per upload
**Wrong idea:** "Transcode everything once to `1080p.mp4` to save storage."
**Correct idea:** One fixed bitrate freezes completely on slower cellular links and cannot switch down smoothly mid-playback. Split into **4-second chunks across multiple resolutions (`360p`–`4K`)** with HLS/DASH manifests.

### Mistake 3: Updating `view_count = view_count + 1` synchronously in MySQL on every play
**Wrong idea:** "Increment `videos.view_count` inside `GET /videos/{id}`."
**Correct idea:** A viral trailer hitting `20,000` plays/sec contends on one MySQL row lock! Push view events to Kafka, deduplicate/aggregate in `10-second` micro-batches, and write periodic totals to MySQL.

## Interview tip

Open with the **two-path split** and **bandwidth math**:
> Video platforms separate cleanly into an asynchronous **Upload + Transcode Path** and a **CDN-backed Watch Path**. Creators upload directly to Raw S3 via **Multipart Pre-signed URLs**; Kafka fans chunks split at GOP keyframes across parallel **FFmpeg workers** generating HLS/DASH `4-second` segments across `360p–4K` (publishing `360p/720p` first!). Viewers fetch metadata from Redis-cached APIs and stream adaptive segments directly from **Edge CDNs** (absorbing 95%+ of `Tbps` traffic), while view counts batch asynchronously over Kafka.

Follow-up question to expect:
- *"How do you avoid charging a viewer for buffering the same 4K segment twice, or keep a viral premiere from hammering S3?"* Explain CDN edge caching (`Cache-Control: public, max-age=31536000` on immutable `.ts` video segments!) + an **Origin Shield** tier!

## Key takeaways

1. Always separate **Upload & Parallel Transcoding** from **CDN Watch Streaming**—never proxy video bytes through application servers.
2. Upload large originals straight to **Object Storage (S3)** via **Multipart Pre-signed URLs** so interrupted mobile uploads retry only failed chunks.
3. Split raw videos at keyframe boundaries and encode chunks across parallel **FFmpeg worker fleets**, publishing lower resolutions (`360p`, `720p`) first.
4. Segment output into **4-second HLS / DASH chunks** so players switch quality smoothly mid-stream (**Adaptive Bitrate Streaming**) as network speed changes.
5. **Edge CDNs** serve `95%+` of massive video egress (`460+ Gbps` to `Tbps`), backed by an **Origin Shield** to stop viral thundering-herd misses against S3.
6. Keep video metadata in sharded SQL (like YouTube's Vitess) + Redis cache, and aggregate view counts asynchronously via **Kafka**.

## Quick check

### Why segment video into short chunks (like 4-second HLS/DASH parts)?
So video players can dynamically switch bitrates up or down mid-playback (`1080p -> 480p`) cleanly when network speed fluctuates, while enabling efficient Edge CDN caching per chunk.

### What serves most video traffic at scale?
The **Edge CDN**, caching popular video segments close to viewers so `95%+` of terabits/sec never touches origin storage or backend application servers.

### Why is serving video streams through Spring Boot controllers an anti-pattern?
Proxying gigabytes/sec of continuous streams ties up Tomcat connections, saturates server NICs, and multiplies bandwidth bills; Spring Boot should serve metadata + CDN URLs only.

### How do you avoid waiting 3 hours to transcode a 1-hour 4K upload?
Split the video along keyframe (GOP) boundaries into independent `10-second` chunks and fan them across parallel FFmpeg workers, releasing `360p`/`720p` ASAP.

### Why use Multipart Pre-signed URLs for video uploads?
Large `1–5 GB` uploads bypass app servers directly to S3, and if Wi-Fi drops at 75%, only the failed `10 MB` part retries rather than re-uploading the entire video.

### How should view counts be updated for a viral video?
Emit lightweight view events to Kafka, deduplicate/aggregate counts over short windows (`~10 seconds`), and flush one batched `+N` update to MySQL instead of locking the row on every single play.

## Next

Next: **Uber** — YouTube scaled read-heavy static video blobs; now let's flip to an ultra **write-heavy real-time geospatial marketplace**, tracking `100,000+` moving drivers updating GPS every `4 seconds` and matching riders atomically without double-booking a driver!
