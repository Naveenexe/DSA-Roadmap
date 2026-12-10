## What and why
A gateway is one entry point in front of many services, so clients need not know them all.

## How it works
It routes requests and handles shared concerns: authentication, rate limiting, TLS, logging. A **backend for frontend** is a gateway tailored to one client type, such as mobile.

```mermaid
flowchart TD
    C[Client] --> G[API gateway]
    G --> U[User service]
    G --> O[Order service]
    G --> P[Payment service]
```

## Spring Boot connection
Spring Cloud Gateway defines routes and filters. Services should still check permissions for their own data.

## Real-world example
A mobile app calls one host while the gateway forwards `/orders` and `/users` to different services.

## Trade-offs
Simpler clients and central policy, but an extra hop and a component that must be highly available.

## Confusion trap
Business logic in the gateway turns it into a new monolith.

## Interview tip
Distinguish it from a load balancer: the gateway chooses the service; balancing chooses the instance.

## Quick check
### Name two gateway duties.
Routing and authentication or rate limiting.
### Should business rules live there?
No.
