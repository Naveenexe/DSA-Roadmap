## What and why

In our previous lesson on Service Discovery, we learned how internal microservices (`User`, `Order`, `Payment`) locate each other dynamically using Kubernetes DNS or a registry like Eureka even as containers scale and replace IP addresses.

Now look at the *outside* world: your mobile apps and web browsers. Imagine exposing 12 separate microservices straight to the public internet (`users-api.myapp.com`, `orders-api.myapp.com`, `payments-api.myapp.com`).

What breaks if clients talk directly to every internal microservice?
1. **Tight client coupling:** Moving `/orders` into a new `Checkout` service breaks every installed iOS and Android binary in the wild!
2. **Duplicated security & policy code:** All 12 services must repeat JWT signature validation, CORS headers, TLS certificates, rate limiting, and request logging—and one team forgetting a check opens a security hole.
3. **Chatty slow mobile screens:** Drawing one product page might force a mobile phone over slow 4G to fire 6 separate round-trip HTTP calls (`Product`, `Reviews`, `Inventory`, `Seller`, `Cart`, `Promos`).

An **API Gateway** solves this by placing **one well-protected front door** in front of all backend microservices. What new problem does it create? It adds an extra network hop, can become a single point of failure without redundant instances, and turns into a tangled bottleneck if engineers sneak domain business logic inside it.

## How an API Gateway works step by step

Think of the security reception desk of a large hospital or tech campus. Instead of letting delivery drivers, patients, and employees wander straight to every laboratory door, everyone arrives at **one main reception desk**:
1. Reception checks your ID badge (**Authentication**).
2. Reception turns away anyone spamming 1,000 requests in a minute (**Rate Limiting**).
3. Reception stamps a visitor pass number (**`X-Request-Id` Correlation**) and tells you which internal elevator to take (**Routing**).

```mermaid
flowchart TD
    Clients["Mobile & Web Clients"] --> LB["Edge Load Balancer (HA)"]
    LB --> GW["API Gateway Cluster"]
    GW -->|"Auth, Rate Limit, /users/**"| U["User Service"]
    GW -->|"Auth, Rate Limit, /orders/**"| O["Order Service"]
    GW -->|"Auth, Rate Limit, /payments/**"| P["Payment Service"]
```

Let's trace an authenticated mobile call `POST /api/orders` (`Order value = ₹1,200`) step by step as it passes through the gateway:

1. **TLS termination:** The Edge Load Balancer / API Gateway decrypts incoming HTTPS traffic (`TLS 1.3`) so internal private-network pods stay fast and manage certificates centrally.
2. **Rate limit check:** The gateway checks Redis using the caller's IP or user ID (say, limit `100 requests/min`). If exceeded, it stops right there and returns **`429 Too Many Requests`** without waking `Order Service` or `MySQL`!
3. **Authentication (JWT check):** The gateway validates the `Authorization: Bearer <token>` signature and expiration. Invalid tokens return **`401 Unauthorized`** immediately at the edge.
4. **Header enrichment & routing:** The gateway strips `/api` if needed, attaches verified headers (`X-User-Id: 42`, `X-Request-Id: req-9f2a`), looks up `order-service` via Service Discovery, and forwards the request.
5. **Internal authorization:** `Order Service` processes the order—while still checking ownership (`order.userId == 42`) inside its own code!

```mermaid
sequenceDiagram
    participant C as Mobile Client
    participant GW as API Gateway
    participant R as Redis Rate Limiter
    participant O as Order Service
    C->>GW: POST /api/orders (Bearer JWT)
    GW->>R: Check rate limit for user 42
    R-->>GW: 18 of 100 req/min (Allowed)
    Note over GW: Validate JWT & attach X-User-Id: 42
    GW->>O: Forward POST /orders
    O-->>GW: 201 Created
    GW-->>C: 201 Created (+ X-Request-Id)
```

## API Gateway vs Load Balancer

Beginners constantly confuse a **Load Balancer** with an **API Gateway** because both sit in front of servers. Remember our **Interview Tip** distinction:

| Aspect | Load Balancer | API Gateway |
| :--- | :--- | :--- |
| Core job | Picks **which instance/pod** (`Pod 1` vs `Pod 2`) of a service handles a request | Picks **which microservice** (`/orders` -> `Order Service`) AND applies shared HTTP policies |
| Awareness | Health checks, active connections, Layer 4 TCP / Layer 7 HTTP routing | Knows JWTs, user IDs, API keys, rate-limit quotas, route rewrites, protocol translation |
| Typical placement | In front of the API Gateway cluster *and* in front of internal service tiers | Edge entry point between external clients and internal microservices |

In practice, they work **together**: an external **Load Balancer** (with standby failover) distributes traffic across **3 or more stateless API Gateway replicas**, so the API Gateway itself never becomes a single point of failure!

## Backend for Frontend (BFF) and response shaping

What happens when your **Mobile App** and your **Web Admin Dashboard** call the same `/orders/42` endpoint?

- The **Web Dashboard** wants a rich 4 KB JSON object with shipping tracking logs, tax breakdowns, and seller notes.
- The **Mobile App** over 3G mobile data wants a tiny 400-byte card (`orderId`, `status`, `eta`, `total`) plus the customer's first name—without making 3 separate calls.

Putting `if (client == MOBILE) ... else if (client == ADMIN) ...` branches inside one universal API Gateway bloats it quickly. A cleaner pattern is **Backend for Frontend (BFF)**: deploy a tailored lightweight gateway per client experience—for example, `Mobile BFF` (shapes compact mobile responses and aggregates home-screen calls) and `Web BFF` (serves wide desktop views), both talking to the same core `User`, `Order`, and `Catalog` microservices.

```mermaid
flowchart TD
    Mob["iOS / Android App"] --> MBFF["Mobile BFF (compact JSON)"]
    Web["Web Browser"] --> WBFF["Web BFF (rich dashboard JSON)"]
    MBFF --> O["Order Service"]
    MBFF --> U["User Service"]
    WBFF --> O
    WBFF --> U
```

Notice how clean that separation stays: Mobile teams iterate on `Mobile BFF` payload shapes without risking any breakage on the Web portal!

## Spring Boot connection

In the Spring ecosystem, **Spring Cloud Gateway** is the standard reactive gateway built on Project Reactor and Netty (`spring-cloud-starter-gateway`), forwarding thousands of concurrent I/O connections with minimal thread usage. (Spring Cloud also offers a Servlet/WebMVC variant if your team avoids WebFlux.)

```xml
<dependency>
    <groupId>org.springframework.cloud</groupId>
    <artifactId>spring-cloud-starter-gateway</artifactId>
</dependency>
```

Declarative route and rate-limit configuration in `application.yml`:

```yaml
spring:
  cloud:
    gateway:
      routes:
        - id: order-service-route
          uri: lb://order-service
          predicates:
            - Path=/api/orders/**
          filters:
            - StripPrefix=1
            - AddResponseHeader=X-Gateway, edge-v1
```

Line by line:
- `uri: lb://order-service` tells the gateway to resolve `order-service` dynamically through Service Discovery / LoadBalancer (`http://order-service` directly on Kubernetes works cleanly too).
- `predicates: - Path=/api/orders/**` matches incoming paths starting with `/api/orders/`.
- `StripPrefix=1` removes the first path segment (`/api`) before forwarding `/orders/**` downstream to `Order Service`.

Adding a lightweight correlation `GlobalFilter` in Java:

```java
@Component
public class CorrelationIdFilter implements GlobalFilter, Ordered {

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String requestId = UUID.randomUUID().toString();
        // Attach trace header before passing down the reactive filter chain.
        ServerHttpRequest mutated = exchange.getRequest().mutate()
            .header("X-Request-Id", requestId)
            .build();
        return chain.filter(exchange.mutate().request(mutated).build());
    }

    @Override
    public int getOrder() {
        return -1; // Run early before routing filters.
    }
}
```

Line by line:
- `GlobalFilter` runs across *all* configured routes in Spring Cloud Gateway without repeating logic in downstream services.
- `exchange.getRequest().mutate()` clones the immutable HTTP request header map safely and injects `X-Request-Id` so downstream logs across `Order`, `Payment`, and `Inventory` share one request identifier.

Note: Spring Cloud Gateway (reactive) must not pull `spring-boot-starter-web` (Tomcat) onto the same classpath; check your Spring Boot / Spring Cloud BOM matrix before adding dependencies.

## Real-world example

- **Netflix Zuul & Envoy:** Netflix pioneered edge API gateway routing (**Zuul**) to handle authentication, dynamic routing, canary traffic shifting, and traffic shedding across hundreds of internal microservices. Today, open-source gateways like **Envoy**, **Kong**, and managed gateways such as **AWS API Gateway** power massive production edges.
- **Illustrative mobile storefront:** A shopping app sends every request (`GET /api/users/me`, `POST /api/orders`, `GET /api/catalog`) to one domain `api.shop.example`. The API Gateway terminates HTTPS, validates JWT tokens, enforces Redis rate limits per user, logs metrics, and routes each path internally—while internal Kubernetes pods block public internet ingress completely!

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Single clean public URL for clients; centralizes auth, rate limits, TLS, CORS, and logging; hides internal microservice splits/renames |
| Disadvantages | Adds an extra network hop (`1–5 ms`); must deploy HA replicas behind an edge LB; risk of accidentally stuffing domain logic into filters |
| Alternatives | Direct Ingress/Load Balancer routing (simpler if you have only 1–2 services with identical public paths and no BFF needs); Service Mesh (handles internal pod-to-pod mTLS/retries, *complements* rather than replaces an edge API Gateway) |
| When to choose | Use an API Gateway whenever 3+ backend services serve external clients needing shared auth, throttling, or unified routing |

## Confusion trap

### Mistake 1: Putting domain business rules inside the API Gateway
**Wrong idea:** "Let's calculate shopping cart discounts and check stock availability inside a Spring Cloud Gateway filter so all clients get it."
**Correct idea:** The gateway should handle only **cross-cutting infrastructure policies** (routing, auth, rate limiting, CORS, logging). Putting checkout calculations or SQL queries inside the gateway couples every release to the edge and turns your gateway into a fragile distributed monolith!

### Mistake 2: Treating an API Gateway as a full replacement for service-level authorization
**Wrong idea:** "The API Gateway verified the JWT, so `Order Service` can trust every `GET /orders/999` call blindly."
**Correct idea:** Verifying *who* the caller is (**authentication**) at the gateway does not verify whether User `42` owns Order `999` (**resource authorization**)! Every downstream service must still enforce ownership and role permissions on its own data.

### Mistake 3: Deploying a single API Gateway node or skipping timeouts
**Wrong idea:** "One gateway container in front is enough since it's just forwarding."
**Correct idea:** Every request enters through the gateway—if one node dies or hangs on a slow downstream service, **your entire product goes down**. Always run multiple gateway instances behind a load balancer and enforce strict timeouts and circuit breakers.

## Interview tip

If asked: **"What does an API Gateway do, and how is it different from a Load Balancer?"**

Hit the exact contrast cleanly:
> A **Load Balancer** distributes traffic across multiple instances of *one* service (`Pod 1` vs `Pod 2`), whereas an **API Gateway** sits at the edge in front of *all* microservices, routing `/orders/**` to Order Service and `/users/**` to User Service while enforcing shared policies: TLS termination, JWT authentication, Redis rate limiting, CORS, and request correlation IDs. When mobile and web need different payloads, I add a **Backend for Frontend (BFF)**—and I keep all domain business rules out of the gateway so it never becomes a monolith.

Follow-up question to expect:
- *"Isn't the API Gateway a single point of failure?"* Explain deploying stateless gateway replicas across availability zones behind a redundant edge load balancer.

## Key takeaways

1. An **API Gateway** exposes one stable public entry point across many changing internal microservices.
2. It centralizes cross-cutting concerns: **routing**, **JWT authentication**, **rate limiting**, **TLS termination**, **CORS**, and **correlation logging**.
3. Unlike a **Load Balancer** (which picks *which instance* of a service), an API Gateway picks *which service* owns the path and applies application-level edge filters.
4. Deploy multiple stateless gateway instances behind an edge load balancer so the gateway never becomes a single point of failure.
5. Keep **domain business logic** strictly inside services, never inside the gateway.
6. Services behind the gateway must still verify **data-level authorization** (ownership/permissions), even when the gateway validates login tokens.
7. A **Backend for Frontend (BFF)** splits gateway adapters per client type (Mobile vs Web) so payloads stay tailored without messy branching.
8. Spring Cloud Gateway (`spring-cloud-starter-gateway`) uses YAML route predicates/filters and Java `GlobalFilter`s cleanly.

## Quick check

### Name two responsibilities of an API Gateway.
Request routing (forwarding `/orders/**` vs `/users/**` to the right service) and cross-cutting edge enforcement such as JWT authentication, rate limiting, TLS termination, or injecting request trace headers.

### How does an API Gateway differ from a Load Balancer?
A Load Balancer picks which healthy **instance/pod** receives a request for a service, whereas an API Gateway picks **which microservice** owns a route and enforces policies like auth, rate limiting, and path rewriting.

### Should business rules (like discount math or inventory checks) live in the API Gateway?
No. Putting domain rules in the gateway forces coupling across teams, requires gateway deploys for business edits, and recreates a monolithic bottleneck.

### What is a Backend for Frontend (BFF)?
A dedicated API gateway tailored for a specific client type (such as one BFF shaping compact JSON payloads for Mobile and another serving rich wide tables for the Web dashboard).

### If the API Gateway checks JWT authentication, can internal services skip all security checks?
No. Authentication at the gateway proves *who* the caller is, while each internal service still needs **authorization** checks (for instance, verifying User `42` actually owns Order `999`).

### How do you keep an API Gateway from becoming a single point of failure?
Keep the gateway stateless and run multiple instances across availability zones behind a redundant edge Load Balancer.

## Next

Next: **Service Communication and Feign Client** — external traffic now passes safely through the API Gateway to `Order Service`, which then calls `Payment`, `Inventory`, and `Notification` over the network. When should services wait synchronously via REST/gRPC/OpenFeign, when should they send asynchronous events, and why do long call chains wreck reliability?
