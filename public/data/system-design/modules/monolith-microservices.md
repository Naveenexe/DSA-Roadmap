## What and why

Welcome to **Stage 3: Microservices**! In Stage 2, we saw how distributed systems handle message queues, Redis clusters, CAP trade-offs, sagas, consensus, unique IDs, object storage, and real-time sockets. Notice we kept splitting responsibilities into names like `Order Service`, `Payment Service`, and `Inventory Service`.

Now pause and ask a crucial practical question: **Should every Spring Boot project be split into 12 separate microservices from Day 1?**

No! Many startups split too early into 15 tiny services for a 4-person engineering team—spending months debugging Docker, Kafka sagas, and network timeouts instead of shipping customer features! Conversely, cramming 200 developers into one tangled codebase with zero internal boundaries creates deployment bottlenecks where one team's typo breaks everyone else's release.

What breaks if we pick the wrong architecture? Starting with microservices too early multiplies operational cost and turns simple joins into slow distributed sagas; letting a monolith rot without module boundaries slows down large engineering teams. Let's compare **Monolith**, **Modular Monolith**, and **Microservices**, and trace when and how to split safely.

## Monolith, Modular Monolith, and Microservices compared

Think of running a growing restaurant:
- **Big-Ball-of-Mud Monolith:** One crowded kitchen where every chef shares the exact same mixing bowls, grabs ingredients directly off each other's counters, and shuts down the whole restaurant whenever someone fixes one oven.
- **Modular Monolith:** Still **one restaurant and one building** (one Spring Boot JAR deployment), yet clear internal stations exist (`Orders`, `Payments`, `Inventory`) with explicit pass-through rules—so `Orders` asks `Payments` via an agreed interface instead of reaching directly into `payments` tables!
- **Microservices:** Separate specialized buildings across town (`Orders` service + `Orders DB`, `Payments` service + `Payments DB`, `Inventory` service + `Inventory DB`) communicating over HTTP/gRPC or Kafka, each owned, scaled, and deployed independently.

```mermaid
flowchart TD
    subgraph Monolith["Monolith / Modular Monolith (1 Deployable App)"]
        M["Users, Orders, Payments modules"] --> MDB[("One Shared Database")]
    end
    subgraph Microservices["Microservices (Independent Apps & DBs)"]
        U["User Service"] --> UDB[("User DB")]
        O["Order Service"] --> ODB[("Order DB")]
        P["Payment Service"] --> PDB[("Payment DB")]
    end
```

Notice the golden rule on the right side of the diagram: **each microservice MUST own its own private database (or schema)!** If `Order Service` and `Payment Service` both run SQL queries directly against the exact same `payments` table, you do NOT have microservices—you built a **distributed monolith** with double the network headaches and zero independent deployment safety.

## What actually changes when you cross the network

Before splitting one Spring Boot module into its own microservice, compare what changes behind the scenes:

```mermaid
flowchart TD
    InProc["Monolith In-Process Call (0.001 ms)"] --> LocalTx["1 ACID @Transactional DB Commit"]
    NetCall["Microservice HTTP/gRPC Call (15 ms)"] --> NetRisk["Timeouts, Retries, Idempotency + Sagas"]
```

This diagram highlights why crossing a network boundary is never free: a reliable method call inside JVM RAM becomes an unreliable remote packet hop.

1. **Speed:** Calling `paymentService.charge(orderId)` inside one JVM takes **nanoseconds (~0.001 ms)** in RAM. Calling `POST http://payment-service/charge` over HTTP/gRPC takes **5 to 50 ms**—5,000x to 50,000x slower—plus JSON serialization and TCP overhead!
2. **Failures:** In-process method calls never fail from packet drops. Over a network, calls time out, connections drop, and retries can duplicate work (remember **Idempotency** from Stage 2?).
3. **Transactions:** Inside one monolith, `@Transactional` rolls back order + payment + inventory cleanly in 1 ACID database. Across microservices, you need **Sagas**, compensating actions, and the **Transactional Outbox**!
4. **Joins & Reporting:** Inside one MySQL database, `JOIN orders ON users.id = orders.user_id` takes 2 ms. Across `Order DB` and `User DB`, SQL `JOIN` is impossible—you must query both services via API or replicate read projections asynchronously into Elasticsearch/warehouse tables.

Yet why do massive teams *still* choose microservices when ready? Because once you have `80+` developers and vastly unequal traffic across features:
- **Independent deploys:** The Search team deploys `10 times a day` without waiting for Checkout's freeze window or risking a checkout bug.
- **Independent scaling:** If `Video Transcoder Service` needs `32 CPU cores` while `Auth Service` needs `2 CPU cores`, microservices scale only the heavy CPU consumer instead of cloning the entire monolith 20 times!
- **Fault isolation (with proper isolation patterns):** A memory leak in the `Recommendation` service crashes only Recommendation pods instead of killing `Checkout` too.

## How to split cleanly: Modular Monolith and Strangler Fig

The smartest real-world path is **Modular Monolith first -> Microservices only where clear pain demands it**. Let's trace how to extract one module (say, `Notification Service` or `Order Service`) cleanly using the **Strangler Fig** pattern:

1. **Enforce boundaries inside the Monolith first:** Package code by business domain (`user`, `order`, `payment`), disallow cross-module JPA table joins, and communicate via clean Java service interfaces or Spring application events.
2. **Identify a strong extraction driver:** For example, `Media Processing` spikes CPU to 95% and crashes the rest of the monolith, OR `30` engineers on Checkout keep stepping on `30` engineers in Search.
3. **Stand up the new service + private DB:** Create a standalone `order-service` Spring Boot app with its own `Orders DB` (migrating its tables via replication/dual-write cutover).
4. **Route traffic gradually (Strangler Fig):** Place an API router/gateway in front of the monolith and route `/api/orders/**` incrementally (`10% -> 50% -> 100%`) to the new `Order Service`, leaving the old code unexecuted until deleted.

```mermaid
flowchart TD
    Client["Client Traffic"] --> Proxy["API Gateway / Router"]
    Proxy -->|"/api/users/** (still here)"| Mono["Existing Monolith"]
    Proxy -->|"/api/orders/** (extracted)"| NewOrder["New Order Microservice"]
    Mono --> MDB[("Monolith DB")]
    NewOrder --> ODB[("Order Private DB")]
```

Notice why starting as a **Modular Monolith** makes Step 3 dramatically easier: because `order` already avoided foreign keys into `users` tables and talked only through clean interfaces, extracting it means turning an internal interface call into an HTTP/Kafka call instead of untangling 400 spaghetti SQL queries!

## Spring Boot connection

Most Spring Boot tutorials organize packages **by technical layer** (`controller/`, `service/`, `repository/`, `entity/`). That looks tidy for 5 classes, yet turns into tangled spaghetti with 100 classes because every package mixes `User`, `Order`, `Payment`, and `Shipping` together!

Instead, structure your Spring Boot monolith **by feature / module** (and consider **Spring Modulith** to verify zero illegal cross-module dependencies at build time):

```java
// GOOD: Package by business feature (modular boundaries inside 1 Spring Boot app)
com.myshop
  ├── user
  │     ├── UserController.java
  │     ├── UserService.java          // public API of the user module
  │     └── internal/UserRepo.java    // package-private or internal!
  ├── order
  │     ├── OrderController.java
  │     ├── OrderService.java
  │     └── internal/OrderEntity.java // never @ManyToOne to UserEntity!
  └── payment
        ├── PaymentEventHandler.java
        └── internal/PaymentRepo.java
```

Look closely at two habits inside that structure:
- Store `userId` (`Long`) inside `OrderEntity` instead of a JPA `@ManyToOne UserEntity` relationship across module boundaries. Keeping loose ID references means splitting `order` into its own service later requires zero database schema surgery!
- Using **Spring Modulith** (`@ApplicationModuleListener`), modules inside the monolith can even publish domain events (`OrderCreatedEvent`) backed by a transactional event publication log—giving you the clean decoupling of Kafka **without** operating a Kafka cluster until you truly extract microservices.

## Real-world example

**Amazon** and **Netflix** are famously documented examples of evolving from early monolithic architectures into large microservice ecosystems as engineering teams scaled into the thousands and traffic exploded globally. Crucially, neither started at 100 microservices on Day 1—they split once organizational deployment speed, independent scaling of hotspots (such as Netflix video streaming vs account billing), and strict failure isolation outweighed operational overhead.

By contrast, companies like **Shopify** and **Stack Overflow** (publicly discussed in engineering blogs) deliberately stayed with well-structured **modular monoliths** far longer than industry hype suggested, deploying hundreds of changes safely while keeping local transactions simple and latency ultra-low.

## Trade-offs

| Architecture | Advantages | Disadvantages | Best Fit |
| :--- | :--- | :--- | :--- |
| **Monolith (Classic)** | Fastest Day-1 development; simple single deploy; 1 ACID DB; nanosecond function calls | Tangled code slows big teams; single crash/leak affects all features | Tiny prototypes, 1–5 developer MVPs |
| **Modular Monolith** | Clean feature boundaries; still 1 deploy and 1 ACID DB; painless future extraction | Requires discipline against cross-module DB joins; still shares runtime/scaling unit | Almost every new production startup or small/mid team (5–40 engineers) |
| **Microservices** | Independent team deploys, tech stacks, failure zones, and per-service scaling | High ops burden (K8s, tracing, gateways, CI/CD); network latency; Sagas/eventual consistency | Large orgs (40+ devs), sharply uneven resource workloads (AI/video vs CRUD), strict compliance isolation |

## Confusion trap

### Mistake 1: Building a "Distributed Monolith"
**Wrong idea:** "We split into 6 Spring Boot repos, so we now have microservices!"
**Correct idea:** If `Service A`, `Service B`, and `Service C` share the exact same database tables, OR if changing one field forces all 6 services to deploy together in lockstep, you built a **distributed monolith**—getting all the network/ops pain of microservices with none of the independence!

### Mistake 2: Choosing Microservices on Day 1 because "big tech uses them"
**Wrong idea:** "Netflix uses hundreds of microservices, so our new 3-person e-commerce MVP should start with 8 microservices."
**Correct idea:** Starting with 8 services before knowing your true domain boundaries almost guarantees drawing the wrong boundaries, wasting months on infrastructure, and burning out a tiny team. Start with a **Modular Monolith** and extract services only when traffic, team size, or deployment friction proves the need.

### Mistake 3: Letting Microservices query each other's databases directly
**Wrong idea:** "Calling an API takes 10 ms; let's just give `Shipping Service` read access to `Order DB`'s tables."
**Correct idea:** Sharing a database couples both services forever: if the Order team renames a column, Shipping crashes in production! Communicate strictly through versioned APIs or events, never raw tables.

## Interview tip

If asked: **"Would you build this system as a monolith or microservices?"**

Give a mature, pragmatic engineering answer:
> I would **start with a Modular Monolith** packaged by domain (`user`, `order`, `payment`), keeping strict interfaces and zero cross-module foreign keys so everything deploys cleanly with local ACID transactions and zero network overhead. Then I would name the exact **triggers to extract a service**: for example, extracting **Media Transcoding** into its own microservice because it needs heavy GPU/CPU autoscaling separate from REST APIs, or splitting **Payments** when a dedicated compliance/security team needs independent releases and isolated credentials.

Follow-up question to expect:
- *"If you extract `Order` from the monolith, how do you migrate safely without downtime?"* Describe the **Strangler Fig** pattern behind an API gateway plus private DB extraction.

## Key takeaways

1. A **Monolith** ships as one deployable unit; **Microservices** split into independently deployed apps, each owning its private database.
2. A **Modular Monolith** gives the clean code boundaries of microservices with the simplicity, speed, and ACID transactions of one deployment.
3. Moving a call from inside one JVM (`0.001 ms`) across a network (`5–50 ms`) introduces timeouts, retries, idempotency requirements, and Sagas.
4. Splitting code that must always change and deploy together—or shares raw DB tables—creates a worst-of-both-worlds **distributed monolith**.
5. Package Spring Boot applications **by business feature** (`order/`, `payment/`) rather than only by layer (`controller/`, `service/`), and avoid cross-module JPA entity relationships.
6. Extract microservices gradually with the **Strangler Fig** pattern when independent scaling, heavy resource isolation, or large multi-team autonomy clearly justifies the operational cost.

## Quick check

### What should each microservice own?
Each microservice should own its own **private database (or isolated schema)** and expose data to other services only via well-defined APIs or asynchronous events, never shared tables.

### What is a modular monolith?
A single deployable application organized internally into strict, independent domain modules with clear boundaries and zero cross-module database joins, making future extraction straightforward.

### What is a "distributed monolith"?
A system split into multiple network deployments that remains tightly coupled—sharing the same database tables or always requiring synchronized deployments together—giving microservice complexity with none of the agility.

### Why is starting with microservices risky for a small team?
You pay heavy infrastructure costs (service discovery, gateways, distributed tracing, Sagas, separate CI/CD) before domain boundaries are even stable, slowing feature delivery drastically.

### How should you structure packages in a Spring Boot monolith to stay split-ready?
Package by **business feature** (`com.app.order`, `com.app.payment`) rather than technical layer, store plain foreign IDs (`Long userId`) instead of cross-module `@ManyToOne` mappings, and communicate via clean interfaces or domain events.

### When does extracting a microservice genuinely pay off?
When a subsystem has sharply different scaling/hardware needs (e.g., video encoding vs CRUD), strict security/compliance boundaries, or a large independent team whose release cadence is blocked by the rest of the codebase.

## Next

Next: **Service Discovery** — suppose you *do* split `Order` and `Payment` into separate Spring Boot microservices running in auto-scaling containers whose IP addresses start, crash, and change constantly. How does `Order Service` find healthy `Payment Service` instances without hardcoding IP addresses?
