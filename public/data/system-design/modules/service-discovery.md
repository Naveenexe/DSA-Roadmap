## What and why
Service instances start, stop and change address. Callers need to find healthy ones.

## How it works
A **registry** records live instances through registration and heartbeats. With **client-side** discovery the caller picks an instance; with **server-side** discovery a load balancer or platform does.

```mermaid
flowchart TD
    O1[Order instance] -->|register| R[(Registry)]
    G[Calling service] -->|where is order?| R
    G --> O1
```

## Spring Boot connection
Spring Cloud Netflix Eureka provides a registry, with Spring Cloud LoadBalancer choosing instances.

## Real-world example
In Kubernetes, a Service gives a stable DNS name for changing pods, so a separate registry is often unnecessary.

## Trade-offs
Flexible scaling, but the registry is one more critical part and its data can be briefly stale.

## Confusion trap
Do not hard-code instance IP addresses.

## Interview tip
Mention the platform's built-in discovery before adding Eureka.

## Quick check
### What does a registry store?
Addresses of live service instances.
### How does Kubernetes handle discovery?
Services with stable DNS names.
