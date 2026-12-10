## What and why
These are two ways to organise and deploy a backend.

## How it works
A **monolith** is one deployable application. **Microservices** are small applications, each owning its data and deployed on its own. A **modular monolith** has clear internal boundaries but one deployment, and is often the best start.

```mermaid
flowchart TD
    subgraph Monolith
        M[Users, orders and payments] --> D[(One database)]
    end
    subgraph Microservices
        U[User service] --> UD[(User DB)]
        O[Order service] --> OD[(Order DB)]
        P[Payment service] --> PD[(Payment DB)]
    end
```

## Spring Boot connection
Package your Spring Boot app by feature (`user`, `order`) rather than only by layer. It makes later splitting easier.

## Real-world example
Large companies such as Amazon and Netflix moved towards services as teams and traffic grew.

## Trade-offs
Services allow independent releases and scaling, but add network failures, data consistency problems and operational work.

## Confusion trap
Splitting code that must always change and deploy together gives a "distributed monolith".

## Interview tip
Start with a monolith and say what would justify extracting a service.

## Quick check
### What should each microservice own?
Its own data.
### What is a modular monolith?
One deployment with clear internal module boundaries.
