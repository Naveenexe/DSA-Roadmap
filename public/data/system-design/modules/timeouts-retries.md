## What and why

Welcome to **Stage 4: Reliability and Security**! Across Stages 1 to 3, we scaled our backend with load balancers, caches, shards, queues, and Spring Boot microservices communicating over API Gateways and OpenFeign. Now look at what happens when one downstream microservice gets sick.

Suppose `Order Service` runs with **200 Tomcat worker threads** and calls `Payment Service` over HTTP **without any timeout configured**. At 8:00 PM, `Payment Service`'s database freezes on a table lock for `45 seconds`.

Watch how fast one dependency takes down everything:
1. Incoming checkout requests arrive at `40 requests/sec`.
2. Every request grabs 1 of the 200 Tomcat threads inside `Order Service` and blocks silently waiting for `Payment`.
3. Within **5 seconds**, all `200` Tomcat threads are stuck waiting on `Payment`!
4. Now a shopper opening `GET /orders/my-history` (which does not even call `Payment`!) gets **connection refused / 504 Gateway Timeout**, because zero threads remain!

What breaks if we skip timeouts and safe retries? One slow dependency cascades upward until every unrelated endpoint crashes, while naive retries flood recovering servers with traffic spikes. **Strict timeouts** bound how long we wait, and **smart retries with exponential backoff and jitter** recover quietly from brief glitches without turning a blip into an outage.

## Why timeouts stop cascading failures

Think of calling a busy restaurant phone line. If nobody answers, waiting silently on the phone for 20 minutes stops you from making any other calls. Hanging up after `3 seconds` frees you right away.

Every remote call (HTTP, gRPC, Redis, MySQL) needs two—and often three—separate time bounds:

1. **Connect Timeout (short, `500 ms` to `1,000 ms`):** How long your HTTP client waits to establish the initial TCP handshake. If a dead VM's IP drops packets silently, failing in `500 ms` instead of the OS default `60–120 seconds` frees threads fast!
2. **Read / Response Timeout (bounded, `1,500 ms` to `3,000 ms`):** How long your client waits for response bytes *after* TCP connects. If `Payment`'s SQL query stalls on a lock, your thread gives up at `3 seconds` instead of hanging forever.
3. **Overall Call Deadline (per user request):** If `API Gateway` guarantees the user an answer within `5 seconds`, `Order Service` cannot spend `3 seconds` × `3` retries (`9+ seconds`)—it must stop retrying once the request deadline approaches!

```mermaid
flowchart TD
    Req["Caller sends HTTP Request"] --> Conn{"TCP Connect <= 1s?"}
    Conn -->|"No (dead IP)"| Fail["Fail Fast & Free Thread"]
    Conn -->|"Yes"| Read{"Response <= 3s?"}
    Read -->|"No (slow DB)"| Fail
    Read -->|"Yes"| Success["Return 200 OK"]
```

Notice what happens when you set `connectTimeout = 1s` and `readTimeout = 2s` in our earlier `200`-thread example: even under `40 req/sec`, at most `80` threads wait at any moment (`40 × 2s = 80`), leaving `120` threads free for other endpoints!

## Smart retries: transient faults, exponential backoff, and jitter

Timeouts stop endless hangs, while **retries** heal brief hiccups—such as a 50-millisecond switch reset or a Kubernetes pod shutting down cleanly during a deploy.

Yet blind retries (`while (!ok) tryAgain()`) create two huge dangers: retrying non-recoverable errors and causing **retry storms**.

Follow four strict rules for every retry loop:

1. **Retry ONLY temporary errors:** Retry `502`, `503`, `504`, `429 Too Many Requests`, and network connect/reset timeouts. **Never retry client mistakes** like `400 Bad Request` (bad JSON), `401 Unauthorized`, `403 Forbidden`, or `404 Not Found`—retrying an invalid credit card format 3 times wastes CPU and fails all 3 times!
2. **Cap the count tightly:** Usually **2 or 3 total attempts** (1 initial + 1–2 retries), not 10.
3. **Use Exponential Backoff:** Instead of retrying instantly at `0 ms`, double the wait each round (`200 ms`, then `400 ms`, then `800 ms`) so an overloaded downstream server gets breathing room to clear its queue.
4. **Add Jitter (randomness):** Suppose `1,000` users all fail at second `0.0` and use deterministic `200 ms` backoff. At second `0.2`, all `1,000` clients slam the recovering server at the exact same millisecond—and crash it again! Adding **random jitter** (for instance, sleeping a random time between `0` and `400 ms`, or `200 ms ± 50%`) spreads those `1,000` retries smoothly over time.

```mermaid
sequenceDiagram
    participant C as Order Service
    participant P as Payment Service
    C->>P: Attempt 1 (timeout 2s)
    P--xC: 503 Temporary Error
    Note over C: Wait ~200ms + random jitter (e.g. 270ms)
    C->>P: Attempt 2 (same Idempotency-Key)
    P-->>C: 200 OK
```

Trace those 4 steps in order: Attempt 1 fails with transient `503`, caller backs off with randomized jitter (`270 ms`), Attempt 2 succeeds cleanly, and the shopper never notices!

## Retry amplification and idempotency

Here is a nasty math trap inside microservices called **retry amplification**. Imagine a 3-layer chain (`Gateway -> Order -> Payment -> Database`) where *every* team generously configures `"retry 3 times"`:

- User clicks Checkout once (`1` request).
- `API Gateway` fails and retries `Order` **`3` times**.
- For each of those `3` calls, `Order` retries `Payment` **`3` times** (`3 × 3 = 9` calls).
- For each of those `9` calls, `Payment` retries its DB/gateway **`3` times** (`9 × 3 = 27` calls!).

A single temporary slowdown multiplies into **27x traffic (`2,700%` load)** right when your system is weakest!

```mermaid
flowchart TD
    User["1 User Request"] -->|"x3 retries"| GW["API Gateway (3 attempts)"]
    GW -->|"x3 retries each"| Ord["Order Service (9 attempts)"]
    Ord -->|"x3 retries each"| Pay["Payment Service (27 attempts!)"]
```

Fix retry amplification cleanly with two rules:
- **Retry at ONE layer (usually the immediate edge/caller) OR cap total retries using a retry budget** (for example, allow retries up to only 10% extra traffic volume—if failing faster, stop retrying!).
- **Retry ONLY idempotent operations:** Remember **Delivery Guarantees and Idempotent Consumers** from Stage 2? Retrying `GET /users/42` or `PUT /cart/item` is safe anytime. Retrying `POST /payments/charge` after a **read timeout** is dangerous unless you send the exact same **`Idempotency-Key`** header on every attempt—otherwise Attempt 1 might have charged the card right before timing out, and Attempt 2 charges the shopper twice!

## Spring Boot connection

In Spring Boot 3.x, configure explicit HTTP timeouts on `RestClient` **and** wrap transient calls with **Resilience4j `@Retry`** (`resilience4j-spring-boot3`).

First, set `connectTimeout` and `readTimeout` on your HTTP client factory:

```java
@Configuration
public class HttpTimeoutsConfig {

    @Bean
    public RestClient paymentRestClient(RestClient.Builder builder) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(Duration.ofMillis(800));
        factory.setReadTimeout(Duration.ofSeconds(2));
        return builder
            .baseUrl("http://payment-service:8080")
            .requestFactory(factory)
            .build();
    }
}
```

Second, configure **Resilience4j `@Retry`** with exponential backoff, jitter, and exception filtering in `application.yml`:

```yaml
resilience4j:
  retry:
    instances:
      paymentCharge:
        maxAttempts: 3
        waitDuration: 200ms
        enableExponentialBackoff: true
        exponentialBackoffMultiplier: 2
        enableRandomizedWait: true
        randomizedWaitFactor: 0.5
        retryExceptions:
          - java.io.IOException
          - org.springframework.web.client.HttpServerErrorException
        ignoreExceptions:
          - org.springframework.web.client.HttpClientErrorException
```

```java
@Service
public class PaymentGatewayCaller {

    private final RestClient paymentClient;

    public PaymentGatewayCaller(RestClient paymentClient) {
        this.paymentClient = paymentClient;
    }

    @Retry(name = "paymentCharge")
    public PaymentResponse charge(ChargeRequest req, String idempotencyKey) {
        // Every retry reuses the EXACT same idempotencyKey so double charges never happen.
        return paymentClient.post()
            .uri("/payments/charge")
            .header("Idempotency-Key", idempotencyKey)
            .body(req)
            .retrieve()
            .body(PaymentResponse.class);
    }
}
```

Line by line:
- `setConnectTimeout(800ms)` + `setReadTimeout(2s)` prevent hung sockets from pinning Tomcat threads.
- `maxAttempts: 3` runs 1 original try + up to 2 retries.
- `enableExponentialBackoff: true` + `enableRandomizedWait: true` computes jittered waits around `200 ms`, then `400 ms` (±50%), spreading retry spikes cleanly.
- `retryExceptions` retries only `IOException` (network timeouts) and `5xx` server errors, while `ignoreExceptions` refuses to waste retries on `4xx` client errors (`400`, `401`, `404`).
- Reusing `idempotencyKey` makes retrying a timed-out `POST` charge completely safe!

## Real-world example

Imagine a brief `30 ms` top-of-rack switch hiccup inside a Kubernetes cluster while `Catalog Service` calls `Inventory Service` (`GET /stock/sku-91`). Attempt 1 times out cleanly, waits ~`150 ms` with jitter, and Attempt 2 returns `200 OK`—so the shopper's product page loads slightly slower once without seeing an error banner.

At cloud scale, AWS engineers publicly documented in their classic *"Exponential Backoff And Jitter"* architecture study how naive fixed-delay or deterministic backoff creates giant synchronous spikes against recovering databases, while **Full Jitter** collapses contention and cuts overall completion time dramatically under load.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Prevents thread-pool exhaustion from hanging dependencies; absorbs brief network blips invisibly |
| Disadvantages | Retries add extra latency to affected requests (`+600 ms` across backoff); multiplies load during severe outages if unguarded |
| Alternatives | Fail fast with zero retries (best when latency SLA is ultra-tight `< 50 ms` or caller already retries at the client UI); Async queue retry (when work does not block an HTTP response) |
| When to choose | **Timeouts: always 100% of remote calls.** **Retries: only on transient faults (`5xx`/timeouts), bounded (2–3x), with backoff + jitter, on idempotent ops only** |

## Confusion trap

### Mistake 1: Retrying non-idempotent POST requests without an Idempotency-Key
**Wrong idea:** "Read timeout fired after 2 seconds, so `Payment Service` failed—let's retry `POST /charge`!"
**Correct idea:** A read timeout means **your client stopped waiting**, NOT that `Payment` stopped executing! `Payment` may have charged the card at `2.1 seconds`. Without an `Idempotency-Key`, retrying charges the user twice.

### Mistake 2: Retrying 4xx client errors (`400`, `401`, `404`)
**Wrong idea:** "Retry all non-200 HTTP responses up to 3 times."
**Correct idea:** `400 Bad Request` or `401 Unauthorized` will still fail identically on Attempts 2 and 3, tripling wasted load! Retry only transient `5xx` / `429` / network errors.

### Mistake 3: Using exponential backoff without jitter (or retrying at every microservice hop)
**Wrong idea:** "`waitDuration = 500ms` with backoff protects the server enough."
**Correct idea:** Without jitter, synchronized clients collide in waves; and retrying 3 times at every hop (`3 × 3 × 3 = 27x`) turns a mild hiccup into a full DDoS against your own database.

## Interview tip

If asked: **"How do you protect microservice calls against slow or flaky dependencies?"**

Give the memorable five-part checklist:
> **"Strict timeouts, limited retries, exponential backoff, random jitter, and idempotent operations only."** Always configure both connect (`~500ms–1s`) and read (`~2–3s`) timeouts so threads never block forever. Retry only transient errors (`5xx`, `429`, network timeouts)—never `4xx`—for 2–3 attempts with exponential backoff plus random jitter to avoid retry storms. Finally, retry at one layer (or within a retry budget) to prevent `3×3×3` amplification, and attach an `Idempotency-Key` to any retried write.

Follow-up question to expect:
- *"What if `Payment Service` stays completely dead for 10 minutes—won't every request still waste 2 seconds waiting to time out?"* That sets up our very next module: **Circuit Breakers**!

## Key takeaways

1. Unbounded remote calls cause **cascading outages** by tying up every caller Tomcat thread when one downstream service slows down.
2. Always set explicit **connect timeouts** (`~0.5–1s`), **read timeouts** (`~2–3s`), and overall request deadlines on every HTTP, gRPC, cache, and DB client.
3. Retry **only transient failures** (`5xx`, `429`, network errors); never retry `400`, `401`, `403`, or `404`.
4. Combine **exponential backoff** (`200 ms -> 400 ms -> 800 ms`) with **random jitter** so thousands of clients do not slam recovering servers simultaneously.
5. Watch out for **retry amplification**: `3` retries across `3` service layers turns `1` failure into `27` requests; retry at a single layer or enforce retry budgets.
6. Never retry non-idempotent mutations (`POST /payments`) after a read timeout unless protected by an **`Idempotency-Key`**.
7. Spring Boot configures HTTP timeouts on `RestClient`/`WebClient` factories and manages backoff + jitter cleanly via Resilience4j `@Retry`.

## Quick check

### What is jitter in retries used for?
Randomly varying the delay between retry attempts so thousands of failing clients do not wake up and hit a recovering service at the exact same millisecond (avoiding a retry storm).

### Should an HTTP `400 Bad Request` response be retried?
No. A `400` means the client's request payload itself is invalid—retrying three times wastes server resources and fails identically every time.

### What is the difference between connect timeout and read timeout?
Connect timeout caps how long the client waits to open the TCP handshake; read timeout caps how long it waits to receive response bytes once the connection is open.

### Why is retrying after a read timeout dangerous for `POST /payments`?
A read timeout only means the answer arrived late (or dropped); the payment server may have already charged the card, so retrying without an `Idempotency-Key` causes a double charge.

### How does retry amplification happen across microservice layers?
If Gateway, Order, and Payment each retry 3 times independently, one failing call fans out into `3 × 3 × 3 = 27` downstream attempts during an incident.

### Which errors *are* safe candidates for limited retries?
Transient infrastructure faults such as `502 Bad Gateway`, `503 Service Unavailable`, `504 Gateway Timeout`, `429 Too Many Requests` (respecting `Retry-After`), and TCP/socket timeouts—assuming the operation is idempotent.

## Next

Next: **Circuit Breakers** — timeouts cap each bad call at `2 seconds`, yet when a downstream service goes completely offline for 5 minutes, waiting `2 seconds` + retries on every incoming user request still wastes threads and hammers the broken service. How does a **Circuit Breaker** fail fast in `1 ms` and heal automatically?
