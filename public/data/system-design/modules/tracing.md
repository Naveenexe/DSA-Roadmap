## What and why
A trace shows one request's journey across services and where its time went.

## How it works
A **trace** has an id and is made of **spans**, one per operation, linked as parent and child. The context travels in request headers. Usually only a sample is kept.

```mermaid
sequenceDiagram
    participant G as Gateway
    participant O as Order
    participant P as Payment
    G->>O: trace id 7f, span 1
    O->>P: trace id 7f, span 2
    P-->>O: 800 ms
    O-->>G: 850 ms
```

## Spring Boot connection
Use Micrometer Tracing with OpenTelemetry, viewed in Jaeger, Zipkin or Grafana Tempo.

## Real-world example
A trace reveals that most of a slow checkout is one call to payment.

## Trade-offs
Clear diagnosis, at some overhead and storage cost.

## Confusion trap
Logs, metrics and traces answer different questions; you want all three.

## Interview tip
Use tracing when asked how to debug latency across services.

## Quick check
### What is a span?
One timed operation in a trace.
### Why sample?
To limit cost.
