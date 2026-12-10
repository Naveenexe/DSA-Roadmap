## What and why
A circuit breaker stops calling a failing service for a while, protecting both sides.

## How it works
**Closed:** calls pass and failures are counted. **Open:** calls fail immediately. **Half-open:** a few test calls decide whether to close again. A **bulkhead** limits resources per dependency.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: Too many failures
    Open --> HalfOpen: Wait time passed
    HalfOpen --> Closed: Tests succeed
    HalfOpen --> Open: Tests fail
```

## Spring Boot connection
Use Resilience4j `@CircuitBreaker(name = "payment", fallbackMethod = "later")`.

## Real-world example
If recommendations fail, a shop shows popular items and checkout keeps working.

## Trade-offs
Failures stay contained, but thresholds need tuning and fallbacks need design.

## Confusion trap
A fallback must be honest. Never report a failed payment as successful.

## Interview tip
Describe the fallback the user sees.

## Quick check
### What happens in the open state?
Calls fail fast.
### What is half-open?
A trial period with limited calls.
