## What and why

In our previous lesson on Logging, we collected structured JSON logs and correlation IDs so engineers can inspect *why* a single request failed after the fact. Now look at the blind spot: nobody sits reading live log streams at 3:00 AM!

Suppose at 3:12 AM, a bad database index causes `POST /orders` tail latency to climb from `150 ms` to `4,500 ms` and checkout errors hit `6%`. Without automated numeric tracking, your team wakes up at 8:00 AM only after angry customers flood support!

**Monitoring and Alerting** fix this by collecting lightweight numeric **metrics** every second across every server, displaying trends on dashboards, and waking the on-call engineer only when real user reliability crosses danger thresholds. What new problem does monitoring create? Collecting millions of high-cardinality labels blows up monitoring storage bills, and poorly tuned alerts cause **alert fatigue** where engineers ignore noisy alarms!

## The Four Golden Signals and why averages lie

Think of driving a highway car: you do not read engine spark logs while steering—you glance at gauges (speed, temperature, fuel) and pull over when a red warning light flashes.

Google SRE defines **Four Golden Signals** you should measure for every microservice:

1. **Latency:** How long requests take to complete—crucially separating **successful** requests (`200 OK`) from **failed** requests (`500` failing in `2 ms` looks deceptively fast if blended together!).
2. **Traffic:** Demand hitting your service right now (`requests/sec` on HTTP endpoints, `messages/sec` on Kafka consumers).
3. **Errors:** Rate of failed requests (`HTTP 5xx`, timed-out downstream calls, or wrong business outcomes).
4. **Saturation:** How "full" constrained resources are before breaking—DB connection pool utilization (`18 / 20` active), JVM heap memory, Tomcat thread pool usage, disk queue depth, or CPU.

Now watch why **average (mean) latency hides disasters** using small numbers for `100` checkout requests:
- `99` requests succeed cleanly in **`20 ms`** each (`99 × 20 = 1,980 ms`).
- `1` unlucky VIP shopper stalls on a database lock for **`10,000 ms`** (`10 seconds`).
- What is the **average**? `(1,980 + 10,000) / 100 = 119.8 ms`—looks totally fine on a naive chart!
- What is **p99** (99th percentile—meaning 99% of requests are at or below this value)? **`10,000 ms`!** Measuring **p50**, **p95**, and **p99** percentiles exposes slow tail pain immediately while averages lie smoothly.

```mermaid
flowchart TD
    Samples["100 Requests: 99 take 20ms, 1 takes 10,000ms"] --> Avg["Mean Average = 120 ms (Looks healthy!)"]
    Samples --> P99["p99 Percentile = 10,000 ms (Exposes tail outage!)"]
```

## SLIs, SLOs, SLAs, and Error Budgets

Once metrics flow, teams agree on exact reliability targets instead of vague goals like *"Keep it fast"*:

- **SLI (Service Level Indicator):** A concrete measurement (`successful requests / total valid requests` or `fraction of requests faster than 300 ms`).
- **SLO (Service Level Objective):** Your internal engineering target for that SLI—for example, **`99.9%` availability over 30 days** (`p99 < 400 ms`).
- **Error Budget (`100% - SLO`):** With a `99.9%` monthly SLO (`43,200` minutes in 30 days), your permitted unreliability is `0.1%`, which equals **`43.2 minutes`** per month! If you spent `0` minutes on outages, teams ship bold features freely; if one big outage burns all `43` minutes by Day 12, teams pause risky feature deploys and focus strictly on reliability until the budget recovers.
- **SLA (Service Level Agreement):** The formal legal contract promised to paying customers (such as `99.5%` uptime with billing credits if broken). Always set your internal **SLO tighter than your external SLA** (`99.9%` vs `99.5%`) so internal alarms trigger well before contract penalties hit!

## Metrics collection pipeline and smart alerting

Most Java/Spring Cloud stacks use a **pull-based metrics pipeline** led by **Prometheus** and **Grafana**:

```mermaid
flowchart TD
    Pod1["Order Pod 1 (/actuator/prometheus)"] -->|"Scraped every 15s"| Prom[("Prometheus TSDB")]
    Pod2["Order Pod 2 (/actuator/prometheus)"] -->|"Scraped every 15s"| Prom
    Prom --> Dash["Grafana Dashboards (p95, errors, DB pool)"]
    Prom --> Alert["Alertmanager (Burn-rate rules)"]
    Alert -->|"User impact active!"| Page["PagerDuty / Slack On-Call"]
```

1. **Expose metrics:** Each Spring Boot pod aggregates counters, gauges, and latency histogram buckets in RAM via **Micrometer** and exposes `/actuator/prometheus`. Notice how cheap that is: incrementing an atomic counter in RAM takes nanoseconds and never waits on network I/O!
2. **Scrape & store:** **Prometheus** pulls `/actuator/prometheus` from every healthy pod every `15 seconds` into a compressed Time-Series Database (TSDB).
3. **Visualize & alert:** **Grafana** renders dashboards across services, while **Alertmanager** evaluates rules continuously and fires Slack warnings or PagerDuty pages.

Watch out for **Alert Fatigue**! If your system sends 40 alerts per night for minor things like *"Order Pod 2 CPU hit 82% for 2 minutes"* when p99 latency and error rate are normal, engineers stop trusting alerts—and miss the real outage! Follow the SRE rule: **page on user-facing symptoms** (checkout `5xx` rate > `1%` for 5 min, p99 latency > `1,500 ms`), and treat resource metrics (high CPU, 75% disk) as dashboards or non-urgent daytime tickets unless approaching exhaustion.

```mermaid
flowchart TD
    Event["Metric Spike Detected"] --> Check{"Are users failing or slow (Errors / p99)?"}
    Check -->|"Yes (5xx > 1% or p99 > 1.5s)"| Page["Page On-Call Immediately"]
    Check -->|"No (e.g. CPU 82%, users unaffected)"| Ticket["Log warning / Daytime ticket only"]
```

## Spring Boot connection

Spring Boot exposes rich metrics automatically via **Spring Boot Actuator** and **Micrometer**. Add both dependencies (`spring-boot-starter-actuator` and `micrometer-registry-prometheus`):

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
<dependency>
    <groupId>io.micrometer</groupId>
    <artifactId>micrometer-registry-prometheus</artifactId>
</dependency>
```

Enable Prometheus histograms (needed for Prometheus `histogram_quantile` p95/p99 calculation!) in `application.yml`:

```yaml
management:
  server:
    port: 9091
  endpoints:
    web:
      exposure:
        include: health,prometheus
  metrics:
    distribution:
      percentiles-histogram:
        http.server.requests: true
```

Line by line:
- `management.server.port: 9091` binds Actuator onto an **internal-only port** separate from `8080`, so public traffic through the API Gateway never scrapes internal Prometheus metrics!
- `include: health,prometheus` exposes only `/actuator/health` and `/actuator/prometheus` rather than exposing sensitive heap dumps or env endpoints.
- `percentiles-histogram.http.server.requests: true` emits cumulative Prometheus bucket counters (`http_server_requests_seconds_bucket`) so Grafana accurately computes `p95` and `p99` across *all* pods combined (never average per-pod percentiles!).

Adding a custom business metric (`orders_placed_total`) cleanly in Java:

```java
@Service
public class OrderMetricsService {

    private final Counter placedOrdersCounter;

    public OrderMetricsService(MeterRegistry registry) {
        this.placedOrdersCounter = Counter.builder("orders.placed")
            .description("Total completed orders")
            .register(registry);
    }

    public void recordOrderSuccess() {
        placedOrdersCounter.increment();
    }
}
```

Watch **metric cardinality** carefully! Tagging metrics with `status="200"` or `region="ap-south"` (`3–5` values) is great; **NEVER add `.tag("userId", ...)` or `.tag("orderId", ...)`**—millions of unique tag combinations create millions of time series and crash Prometheus out of memory!

## Real-world example

- **Google SRE Golden Signals & SLO Error Budgets:** Google's Site Reliability Engineering teams popularized alerting on **error budget burn rate** (measuring how quickly a service consumes its monthly `0.1%` budget) rather than paging engineers for harmless CPU spikes when users notice nothing wrong.
- **Illustrative checkout monitoring setup:** An e-commerce team tracks three signals side-by-side on one Grafana board: Checkout RPS (Traffic), `5xx` Checkout Error Rate (Errors), `POST /orders` p95/p99 duration (Latency), and HikariCP DB Connection Pool Pending Threads (Saturation). When DB connections saturate from `18/20` to `20/20` with queued threads while error rate exceeds `1%` for 3 minutes, Alertmanager pages the on-call engineer before checkout completely stalls.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Detects user-impacting failures in seconds; tracks long-term capacity trends (`HikariCP`, JVM heap, Kafka lag); guides release velocity with error budgets |
| Disadvantages | High-cardinality tags (`userId`) crash TSDBs; too many noisy non-symptom alerts cause alert fatigue; managing Prometheus retention/federation adds ops work |
| Alternatives | Relying only on log search counts (far slower and pricier at high volume); External synthetic uptime pings alone (catches full outages, misses subtle internal DB pool saturation) |
| When to choose | Run Micrometer metrics + Four Golden Signals dashboards on **every** production service from Day 1 |

## Confusion trap

### Mistake 1: Paging engineers on "CPU > 80%" when users are fine
**Wrong idea:** "Let's set a PagerDuty alert whenever any microservice pod hits 80% CPU."
**Correct idea:** High CPU during a peak sale can mean your auto-scaled instances are working efficiently with fast `30 ms` latency! Paging at 3:00 AM when zero user SLIs degrade trains engineers to mute alerts. Alert on **user-facing symptoms** (high error rate, SLO burn rate, p99 spike) and keep CPU/memory on secondary diagnostic panels.

### Mistake 2: Putting `userId` or `orderId` into metric tags
**Wrong idea:** "Let's tag Micrometer `http.requests` with `orderId` so Grafana shows per-order metrics!"
**Correct idea:** Metrics are low-cardinality aggregates (`service`, `endpoint`, `status`), NOT per-request logs! A million unique `orderId` tag values generate a million time series in Prometheus, causing severe **cardinality explosion** and OOM crashes. Put high-cardinality IDs in **Logs** and **Traces** instead!

### Mistake 3: Using average latency instead of p95/p99 percentiles (or averaging percentiles across pods)
**Wrong idea:** "Average latency is `90 ms`, so all customers experience `90 ms`."
**Correct idea:** Averages hide ugly tail pain (`1%` waiting `10 seconds`). Always chart `p95` and `p99` computed via Prometheus histograms (`histogram_quantile`)—and never average `p99` numbers across 5 pods manually, because you must combine histogram buckets first!

## Interview tip

If asked: **"How would you monitor your design in production and decide when to alert on-call?"**

Walk cleanly through metrics per tier, golden signals, and SLO alerting:
> For every component—API Gateway, microservices, databases, Redis, and Kafka—I track the **Four Golden Signals**: **Latency (p50/p95/p99 histograms, never just averages)**, **Traffic**, **Errors (`5xx`/failures)**, and **Saturation** (HikariCP DB pool usage, Tomcat threads, Kafka consumer lag, Redis memory). I expose Micrometer `/actuator/prometheus` on an internal management port (keeping high-cardinality IDs like `userId` out of metric tags) scraped by Prometheus and charted in Grafana. Most importantly, I define clear **SLOs** (like 99.9% checkout success) and **page on-call only on user-impacting symptom burn rates**, avoiding noisy CPU-only alerts.

Follow-up question to expect:
- *"Now an alert just fired that checkout `p99` jumped to `1,800 ms` across 5 services. How do you find which microservice caused it?"* That leads cleanly right into our next topic: **Distributed Tracing**!

## Key takeaways

1. Monitoring turns raw system health into fast numeric time-series **metrics** scraped continuously (for instance, via Micrometer + Prometheus + Grafana).
2. Always track the **Four Golden Signals**: **Latency**, **Traffic**, **Errors**, and **Saturation**.
3. Measure **p95 and p99 percentiles** using histograms rather than mean averages, because averages hide severe slowdowns hitting 1%–5% of users.
4. Separate **SLI** (measured metric), **SLO** (internal reliability goal + monthly **error budget**), and **SLA** (looser external customer contract).
5. Page on-call engineers on **user-impacting symptoms** (errors, p99 latency, SLO burn rate)—never on isolated metrics like 80% CPU alone, to prevent alert fatigue.
6. Never put unbounded high-cardinality fields (`userId`, `orderId`, `requestId`) into metric tags; keep those strictly in logs and traces.
7. Expose Spring Boot `/actuator/prometheus` on an internal port (`management.server.port`) blocked from public internet traffic.

## Quick check

### Name the Four Golden Signals of monitoring.
**Latency** (time to serve, separating errors from successes), **Traffic** (demand per second), **Errors** (rate of failed requests), and **Saturation** (how close bounded pools/CPU/memory/queues are to 100% full).

### What is an SLO (and how does it relate to an Error Budget)?
An SLO is your internal reliability target for an SLI (for example, `99.9%` successful requests over 30 days). `100% - SLO` (`0.1%`, or ~43 minutes/month) is your **error budget** guiding release risk vs reliability work.

### Why is average latency misleading compared to p99?
If 99 requests finish in `20 ms` and 1 request stalls for `10,000 ms`, the mean looks calm at `120 ms` while **p99** immediately exposes the `10,000 ms` tail outage.

### Why should you never put `userId` or `orderId` as a Micrometer metric tag?
Every unique tag combination creates a separate time series in Prometheus; millions of user/order IDs trigger **cardinality explosion**, exhausting RAM and crashing the monitoring database.

### Why is alerting solely on "CPU > 80%" often a bad practice?
High CPU without rising latency or errors means servers are working efficiently; waking engineers when users see zero impact causes alert fatigue.

### Why should `/actuator/prometheus` run on an internal management port rather than public traffic routes?
Prometheus metrics reveal internal endpoints, JVM stats, and custom business counts; exposing them publicly leaks internal system data and invites scrape DoS attacks.

## Next

Next: **Distributed Tracing** — your Prometheus alert just fired because `POST /checkout` `p99` latency spiked to `1,800 ms` across 6 microservices. How does **Distributed Tracing** build an end-to-end waterfall timeline for one slow request and reveal which exact downstream call or SQL query burned the time?
