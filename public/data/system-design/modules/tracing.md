## What and why

In our previous lesson on Monitoring and Alerting, Prometheus and Grafana caught a real problem fast: `POST /checkout` **p99 latency** just spiked from `180 ms` to **`1,800 ms`**!

Now you know *something* is slow, yet one question stops you cold: **where inside the 6 services did those `1,800 ms` vanish?** Did `API Gateway` stall? Did `Order Service` serialize slow JSON? Did `Inventory Service` wait on Redis? Did `Payment Service` hit an N+1 SQL loop?

Scanning 6 separate service dashboards or raw logs gives timestamps that are slightly skewed across machines. **Distributed Tracing** solves this by following **one single request end-to-end across every service, queue, cache, and database**, recording how long every hop took in one clean **waterfall timeline**. What new problem does tracing create? Collecting and storing spans for every single request at `10,000 req/sec` costs huge network and storage overhead, so you must use smart **sampling**.

## Traces, Spans, and Context Propagation

Think of tracking a courier package from pickup to your doorstep:
- **Trace (`traceId`):** The full end-to-end journey of one user request (`traceId = 7f9a`), tying every step together.
- **Span (`spanId`):** One timed piece of work inside that trace (for example, `"HTTP POST /payments/charge"`, `"SELECT * FROM accounts"`, or `"Redis GET product:42"`). Every span records `startTime`, `durationMs`, `spanId`, `parentSpanId`, and key tags (`http.status_code=200`, `db.system=mysql`).

Look at how a trace turns into a parent-child tree across microservices:

```mermaid
sequenceDiagram
    participant GW as API Gateway (Span 1)
    participant Ord as Order Service (Span 2)
    participant Inv as Inventory Service (Span 3)
    participant Pay as Payment Service (Span 4)
    GW->>Ord: Header traceparent: 7f9a-span1 (0ms)
    Ord->>Inv: Call /reserve (40 ms total)
    Inv-->>Ord: Span 3 finished (40 ms)
    Ord->>Pay: Call /charge (760 ms!)
    Pay-->>Ord: Span 4 finished (760 ms)
    Ord-->>GW: Span 2 finished (830 ms)
```

How do `Order`, `Inventory`, and `Payment` know they share `traceId = 7f9a`? Through **Context Propagation**:
- When `API Gateway` enters, OpenTelemetry / Micrometer creates `traceId = 7f9a`, `spanId = span1`.
- Before calling `Order Service` over HTTP (`RestClient`/`OpenFeign`), the tracing client injects a standard **W3C `traceparent`** HTTP header (`00-<traceId>-<spanId>-01`).
- `Order Service` reads `traceparent`, sets `parentSpanId = span1`, creates child `span2`, and keeps propagating downstream—including inside **Kafka message headers** for asynchronous consumer spans!

## Reading a Trace Waterfall to diagnose bottlenecks

In Jaeger, Zipkin, or Grafana Tempo, clicking `traceId = 7f9a` opens a **waterfall chart** showing every span lined up chronologically:

1. `API Gateway`: `850 ms` total (`[0..850 ms]`)
   - `Order Service`: `830 ms` (`[10..840 ms]`)
     - `MySQL INSERT order`: `12 ms` (`[15..27 ms]`)
     - `Inventory Service (/reserve)`: `40 ms` (`[30..70 ms]`)
     - `Payment Service (/charge)`: **`760 ms`** (`[72..832 ms]`)
       - `Fraud Check HTTP`: `20 ms`
       - **`MySQL SELECT ... FOR UPDATE`**: **`710 ms`!!**
     - `Kafka send orders`: `8 ms` (`[832..840 ms]`)

Look how fast you spotted the root cause: `90%` of the entire checkout delay (`710 ms` out of `850 ms`) sits inside one specific MySQL row lock inside `Payment Service`—NOT `Order Service` or `Inventory`! Even better, a waterfall immediately shows whether three calls ran **sequentially** (`40 + 40 + 40 = 120 ms` staircase) when they could run **in parallel** (`max(40, 40, 40) = 40 ms`).

## The Three Pillars of Observability together

Beginners sometimes ask *"If I have Centralized Logging (or Prometheus Metrics), why do I also need Distributed Tracing?"* Each pillar answers a completely different question:

```mermaid
flowchart TD
    M["1. Metrics (Prometheus): 'p99 checkout latency just hit 1,800ms!'"] --> T["2. Traces (Tempo/Jaeger): 'Span 4 (Payment DB lock) took 1,500ms!'"]
    T -->|"Click traceId"| L["3. Logs (Loki/ELK): 'ERROR Deadlock waiting for account row #881!'"]
```

- **Metrics:** Tell you **whether** something is broken or slow across the whole system cheaply in real time.
- **Traces:** Show **where** in a distributed call graph the time went or which service threw an error.
- **Logs:** Tell you **why** inside that specific span (exact exception message, stack trace, or domain state like `accountId=881`).

Using all three linked by **`traceId`** reduces Mean Time to Resolution (MTTR) from hours to minutes!

## Sampling strategies: Head-based vs Tail-based

At `10,000 requests/sec` across `8` microservices (`~8` spans per request = `80,000 spans/sec`), recording and storing 100% of every healthy `20 ms` trace creates giant storage bills (`TB/day`) and collector CPU load. That is why production tracing relies on **Sampling**:

1. **Head-based sampling (simple, upfront):** At the very first entry point (`API Gateway`), decide randomly (`e.g., 5% or 10%` of requests) whether `sampled=1` in the `traceparent` header. Every downstream service honors that single coin flip—if sampled, all spans for that trace are kept; if unsampled, zero spans are exported.
   - *Catch:* With `5%` random sampling, a rare bug or `3,000 ms` timeout happening once an hour has a **95% chance of being dropped**!
2. **Tail-based sampling (smarter, buffered):** Services export spans to an **OpenTelemetry Collector** tier that buffers active trace spans in RAM briefly (`e.g., 10–30 seconds`) until the trace finishes, then decides at the **end**:
   - **Keep 100%** of traces that had an error (`5xx` / exception) OR exceeded slow SLA (`> 1,000 ms`).
   - **Keep only `1%`** of boring fast `200 OK` traces!

```mermaid
flowchart TD
    Pods["Spring Boot Pods export spans"] --> Col["OpenTelemetry Collector (Tail Sampler)"]
    Col --> Check{"Trace has Error or > 1,000 ms?"}
    Check -->|"Yes"| KeepAll["Keep 100% -> Jaeger / Tempo"]
    Check -->|"No (fast 200 OK)"| KeepOne["Keep 1% baseline sample"]
```

Notice how **Tail-based sampling** gives both low storage cost AND near-100% visibility into the exact slow/failing traces you actually investigate! (Catch: tail sampling needs collector load balancing by `traceId` so all spans of one trace meet on the same collector instance.)

## Spring Boot connection

In Spring Boot 3.x, **Micrometer Tracing** paired with **OpenTelemetry (`opentelemetry`)** replaces older Spring Cloud Sleuth automatically!

Add Actuator, Micrometer Tracing bridge, and OTLP exporter to `pom.xml`:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
<dependency>
    <groupId>io.micrometer</groupId>
    <artifactId>micrometer-tracing-bridge-otel</artifactId>
</dependency>
<dependency>
    <groupId>io.opentelemetry</groupId>
    <artifactId>opentelemetry-exporter-otlp</artifactId>
</dependency>
```

Configure sampling, OTLP export, and Kafka propagation in `application.yml`:

```yaml
management:
  tracing:
    sampling:
      probability: 0.1 # Head-sample 10% (set 1.0 when offloading to a Tail-Sampling Collector)
  otlp:
    tracing:
      endpoint: http://otel-collector:4318/v1/traces
spring:
  kafka:
    template:
      observation-enabled: true
    listener:
      observation-enabled: true
```

Line by line:
- `micrometer-tracing-bridge-otel` instruments Spring MVC controllers, `RestClient` / `WebClient` (using Spring Boot's injected builders—never instantiate `new RestClient()` bypassing Spring's `RestClient.Builder`, or trace headers won't propagate!), and automatically inserts `traceId` and `spanId` into **SLF4J MDC** log lines!
- `management.tracing.sampling.probability: 0.1` samples 10% at the app edge (or set `1.0` if sending locally to an OpenTelemetry Collector doing tail sampling).
- `spring.kafka.*.observation-enabled: true` continues the exact same `traceId` right across asynchronous Kafka topics into downstream consumer spans!

Adding a custom business span around heavy logic with `@Observed`:

```java
@Service
public class FraudScoringService {

    @Observed(name = "fraud.score.calculate", contextualName = "calculate-fraud-score")
    public int scoreOrder(long orderId) {
        // Spring AOP creates a child span timed inside the parent checkout trace!
        return runRiskRules(orderId);
    }
}
```

(Check `spring-boot-starter-aop` is present on classpath when using `@Observed`, and verify exact Micrometer / OTLP property names against your exact Spring Boot 3.x minor release.)

## Real-world example

Open-source **OpenTelemetry** feeds backends like **Jaeger**, **Zipkin**, and **Grafana Tempo** at companies scaling hundreds of microservices. In an **illustrative e-commerce latency incident**, Prometheus alerts fire when checkout `p99` exceeds `1.5s`. Clicking into **Grafana Tempo** for recent slow traces reveals that 95% of `order-service` spans finish in `35 ms`, while a single `payment-service -> fraud-partner-api` span spikes to `1,420 ms`. Clicking that `traceId` link jumps straight to **Loki** logs showing `DNS lookup stalled for fraud-partner.example`—diagnosing an external outage across 6 services in under two minutes.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Pinpoints exact latency bottleneck across async/sync hops; exposes N+1 SQL or sequential call waterfalls; ties Metrics straight to Logs via `traceId` |
| Disadvantages | Exported spans add slight CPU/memory/network overhead; storing 100% of spans is expensive; tail-sampling collectors need stateful `traceId` routing |
| Alternatives | Passing only `X-Request-Id` in JSON logs (cheaper and zero collector infra, yet cannot automatically draw nested parent-child millisecond waterfalls or measure DB/Redis client timing out of the box) |
| When to choose | Turn on OpenTelemetry / Micrometer Tracing whenever workflows cross **3+ services/queues** or whenever debugging unexplained `p95`/`p99` latency spikes |

## Confusion trap

### Mistake 1: Creating `RestClient` or `WebClient` with `new` instead of injecting Spring's builder
**Wrong idea:** "`RestClient.create()` inside my service is cleaner than injecting `RestClient.Builder`."
**Correct idea:** Calling static `RestClient.create()` bypasses Spring Boot's Micrometer auto-instrumentation! Without the auto-configured `RestClient.Builder` (or `WebClient.Builder`), outgoing HTTP calls **drop the `traceparent` header**, breaking traces into disconnected fragments across services.

### Mistake 2: Treating Traces, Metrics, and Logs as duplicates where you pick just one
**Wrong idea:** "We installed OpenTelemetry Tracing, so we can skip Prometheus metrics and structured logging."
**Correct idea:** Tracing is sampled (`1%–10%`) so it cannot give accurate total error rates (`Metrics`), and spans do not capture rich domain debug context or full stack variables (`Logs`). You want **all three** working together!

### Mistake 3: Forgetting async context propagation (`Kafka`, `@Async`, thread pools)
**Wrong idea:** "HTTP tracing works automatically, so `@Async` worker methods and Kafka listeners stay connected automatically too."
**Correct idea:** Tracing stores active spans in `ThreadLocal`. Unless you wrap executors with `ContextPropagatingTaskDecorator` / Micrometer `ContextSnapshot` and enable Kafka `observation-enabled: true`, background threads start orphaned disconnected traces!

## Interview tip

If asked: **"A request enters the API Gateway and takes 1.8 seconds across 6 microservices. How do you find out which step is slow?"**

Lead directly with **Distributed Tracing** + **Sampling** + **Three Pillars**:
> I enable **Distributed Tracing** using **OpenTelemetry / Micrometer Tracing**, which passes a `traceparent` header (`traceId` + parent `spanId`) across every HTTP, gRPC, Kafka, Redis, and MySQL call. Viewing the trace **waterfall** in Jaeger or Grafana Tempo shows exact parent-child timing—instantly highlighting whether one downstream DB query took `1,400 ms` or 5 calls ran sequentially instead of in parallel. To control cost at scale, I pair **head sampling** (e.g., 5% baseline) or **tail sampling** (100% of errors and slow `> 1s` traces), and link `traceId` right into centralized JSON logs and Prometheus SLO metrics.

Follow-up question to expect:
- *"Why wouldn't you record 100% of all traces at `20,000 req/sec`?"* Explain collector network bandwidth, storage costs, and how **tail sampling** retains 100% of failing/slow traces cheaply.

## Key takeaways

1. A **Trace** (`traceId`) tracks one complete request across services; **Spans** (`spanId`) time each individual operation inside that journey.
2. Context propagates across service boundaries via standard W3C **`traceparent`** HTTP headers and message broker headers (`Kafka`).
3. Trace **waterfalls** expose hidden bottlenecks (slow downstream DB locks, N+1 queries, unnecessary sequential calls) in seconds.
4. **Metrics** tell you *what* broke, **Traces** tell you *where* across services time went, and **Logs** tell you *why* inside code—use all three linked by `traceId`.
5. **Sampling** keeps overhead low: **head sampling** flips a coin at entry (`5–10%`), while **tail sampling** buffers briefly in an OpenTelemetry Collector to keep 100% of errors and slow traces.
6. Spring Boot 3 uses **Micrometer Tracing** (`micrometer-tracing-bridge-otel`) + **OTLP**, injecting `traceId`/`spanId` automatically into SLF4J MDC logs.
7. Always inject Spring's `RestClient.Builder` / `WebClient.Builder` and enable Kafka observation so `traceparent` never breaks between hops.

## Quick check

### What is a span in distributed tracing?
A single named, timed unit of work inside a trace (such as one HTTP call, Kafka consume, or SQL query), carrying its own `spanId`, `parentSpanId`, start timestamp, and duration.

### Why do distributed tracing systems sample traffic instead of keeping 100% of traces?
Generating, transmitting, and storing spans for every single healthy fast request at thousands of RPS adds high network/CPU overhead and huge storage costs.

### What is the advantage of tail-based sampling over head-based sampling?
Head sampling flips a random coin at entry and might drop 90–95% of rare `500` errors or slow timeouts; tail sampling waits until a trace finishes in the collector so it keeps **100%** of errors and slow requests while keeping only ~1% of healthy fast traces.

### How do Logs, Metrics, and Traces complement each other?
**Metrics** alert cheaply when global error rates or p99 latencies spike, **Traces** pinpoint which service/DB span caused the slowdown, and **Logs** reveal the detailed error message and context inside that span.

### How does Spring Boot carry a trace across HTTP calls without manual header code?
When using Spring-managed `RestClient.Builder` or `WebClient.Builder` with `micrometer-tracing-bridge-otel`, Micrometer automatically injects the W3C `traceparent` header into outgoing requests and links `traceId`/`spanId` into SLF4J MDC.

### What goes wrong if you run `@Async` threads without context propagation?
Because active trace spans live in `ThreadLocal`, background threads lose the parent `traceId` and create disconnected traces unless propagated via context wrappers.

## Next

Next: **Security at Scale** — completing Stage 4 (Reliability and Security)! Our system survives slow dependencies and exposes full observability across metrics, logs, and traces. Now how do we defend logins, JWTs, API endpoints, and databases against credential stuffing, token leaks, and cross-user data theft (**IDOR**)?
