## What and why
A slow dependency can tie up all your threads. Timeouts limit waiting; retries recover from brief faults.

## How it works
Set connection and read timeouts. Retry only temporary errors, a few times, with **exponential backoff** and **jitter** (random delay). Retry only idempotent operations. Retries at several layers multiply load.

```mermaid
sequenceDiagram
    participant A as Caller
    participant B as Service
    A->>B: Attempt 1
    B--xA: Timeout
    A->>A: Wait with jitter
    A->>B: Attempt 2
    B-->>A: Success
```

## Spring Boot connection
Resilience4j offers `@Retry`; set timeouts on your HTTP client.

## Real-world example
A brief network fault during a read succeeds on the second try without the user noticing.

## Trade-offs
Better success rate, at the cost of extra latency and traffic.

## Confusion trap
Retrying an overloaded service can make the outage worse.

## Interview tip
Say "timeout, limited retries, backoff, jitter, idempotent only".

## Quick check
### What is jitter for?
To stop clients retrying all at once.
### Should a 400 response be retried?
No, the request itself is wrong.
