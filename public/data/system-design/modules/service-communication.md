## What and why
Services call each other over the network, which is slower and less reliable than a method call.

## How it works
**Synchronous** calls (REST, gRPC) wait for an answer. **Asynchronous** messaging does not. Every synchronous call needs a timeout, and long call chains multiply latency and failure.

```mermaid
flowchart LR
    O[Order] -->|REST, waits| P[Payment]
    O -->|event, no wait| K[(Kafka)]
    K --> N[Notification]
```

## Spring Boot connection
**OpenFeign** lets you declare a client as an interface with `@FeignClient`. Spring's `RestClient` and HTTP interfaces are also options.

## Real-world example
Checkout waits for payment authorisation but not for the confirmation email.

## Trade-offs
Synchronous is simple to follow; asynchronous is more resilient but harder to trace.

## Confusion trap
A Feign interface looks like a local method, but it can time out or fail partway.

## Interview tip
For each arrow in your diagram, say whether it is synchronous and why.

## Quick check
### What must every remote call have?
A timeout.
### When prefer messaging?
When the caller does not need the result now.
