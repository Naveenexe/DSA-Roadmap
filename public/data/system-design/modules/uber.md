## What and why

In our previous case study (YouTube), reads dominated writes by 100x and assets sat still in S3 + CDN. Now flip the entire workload upside down and design **Uber**: a real-time **geospatial ride-hailing system** where `100,000+` moving cars send fresh GPS coordinates every few seconds, riders open the map to see nearby cabs + ETAs, and clicking **Book Ride** must lock **one exact driver** so two riders never get assigned the same car!

Notice the central problem right away: writing **`25,000 GPS updates/sec`** into a normal MySQL table (`UPDATE drivers SET lat=?, lon=?`) and running distance formulas (`SQRT(...)`) across all rows on every search will crush a relational database immediately! Separating **hot, short-lived GPS locations in an in-memory spatial index** from **durable, ACID trip records** makes real-time dispatch fast and reliable. All scale numbers below are **illustrative design assumptions**, not Uber's exact internal figures.

## Functional and non-functional requirements

### Functional requirements
1. **Driver location tracking:** Active drivers stream `(lat, lon)` coordinates continuously every `4 seconds`.
2. **Nearby driver discovery & ETA:** Riders opening the app see available drivers within e.g. `3–5 km` and an estimated pickup time.
3. **Ride matching (atomic assignment):** Send ride offers to nearest available drivers and assign **at most one** rider per driver.
4. **Trip lifecycle & fare:** Track trip states (`REQUESTED -> MATCHED -> ARRIVED -> IN_PROGRESS -> COMPLETED`), persist final route/fare cleanly.

### Non-functional requirements
- **Ultra-high location write throughput:** `25,000+ writes/sec` continuously with minimal latency.
- **Fast nearby search:** Find nearby drivers in **`< 50–100 ms`**.
- **Strong consistency on booking & payments:** Never assign the same driver to two riders simultaneously; ephemeral driver dots on the map can tolerate `2–4s` eventual lag.
- **High availability per city region:** Outage in one region/city should not crash dispatch in other cities.

## Estimation with arithmetic

Let's size our **assumed** ride-hailing platform:
- **Driver GPS updates:** Assume **100,000 active drivers** online simultaneously, each pinging `(driverId, lat, lon, timestamp)` every **`4 seconds`**.
  - Write rate = `100,000 / 4 =` **`25,000 GPS writes/sec`** continuously (`50k–100k/sec` during evening rush hour!).
- **Memory for live driver locations (surprisingly small!):**
  - Assume each active driver spatial record uses **`100 bytes`** in Redis GEO / H3 index: `100,000 × 100 bytes =` **`10 MB`** of RAM! Even for **5 million** global active drivers, live locations fit in **`500 MB`** of RAM—proving why an in-memory geo index beats disk SQL easily!
- **Trip creation writes (much smaller!):**
  - Assume **2 million rides/day**: `2,000,000 / 86,400 ≈` **`23 trips/sec`** average (`5x` peak ≈ **`120 trips/sec`**)—tiny enough for sharded PostgreSQL / MySQL ACID transactions!

## API design

1. **Driver location stream (WebSocket / UDP-style frame every 4s):**

```json
// Frame sent on wss://driver.example/location
{ "driverId": 7712, "lat": 12.9716, "lon": 77.5946, "heading": 90, "ts": 1796921640 }
```

2. **Request ride (requires `Idempotency-Key`!):** `POST /api/v1/rides`

```json
// Request
{ "pickupLat": 12.9721, "pickupLon": 77.5930, "dropLat": 12.9352, "dropLon": 77.6245 }
// Response (202 Accepted)
{ "tripId": 994012, "status": "MATCHING" }
```

3. **Driver accepts offer:** `POST /api/v1/rides/{tripId}/accept` (atomic lock + state update!).
4. **Live trip stream:** `GET /api/v1/rides/{tripId}/stream` (SSE or WebSocket forwarding assigned driver's coordinates to the rider!).

## Data model

Separate ephemeral spatial state from durable ACID trips cleanly:

- **Hot Geo Index (Redis GEO or H3 Cell Map in memory, shardable by `cityId`):**
  - `GEOADD geo:drivers:blr 77.5946 12.9716 "driver:7712"` + `driver:status:7712 = AVAILABLE` (`TTL = 15s` on active heartbeat!).
- **Durable Trips & Drivers DB (PostgreSQL / MySQL sharded by `city_id` or `trip_id`):**

```sql
CREATE TABLE drivers (
    driver_id BIGINT PRIMARY KEY,
    city_id INT NOT NULL,
    status VARCHAR(20) NOT NULL,   -- OFFLINE, AVAILABLE, OFFERED, ON_TRIP
    current_trip_id BIGINT NULL
);

CREATE TABLE trips (
    trip_id BIGINT PRIMARY KEY,
    city_id INT NOT NULL,
    rider_id BIGINT NOT NULL,
    driver_id BIGINT NULL,
    status VARCHAR(24) NOT NULL,   -- REQUESTED, MATCHED, IN_PROGRESS, COMPLETED, CANCELLED
    fare_cents INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

## Simple design

On Day 1, drivers send HTTP `POST /location` updating a single `drivers` table in MySQL, and riders scan the table for close coordinates:

```mermaid
flowchart TD
    D["100k Drivers (every 4s)"] --> App["Monolith App"]
    App -->|"25k UPDATEs/sec!"| DB[("Single MySQL DB")]
    R["Riders"] --> App
```

## What breaks as traffic grows

Four failures crush this naive design rapidly:

1. **MySQL write melt-down:** `25,000 UPDATE` queries/sec on `drivers` saturates InnoDB row locks, B+Tree geo indexes, and write-ahead logs—freezing actual ride bookings and fare payments!
2. **Full-table radius scan:** Computing trigonometric Haversine distance (`ACOS(SIN(...)...)`) across `100,000` rows per rider search burns CPU (`seconds` per query).
3. **Two riders booking the same car:** Rider A and Rider B both search within `2 km`, both spot `Driver 7712 (AVAILABLE)` at millisecond `0`, and both assign `Driver 7712`!
4. **Ghost drivers staying on map:** If Driver 99 loses power or closes the app without logging out, stale GPS keeps showing an available car forever unless locations expire automatically!

## Final architecture

Isolate **High-QPS Ephemeral Geo Tracking** (`WebSockets -> Location Service -> In-Memory Geo Index`) from **Transactional Dispatch** (`Matching Service -> Atomic Driver Lock + Trips DB`) and **Analytics Archive** (`Kafka -> S3/Warehouse`):

```mermaid
flowchart TD
    D["Drivers (wss:// every 4s)"] --> Loc["Location Service Pods"]
    Loc -->|"25k/s RAM writes"| Geo[("In-Memory Geo Index (Redis GEO / H3)")]
    Loc -->|"Async trip trail"| K[("Kafka: gps-audit")]
    R["Rider POST /rides"] --> Match["Matching / Dispatch Service"]
    Match -->|"1. Query nearby cells (< 10ms)"| Geo
    Match -->|"2. Atomic status & lock"| DB[("Trips & Drivers DB (by city)")]
    Match -->|"3. Push offer / live route"| Push["Gateway / WebSocket"]
```

## Deep dive 1: Spatial indexing — Geohash vs Uber H3 hexagons

Why does an **In-Memory Spatial Grid** turn a slow 100,000-row scan into a `< 5 ms` lookup?

Instead of storing 2D `(lat, lon)` pairs in separate sorted lists (which B+Trees cannot search cleanly across 2 dimensions at once!), map coordinates onto numbered **1D map cells**—so every neighborhood becomes one fast hash-bucket lookup:

1. **Geohash (rectangles):** Splits the globe recursively into a rectangle grid encoded into short base-32 strings (e.g., `tdr1z` covers a few square kilometers). Checking nearby cars queries **1 center cell + 8 surrounding cells** (`9` cells total). *Catch:* Rectangles pinch near the poles, and diagonal corner neighbors sit farther from the center than horizontal neighbors!
2. **H3 Hexagonal Grid (open-sourced by Uber):** Tiles the Earth with **regular hexagons**! Every hexagon has **6 neighbors**, and all 6 neighbor centers sit at the **exact same distance** from the center hexagon—making radius rings (`k-ring = 1` -> `7` cells total covering ~`3 km`) smooth and uniform without boundary edge artifacts!

```mermaid
flowchart TD
    Rider["Rider at (12.97, 77.59)"] --> Cell["Map coord -> Center H3 Cell + 6 Neighbor Cells"]
    Cell --> Fetch["Fetch ONLY drivers inside those 7 cells (~30 drivers instead of 100,000!)"]
    Fetch --> Rank["Filter AVAILABLE + sort by road-route ETA -> Top 5 candidates"]
```

Notice the massive speed gain: instead of scanning `100,000` cars across an entire metro area, H3 / Redis GEO inspects **~30 drivers** in 7 neighboring cells, filters `status == AVAILABLE`, and scores road ETA in `< 10 ms`!

## Deep dive 2: Atomic driver locking and the Trip State Machine

How do we guarantee Rider A and Rider B **never** claim Driver `7712` simultaneously?

Model the trip as a strict **state machine** and guard driver acceptance with an **atomic conditional update** (`WHERE status = 'AVAILABLE'`) plus a brief Redis offer lock (`15s`):

```mermaid
sequenceDiagram
    participant RA as Rider A
    participant RB as Rider B
    participant Match as Dispatch Service
    participant DB as Drivers / Trips DB
    RA->>Match: Request ride -> Driver 7712 nearest
    RB->>Match: Request ride -> Driver 7712 nearest
    Match->>DB: Rider A: SETNX offer_lock:7712 (15s) -> ACQUIRED!
    Match->>DB: Rider B: SETNX offer_lock:7712 -> ALREADY LOCKED!
    Note over Match: Dispatch Rider B to Driver 8810 instead!
    Note over Match: When Driver 7712 taps Accept -> UPDATE drivers SET status='ON_TRIP' WHERE id=7712 AND status='AVAILABLE'
```

And inside `trips`, enforce valid transitions cleanly via a **State Machine**:

```mermaid
stateDiagram-v2
    [*] --> REQUESTED
    REQUESTED --> MATCHED: Driver accepts atomically
    REQUESTED --> CANCELLED: Timeout or rider cancels
    MATCHED --> ARRIVED: Driver at pickup pin
    ARRIVED --> IN_PROGRESS: OTP verified / trip starts
    IN_PROGRESS --> COMPLETED: Drop-off -> compute & charge fare
    MATCHED --> CANCELLED: Pre-pickup cancellation
```

Notice why **state-transition SQL guards** (`UPDATE trips SET status = 'IN_PROGRESS' WHERE trip_id = ? AND status = 'ARRIVED'`) prevent duplicate events or race conditions from ever skipping straight from `REQUESTED` to `COMPLETED`!

## Failure handling

1. **Driver closes app or loses tunnel signal:** Store each driver's active heartbeat key (`driver:alive:7712`) with **`TTL = 15 seconds`**; if no ping arrives for 15 seconds, the driver drops cleanly out of matching candidates (preventing ghost cars!).
2. **In-memory Geo Index node restarts:** Remember our **Trade-offs** note! Pure RAM locations vanish if a Redis GEO node crashes—yet **no manual recovery script is needed**, because `100,000` live drivers automatically send fresh GPS coordinates **every `4 seconds`**, completely rebuilding the entire live map within 4–8 seconds! (Meanwhile, durable `trips` and `payments` sit safely on disk in MySQL/Postgres!)
3. **Driver ignores offer for 15 seconds:** Redis `offer_lock:7712` expires after `15s`, freeing Driver `7712` cleanly while Dispatch automatically offers the ride to the next-nearest candidate without failing the rider!

## How to present it in a 45-minute interview

- **0–5 min:** Scope driver pings, rider nearby discovery, atomic matching, trip state machine, and city-level sharding.
- **5–10 min:** Quick math (`100k drivers / 4s = 25,000 writes/sec`, **`~10 MB` RAM** in geo index vs **`23 trips/sec`** in SQL!).
- **10–25 min:** Draw split architecture: **Drivers -> Location Service -> In-Memory Geo Index (+ Kafka audit)** vs **Riders -> Dispatch Service -> Trips DB + Live SSE/WebSocket push**.
- **25–38 min:** Deep dive into **H3 Hexagons / Redis GEO** spatial indexing (turning `100k` scan into `7` cells) and **Atomic `SETNX` offer lock + conditional DB update** stopping double-booking.
- **38–45 min:** Discuss TTL `15s` ghost-driver eviction, 4-second automatic RAM geo rebuild on Redis crash, trip state machine, and sharding by `city_id`.

## Spring Boot connection

In Spring Boot, **Spring Data Redis** provides `GeoOperations` (`GEOADD`, `GEORADIUS` / `GEOSEARCH`) backed by Redis Sorted Sets with 52-bit Geohashes out of the box, paired with conditional JPA/JDBC updates for atomic driver assignment:

```java
@Service
public class GeoDispatchService {

    private final StringRedisTemplate redis;
    private final DriverRepository driverRepo;

    public GeoDispatchService(StringRedisTemplate redis, DriverRepository driverRepo) {
        this.redis = redis;
    }

    public void updateDriverLocation(String city, long driverId, double lon, double lat) {
        String key = "geo:drivers:" + city;
        redis.opsForGeo().add(key, new Point(lon, lat), String.valueOf(driverId));
        // Separate TTL heartbeat ensures offline drivers expire in 15s.
        redis.opsForValue().set("driver:alive:" + driverId, "1", Duration.ofSeconds(15));
    }

    @Transactional
    public boolean tryAssignDriver(long tripId, long driverId) {
        // Atomic conditional update guarantees 2 riders NEVER get the same driver!
        int updated = driverRepo.claimAvailableDriver(driverId, tripId);
        return updated == 1;
    }
}
```

Line by line:
- `redis.opsForGeo().add(...)` executes `GEOADD` in ~`0.5 ms` in RAM without touching MySQL!
- `driver:alive:{driverId}` with a `15-second` TTL expires silently if a driver loses battery or exits, keeping matching results fresh.
- `driverRepo.claimAvailableDriver(...)` runs `UPDATE drivers SET status = 'ON_TRIP', current_trip_id = :tripId WHERE driver_id = :driverId AND status = 'AVAILABLE'`. If two threads race at the exact same millisecond, MySQL grants row lock to one thread (`updated == 1`) and returns `updated == 0` to the loser!

## Real-world example

**Uber** engineering publicly open-sourced **H3**, its hexagonal hierarchical geospatial indexing library, specifically to divide cities into uniform hexagons for dynamic supply/demand pricing, fast nearest-driver matching, and spatial analytics without rectangular edge distortion. The Spring Boot + Redis GEO + conditional SQL trip-state architecture above is an **illustrative design** built from standard distributed systems primitives rather than claiming Uber's internal microservices verbatim.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Live GPS storage | **In-Memory Geo Index (Redis GEO / H3)** | MySQL / PostGIS disk updates | Handles `25k–100k writes/sec` easily; lost on crash, yet self-rebuilds in `4 seconds` from live driver pings |
| Spatial grid | **Hexagons (H3) / Redis GEO** | Bounding-box SQL `BETWEEN lat/lon` | Hexagons have uniform 6-neighbor distance (`< 5 ms`); SQL `BETWEEN` degrades under 25k/sec concurrent writes |
| Double-booking guard | **Redis `SETNX` offer lock + `WHERE status='AVAILABLE'`** | Optimistic read-then-save | Guarantees at most 1 rider gets each driver under concurrent load |

## Confusion trap

### Mistake 1: Writing every 4-second GPS ping straight to the primary MySQL `drivers` table
**Wrong idea:** "Let's save `(lat, lon)` inside `drivers` in MySQL so we only maintain one database."
**Correct idea:** At `25,000–100,000` updates/sec, disk WAL and secondary geo index locks choke MySQL and stall payments and trip creation! Separate **hot ephemeral locations (in-memory Geo Index)** from **durable trip records (SQL DB)**, and stream GPS trails asynchronously via Kafka only if analytics/disputes need historical tracks.

### Mistake 2: Checking `if (driver.getStatus() == AVAILABLE)` in Java before saving
**Wrong idea:** "Read `driver` via JPA, verify `AVAILABLE` in Java, then save `ON_TRIP`."
**Correct idea:** Two simultaneous dispatch threads both read `AVAILABLE` 1 ms apart and both assign the driver to two different riders! Always use an **atomic conditional SQL update (`WHERE status = 'AVAILABLE'`)** or Redis `SETNX`.

### Mistake 3: Using global cross-city database shards
**Wrong idea:** "Shard trips by `driver_id` randomly across global servers."
**Correct idea:** A rider in Bengaluru only searches Bengaluru drivers! Sharding dispatch and Geo Indexes **by `city_id` / region** keeps all matching queries strictly local to one fast city cluster and isolates regional outages cleanly.

## Interview tip

Open immediately with the **separation of ephemeral locations vs durable trips**:
> Because `100,000` active drivers pinging every `4 seconds` generate `25,000` writes/sec (`only ~10 MB` live RAM!), I **never** write raw GPS pings to the main SQL database. Instead, Location Service updates an **in-memory spatial index** (Redis GEO or **H3 hexagonal cells**, sharded by city, with `15s` heartbeats so offline cars disappear). Meanwhile, **Dispatch Service** persists durable trip records in SQL (`23 writes/sec`) and prevents double-booking using a **Redis `SETNX` offer lock plus atomic SQL `WHERE status = 'AVAILABLE'`**. If the geo index ever restarts, live driver pings rebuild the entire map automatically within 4–8 seconds.

Follow-up question to expect:
- *"Isn't straight-line radius (`3 km`) inaccurate near a river or highway overpass?"* Explain **two-stage filtering**: fast H3/Redis GEO grabs top `20` crow-flies drivers in `2 ms`, then a Routing/ETA engine checks real road-network driving times only for those `20` candidates!

## Key takeaways

1. Always **separate high-QPS ephemeral location tracking** (`25k+ writes/sec`) **from durable trip & payment databases** (`~23 writes/sec`).
2. `100,000` live driver positions fit in roughly **`10 MB` of RAM** inside an in-memory geo index (`Redis GEO` or `H3` cells).
3. **Geohash** and **Uber H3 hexagons** turn 2D radius searches into fast 1D bucket lookups—scanning ~30 nearby drivers instead of all 100,000 cars.
4. Pair spatial indexes with **two-stage matching**: fast geo lookup for top 20 candidates, followed by road-network ETA sorting.
5. Prevent double-assigning drivers with **atomic conditional updates (`WHERE status = 'AVAILABLE'`)** and short Redis `SETNX` offer locks.
6. Model trips as an explicit **State Machine** (`REQUESTED -> MATCHED -> ARRIVED -> IN_PROGRESS -> COMPLETED`) with guarded SQL transitions.
7. Sharding dispatch and spatial indexes **by city/region** keeps queries local and naturally isolates failures.

## Quick check

### Why divide the map into spatial cells (Geohash or H3)?
To convert slow 2D `(lat, lon)` table scans across hundreds of thousands of drivers into fast hash lookups over just a handful of nearby neighborhood cells (`~30` candidates in `< 5 ms`).

### How do you prevent two simultaneous riders from getting assigned the same driver?
By acquiring a short Redis `SETNX` offer lock and committing an **atomic conditional SQL update** (`UPDATE drivers SET status = 'ON_TRIP' WHERE id = ? AND status = 'AVAILABLE'`), never a racy Java read-then-write check.

### Why is writing every 4-second GPS ping to the main MySQL database a bad idea?
`25,000–100,000` continuous coordinate `UPDATE`s per second saturate disk WAL and row locks, hurting actual trip bookings and fare payments—whereas an in-memory geo index handles them in `~10 MB` of RAM.

### What happens if the in-memory Redis Geo Index crashes and loses its RAM?
Because active drivers send fresh GPS updates every `4 seconds`, healthy driver pings completely rebuild the live map inside memory within seconds—while durable `trips` remain safe on disk in SQL.

### Why does Uber prefer H3 hexagons over square Geohash rectangles?
All `6` neighbors of a hexagon share the exact same center-to-center distance, avoiding the diagonal distance distortion of rectangles and eliminating polar stretching.

### How do you prevent offline drivers from lingering on riders' maps?
Attach a short `15-second` TTL heartbeat key alongside each driver's location update (and remove offline drivers from the geo set cleanly on disconnect/timeout).

## Next

Next: **Zomato** — in Uber, two parties (rider + driver) matched on live maps; now let's unite **Customer + Restaurant + Delivery Rider** with fast catalog/menu search, predictable **10x meal-time spikes**, checkout price re-verification, and multi-party Saga fulfillment!
