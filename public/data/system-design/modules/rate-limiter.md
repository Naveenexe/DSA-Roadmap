## What and why
Restrict how many requests a client may make in a period.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** limit per user or key, work across servers, add little delay.

**Estimates (assumed):** 5,000 requests a second means about 5,000 counter operations a second.

**API:** Rejected calls get 429 with `Retry-After`.

**Data model:** Redis key per client holding a count or tokens.

**Deep dive:** **Fixed window** is simple but allows bursts at boundaries. **Sliding window** is smoother. **Token bucket** refills at a steady rate and permits controlled bursts. Make read-and-update atomic with a Lua script. Decide whether to allow or block if Redis is down.

```mermaid
flowchart LR
    C[Client] --> G[Gateway] --> R[(Redis counters)]
    G -->|allowed| S[Service]
    G -->|over limit| X[429]
```

## Spring Boot connection
Use a filter, Bucket4j, or Spring Cloud Gateway's Redis rate limiter.

## Real-world example
Public APIs commonly publish request limits.

## Trade-offs
Precision costs memory and Redis calls.

## Confusion trap
Counters kept in each server's memory multiply the limit by the server count.

## Interview tip
Say fail-open or fail-closed and why.

## Quick check
### Which algorithm permits bursts up to a size?
Token bucket.
### Which status code signals the limit?
429.
