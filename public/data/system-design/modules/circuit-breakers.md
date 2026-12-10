## What and why

In our previous lesson on Timeouts and Retries, we capped slow calls at `2 seconds` and added jittered retries for brief network glitches. Now imagine a worse problem: `Recommendation Service` crashes completely and stays dead for **5 minutes**.

Even with a `2-second` read timeout and zero retries, watch what happens at **500 checkout page loads/sec**:
- Every single request waits `2 seconds` before timing out (`500 × 2s = 1,000` Tomcat threads tied up simultaneously!).
- Your `Catalog` or `Checkout` pods run out of threads waiting on a service that is 100% dead.
- Meanwhile, whenever `Recommendation Service` tries to reboot, `500` incoming requests/sec immediately crush it before it even warms its caches!

What breaks without protection during sustained outages? Timeouts alone still let every request wait several seconds and keep pounding a broken service. A **Circuit Breaker** stops sending calls to a failing dependency immediately—**failing fast in under 1 millisecond**—giving your app threads back and letting the broken service recover cleanly.

## How the three Circuit Breaker states work step by step

Think of the electrical **circuit breaker switch** in your home panel. Normally power flows smoothly (**Closed**). When a faulty toaster draws dangerous overload current, the switch **trips Open** in a split second so wires do not melt. After you unplug the toaster and flip the switch back (**Half-Open** test), power flows safely again once confirmed healthy!

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: Failure rate exceeds threshold (e.g. >= 50%)
    Open --> HalfOpen: Cooldown timer expires (e.g. 30s)
    HalfOpen --> Closed: Probe calls succeed
    HalfOpen --> Open: Probe calls still fail
```

Let's walk through concrete numbers (`window = 20` calls, `threshold = 50%`, `cooldown = 30s`, `probes = 5`):

1. **Closed (normal operation):** All requests flow straight to `Recommendation Service`. The breaker counts outcomes over a sliding window of the last `20` calls (or last `10` seconds). If `18` pass and `2` fail (`10% < 50%`), it stays `Closed`. Note: many breakers also count **slow calls** (say, taking `> 1.5s`) alongside errors so hanging services trip too!
2. **Open (fail fast!):** Suddenly `12` out of the last `20` calls fail (`60% >= 50%`). The breaker trips **Open**. For the next `30 seconds`, **zero network calls leave your app** toward `Recommendation Service`—every call immediately triggers your fallback in `< 1 ms`, freeing all Tomcat threads and giving `Recommendation Service` 30 quiet seconds to restart!
3. **Half-Open (careful test):** After `30 seconds`, the breaker switches to **Half-Open** and lets **only 5 test calls** through while still fast-failing any concurrent burst.
   - If those `5` probes succeed -> reset to **Closed** and resume normal traffic.
   - If probes fail (even >50%) -> snap right back to **Open** for another `30 seconds`!

```mermaid
sequenceDiagram
    participant U as User Browser
    participant Ord as Catalog Service
    participant CB as Circuit Breaker (OPEN)
    participant Rec as Recommendation Svc (down)
    U->>Ord: GET /home
    Ord->>CB: Request personalized picks
    Note over CB: State is OPEN (skip network call!)
    CB-->>Ord: Immediate CallNotPermittedException (0.1 ms)
    Ord-->>U: 200 OK with cached trending items fallback!
```

Look closely at `Rec`: `Rec` receives **zero** wasted requests during the `Open` cooldown while users still see a working homepage in `< 10 ms`!

## Bulkheads: isolating thread pools per dependency

Wait—what happens *before* the Circuit Breaker trips Open (for example, during the first `10 seconds` while `20` slow calls pile up)? Without extra isolation, `Recommendation Service` can still steal all `200` Tomcat threads!

Shipbuilders solve flooding using **watertight bulkheads**: if water leaks into Compartment A, steel walls stop water from flooding Compartments B and C so the ship never sinks.

In microservices, a **Bulkhead** caps how many concurrent threads or calls one downstream dependency is allowed to consume:

```mermaid
flowchart TD
    Tomcat["200 Incoming Tomcat Threads"] --> PoolA["Bulkhead A: Max 25 concurrent -> Recommendations (FULL)"]
    Tomcat --> PoolB["Bulkhead B: Up to 175 threads -> Checkout & Payments (HEALTHY)"]
```

Walk through those numbers:
- Even if `Recommendation Service` freezes completely before the breaker opens, at most `25` requests wait on Recommendations. The 26th call rejects fast (`BulkheadFullException`) and triggers fallback!
- Meanwhile, `175` Tomcat threads keep serving `/checkout` and `/login` at 100% normal speed!

## Honest fallbacks vs dangerous lies

When a Circuit Breaker trips **Open**, what should your `fallbackMethod` return? This depends 100% on whether the feature is **non-critical** or **authoritative/financial**:

1. **Graceful Degradation (non-critical reads):** If `Recommendation Service` fails, show a cached list of top-10 popular items in Redis or local memory. If `User Review Count` times out, show the product page cleanly without the review widget. The user still finishes buying!
2. **Honest Failure (critical writes/money):** Suppose `Payment Service`'s circuit breaker trips **Open**! **NEVER return `"Payment Successful!"` as a fallback** or silently fake an approval! Either return an honest `"Payments are temporarily down, please retry in a moment"` (`503`) OR—only if product rules explicitly allow deferred processing—record an order clearly marked **`PENDING_PAYMENT`** in MySQL/Outbox so background workers charge once recovered.

## Spring Boot connection

In Spring Boot 3.x, **Resilience4j** (`io.github.resilience4j:resilience4j-spring-boot3` plus `spring-boot-starter-aop`) provides `@CircuitBreaker` and `@Bulkhead` cleanly without legacy Netflix Hystrix.

Configuration in `application.yml`:

```yaml
resilience4j:
  circuitbreaker:
    instances:
      recommendations:
        slidingWindowType: COUNT_BASED
        slidingWindowSize: 20
        minimumNumberOfCalls: 10
        failureRateThreshold: 50
        slowCallDurationThreshold: 1500ms
        slowCallRateThreshold: 50
        waitDurationInOpenState: 30s
        permittedNumberOfCallsInHalfOpenState: 5
  bulkhead:
    instances:
      recommendations:
        maxConcurrentCalls: 25
        maxWaitDuration: 0ms
```

Service code with honest fallback and bulkhead isolation:

```java
@Service
public class HomeFeedService {

    private final RecommendationClient recClient;
    private final List<ProductDto> cachedPopularItems;

    public HomeFeedService(RecommendationClient recClient, List<ProductDto> cachedPopularItems) {
        this.recClient = recClient;
        this.cachedPopularItems = cachedPopularItems;
    }

    @Bulkhead(name = "recommendations")
    @CircuitBreaker(name = "recommendations", fallbackMethod = "fallbackPopular")
    public List<ProductDto> getPersonalizedPicks(long userId) {
        return recClient.fetchForUser(userId);
    }

    // Must match original parameters PLUS Throwable at the end!
    public List<ProductDto> fallbackPopular(long userId, Throwable ex) {
        return cachedPopularItems;
    }
}
```

Line by line:
- `slidingWindowSize: 20` + `minimumNumberOfCalls: 10`: prevents tripping on 1 single failure at startup (`1/1 = 100%`) before at least 10 calls run!
- `failureRateThreshold: 50` + `slowCallDurationThreshold: 1500ms`: trips Open if >=50% of calls either fail *or* hang longer than 1.5 seconds.
- `waitDurationInOpenState: 30s`: blocks calls for 30 seconds before testing `5` Half-Open probes.
- `@Bulkhead` caps concurrent in-flight recommendation calls at `25` (`maxWaitDuration: 0ms` rejects the 26th immediately instead of blocking Tomcat threads).
- `fallbackMethod = "fallbackPopular"` returns cached generic items instead of crashing the whole homepage—and note `Throwable ex` at the end of `fallbackPopular` is required by Resilience4j so it handles both open-circuit `CallNotPermittedException` and runtime exceptions cleanly (remember to check Resilience4j annotation aspect order if combining `@Retry` and `@CircuitBreaker`!).

## Real-world example

- **Netflix Hystrix -> Resilience4j:** Netflix popularized the circuit breaker and bulkhead patterns via **Hystrix** to prevent minor microservice failures from triggering cascading company-wide outages—such as rendering movie homepages with popular generic rows whenever personalized ranking pipelines degrade. In modern Spring Boot 3 applications, **Resilience4j** replaced maintenance-mode Hystrix with lightweight Java functional decorators.
- **E-commerce checkout separation (illustrative):** An online store protects `Recommendations`, `Loyalty Points`, and `Tax/Payment` with separate bulkheads and circuit breakers. When `Recommendations` degrades, the homepage swaps seamlessly to cached top sellers in `< 5 ms`; if `Payment` opens, Checkout shows an honest retry message while still letting users browse products and add items to carts.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Fails fast in `< 1 ms` during outages; frees caller thread pools; shields sick dependencies so they can restart; enables graceful UX degradation |
| Disadvantages | Thresholds (`windowSize`, `waitDuration`) need careful tuning per endpoint; fallbacks add extra code paths to maintain and test |
| Alternatives | Pure timeouts + retries (sufficient only for sub-second hiccups, not multi-minute outages); Async queues (best when work does not need live synchronous UX) |
| When to choose | Put circuit breakers + bulkheads around **every non-trivial synchronous dependency** (`HTTP`, `gRPC`, external third-party APIs), especially where graceful fallback exists |

## Confusion trap

### Mistake 1: Writing a "dishonest" fallback on money or write operations
**Wrong idea:** "`@CircuitBreaker(name = "payment", fallbackMethod = "later")` catches a failed payment and returns `200 OK Order Confirmed!` to the UI."
**Correct idea:** Never lie to the user or invent success on critical mutations! Only return a fallback response when degraded output is genuinely valid (like cached recommendations), or explicitly inform the user / persist a transparent `PENDING_PAYMENT` state for safe async completion.

### Mistake 2: Setting `minimumNumberOfCalls` too low (or leaving defaults unexamined)
**Wrong idea:** "Let's trip Open on 50% failures with no minimum sample size."
**Correct idea:** At 4:00 AM, if the very first request of the day hits a transient cold timeout (`1 of 1 = 100%`), a breaker without `minimumNumberOfCalls` snaps Open for 30 seconds on healthy traffic! Always require a sensible minimum sample (e.g., `10–20` calls).

### Mistake 3: Putting `@Retry` outside `@CircuitBreaker` in the wrong order
**Wrong idea:** "Let's enable both `@Retry` and `@CircuitBreaker` without checking execution order."
**Correct idea:** In Resilience4j's default Spring Boot aspect order, `CircuitBreaker` sits *inside* `Retry` unless reordered—meaning if `Retry` wraps outside and ignores `CallNotPermittedException` incorrectly, retries might keep hitting an Open breaker or fail unexpectedly. Verify aspect order (`CircuitBreaker` -> `Retry` or vice versa depending on whether you want each retry counted in breaker metrics) and test fallback behavior explicitly!

## Interview tip

If asked: **"What is a Circuit Breaker, and how does it work with Timeouts and Retries?"**

Connect all three together cleanly and emphasize the user experience:
> Timeouts cap each slow call, retries fix brief sub-second glitches, and a **Circuit Breaker** protects the system during sustained outages. In **Closed** state it monitors recent errors and slow calls; once failure rate crosses a threshold (say 50% over 20 calls), it trips **Open** and fast-fails requests in `< 1 ms` for a cooldown window (`30s`), giving the sick service breathing room. After cooldown, **Half-Open** tests a few probe calls before closing again. Pair it with **Bulkheads** to cap threads per dependency, and always design an **honest fallback**—cached popular items for recommendations, never faking a successful payment!

Follow-up question to expect:
- *"What happens to user requests during the 30-second Open window?"* Explain the concrete **fallback** per feature (stale cache / degraded UI vs honest `503` / explicit `PENDING` queue).

## Key takeaways

1. While timeouts and retries handle short blips, a **Circuit Breaker** stops repeated waiting and pounding when a dependency is down for minutes.
2. Circuit Breakers cycle through three states: **Closed** (normal + counting), **Open** (fast-fail without network calls), and **Half-Open** (limited probe requests).
3. Monitor **slow calls** as well as errors (`5xx`/timeouts), because a service hanging for `3 seconds` hurts threads just as badly as a crash.
4. A **Bulkhead** restricts concurrent calls/threads per dependency so one slow subsystem cannot consume all 200 Tomcat threads.
5. Design **honest fallbacks**: serve cached trending data for non-critical reads (`Recommendations`), never fake success on critical writes (`Payments`).
6. Set sensible `minimumNumberOfCalls` (`10–20`) so a single isolated hiccup at low traffic does not trip the breaker Open unnecessarily.
7. Spring Boot 3 uses **Resilience4j** (`@CircuitBreaker`, `@Bulkhead`) configured in `application.yml` with explicit sliding windows, cooldowns, and matching `fallbackMethod` signatures.

## Quick check

### What happens in the Open state of a Circuit Breaker?
Incoming calls are blocked immediately inside the caller (`CallNotPermittedException` in `< 1 ms`) without crossing the network to the failing dependency, executing the fallback directly while the dependency recovers.

### What is the Half-Open state?
A brief trial state entered after the Open cooldown expires, allowing only a small fixed number of probe calls (such as `5`) through to verify whether the dependency recovered before closing the circuit.

### Why should you combine a Bulkhead with a Circuit Breaker?
Because before enough failures accumulate to trip a circuit breaker Open, a slow dependency can silently tie up all shared Tomcat threads; a bulkhead caps concurrency per dependency so healthy features stay isolated.

### What makes a fallback "honest"?
Degrading only what can truly degrade safely (showing cached popular products instead of personalized picks), while never pretending a failed payment or critical mutation succeeded.

### Why include `slowCallDurationThreshold` in Circuit Breaker configuration?
Because a dependency responding slowly (e.g., `2 seconds` every call) exhausts caller thread pools even if it eventually returns `200 OK`; counting slow calls trips the breaker before cascading collapse hits.

### Why is `minimumNumberOfCalls` important in `COUNT_BASED` sliding windows?
Without a minimum call threshold, the very first transient timeout during quiet hours (`1/1 = 100% failure`) could trip the breaker Open prematurely.

## Next

Next: **Logging** — when timeouts expire, retries fire, or circuit breakers trip Open across 15 running Spring Boot containers at 2:00 AM, how do we collect and trace every request's story cleanly in one central search screen?
