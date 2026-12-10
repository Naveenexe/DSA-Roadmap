## What and why

In our previous lesson on Circuit Breakers, we protected our microservices from hanging threads and cascading crashes. Now imagine waking up at **2:14 AM** to a support ticket: *"A customer tried to buy sneakers (`orderId = 42`), payment hung, and checkout showed 503."*

Behind your API Gateway, you have `3` Gateway pods, `6` Order pods, `4` Payment pods, and `4` Inventory pods—**17 separate containers**.

What breaks if each container just prints plain text lines to a local `.log` file on disk?
1. Which of the `6` Order pods handled that shopper's click? You do not know, so you SSH into machines one by one running `grep`.
2. Worse, if Kubernetes restarted or autoscaled down `Payment Pod 3` ten minutes ago, its local log file vanished forever!
3. And if `Order Pod 2` handles `200` requests/sec concurrently, plain text log lines from 200 users interleave randomly (`"Charging card..."`, `"Loading user..."`) with zero clue which lines belong together!

**Centralized, structured logging with Correlation IDs** solves this by tagging every log line of a single request with one shared ID, masking sensitive secrets, and shipping JSON logs off every container into one searchable central log store. What new problem does this create? Logging every detail costs storage and network bandwidth (and can slow hot loops), so you must control log levels, avoid blocking disk writes, and scrub sensitive fields carefully.

## Log levels and structured JSON logs

Good logging balances usefulness against noise and storage cost using five standard log levels:

- **`ERROR`:** Something failed unexpectedly for a request or background job and needs investigation (`Unhandled NullPointerException`, `Payment circuit breaker opened`, `Outbox permanently failed to DLT`). Never log routine `400 Bad Request` user typos as `ERROR`, or on-call alerts become useless noise!
- **`WARN`:** Recoverable or suspicious events worth watching (`Payment retry attempt 2 succeeded`, `Cache miss fallback used`).
- **`INFO`:** Major business/lifecycle milestones (`OrderService started`, `Order 42 placed`, `Kafka partition assigned`). Always keep default production level at `INFO`.
- **`DEBUG` / `TRACE`:** Step-by-step payload details or SQL bindings. Turn on locally or temporarily during an incident—never leave `DEBUG` running globally in high-traffic production! Look at the math: `2,000 req/sec` × `20` debug lines × `500 bytes` = **`20 MB/sec` (`1.7 TB/day`)** of log clutter!

Even with clean levels, **plain text strings** break down quickly in centralized search tools (multi-line Java stack traces split across 40 separate log rows!). Switch to **Structured JSON logging** so every field is machine-searchable (`level="ERROR"`, `orderId=42`, `durationMs=3012`):

```json
{
  "timestamp": "2026-12-10T20:14:02.114Z",
  "level": "ERROR",
  "service": "order-service",
  "requestId": "req-9f2a71",
  "orderId": 42,
  "message": "Payment charge timed out after 2000ms"
}
```

Wait—with structured JSON, searching `service:"order-service" AND requestId:"req-9f2a71"` returns exact structured records in milliseconds!

## Correlation IDs across synchronous and asynchronous hops

Remember `X-Request-Id` we injected at the **API Gateway** in Stage 3? That single identifier is your **Correlation ID**.

Trace how `requestId = req-9f2a71` travels untouched across every hop of one checkout request:

```mermaid
sequenceDiagram
    participant C as Customer
    participant GW as API Gateway
    participant Ord as Order Service (MDC)
    participant Pay as Payment Service (MDC)
    participant K as Kafka Event Header
    C->>GW: POST /api/orders
    Note over GW: Generate X-Request-Id: req-9f2a71
    GW->>Ord: Forward header req-9f2a71
    Note over Ord: Filter puts req-9f2a71 in MDC
    Ord->>Pay: OpenFeign passes header req-9f2a71
    Pay-->>Ord: Log timeout with req-9f2a71
    Ord->>K: Attach header req-9f2a71 to event
```

1. **API Gateway** checks if `X-Request-Id` already exists; if not, it generates `req-9f2a71` and passes it downstream.
2. **`Order Service`** runs a Servlet filter that reads `X-Request-Id` and places it into **MDC (`Mapped Diagnostic Context`)**—a thread-local key-value map (`MDC.put("requestId", "req-9f2a71")`) that Logback prints automatically on **every** `log.info(...)` and `log.error(...)` call on that thread! (And clears MDC in a `finally` block so pooled Tomcat threads never leak User A's ID onto User B's request!)
3. When `Order Service` calls `Payment Service` over `RestClient` / `OpenFeign`, an interceptor copies `MDC.get("requestId")` back onto the outgoing `X-Request-Id` HTTP header (or **Kafka `ProducerRecord` headers** for asynchronous workers!).

## Centralized log shipping without slowing the app

How do logs leave 17 Spring Boot containers safely? **Never write logs straight to Elasticsearch over HTTP from inside your Java request threads!** If Elasticsearch slows down for 3 seconds, your app would stall too!

Follow the **Twelve-Factor `stdout` pipeline**:

```mermaid
flowchart TD
    S1["Order Pods (JSON to stdout)"] --> Agent["Node Log Shipper (Fluent Bit / Promtail)"]
    S2["Payment Pods (JSON to stdout)"] --> Agent
    Agent -->|"Async batched ship"| Store[("Log Store: Elasticsearch / Grafana Loki")]
    Store --> UI["Search UI (Kibana / Grafana)"]
```

1. Spring Boot writes compact single-line JSON straight to **standard output (`stdout`)** (non-blocking, fast).
2. The container runtime writes `stdout` briefly to node storage, and a lightweight agent running on every host (**Fluent Bit**, **Filebeat**, or **Grafana Promtail**) tails those files asynchronously, batches them, and ships them to a central store (**Elasticsearch** or **Grafana Loki**).
3. Engineers query everything cleanly inside **Kibana** or **Grafana Explore**, with index retention policies deleting logs automatically after `14` or `30 days` to keep storage bills bounded.

## Sensitive data scrubbing: what NEVER enters logs

Logs are often readable by dozens of engineers, support tools, and third-party log SaaS dashboards. **Never log secrets or sensitive Personal Identifiable Information (PII)**!

```mermaid
flowchart TD
    Code["App Log Call"] --> Scrub{"Contains password, JWT, CVV, card?"}
    Scrub -->|"Dangerous!"| Mask["Strip / Mask before printing (****1234)"]
    Scrub -->|"Safe metadata (orderId, userId)"| Out["Write JSON to stdout"]
```

Strict rule list of fields to **never** log verbatim:
- Passwords (`request.getPassword()`) and password reset links
- Full `Authorization: Bearer ...` JWT tokens or API keys
- Credit card numbers (PAN), CVVs, bank PINs, government tax/national IDs
- Full HTTP request/response bodies blindly dumped on error (which often secretly include passwords inside login DTOs!)

Safe practice: override `toString()` on Java DTOs (`@ToString(exclude = {"password", "cardNumber"})` or custom records) and log safe surrogate keys like `userId=42`, `orderId=901`, or masked `cardLast4=4242`.

## Spring Boot connection

Spring Boot comes pre-wired with **SLF4J** (logging facade) and **Logback** (fast engine).

Here is a clean Servlet filter injecting and cleaning up **`MDC`** for correlation IDs on every HTTP call:

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class CorrelationMdcFilter extends OncePerRequestFilter {

    private static final String HEADER = "X-Request-Id";

    @Override
    protected void doFilterInternal(
            HttpServletRequest req,
            HttpServletResponse res,
            FilterChain chain) throws ServletException, IOException {
        String reqId = req.getHeader(HEADER);
        if (reqId == null || reqId.isBlank()) {
            reqId = UUID.randomUUID().toString();
        }
        MDC.put("requestId", reqId);
        res.setHeader(HEADER, reqId);
        try {
            chain.doFilter(req, res);
        } finally {
            // CRITICAL: always clear ThreadLocal MDC before Tomcat reuses this thread!
            MDC.clear();
        }
    }
}
```

And configuring structured JSON console output cleanly in `application.yml`:

```yaml
# Spring Boot 3.4+ includes built-in structured JSON logging (ECS/Logstash/GELF):
logging:
  structured:
    format:
      console: ecs
  level:
    root: INFO
    com.myshop.orders: INFO
```

Line by line:
- `OncePerRequestFilter` guarantees `CorrelationMdcFilter` sets `MDC.put("requestId", reqId)` once at the entry of every HTTP request and echoes `X-Request-Id` in the response header (so support screenshots include the exact ID!).
- `finally { MDC.clear(); }` prevents Tomcat's reused thread pool from accidentally attaching yesterday's `requestId` to someone else's request!
- `logging.structured.format.console: ecs` outputs Elastic Common Schema JSON natively in **Spring Boot 3.4+** (`logstash` format also works out of the box)—on Boot 3.0–3.3, use `logstash-logback-encoder` in `logback-spring.xml`. (Remember also **Micrometer Tracing** automatically manages `traceId`/`spanId` inside MDC, which we examine shortly!)

## Real-world example

At 2:14 AM, an operator opens Grafana or Kibana and searches **`requestId:"req-9f2a71"`**. Within 1 second, one unified chronological stream appears across four different services:
1. `api-gateway`: `INFO JWT validated for userId=42, forwarded POST /orders`
2. `order-service`: `INFO Created orderId=42 status=PENDING`
3. `payment-service`: `ERROR Payment gateway readTimeout after 2000ms for orderId=42`
4. `order-service`: `WARN Payment circuit breaker opened; returned 503`

Without touching 17 pods or guessing timestamps across machines, the root cause (downstream gateway stall on order 42) is crystal clear in **30 seconds**.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Instant cross-service debugging via correlation IDs; survives pod crashes/restarts; structured JSON supports fast filtering & counting |
| Disadvantages | High log ingestion & storage costs at scale (`TB/day` if verbose); shipping pipeline adds tiny CPU/RAM overhead on nodes |
| Alternatives | Local file logs (acceptable only on single-node dev/hobby servers); Tracing spans alone (great for timings, yet misses custom domain error details and business logs) |
| When to choose | Enable centralized structured JSON logging + correlation IDs in **every** staging and production deployment |

## Confusion trap

### Mistake 1: Logging raw request bodies containing passwords, tokens, or card numbers
**Wrong idea:** "Let's log `log.info("Incoming login payload: {}", req)` at our controller entry so debugging is easy."
**Correct idea:** That single line writes millions of plaintext user passwords and JWTs into disk and search indexes! Scrub/exclude credentials in DTO `toString()` methods and never print raw `Authorization` headers.

### Mistake 2: Forgetting `MDC.clear()` in a `finally` block (or losing MDC across `@Async` threads)
**Wrong idea:** "`MDC.put("requestId", id)` sets it for the request automatically, done."
**Correct idea:** First, Tomcat reuses worker threads—forgetting `finally { MDC.clear(); }` leaks one customer's `requestId` onto unrelated future requests! Second, `MDC` uses `ThreadLocal`, so spawning `@Async` or worker threads loses `requestId` unless you copy MDC context via a `TaskDecorator`.

### Mistake 3: Shipping logs directly from Java over HTTP, or leaving `DEBUG` on in prod
**Wrong idea:** "Let's configure Logback to POST logs directly to Elasticsearch—and keep `DEBUG` on just in case."
**Correct idea:** Direct network shipping stalls app threads when Elasticsearch lags, and global `DEBUG` explodes log costs and I/O. Always write async JSON to `stdout`, ship via a node agent (Fluent Bit/Promtail), and keep prod at `INFO`.

## Interview tip

If asked: **"A request fails randomly across 15 microservices in production. How do you find out what happened?"**

Pair **centralized structured logging** and **correlation IDs** right away:
> Every entry point—starting at the API Gateway—attaches a unique **Correlation ID (`X-Request-Id` / trace ID)** passed across every HTTP header and Kafka message header. In Spring Boot, a servlet filter populates **SLF4J MDC** (cleared in `finally`) and outputs **single-line structured JSON logs** to `stdout`, never blocking request threads. A host agent like Fluent Bit ships logs asynchronously to Elasticsearch or Grafana Loki, while strict DTO redaction ensures **no passwords, tokens, or card numbers** ever get logged. Searching one `requestId` immediately reconstructs the complete journey across all 15 services.

Follow-up question to expect:
- *"What happens to MDC if your controller fires an `@Async` task?"* Explain copying `MDC.getCopyOfContextMap()` through a Spring `TaskDecorator`.

## Key takeaways

1. Centralized logging collects logs off ephemeral containers so crashing or scaling pods never erases incident evidence.
2. Always write **structured JSON** logs rather than multi-line plain text so search UIs can filter reliably by `service`, `level`, `requestId`, and `orderId`.
3. Attach a **Correlation ID (`X-Request-Id`)** at the API Gateway, carry it across HTTP and Kafka headers, and store it in **SLF4J MDC** (always clearing in `finally`).
4. Keep production log level at `INFO`, reserving `ERROR` for actionable faults and turning on `DEBUG` only briefly during targeted investigations.
5. Write logs fast to `stdout` and let a background node agent (**Fluent Bit / Promtail**) ship asynchronously to **Elasticsearch / Loki**—never block app threads on log network calls.
6. **Never log sensitive data**: exclude passwords, JWTs, API keys, CVVs, and full card numbers from logs and DTO `toString()` methods.
7. Spring Boot 3.4+ adds built-in structured JSON logging (`logging.structured.format.console`), while earlier 3.x releases use `logstash-logback-encoder`.

## Quick check

### What is a correlation id?
A unique identifier (`X-Request-Id` or trace ID) generated at the system entry point and attached to every log line, outgoing HTTP call, and Kafka event belonging to one user request.

### Name three things that must NEVER appear in application logs.
User passwords, authentication tokens (JWTs / API keys / session cookies), and payment card details (full card numbers or CVVs).

### Why use structured JSON logging instead of plain text lines?
Structured JSON turns log attributes (`requestId`, `orderId`, `level`, `durationMs`) into indexed key-value fields and keeps multi-line Java stack traces grouped cleanly inside one searchable record.

### Why should you always put `MDC.clear()` inside a `finally` block?
Because Spring Boot Tomcat reuses worker threads across requests; skipping cleanup leaks the old `requestId` into subsequent users' requests (and causes memory/data confusion).

### Why write logs to `stdout` instead of pushing directly from Java to Elasticsearch?
Writing to `stdout` lets a separate host agent (Fluent Bit / Promtail) buffer and ship logs asynchronously so a slow Elasticsearch cluster never freezes your Java request threads.

### Why shouldn't global `DEBUG` logging stay enabled in production?
At high request rates, `DEBUG` prints huge volumes (terabytes per day) of low-value lines, driving up CPU/disk I/O and log-storage bills while burying critical errors.

## Next

Next: **Monitoring and Alerting** — centralized logs tell us *why* one request failed after an incident happens, yet nobody stares at raw log lines 24/7. How do **metrics, Prometheus/Grafana dashboards, percentiles (p95/p99), and smart alerts** catch slowdowns and outages the second they begin?
