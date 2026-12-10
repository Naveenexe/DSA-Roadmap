## What and why

In our previous lesson on API Gateways, external clients entered cleanly through one gateway and reached `Order Service`. Now look inside our backend: `Order Service` needs data or actions from `Inventory Service`, `Payment Service`, and `Notification Service`.

In a monolith, calling another module took `0.001 ms` inside JVM memory and never dropped packets. Across microservices, every arrow on your architecture diagram crosses a network cable—which adds latency, eats serialization CPU, and can time out or fail halfway through!

What breaks if engineers treat remote calls like local Java method calls? Teams chain five synchronous REST calls together with no timeouts, turning one slow downstream service into a cascading outage across every screen. Choosing wisely between **synchronous HTTP/gRPC**, **declarative clients (`OpenFeign`, `RestClient`)**, and **asynchronous messaging (`Kafka`)** keeps distributed systems fast and resilient.

## Synchronous (REST / gRPC) vs Asynchronous messaging

Think of interacting with coworkers during a busy shift:
- **Synchronous call (live phone call):** You dial `Payment Service` and stand idle holding the phone until she checks the card and answers `"Approved!"` or `"Declined!"`. Use when you **cannot proceed without an immediate answer right now** (such as taking payment at checkout or reading a live bank balance).
- **Asynchronous message (sticky note / text message):** You drop `"Order #42 placed — send receipt"` into Kafka and move immediately to customer #43. `Notification Service` processes that event seconds later without delaying checkout.

```mermaid
flowchart LR
    O["Order Service"] -->|"Synchronous REST/gRPC (waits for approval)"| P["Payment Service"]
    O -->|"Async event (no wait)"| K[("Kafka Topic: orders")]
    K --> N["Notification Service"]
    K --> A["Analytics Service"]
```

When you *do* need a synchronous call between internal backend services, pick between two main protocols:

| Protocol | Payload & Transport | Speed & Contract | Best Fit |
| :--- | :--- | :--- | :--- |
| **REST (JSON over HTTP/1.1 or HTTP/2)** | Human-readable text JSON | Moderate size (`5–10x` larger than binary); flexible JSON schemas | Public edge APIs, standard Spring Boot CRUD services, quick debugging |
| **gRPC (Protobuf over HTTP/2)** | Compact binary Protocol Buffers (`2–5x` smaller) | Ultra-fast serialization; multiplexed HTTP/2 streams; strict `.proto` contract | High-throughput internal service-to-service calls, polyglot Java/Go/Python meshes |

## Why long synchronous chains crush latency and availability

Never forget the two mathematical traps of chaining synchronous calls (`Service A -> B -> C -> D -> E`):

1. **Latency adds up:** Assume each hop averages `40 ms`. A chain of 5 synchronous hops adds `200 ms` on every request—and if `Service E`'s database slows to `2,000 ms`, every upstream caller (`D`, `C`, `B`, `A`, and the API Gateway) freezes for `2,000 ms`, exhausting Tomcat threads!
2. **Availability multiplies down:** Assume each microservice hits **99% uptime (`0.99`)** independently. Calling 1 service synchronously gives `99%` availability. Chaining **5 required synchronous calls** drops combined availability to:

`0.99 × 0.99 × 0.99 × 0.99 × 0.99 = 0.951 (95.1% uptime!)`

At `95.1%`, your checkout endpoint suffers over **35 hours of broken windows per month**—even though every single team says *"Our service has 99% uptime!"*

```mermaid
sequenceDiagram
    participant C as User
    participant O as Order
    participant P as Payment
    participant L as Loyalty (slow 4s)
    C->>O: POST /checkout
    O->>P: Charge card (80 ms)
    P-->>O: 200 Charged
    O->>L: Add loyalty points (no timeout!)
    Note over L: DB lock stalls Loyalty for 4,000 ms!
    L-->>O: Late response...
    Note over O,C: User & Order wait 4s+ even though payment succeeded!
```

Look closely at `Loyalty` in that diagram! Should earning loyalty points **synchronously block** checkout? No! Move non-critical side effects (`Loyalty`, `Email`, `Analytics`) onto Kafka so checkout stays shallow (`<= 1–2` critical sync hops) and ultra-reliable!

## Timeouts and client styles: OpenFeign, RestClient, HTTP Interfaces

Every synchronous network call **must configure explicit timeouts**—never wait forever when a downstream pod hangs silently! Set two separate bounds:
- **Connect timeout** (for example, `500 ms` to `1,000 ms`): how long to wait to open the TCP handshake with the target server.
- **Read / response timeout** (for example, `2,000 ms` to `3,000 ms`): how long to wait for the server to return bytes once connected.

```mermaid
flowchart TD
    Caller["OrderService calls PaymentClient"] --> TCP{"TCP Connect <= 1s?"}
    TCP -->|"No"| FailFast["Fail Fast (free Tomcat thread)"]
    TCP -->|"Yes"| Wait{"Response <= 3s?"}
    Wait -->|"No"| FailFast
    Wait -->|"Yes"| Ok["Return PaymentResponse"]
```

This flow shows why both timers matter: connect timeout stops dead-host hangs quickly, while read timeout prevents frozen downstream databases from tying up threads.

Note also how Spring Boot offers three client flavors today:
1. **Spring Cloud OpenFeign (`@FeignClient`):** Popular declarative interface style (`PaymentResponse charge(ChargeReq req)`), integrates cleanly with Spring Cloud LoadBalancer and Resilience4j circuit breakers. Catch: OpenFeign is entering maintenance-priority/feature-complete status in newer Spring Cloud releases in favor of built-in Spring HTTP Interfaces (`@HttpExchange`)!
2. **Spring 6+ HTTP Interfaces (`@HttpExchange`):** Native built-in declarative Java interface in Spring Framework 6 / Spring Boot 3+ backed by `RestClient` or `WebClient`, requiring zero external Netflix/OpenFeign dependency!
3. **`RestClient` / `WebClient`:** Direct fluent builder style when you need fine-grained per-call control, streaming, or custom retries.

## Spring Boot connection

Let's examine both the **OpenFeign** style (widely used in existing Spring Boot codebases) and Spring Boot 3's **timeout configuration**.

First, **OpenFeign** (`spring-cloud-starter-openfeign`):

```java
@SpringBootApplication
@EnableFeignClients
public class OrderServiceApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
```

```java
// Looks like a local Java interface, yet triggers a real HTTP POST over the network!
@FeignClient(name = "payment-service", path = "/payments")
public interface PaymentClient {

    @PostMapping("/charge")
    PaymentResponse charge(@RequestBody ChargeRequest request);
}
```

Mandatory timeout properties in `application.yml`:

```yaml
spring:
  cloud:
    openfeign:
      client:
        config:
          default:
            connectTimeout: 1000
            readTimeout: 3000
```

Line by line:
- `@EnableFeignClients` scans for `@FeignClient` interfaces and creates dynamic proxy beans at startup.
- `name = "payment-service"` resolves via Kubernetes DNS or Spring Cloud LoadBalancer (combine with `url` if using fixed/K8s hostnames cleanly).
- `connectTimeout: 1000` (`1s`) fails fast if the TCP port does not accept connections (say, a dead VM).
- `readTimeout: 3000` (`3s`) cancels waiting and throws `FeignException` / `RetryableException` if `Payment Service` stalls past 3 seconds, protecting your `Order Service` Tomcat threads from piling up!

Second, remember the clean native Spring Boot 3+ alternative (`RestClient` + `@HttpExchange`) when starting greenfield Spring Boot 3.2+ projects without extra Spring Cloud Feign dependencies:

```java
// Native Spring Framework 6+ declarative client backed by RestClient (zero OpenFeign dep):
public interface InventoryHttpClient {
    @GetExchange("/inventory/{sku}")
    StockDto checkStock(@PathVariable String sku);
}
```

Always confirm your exact Spring Boot / Spring Cloud release train in `pom.xml` before choosing between OpenFeign and Spring's `@HttpExchange` interfaces.

## Real-world example

- **E-commerce checkout split:** An online checkout synchronously verifies card payment via REST/gRPC (`POST /payments/charge` with a `3-second` read timeout and `Idempotency-Key`) because the shopper expects an instant pass or decline screen. Once payment settles, checkout drops `OrderPlaced` into Kafka so email receipts, SMS updates, invoice PDFs, and loyalty rewards run asynchronously without slowing or jeopardizing checkout uptime.
- **High-throughput internal microservices (gRPC):** Engineering teams at Google, Uber, and Netflix run high-QPS internal backend RPCs over **gRPC + Protocol Buffers** so compact binary payloads and HTTP/2 multiplexing keep CPU and serialization latency low across polyglot Java/Go services.

## Trade-offs

| Communication Style | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Sync REST (OpenFeign / RestClient)** | Easy to read, debug with curl/logs, instant success/error answer | Caller blocks; cascades failures across long chains; requires timeouts + circuit breakers | Queries needing immediate data (`GET /user`), payment authorization |
| **Sync gRPC (Protobuf)** | Fast binary serialization; strict typed schema; HTTP/2 streaming | Harder to inspect manually in browser; extra `.proto` build codegen | High-QPS internal service calls (`10k+ req/s`), polyglot backends |
| **Async Messaging (Kafka / RabbitMQ)** | Decouples availability & spikes; zero caller wait; replayable | Eventual consistency; needs outbox, idempotency, DLT monitoring | Emails, analytics, loyalty points, notifications, saga steps |

## Confusion trap

### Mistake 1: Treating a `@FeignClient` interface like a local Java method
**Wrong idea:** "`paymentClient.charge(req)` is just calling an interface like `paymentService.charge(req)` in a monolith, so it either works fast or throws an unchecked validation bug."
**Correct idea:** That single line serializes JSON, traverses TCP switches, hits a remote server, and waits for bytes back. It can stall for 30 seconds, time out *after* the remote DB already charged the card, or fail with `503 Service Unavailable`. Always configure timeouts and pass idempotency keys!

### Mistake 2: Leaving HTTP client timeouts at "infinite" default
**Wrong idea:** "Let's omit `connectTimeout` and `readTimeout` so slow networks never fail prematurely."
**Correct idea:** Infinite timeouts mean 500 stuck requests pin all 500 Tomcat worker threads indefinitely—completely crashing `Order Service` even for endpoints that do not touch the slow dependency!

### Mistake 3: Chaining 5+ synchronous microservices for one user click
**Wrong idea:** "Clean microservices means `Gateway -> Order -> Pricing -> Discount -> Tax -> Loyalty -> Inventory` all synchronously via REST."
**Correct idea:** Latency sums and availability multiplies downward (`0.99^5 = 95.1%`). Keep synchronous paths shallow (ideally `<= 2` hops), push non-critical side effects to Kafka, or cache read-heavy reference data locally.

## Interview tip

If asked: **"In your microservices diagram, why are some arrows REST/gRPC and other arrows Kafka?"**

Give the exact rule-of-thumb rule from our notes:
> For every arrow on a diagram, state clearly whether it is **synchronous** or **asynchronous** and why. I keep a call **synchronous** (REST or gRPC with strict `1s` connect and `3s` read timeouts) only when the user cannot proceed without an immediate answer—such as authorizing payment or rejecting out-of-stock seats. I make everything else **asynchronous** over Kafka—like emails, notifications, loyalty updates, and analytics—so latency does not add up and one non-critical service failing never drags down core checkout availability.

Follow-up question to expect:
- *"What happens if you call `Payment` synchronously and hit a read timeout after 3 seconds?"* Explain you do **not** know whether Payment succeeded before dying—so retry safely ONLY with an `Idempotency-Key` (connecting back to Stage 2!).

## Key takeaways

1. Microservice calls cross unreliable networks (`5–50 ms`), never fast in-memory method invocations (`0.001 ms`).
2. Use **synchronous** REST or gRPC when the caller needs an immediate answer right now; use **asynchronous** queues/events whenever work can finish moments later.
3. Chained synchronous calls **add latency** and **multiply unavailability** (`0.99^5 = 95.1%`), making deep sync chains fragile.
4. **Every remote HTTP/gRPC call MUST set explicit connect and read timeouts** (`~1s` connect, `~2–3s` read) to prevent thread exhaustion.
5. **OpenFeign (`@FeignClient`)** creates clean declarative clients in Spring Boot (and Spring Boot 3+ also builds in **`@HttpExchange`** + `RestClient`).
6. Treat a `@FeignClient` interface with caution—unlike local Java methods, remote calls suffer network timeouts, serialization overhead, and partial uncertainty.
7. Internal high-QPS polyglot paths often upgrade from JSON REST to binary **gRPC + Protocol Buffers** over HTTP/2.
8. Pair synchronous write retries with **`Idempotency-Key`** headers so timed-out retries never double-charge customers.

## Quick check

### What must every remote synchronous service call configure?
Explicit **connect** and **read/response timeouts** (never infinite wait) so a hanging downstream dependency cannot freeze all caller request threads.

### When should you prefer asynchronous messaging over synchronous REST/OpenFeign?
Whenever the caller does **not** need the result immediately to continue—such as sending confirmation emails, updating loyalty points, generating PDFs, or feeding analytics pipelines.

### Why is treating a `@FeignClient` like a local Java method dangerous?
A `@FeignClient` hides network TCP hops behind a clean Java interface; unlike a local call, it can stall for seconds, fail with network timeouts *after* the remote side already executed, or cascade failures upward.

### What happens to availability across a chain of 4 synchronous services each with 99% uptime?
Availability multiplies downward (`0.99^4 ≈ 96.06%`), meaning far more total downtime than any single team's 99% SLA suggests.

### Why might teams pick gRPC over JSON REST for internal service-to-service communication?
gRPC sends compact binary Protocol Buffers over multiplexed HTTP/2 streams with strict typed `.proto` contracts, reducing CPU serialization cost and bandwidth on high-QPS internal paths.

### What built-in Spring Boot 3 alternative replaces simple OpenFeign interfaces without Spring Cloud OpenFeign?
Spring's native **`@HttpExchange`** HTTP Interfaces backed by **`RestClient`** (or `WebClient`).

## Next

Next: **Config Server** — as our microservices grow (`API Gateway`, `Order`, `Payment`, `Inventory`), every service carries timeouts, Kafka broker URLs, feature flags, and database credentials across dev, staging, and prod. How do we manage all that configuration centrally without editing 10 repositories or leaking secrets into Git?
