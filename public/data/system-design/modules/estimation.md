## What and why

Look back across Stage 1 (Modules 1 through 11). You now understand how requests travel, where bottlenecks hide, how Load Balancers, Redis, CDNs, Indexes, Read Replicas, Sharding, and Consistent Hashing work.

Now walk into an engineering meeting or System Design interview and hear:
*"We expect 1 million daily users. Should we run 1 MySQL server or 12 shards? Do we need 2 Spring Boot servers or 40?"*

If you guess wildly—adding 12 shards and 40 servers for an app receiving 200 requests/sec—you waste months of engineering time and thousands of dollars on idle cloud bills. If you guess too small—putting 5 TB/day of video on one box—your server fills its disk in hours and crashes.

Think of planning catering for a wedding. You do not measure every grain of rice down to `0.1 gram`! You do fast rounded arithmetic: *"200 guests * 2 plates = 400 plates -> we need 3 serving counters, not 1 and not 50."*

**Back-of-the-Envelope Estimation** is that exact quick rounded math: turning vague traffic goals into concrete **requests per second (`QPS`), peak load, storage (`GB`/`TB`), bandwidth (`Mbps`), and server counts** in two minutes—so your architecture choices match reality.

## The numbers every backend engineer rounds by

Precision is **not** the goal; getting the **right order of magnitude** (`10` vs `1,000` vs `100,000`) is! Memorize just a few easy rounded anchors:

- **Seconds in 1 day:** Exact = `86,400`. Round aggressively to **`100,000` (`10^5`)** during mental math (makes dividing daily totals effortless—just drop 5 zeros!).
- **Seconds in 1 month / 1 year:** `~2.5 million` (`2.5 * 10^6`) seconds/month; `~30 million` (`3 * 10^7`) seconds/year.
- **Byte prefixes (always write the unit!):**
  - `1 Byte = 8 bits` (**Critical!** Storage uses **Bytes (`MB`, `GB`, `TB`)**, while internet speeds use **bits (`Mbps`, `Gbps`)**!).
  - `1 KB` ≈ `10^3 Bytes` (tiny text tweet/post)
  - `1 MB` ≈ `10^6 Bytes` (one compressed web photo)
  - `1 GB` ≈ `10^9 Bytes`
  - `1 TB` ≈ `10^{12} Bytes` (1,000 GB)

Here is the 5-step estimation pipeline used in every design:

```mermaid
flowchart TD
    DAU["1. Daily Active Users (Assumed)"] --> REQ["2. Total Daily Requests"]
    REQ --> AVG["3. Average QPS (Divide by 100,000)"]
    AVG --> PK["4. Peak QPS (x3 to x5 Multiplier)"]
    PK --> CAP["5. Server, DB Storage & Bandwidth Plan"]
```

## Full worked example (with clear assumptions)

Let's walk through a concrete design—suppose we are sizing a social feed backend (all numbers are **illustrative assumptions**):

### Step 1: Average and Peak Read Traffic (QPS)
- Assume **`1,000,000` Daily Active Users (DAU)**.
- Assume each user triggers **`20` API requests/day** (opening feed, viewing profiles, checking notifications).
- Total daily requests = `1,000,000 * 20 = 20,000,000 requests/day`.
- Average QPS = `20,000,000 / 86,400` ≈ **`230 req/s`** (or rounding seconds/day to `100,000`: **`200 req/s`**!).
- **Peak QPS:** Users do not click evenly at 3 AM! Assume peak hours carry **`3x`** (often `3x` to `5x`) average load: `230 * 3` ≈ **`700 req/s` peak**.

Look what `700 req/s` immediately tells you: with a 90% Redis cache hit rate, Spring Boot serves ~`630 req/s` from Redis and MySQL only handles `70 req/s`—**one primary + one standby replica handles this easily!** You do **not** need 10 database shards!

### Step 2: Write Traffic (QPS)
- Assume **`100,000` new posts created per day**.
- Average Write QPS = `100,000 / 100,000` = **`1 write/sec`** (`~3–5 writes/sec` at peak).
- **Read-to-Write Ratio:** `200 reads/sec` vs `1 write/sec` = **`200:1` read-heavy**. That single insight tells you immediately to optimize for **Caching + CDN + Read Replicas**, not write sharding!

### Step 3: Storage Estimation (Text vs Media)
- **Database text rows:** `100,000` new posts/day * `1 KB` per row = `100 MB/day`.
  - Per year: `100 MB * 365` ≈ **`36.5 GB/year`**.
  - Over 5 years: `36.5 GB * 5` ≈ **`182 GB`** (plus ~`2x` for indexes and replicas -> ~`360–500 GB` total!).
  - Conclusion: Fits comfortably inside **one MySQL cluster** without sharding!
- **Now add images (watch what changes!):** Suppose `20%` of those `100,000` posts include a `1 MB` photo (`20,000` photos/day).
  - Daily image storage = `20,000 * 1 MB` = **`20 GB/day`**.
  - Per year: `20 GB * 365` ≈ **`7.3 TB/year`** -> **`36.5 TB` over 5 years**!
  - Conclusion: Never put `36.5 TB` of BLOBs inside MySQL or local Spring Boot disks! Put images in **Object Storage (S3) + CDN**.

### Step 4: Bandwidth (Ingress & Egress)
- **API JSON egress at peak:** `700 req/s * 10 KB` average response = **`7 MB/s`** (`7 * 8 = 56 Mbps`—modest!).
- **Media egress at peak:** Suppose `700` feed loads/sec download `500 KB` of images each = **`350 MB/s`** = **`2.8 Gbps`**—which would saturate a single server network card! That proves why **CDN edge offloading** (Module 6) is mandatory!

## How numbers drive your architecture decisions

Notice how estimation stops guesswork and directly tells you **which Stage 1 tool to pick**:

```mermaid
flowchart TD
    EST["Estimated Peak Numbers"] -->|"Peak < 1k QPS, DB < 500 GB"| SML["1-2 Spring Boot + Indexed MySQL + Redis"]
    EST -->|"Reads 10k+ QPS"| MED["Load Balancer + Redis Cluster + Read Replicas"]
    EST -->|"Media TB/yr or Gbps Egress"| CDN["Object Storage (S3) + CDN Edge Cache"]
    EST -->|"Writes 10k+ QPS or Multi-TB SQL"| SHD["Database Sharding + Async Queues"]
```

Always connect your arithmetic back to an engineering conclusion—never leave raw numbers floating without saying what they change in the design!

## Spring Boot connection

Back-of-the-envelope numbers estimate **demand** (what traffic arrives). How do you know **supply**—how many requests/sec *your* actual Spring Boot + Hibernate + MySQL service handles before `p99` explodes?

**Never guess single-server capacity—measure it with a load test!** Tools like **k6**, **Gatling**, or **Apache JMeter** simulate `500`, `1,000`, and `2,000` concurrent virtual users hitting your staging server so you observe real limits directly:

```properties
# Example metrics to watch during a k6 / JMeter load test on Spring Boot 3
server.tomcat.threads.max=200
spring.datasource.hikari.maximum-pool-size=20
management.endpoints.web.exposure.include=health,metrics
```

Suppose your k6 run shows one 4-vCPU Spring Boot instance hits `800 req/s` cleanly (`p99 = 90 ms`) before CPU hits 75% and HikariCP starts queuing. If your estimated Peak QPS is **`2,400 req/s`**:
- Minimum instances = `2,400 / 800 = 3` servers.
- Add **`+1` or `30–50%` safety headroom** (so one server crash or deploy still leaves enough capacity!) -> run **4 to 5 instances** behind your Load Balancer!

## Real-world example

Think of food delivery apps (like Zomato or Swiggy—illustrative traffic shape). Daily traffic does **not** arrive smoothly at 3 AM and 4 PM. Roughly half of all daily orders surge inside narrow **lunch (`12:30–2:00 PM`)** and **dinner (`7:30–9:30 PM`)** windows, making peak QPS **5x to 10x** higher than the 24-hour average! Sizing servers using the 24-hour average fails every evening at 8 PM right when users are hungriest.

## Trade-offs

- **Provisioning strictly for Peak 24/7:**
  - *Advantage:* Zero lag or cold-start delays when sudden traffic spikes hit.
  - *Disadvantage:* Expensive—servers sit 70% idle overnight.
- **Autoscaling around Average + Headroom:**
  - *Advantage:* Saves cloud bills during quiet overnight hours.
  - *Disadvantage:* Launching new Spring Boot JVM pods takes 30–120 seconds (too slow for instant flash-sale spikes unless warm standby headroom is kept), and scaling app servers still leaves MySQL write capacity fixed.
- **When to run estimation:** Do a 2-minute estimation upfront before writing infrastructure code, and update assumptions with real Actuator/k6 numbers as real user traffic arrives.

## Confusion trap

### Mistake 1: "My bandwidth estimate is `100 MB/s`, so a `100 Mbps` network card is enough."
- **Wrong idea:** Treating `MB` (Megabytes) and `Mb` (Megabits) as equal.
- **Correct idea:** **`1 Byte = 8 bits`**! `100 MB/s` requires **`800 Mbps`** (almost 1 Gigabit/sec). Always write `Bytes` vs `bits` explicitly on every calculation step!

### Mistake 2: "Average traffic is `200 req/s`, and 1 server handles `300 req/s`, so 1 server is plenty."
- **Wrong idea:** Sizing infrastructure from 24-hour averages.
- **Correct idea:** **Systems break at peak, not at average.** If evening peak hits `3x–5x` (`600–1,000 req/s`), a single `300 req/s` server falls over completely during rush hour.

### Mistake 3: "Spending 15 minutes calculating exact bytes like `365 * 86,400 = 31,536,000` in an interview."
- **Wrong idea:** Interviewers test exact mental multiplication.
- **Correct idea:** Slow arithmetic wastes time you need for architecture. Round boldly (`86,400 -> 100,000`, `365 -> 400`, `1,024 -> 1,000`), state assumptions clearly out loud, and check order of magnitude!

```mermaid
flowchart TD
    TRAP["Common Estimation Mistakes"] --> T1["Bits vs Bytes (1 MB/s = 8 Mbps)"]
    TRAP --> T2["Using Average instead of Peak (3x-5x)"]
    TRAP --> T3["Forgetting Indexes + Replicas (x2-3 Storage)"]
```

## Interview tip

**Interviewer question:** *"Before designing this system, estimate QPS and 5-year storage for 5 million daily users."*

**Strong approach:**
Follow 4 crisp rules out loud so the interviewer follows every number effortlessly:
1. **State assumptions clearly:** *"Let's assume 5M DAU, 10 reads/day, 1 post/day at 1 KB text and 10% having 1 MB photos."*
2. **Round aggressively:** Divide daily totals by `100,000` (`10^5` seconds/day) instead of `86,400`.
3. **Label every unit:** Keep `req/s`, `KB`, `GB`, `TB`, and `Mbps` explicit on every line.
4. **End with the design takeaway:** *"That gives ~1,500–2,500 peak read QPS and ~180 TB of images over 5 years—so 1 sharded or replicated DB isn't even needed for text yet, while S3 + CDN is mandatory for photos."*

## Key takeaways

1. Back-of-the-envelope estimation uses quick rounded math to size **QPS, peak load, storage, and bandwidth** before designing.
2. Round `86,400` seconds/day to **`100,000` (`10^5`)** so dividing daily counts takes two seconds mentally.
3. Always calculate **Peak QPS** (`3x–5x` average, or higher for spiky events like meal times/flash sales)—systems fail at peak.
4. Keep **Bytes (`B`, `KB`, `MB`, `GB`, `TB`)** separate from **bits (`Mbps`, `Gbps`)**: `1 Byte = 8 bits`.
5. Multiply raw SQL data by **`2x–3x`** to account for B+Tree indexes and database replicas/backups.
6. Always separate **small database rows** (`KB`) from **heavy media** (`MB`/`GB` images & videos -> S3 + CDN).
7. Measure real single-instance Spring Boot capacity with **k6 or JMeter** instead of guessing, and keep spare failover headroom.
8. Every estimate must end with a concrete architecture conclusion (e.g., *"Redis + 1 DB suffices"* vs *"Needs Sharding"*).

## Quick check

### Roughly how many seconds are in a day, and what number do engineers round it to?
A day has `86,400` seconds, which engineers usually round to **`100,000` (`10^5`)** during quick back-of-the-envelope estimates so dividing daily request totals is fast and clean.

### Why must you multiply average QPS by 3x–5x (or more) before sizing servers?
Because real user traffic clusters during daytime, evening, or event rushes rather than arriving evenly 24 hours a day. Systems crash during peak bursts, not at the 24-hour average.

### If a video API pushes `50 MB/s` of data, is a `100 Mbps` network connection enough?
No! `50 MB/s` is 50 Mega**bytes** per second, which equals `50 * 8 = 400 Mbps` (Mega**bits** per second)—four times bigger than a `100 Mbps` link.

### Why do engineers separate text rows from user photos/videos during storage estimation?
Text records (`~1 KB` each) often total only tens of GB per year and fit cleanly in MySQL, whereas photos (`~1–2 MB` each) add up to **terabytes per year** and belong in Object Storage + a CDN rather than inside SQL tables.

### Why should you still multiply raw text storage estimates by 2x–3x when provisioning database disks?
Raw row size ignores **B+Tree secondary indexes**, database logs (`binlog`/WAL), **read replicas**, and snapshots/backups—all of which multiply physical disk consumption.

### How do you determine how many requests per second ONE Spring Boot instance can actually handle?
Do not guess from theoretical hardware specs—run a real **load test (k6, JMeter, or Gatling)** against a staging instance connected to MySQL/Redis to observe when CPU, Tomcat threads, or HikariCP causes `p99` latency to spike.

## Next

**Module 13: Message Queues and Kafka** (Stage 2: Distributed Systems begins!) — You have finished all Stage 1 single-path scaling fundamentals! Now what happens when an API call (`POST /orders`) triggers slow work—sending emails, generating invoices, updating analytics—that does NOT need to block the user's HTTP response?
